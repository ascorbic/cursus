"""Slabs: the finished surface of every deck, which is published apart from the ground.

A road is shaped once, on the joined surface, where every gap is closed. That is then split: where
the survey is well below it, the deck has the joined surface and the ground is left as surveyed, and
everywhere else the two are the same. So they meet in the very same numbers.

A deck can be on several source tiles. Each tile that it touches works out the whole of it from the
same tables, so they agree.
"""

from collections.abc import Collection, Mapping, Sequence
from dataclasses import asdict, dataclass

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import classes, heights, rasters, tables, way_profiles, way_widths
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
from cursus_pipeline.way_profiles import (
    PROFILES,
    Bar,
    Profiles,
    Shaping,
    Smoothed,
    along_ways,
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


SLABS = Slabs()
# Samples around the outline of a deck that its record has: one, for cells that the outline cuts.
MARGIN = 1


def joined_outline(group: Sequence[Deck]) -> shapely.Polygon:
    """The outline of a deck that several roads are on.

    Each road finds all of the deck, so nearly always the largest outline will do.
    """
    outlines = [each.outline for each in group if each.outline is not None]
    shapes = sorted(outlines, key=lambda each: -float(each.area))
    whole = shapely.union_all(shapes)
    if whole.area > 1.1 * shapes[0].area:
        whole = whole.buffer(0.5, join_style="mitre").buffer(-0.5, join_style="mitre")
        shapes = sorted(tables.polygons(whole), key=lambda each: -float(each.area))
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
) -> Task:
    """Finish the surfaces of the decks that touch a tile.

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
        found = []
        if groups:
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
            ]
        }

    return Task(
        name="reconstruct-slabs",
        version="1",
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
        },
        outputs=[slabs_key(reconstruction, tile)],
        run=run,
        modules=[classes, decking, heights, rasters, tables, tile_grid, way_profiles, way_widths],
    )
