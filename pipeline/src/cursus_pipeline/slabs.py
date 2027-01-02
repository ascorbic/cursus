"""Slabs: the finished surface of every deck, which is published apart from the ground.

A road is shaped once, on the joined surface, where every gap is closed. That is then split: where
the survey is well below it, the deck has the joined surface and the ground is left as surveyed, and
everywhere else the two are the same. So they meet in the very same numbers.

A bridge over water can have no gap under it, where the terrain model has left it in. If the map has
it as a bridge, and water runs there, it has a deck as well, which goes straight from bank to bank:
see `planks`. The channel is then cut beneath it.

A deck can be on several source tiles. Each tile that it touches works out the whole of it from the
same tables, so they agree.
"""

from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass, replace

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import (
    classes,
    heights,
    rasters,
    tables,
    water_courses,
    way_profiles,
    way_widths,
)
from cursus_pipeline import decks as decking
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.classes import CODES, NO_DATA, ON_DECK, Laid, laid
from cursus_pipeline.decks import FINDING, Fill, decks_key, fills, grouped, slabs_key
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Centreline, Deck, Observation, Slab, Version, owner_of
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain_edits import shaped_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.water_courses import Channel, Channels, Waters
from cursus_pipeline.way_profiles import (
    PROFILES,
    Bar,
    Profiles,
    Shaping,
    Smoothed,
    along_ways,
    box_of,
    centreline_key,
    site_polygons,
)
from cursus_pipeline.way_widths import Widths, width_of

type Metres = NDArray[np.float64]
type Mask = NDArray[np.bool_]


@dataclass(frozen=True)
class Slabs:
    """How decks are made. In metres. All provisional."""

    # From the surface to the underside. No survey shows it.
    thickness: float = 0.6
    # A strip of the deck beside a way is part of the way if it is no wider than this.
    strip: float = 1.5
    # For a bridge that the terrain has no gap under: how far it goes past the water at each end,
    # and how much it is wider than its way on each side.
    seat: float = 1.5
    rim: float = 0.3
    # How much higher than the water its surface is at least, and how far that may be above where
    # the survey has it.
    clear: float = 0.5
    # A bridge is no longer than this, and is not looked for further from the mapped one.
    longest: float = 40.0
    astray: float = 6.0


SLABS = Slabs()
# Samples around the outline of a deck that its record has: one, for cells that the outline cuts.
MARGIN = 1


def joined_outline(group: Sequence[Deck]) -> shapely.Polygon:
    """The outline of a deck that several roads are on.

    Each road finds all of the deck, so nearly always the largest outline will do.
    """
    outlines = [each.outline for each in group if each.outline is not None]
    shapes = tables.by_size(outlines)
    whole = shapely.union_all(shapes)
    if whole.area > 1.1 * shapes[0].area:
        whole = whole.buffer(0.5, join_style="mitre").buffer(-0.5, join_style="mitre")
        shapes = tables.by_size(tables.polygons(whole))
    return shapely.Polygon(shapes[0])


def _over[Kind: np.generic](fill: Fill, box: Box, values: NDArray[Kind]) -> NDArray[Kind]:
    """Part of a fill's array, laid over a box. The rest is NaN or false."""
    empty = np.nan if values.dtype.kind == "f" else False
    found = np.full((box.rows, box.columns), empty, dtype=values.dtype)
    if shared := box.overlap(fill.box):
        found[shared.within(box)] = values[shared.within(fill.box)]
    return found


def split(group: Sequence[Deck], shaping: Shaping, below: float) -> tuple[Box, Metres, Mask, Mask]:
    """The surface of a deck on the lattice, where the ground is left as it was surveyed, and where
    the ground is lower than the deck for any reason."""
    box = Box.around(joined_outline(group).bounds, MARGIN)
    found = Smoothed()
    joined, surveyed = shaping.joined(box, found), shaping.surveyed(box)
    own = fills(group)
    covered = np.zeros(joined.shape, dtype=np.bool_)
    for fill in shaping.closed:
        covered |= _over(fill, box, fill.covers)
    inside = np.zeros(joined.shape, dtype=np.bool_)
    for fill in own:
        inside |= _over(fill, box, fill.covers)
    # Where the survey has nothing at all, the ground stays filled.
    with np.errstate(invalid="ignore"):
        gap = inside & (joined - surveyed > below)

    # The same again with the deck carried on past its open sides, as its cells reach there.
    beyond = np.full(joined.shape, np.nan)
    for fill in own:
        overhang = np.array(fill.deck.overhang, dtype=np.float64).reshape(fill.metres.shape)
        beyond = np.fmax(beyond, _over(fill, box, overhang))
    extra = np.isfinite(beyond) & ~covered
    source = np.where(extra, beyond, decking.Joined(shaping.shaped, shaping.closed).read(box))
    under = {way for deck in group for way in deck.under}
    bars = [
        Bar(
            box,
            [
                (fill.deck.under, _over(fill, box, fill.above)),
                (fill.deck.carries, _over(fill, box, fill.beside) & ~extra),
            ],
        )
        for fill in shaping.closed
    ]
    bars.append(Bar(box, [(under, extra)]))
    wide = along_ways(source, box, shaping.lines, shaping.sites, shaping.options, found, bars)
    surface = np.where(extra, wide, joined)
    ground = np.where(gap, shaping.beneath(box, gap, sorted(under)), joined)
    return box, surface, gap, _encoded(surface) != _encoded(ground)


def _encoded(metres: Metres) -> heights.Samples:
    return heights.encode(metres.astype(np.float32))


def ways_on(
    box: Box,
    outline: shapely.Polygon,
    carried: Sequence[Version],
    widths: Widths,
    strip: float,
) -> NDArray[np.uint8]:
    """The ground class of the way at each sample of a deck, or no data beside them all."""
    points = shapely.points(*np.meshgrid(*box.positions()))
    # How far in from the side of the deck each sample is. Below 0 outside it.
    within = shapely.distance(shapely.boundary(outline), points)
    within = np.where(shapely.covers(outline, points), within, -within)
    codes = np.full(points.shape, NO_DATA, dtype=np.uint8)
    order = list(Laid)
    for strips in (strip, 0.0):
        # First the strips left over at the sides, and then the ways themselves, the one that goes
        # on top last.
        for way in sorted(carried, key=lambda each: (order.index(laid(each)), each.feature)):
            kind, half = laid(way), width_of(way, widths) / 2
            away = shapely.distance(way.geometry, points)
            on = away <= half if not strips else (away > half) & (away + within <= half + strips)
            codes[on] = CODES[ON_DECK.get(kind, kind.value)]
    return codes


def slab_of(
    group: Sequence[Deck],
    ways: Mapping[str, Version],
    shaping: Shaping,
    below: float,
    widths: Widths,
    options: Slabs = SLABS,
) -> Slab:
    first = group[0]
    named = ways[first.way]
    outline = joined_outline(group)
    box, surface, gap, lower = split(group, shaping, below)
    carried = tuple(sorted({way for deck in group for way in deck.carries}))
    codes = ways_on(box, outline, [ways[each] for each in carried if each in ways], widths,
                    options.strip)  # fmt: skip
    name = named.attrs.get("name")
    sources = {deck.height_source for deck in group}
    return Slab(
        way=first.way,
        part=max(0, round(first.start)),
        class_=named.class_,
        name=None if name is None else str(name),
        state=named.state,
        version=named.version,
        confidence=named.confidence,
        carries=carried,
        under=tuple(sorted({way for deck in group for way in deck.under})),
        thickness=options.thickness,
        height_source="inferred" if "inferred" in sources else "measured",
        west=box.west,
        south=box.south,
        columns=box.columns,
        heights=tuple(surface.astype(np.float32).ravel().tolist()),
        gap=tuple(gap.ravel().tolist()),
        open=tuple(lower.ravel().tolist()),
        classes=tuple(codes.ravel().tolist()),
        geometry=outline,
        owner_tile=owner_of(outline).ea_name,
    )


def planks(
    tile: Tile,
    ways: Iterable[Version],
    spanned: Collection[str],
    channels: Sequence[Channel],
    shaping: Shaping,
    widths: Widths,
    options: Slabs = SLABS,
) -> tuple[list[Slab], dict[str, str]]:
    """Decks for the mapped bridges over water that have none, and why others are left.

    `spanned` are the ways that are on a deck already.
    """
    found, left = [], {}
    for way in sorted(ways, key=lambda each: each.feature):
        if not way.attrs.get("bridge") or way.attrs.get("tunnel") or way.feature in spanned:
            continue
        reach = way.geometry.buffer(options.astray)
        if not reach.intersects(shapely.box(*tile.bounds).buffer(options.astray + MARGIN)):
            continue
        over = [each for each in channels if each.shape.intersects(way.geometry)]
        if not over:
            left[way.feature] = "no water is mapped beneath it"
            continue
        line, length = way.geometry, way.geometry.length
        water = shapely.union_all([each.shape for each in over])
        places = shapely.get_coordinates(line.intersection(water))
        along = shapely.line_locate_point(line, shapely.points(places))
        first, last = float(along.min()) - options.seat, float(along.max()) + options.seat
        if last - first > options.longest:
            left[way.feature] = "it is too long"
            continue
        # The way need not reach as far as the bank on the map, so it is carried straight on.
        ends = [_beyond(line, each, length) for each in (first, last)]
        inner = [each for each in shapely.get_coordinates(line).tolist()
                 if first < line.line_locate_point(shapely.Point(each)) < last]  # fmt: skip
        axis = shapely.LineString([ends[0], *inner, ends[1]])
        found.append(_plank(way, axis, over, shaping, widths, options))
    return found, left


def _beyond(line: shapely.LineString, along: float, length: float) -> tuple[float, float]:
    """A place along a line, or straight on from one of its ends."""
    if 0 <= along <= length:
        point = line.interpolate(along)
        return point.x, point.y
    points = shapely.get_coordinates(line)
    end, before = (points[0], points[1]) if along < 0 else (points[-1], points[-2])
    ahead = (end - before) / max(float(np.hypot(*(end - before))), 1e-9)
    x, y = end + ahead * (-along if along < 0 else along - length)
    return float(x), float(y)


def _plank(
    way: Version,
    axis: shapely.LineString,
    over: Sequence[Channel],
    shaping: Shaping,
    widths: Widths,
    options: Slabs,
) -> Slab:
    half = width_of(way, widths) / 2 + options.rim
    outline = axis.buffer(half, cap_style="flat", join_style="mitre")
    # Every cell that the outline cuts needs all of its corners.
    box = Box.around(outline.bounds, MARGIN + 1)
    joined = shaping.joined(box, Smoothed())
    eastings, northings = np.meshgrid(*box.positions())
    points = shapely.points(eastings, northings)
    along = shapely.line_locate_point(axis, points)
    aside = shapely.distance(axis, points)
    # Along the middle of the way, where the survey has the bridge or else the two banks.
    stations = np.linspace(0, axis.length, max(3, round(axis.length)) + 1)
    near = aside <= max(1.0, half * 0.6)
    middle = np.array([
        np.nanmedian(joined[near & (np.abs(along - each) <= 1)])
        if np.isfinite(joined[near & (np.abs(along - each) <= 1)]).any() else np.nan
        for each in stations
    ])  # fmt: skip
    known = np.isfinite(middle)
    straight = np.interp(stations, stations[known][[0, -1]], middle[known][[0, -1]])
    water = max(
        float(np.max(each.at(shapely.get_coordinates(
            shapely.line_interpolate_point(axis, stations)))[0]))
        for each in over
    )  # fmt: skip
    least = water + options.clear
    inside = stations[(stations > options.seat) & (stations < axis.length - options.seat)]
    seen = np.interp(inside, stations[known], middle[known])
    # The survey has the bridge if the middle of it is as high as a bridge has to be.
    measured = bool(len(seen)) and float(np.median(seen)) >= water + 0.35
    is_road = way.class_ != "way.path"
    profile = np.interp(stations, stations[known], middle[known]) if measured else straight
    if measured:
        # Straight from one end to the other, but as high in the middle as it was seen.
        rise = float(np.median(seen - np.interp(inside, stations, straight)))
        profile = (
            straight + np.maximum(0, rise) * np.sin(np.pi * stations / axis.length).clip(0) ** 0.5
        )
    profile = np.where((stations > 0.8) & (stations < axis.length - 0.8),
                       np.maximum(profile, least), profile)  # fmt: skip
    surface = np.interp(along, stations, profile)
    channel = np.zeros(joined.shape, dtype=np.bool_)
    for each in over:
        channel |= shapely.covers(each.shape, points)
    with np.errstate(invalid="ignore"):
        # A road that the survey has whole is its own deck, so that it meets the road at each end.
        whole = is_road & measured & (np.abs(joined - surface) < 0.3) & (aside <= half)
        surface = np.where(whole, joined, surface)
        # Where it lies on the ground it has the ground's own height, and nothing comes up through
        # it. Ground that is as low as the water is raised into a bank later, so it is not for that.
        on_ground = ~channel & (joined > surface - 0.15) & (joined > water + 0.1)
        surface = np.where(on_ground & (aside <= half + 1), joined, surface)
    lower = channel | (_encoded(surface) != _encoded(joined))
    codes = ways_on(box, outline, [way], widths, options.strip)
    name = way.attrs.get("name")
    return Slab(
        way=way.feature,
        part=max(0, round(float(way.geometry.line_locate_point(shapely.Point(axis.coords[0]))))),
        class_=way.class_,
        name=None if name is None else str(name),
        state=way.state,
        version=way.version,
        confidence=way.confidence,
        carries=(way.feature,),
        under=(),
        thickness=options.thickness if is_road else options.thickness / 3,
        height_source="measured" if measured else "inferred",
        west=box.west,
        south=box.south,
        columns=box.columns,
        heights=tuple(surface.astype(np.float32).ravel().tolist()),
        gap=tuple(channel.ravel().tolist()),
        open=tuple(lower.ravel().tolist()),
        classes=tuple(codes.ravel().tolist()),
        geometry=outline,
        owner_tile=owner_of(outline).ea_name,
    )


def opened(slab: Slab, channels: Sequence[Channel]) -> Slab:
    """A deck that is open wherever a channel is cut beneath it, which can be past the gap that the
    survey has."""
    box = box_of(slab)
    points = shapely.points(*np.meshgrid(*box.positions()))
    lower = np.array(slab.open, dtype=np.bool_).reshape(points.shape)
    for channel in channels:
        lower |= shapely.covers(channel.shape, points)
    return replace(slab, open=tuple(lower.ravel().tolist()))


def deck_groups(decks: Collection[Deck]) -> list[list[Deck]]:
    """The gaps that have a deck, those on the same one together."""
    return grouped(each for each in decks if each.treatment == "deck")


def slabs_task(
    reconstruction: str,
    tile: Tile,
    around: Collection[Tile],
    owners: Collection[Tile],
    profiles: Profiles = PROFILES,
    options: Slabs = SLABS,
    monuments: Mapping[Tile, str] | None = None,
    waters: str | None = None,
) -> Task:
    """Finish the surfaces of the decks that touch a tile.

    `waters` is where the courses of the water are, if the reconstruction admits what maps it.

    `around` are the tiles that those are on, and `owners` are those whose ways come near them.
    `monuments` has the tables of the scheduled monuments that touch tiles, for those with one.
    """
    named = {each: each.ea_name.lower() for each in sorted({tile, *around})}
    scheduled = {
        f"monuments_{name}": monuments[each]
        for each, name in named.items()
        if monuments and each in monuments
    }
    lined = {each: f"lines_{each.ea_name.lower()}" for each in sorted(owners)}

    def read[Row](context: TaskContext, what: str, row: type[Row]) -> list[Row]:
        return tables.read_all((context.input(f"{what}_{each}") for each in named.values()), row)

    def run(context: TaskContext) -> dict[str, Json]:
        groups = deck_groups(tables.read(context.input(f"decks_{named[tile]}"), Deck))
        here = [
            way
            for way in tables.read(context.input(f"ways_{named[tile]}"), Version)
            if waters and way.attrs.get("bridge")
        ]
        found: list[Slab] = []
        left: dict[str, str] = {}
        if groups or here:
            lines = tables.read_all(map(context.input, lined.values()), Centreline)
            lines.sort(key=lambda each: (each.way, each.part))
            ways = {way.feature: way for way in read(context, "ways", Version)}
            paths = {each: context.input(f"shaped_{name}") for each, name in named.items()}
            with Mosaic(paths) as shaped:
                shaping = Shaping(
                    shaped,
                    fills(read(context, "decks", Deck)),
                    lines,
                    site_polygons(
                        read(context, "sites", Version),
                        tables.read_all(map(context.input, scheduled), Observation),
                    ),
                    profiles,
                )
                found = [
                    slab_of(group, ways, shaping, FINDING.below, profiles.widths, options)
                    for group in groups
                ]
                if waters:
                    shapes = [*(way.geometry for way in here), *(each.geometry for each in found)]
                    near = shapely.union_all(shapes).envelope.buffer(50)
                    channels = Channels(Waters.read(context.input("waters"))).near(near)
                    found = [opened(each, channels) for each in found]
                    # Of every deck around, as one that is on a way need not touch this tile.
                    decked = deck_groups(read(context, "decks", Deck))
                    spanned = {name for group in decked for deck in group for name in deck.carries}
                    extra, left = planks(tile, here, spanned, channels, shaping,
                                         profiles.widths, options)  # fmt: skip
                    found += [each for each in extra if tables.touches(each.geometry, tile)]
        tables.write(context.output(slabs_key(reconstruction, tile)), Slab, found)
        own = [each for each in found if each.owner_tile == tile.ea_name]
        return {
            "decks": [
                {
                    "way": each.way,
                    "part": each.part,
                    "at": [round(each.geometry.centroid.x, 1), round(each.geometry.centroid.y, 1)],
                    "area": round(each.geometry.area),
                    "carries": list(each.carries),
                    "under": list(each.under),
                }
                for each in own
            ],
            "without": left,
        }

    return Task(
        name="reconstruct-slabs",
        version="2",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={"below": FINDING.below, "profiles": profiles.params(), "slabs": asdict(options)},
        inputs={
            **{
                f"{what}_{name}": key
                for each, name in named.items()
                for what, key in (
                    ("decks", decks_key(reconstruction, each)),
                    ("shaped", shaped_key(reconstruction, each)),
                    ("sites", feature_key(reconstruction, "site", each, "touches")),
                    ("ways", feature_key(reconstruction, "way", each, "touches")),
                )
            },
            **{name: centreline_key(reconstruction, each) for each, name in lined.items()},
            **scheduled,
            **({"waters": waters} if waters else {}),
        },
        outputs=[slabs_key(reconstruction, tile)],
        run=run,
        modules=[
            classes,
            decking,
            heights,
            rasters,
            tables,
            tile_grid,
            way_profiles,
            way_widths,
            *([water_courses] if waters else []),
        ],
    )
