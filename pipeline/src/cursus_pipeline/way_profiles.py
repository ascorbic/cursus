"""Way profiles: centrelines in three dimensions, and the ground smoothed along them.

Every height here is a fixed function of the shaped terrain near one place, or of that along a
bounded length of one edge, so nothing depends on which tile is being built or on the rest of the
network. Each sample of the ground is worked out from its own position alone, with arithmetic that
gives the same digits whatever else is worked out beside it: no `exp`, `hypot` or `sum` across a
window, whose last digit can depend on the size of an array.
"""

from collections import defaultdict
from collections.abc import Callable, Collection, Iterable, Iterator, Sequence
from dataclasses import asdict, dataclass, field
from itertools import pairwise

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import decks as decking
from cursus_pipeline import heights, rasters, tables, waters
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.decks import Fill, Joined, decks_key, fills, slabs_key
from cursus_pipeline.rasters import Box, Mosaic, write_raster
from cursus_pipeline.tables import (
    Centreline,
    Deck,
    GraphEdge,
    Observation,
    Slab,
    Station,
    Version,
    polygons,
)
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, coverage_key, ground_key
from cursus_pipeline.terrain_edits import shaped_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.water_courses import FLOW
from cursus_pipeline.way_widths import WIDTHS, Widths
from cursus_pipeline.waygraph import graph_key

type Metres = NDArray[np.float64]

# The steepest gradient of `_ease`.
EASE = 1.5


@dataclass(frozen=True)
class Profiles:
    """How ways shape the ground. Distances are in metres. All provisional."""

    # For `width_of`.
    widths: Widths = field(default_factory=lambda: dict(WIDTHS))
    # The height at a point of a centreline is the mean of the terrain within this distance.
    radius: float = 2.0
    # The longest gap between points along a centreline.
    spacing: float = 5.0
    # A centreline is smoothed over this distance each way, or as far as the nearer end of its
    # edge if that is less.
    window: float = 15.0
    # Ground that is steeper than this along a way is not a way: a bank, or where the survey has
    # taken out a bridge that is not mapped. It is neither smoothed across nor shaped.
    steepest: float = 0.3
    # Over this distance beyond its edge, a way blends back into the ground.
    shoulder: float = 2.5
    # The most that the ground may change.
    cap: float = 0.3
    # Something on a road that is no part of it, such as what the survey has left of a car, is taken
    # off however high it is. It is one if the road is within the cap at these distances each way.
    clear: tuple[float, ...] = (5.0, 6.0, 7.0, 8.0, 9.0, 10.0)
    # The most that a shoulder may add to the gradient of the ground.
    gradient: float = 0.2
    # How far the patch at a junction reaches beyond the edge of the widest way there.
    corner: float = 1.0
    # How far outside a site the change starts to fade. It is gone at the edge.
    site_fade: float = 5.0

    @property
    def most(self) -> float:
        """The most that the ground may change, by the cap or by the limit on shoulders."""
        return min(self.cap, self.gradient * self.shoulder / EASE)

    def params(self) -> dict[str, Json]:
        return asdict(self)


PROFILES = Profiles()


def is_on_ground(bridge: object, tunnel: object, layer: object) -> bool:
    """Whether a way lies on the ground, and not over or under something."""
    return not (bridge or tunnel or layer)


# Centrelines.

# How many points, a metre apart, have their heights read from the terrain at once.
RUN = 64
# Where the smoothing window is sampled, as a share of its half width, and the weight of each.
_ACROSS = np.linspace(-1, 1, 31)
_WEIGHTS = (1 - _ACROSS**2) ** 2 / ((1 - _ACROSS**2) ** 2).sum()


def mean_heights(terrain: Mosaic, points: Metres, radius: float) -> Metres:
    """Mean of the terrain within a distance of each point. NaN where there is none."""
    means = np.full(len(points), np.nan)
    reach = int(np.ceil(radius)) + 1
    offsets = np.arange(-reach, reach + 1)
    for start in range(0, len(points), RUN):
        part = points[start : start + RUN]
        box = Box.around((*part.min(axis=0), *part.max(axis=0)), reach + 1)
        samples = terrain.read(box).astype(np.float64)
        eastings, northings = box.positions()
        columns = np.floor(part[:, 0] - eastings[0]).astype(int)[:, None, None] + offsets
        rows = np.floor(part[:, 1] - northings[0]).astype(int)[:, None, None] + offsets[:, None]
        east = eastings[columns] - part[:, 0, None, None]
        north = northings[rows] - part[:, 1, None, None]
        found = samples[rows, columns]
        near = (east**2 + north**2 <= radius**2) & np.isfinite(found)
        count = near.sum(axis=(1, 2))
        total = np.where(near, found, 0).sum(axis=(1, 2))
        means[start : start + RUN] = np.divide(
            total, count, out=np.full(len(part), np.nan), where=count > 0
        )
    return means


def _places(edge: GraphEdge, spacing: float) -> list[tuple[float, float, str | None]]:
    """The vertices of an edge, and points between those that are far apart."""
    places: list[tuple[float, float, str | None]] = []
    for start, end in pairwise(edge.nodes):
        places.append((start.easting, start.northing, start.id))
        length = np.hypot(end.easting - start.easting, end.northing - start.northing)
        count = int(np.ceil(length / spacing))
        for step in range(1, count):
            share = step / count
            places.append(
                (
                    start.easting + share * (end.easting - start.easting),
                    start.northing + share * (end.northing - start.northing),
                    None,
                )
            )
    last = edge.nodes[-1]
    return [*places, (last.easting, last.northing, last.id)]


def smooth(along: Metres, metres: Metres, wanted: Metres, options: Profiles) -> Metres:
    """Heights at some distances along an edge, smoothed, from those at `along`.

    Each is a weighted mean over `window` each way. That is cut short, alike on both sides, at the
    ends of the edge and where terrain is missing or too steep. So the ends stay as they are, and a
    steady gradient comes through unchanged.
    """
    known = np.isfinite(metres)
    if not known.any():
        return np.full(len(wanted), np.nan)
    # The samples on each side of a break: a comparison with no terrain is never true.
    broken = ~(np.abs(np.diff(metres)) <= options.steepest * np.diff(along))
    gap = ~known
    gap[1:] |= broken
    gap[:-1] |= broken
    gap[[0, -1]] = True
    filled = np.interp(along, along[known], metres[known])
    room = np.abs(wanted[:, None] - along[gap]).min(axis=1)
    half = np.minimum(options.window, room)
    smoothed = np.zeros(len(wanted))
    for share, weight in zip(_ACROSS, _WEIGHTS, strict=True):
        smoothed += weight * np.interp(wanted + half * share, along, filled)
    return smoothed


def grounded_by(decks: Iterable[Deck]) -> set[str]:
    """The ways that lie on a surface here, whatever their tags say.

    Those are the bridges whose every gap is closed, or that have none, and what passes under a
    deck: that is open to the ground beneath, even where the map has it as a tunnel.
    """
    decks = list(decks)
    left = {deck.way for deck in decks if deck.treatment == "refused"}
    beneath = {way for deck in decks if deck.treatment == "deck" for way in deck.under}
    return ({deck.way for deck in decks} | beneath) - left


def rests(
    way: str, bridge: object, tunnel: object, layer: object, grounded: Collection[str]
) -> bool:
    """Whether a way lies on the ground or on a deck. `grounded` is from `grounded_by`."""
    return is_on_ground(bridge, tunnel, layer) or (way in grounded and not (bridge and tunnel))


def centreline(
    edge: GraphEdge, terrain: Mosaic, options: Profiles, grounded: Collection[str] = ()
) -> Centreline:
    """Give heights to an edge. `grounded` are the ways that `grounded_by` finds."""
    places = _places(edge, options.spacing)
    points = np.array([place[:2] for place in places])
    along = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(points, axis=0).T))])
    on_ground = rests(edge.way, edge.bridge, edge.tunnel, edge.layer, grounded)
    shapes_terrain = on_ground and edge.class_ != "way.path"
    metres = mean_heights(terrain, points, options.radius)
    if not on_ground:
        # A tunnel, or a bridge over a gap, goes straight from one end to the other.
        metres = metres[0] + (metres[-1] - metres[0]) * along / along[-1]
    elif shapes_terrain:
        fine = np.linspace(0, along[-1], int(np.ceil(along[-1])) + 1)
        between = np.stack([np.interp(fine, along, each) for each in points.T], axis=1)
        raw = mean_heights(terrain, between, options.radius)
        smoothed = smooth(fine, raw, along, options)
        # The ends are those of other edges too, to the last digit.
        smoothed[[0, -1]] = metres[[0, -1]]
        metres = np.where(np.isfinite(metres), smoothed, np.nan)
    return Centreline(
        way=edge.way,
        part=edge.part,
        class_=edge.class_,
        width=edge.width,
        shapes_terrain=shapes_terrain,
        stations=tuple(
            Station(x, y, float(height) if np.isfinite(height) else None, node)
            for (x, y, node), height in zip(places, metres, strict=True)
        ),
        geometry=edge.geometry,
        owner_tile=edge.owner_tile,
    )


def _is_steep(start: Station, end: Station, options: Profiles) -> bool:
    """Whether the ground between two stations is too steep for a way. It is not if unknown."""
    if start.height is None or end.height is None:
        return False
    east, north = end.easting - start.easting, end.northing - start.northing
    return abs(end.height - start.height) > options.steepest * float(
        np.sqrt(east * east + north * north)
    )


def too_steep(lines: Iterable[Centreline], options: Profiles) -> dict[str, Json]:
    """Where ways that shape the terrain are too steep to, by way, for the record."""
    return {
        f"{line.way} {line.part}": [
            [round(start.easting, 1), round(start.northing, 1)]
            for start, end in pairwise(line.stations)
            if _is_steep(start, end, options)
        ]
        for line in lines
        if line.shapes_terrain
        and any(_is_steep(*each, options) for each in pairwise(line.stations))
    }


def centreline_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/centrelines"
    return f"{within}/tile={tile.ea_name}/centrelines.parquet"


def centreline_task(
    reconstruction: str, tile: Tile, sources: Collection[Tile], options: Profiles = PROFILES
) -> Task:
    """Give heights to the ways that a tile owns. `sources` are the tiles that they reach."""
    names = {each: each.ea_name.lower() for each in sorted(sources)}
    closed = {each: f"decks_{name}" for each, name in names.items()}

    def run(context: TaskContext) -> dict[str, Json]:
        decks = tables.read_all(map(context.input, closed.values()), Deck)
        grounded = grounded_by(decks)
        with Mosaic({each: context.input(name) for each, name in names.items()}) as shaped:
            terrain = Joined(shaped, fills(decks))
            lines = [
                centreline(edge, terrain.for_way(edge.way), options, grounded)
                for edge in tables.read(context.input("edges"), GraphEdge)
            ]
        tables.write(context.output(centreline_key(reconstruction, tile)), Centreline, lines)
        return {"edges": len(lines), "too_steep": too_steep(lines, options)}

    return Task(
        name="reconstruct-centrelines",
        version="3",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params=options.params(),
        inputs={
            "edges": graph_key(reconstruction, "edges", tile),
            **{name: shaped_key(reconstruction, each) for each, name in names.items()},
            **{name: decks_key(reconstruction, each) for each, name in closed.items()},
        },
        outputs=[centreline_key(reconstruction, tile)],
        run=run,
        modules=[decking, rasters, tables, tile_grid],
    )


# The ground along them.


def _ease(share: Metres) -> Metres:
    """From 1 at 0 and below to 0 at 1 and above, level at both."""
    share = np.clip(share, 0, 1)
    return 1 - share * share * (3 - 2 * share)


@dataclass
class Limited:
    """Where a way asked for more change than is allowed."""

    # Samples across its width, and on its shoulders.
    width: int = 0
    shoulder: int = 0
    # The most that it asked for across its width, and where.
    most: float = 0
    at: tuple[float, float] | None = None


@dataclass
class Smoothed:
    """How far the ground has been changed, for the record."""

    capped: defaultdict[str, Limited] = field(default_factory=lambda: defaultdict(Limited))
    changed: int = 0
    # Samples of things on roads that were taken off.
    lumps: int = 0
    junctions: int = 0


@dataclass(frozen=True)
class Patch:
    """The ground at a junction: a small disc that slopes as the ways that meet there do."""

    way: str
    easting: float
    northing: float
    height: float
    # Rise for each metre east and north.
    slope: tuple[float, float]
    half: float


def patches(lines: Iterable[Centreline], options: Profiles) -> list[Patch]:
    """A patch for each node where three or more edges that shape the terrain end.

    Its slope is the one nearest to those along the edges, each counting by its width. There is a
    small pull towards level, which settles it across a road where nothing joins at the side.
    """
    arms: dict[str, list[tuple[Centreline, tuple[Station, ...]]]] = defaultdict(list)
    for line in lines:
        if line.shapes_terrain:
            for stations in (line.stations, line.stations[::-1]):
                if (node := stations[0].node) is not None:
                    arms[node].append((line, stations))
    found = []
    for node in sorted(arms):
        here = arms[node]
        centre = here[0][1][0]
        if len(here) < 3 or centre.height is None:
            continue
        widest = max((line for line, _ in here), key=lambda line: line.width)
        half = widest.width / 2 + options.corner
        east2 = north2 = cross = east = north = 0.0
        for line, stations in here:
            # The first station past the patch, or the last of a shorter edge.
            far = next(
                (
                    each
                    for each in stations[1:]
                    if (each.easting - centre.easting) ** 2 + (each.northing - centre.northing) ** 2
                    >= half**2
                ),
                stations[-1],
            )
            dx, dy = far.easting - centre.easting, far.northing - centre.northing
            length = float(np.sqrt(dx * dx + dy * dy))
            if far.height is None or not length:
                continue
            dx, dy, rise = dx / length, dy / length, (far.height - centre.height) / length
            if abs(rise) > options.steepest:
                continue
            east2 += line.width * dx * dx
            north2 += line.width * dy * dy
            cross += line.width * dx * dy
            east += line.width * dx * rise
            north += line.width * dy * rise
        pull = 0.05 * (east2 + north2)
        size = (east2 + pull) * (north2 + pull) - cross * cross
        slope = (0.0, 0.0)
        if size:
            slope = (
                ((north2 + pull) * east - cross * north) / size,
                ((east2 + pull) * north - cross * east) / size,
            )
        found.append(Patch(widest.way, centre.easting, centre.northing, centre.height, slope, half))
    return found


@dataclass(frozen=True)
class Bar:
    """Samples of a box that some ways have no say in, as `Fill` is for what closes a gap."""

    box: Box
    masks: Sequence[tuple[Collection[str], NDArray[np.bool_]]]
    # Where every other way has none.
    others: NDArray[np.bool_] | None = None

    def barred(self, way: str) -> NDArray[np.bool_] | None:
        return next((mask for ways, mask in self.masks if way in ways), self.others)


class _Blend:
    """What the ways in a box ask of its samples.

    Every straight piece of a way, and every patch, puts forward a height for the samples in its
    reach: that of a surface that slopes along the way and is level across it. A sample takes their
    mean, weighted by how much of the way is near it and how near. No sample depends on which piece
    is the nearest, which would leave a step on the inside of a bend.
    """

    def __init__(self, box: Box, closed: Sequence[Fill | Bar] = ()) -> None:
        self.box = box
        self._fills = [(each, shared) for each in closed if (shared := box.overlap(each.box))]
        shape = (box.rows, box.columns)
        self.total, self.weight = np.zeros(shape), np.zeros(shape)
        # How far the ground follows the ways, from 0 to 1.
        self.share = np.zeros(shape)
        # Which way counts for most at each sample, and how much it does.
        self.ways: list[str] = []
        self.main = np.zeros(shape, dtype=np.int32)
        self._largest = np.zeros(shape)

    def _reached(
        self, x: tuple[float, float], y: tuple[float, float], reach: float
    ) -> tuple[tuple[slice, slice], Metres, Metres] | None:
        """The samples near a piece, and where they are from its start."""
        here = self.box.overlap(Box.around((min(x), min(y), max(x), max(y)), reach))
        if here is None:
            return None
        eastings, northings = here.positions()
        return here.within(self.box), eastings[None, :] - x[0], northings[:, None] - y[0]

    def _add(
        self, part: tuple[slice, slice], way: str, height: Metres, weight: Metres, share: Metres
    ) -> None:
        weight, share = self._allowed(part, way, weight, share)
        if not self.ways or self.ways[-1] != way:
            self.ways.append(way)
        self.total[part] += weight * height
        self.weight[part] += weight
        self.share[part] = np.maximum(self.share[part], share)
        larger = weight > self._largest[part]
        self._largest[part] = np.where(larger, weight, self._largest[part])
        self.main[part] = np.where(larger, len(self.ways) - 1, self.main[part])

    def _allowed(
        self, part: tuple[slice, slice], way: str, weight: Metres, share: Metres
    ) -> tuple[Metres, Metres]:
        """A way on a deck does not shape the gap under it, nor one below the ground that is raised
        to carry the one above."""
        for fill, shared in self._fills:
            if (barred := fill.barred(way)) is not None:
                kept = np.ones((self.box.rows, self.box.columns), dtype=np.bool_)
                kept[shared.within(self.box)] = ~barred[shared.within(fill.box)]
                weight, share = weight * kept[part], share * kept[part]
        return weight, share

    def line(self, line: Centreline, options: Profiles) -> None:
        half, shoulder = line.width / 2, options.shoulder
        reach = half + shoulder
        for start, end in pairwise(line.stations):
            if start.height is None or end.height is None:
                continue
            x, y = (start.easting, end.easting), (start.northing, end.northing)
            dx, dy = x[1] - x[0], y[1] - y[0]
            length = float(np.sqrt(dx * dx + dy * dy))
            if not length or _is_steep(start, end, options):
                continue
            if (found := self._reached(x, y, reach)) is None:
                continue
            part, east, north = found
            dx, dy = dx / length, dy / length
            along, aside = east * dx + north * dy, north * dx - east * dy
            beyond = along - np.clip(along, 0, length)
            away = np.sqrt(aside * aside + beyond * beyond)
            # The integral along the piece of (1 - (distance / reach)^2)^2, where that is not 0.
            square = np.maximum(1 - (aside / reach) ** 2, 0)
            limit = np.sqrt(square)
            first = np.clip(-along / reach, -limit, limit)
            last = np.clip((length - along) / reach, -limit, limit)
            weight = np.maximum(_integral(last, square) - _integral(first, square), 0) * reach
            height = start.height + (end.height - start.height) / length * along
            self._add(part, line.way, height, weight, _ease((away - half) / shoulder))

    def patch(self, patch: Patch, shoulder: float) -> None:
        reach = patch.half + shoulder
        x, y = (patch.easting, patch.easting), (patch.northing, patch.northing)
        if (found := self._reached(x, y, reach)) is None:
            return
        part, east, north = found
        square = east * east + north * north
        # It counts for as much as its own reach of a way would.
        weight = np.maximum(1 - square / reach**2, 0) ** 2 * reach
        height = patch.height + patch.slope[0] * east + patch.slope[1] * north
        share = _ease((np.sqrt(square) - patch.half) / shoulder)
        self._add(part, patch.way, height, weight, share)


def _integral(along: Metres, square: Metres) -> Metres:
    """Of (square - t^2)^2, up to `along`."""
    third = along * along * along
    whole: Metres = square * square * along - 2 / 3 * square * third + third * along * along / 5
    return whole


def along_ways(
    surface: Metres,
    box: Box,
    lines: Collection[Centreline],
    sites: Sequence[shapely.Polygon],
    options: Profiles,
    found: Smoothed,
    closed: Sequence[Fill | Bar] = (),
    read: Callable[[Box], Metres] | None = None,
) -> Metres:
    """Flatten the ground across every way in a box, and at the junctions of the ways.

    `lines` must always be in the same order, because adding in another order can change the last
    digit, and must have every edge that ends at a node in reach of the box. `closed` are the gaps
    that the surface already has closed. `read` gives the surface of any other box, which is what
    it takes to tell a lump on a road from the side of a cutting.
    """
    blend = _Blend(box, closed)
    for patch in patches(lines, options):
        blend.patch(patch, options.shoulder)
    for line in lines:
        reach = line.width / 2 + options.shoulder
        if line.shapes_terrain and box.overlap(Box.around(line.geometry.bounds, reach)):
            blend.line(line, options)
    touched = (blend.weight > 0) & (blend.share > 0) & np.isfinite(surface)
    share = np.where(touched, blend.share, 0)
    height = np.divide(blend.total, blend.weight, out=np.zeros_like(surface), where=touched)
    wanted = np.where(touched, height - surface, 0)
    for site, rows, columns, points in _near_sites(touched, box, sites, options.site_fade):
        share[rows, columns] *= 1 - _ease(shapely.distance(site, points) / options.site_fade)
    allowed = np.clip(wanted, -options.most, options.most)
    if read is not None:
        high = np.nonzero((wanted < -options.most) & (blend.share == 1))
        lumps = on_roads(box, high, height[high], lines, read, options)
        rows, columns = (each[lumps] for each in high)
        allowed[rows, columns] = wanted[rows, columns]
        found.lumps += int(lumps.sum())
        # So they are not noted as more than was allowed.
        wanted[rows, columns] = 0
    change: Metres = share * allowed
    _note(found, blend, box, wanted, share, options.most)
    found.changed += int((change != 0).sum())
    return surface + change


def on_roads(
    box: Box,
    samples: tuple[NDArray[np.int_], ...],
    height: Metres,
    lines: Iterable[Centreline],
    read: Callable[[Box], Metres],
    options: Profiles,
) -> NDArray[np.bool_]:
    """Which samples are of something on a road, where the surface is well above its profile.

    `height` is that of the profile at each. Before and after it, as far from the middle of the
    road, the surface is where the profile has it. Beside a road that is mapped in the wrong place,
    or in a cutting that is narrower than it, the ground is high all along.
    """
    rows, columns = samples
    found = np.zeros(len(rows), dtype=np.bool_)
    if not len(rows):
        return found
    eastings, northings = box.positions()
    x, y = eastings[columns], northings[rows]
    nearest = np.full(len(rows), np.inf)
    # East, north and up for each metre along the road.
    way = np.zeros((3, len(rows)))
    bounds = (x.min(), y.min(), x.max(), y.max())
    for line in lines:
        half = line.width / 2
        if not (line.shapes_terrain and line.class_.startswith("way.road.")):
            continue
        if not shapely.box(*bounds).buffer(half).intersects(line.geometry):
            continue
        for start, end in pairwise(line.stations):
            dx, dy = end.easting - start.easting, end.northing - start.northing
            length = float(np.sqrt(dx * dx + dy * dy))
            if not length or start.height is None or end.height is None:
                continue
            dx, dy = dx / length, dy / length
            east, north = x - start.easting, y - start.northing
            beyond = east * dx + north * dy - np.clip(east * dx + north * dy, 0, length)
            aside = north * dx - east * dy
            away = np.sqrt(aside * aside + beyond * beyond)
            closer = (away <= half) & (away < nearest)
            nearest[closer] = away[closer]
            way[:, closer] = np.array([[dx], [dy], [(end.height - start.height) / length]])
    near = np.flatnonzero(np.isfinite(nearest))
    if not near.size:
        return found
    around = Box.around(
        (x[near].min(), y[near].min(), x[near].max(), y[near].max()), max(options.clear) + 2
    )
    surface = read(around)
    is_clear = np.ones(len(near), dtype=np.bool_)
    for side in (-1, 1):
        off = np.array([
            _between(surface, around, x[near] + side * away * way[0, near],
                     y[near] + side * away * way[1, near])
            - (height[near] + side * away * way[2, near])
            for away in options.clear
        ])  # fmt: skip
        # Nothing is clear where there is no terrain: a comparison with it is never true.
        is_clear &= np.abs(np.median(off, axis=0)) <= options.most
    found[near] = is_clear
    return found


def _between(surface: Metres, box: Box, x: Metres, y: Metres) -> Metres:
    """The surface at some places, from the four samples around each."""
    eastings, northings = box.positions()
    column, row = np.floor(x - eastings[0]), np.floor(y - northings[0])
    across, up = x - eastings[0] - column, y - northings[0] - row
    i, j = row.astype(int), column.astype(int)
    south = surface[i, j] * (1 - across) + surface[i, j + 1] * across
    north = surface[i + 1, j] * (1 - across) + surface[i + 1, j + 1] * across
    found: Metres = south * (1 - up) + north * up
    return found


def _near_sites(
    touched: NDArray[np.bool_], box: Box, sites: Sequence[shapely.Polygon], margin: float
) -> Iterator[tuple[shapely.Polygon, NDArray[np.int_], NDArray[np.int_], NDArray[np.object_]]]:
    """The samples that a way changes in and around each site."""
    eastings, northings = box.positions()
    for site in sites:
        here = box.overlap(Box.around(site.bounds, margin))
        if here is None:
            continue
        rows, columns = np.nonzero(touched[here.within(box)])
        rows, columns = rows + here.south - box.south, columns + here.west - box.west
        if rows.size:
            shapely.prepare(site)
            yield site, rows, columns, shapely.points(eastings[columns], northings[rows])


def _note(
    found: Smoothed, blend: _Blend, box: Box, wanted: Metres, share: Metres, most: float
) -> None:
    """Record where more change was wanted than is allowed."""
    rows, columns = np.nonzero((np.abs(wanted) > most) & (share > 0))
    if not rows.size:
        return
    eastings, northings = box.positions()
    asked, across = np.abs(wanted[rows, columns]), blend.share[rows, columns] == 1
    main = blend.main[rows, columns]
    for index in np.unique(main):
        mine = main == index
        entry = found.capped[blend.ways[index]]
        entry.width += int((mine & across).sum())
        entry.shoulder += int((mine & ~across).sum())
        within = np.flatnonzero(mine & across)
        if within.size:
            worst = within[np.argmax(asked[within])]
            if asked[worst] > entry.most:
                entry.most = round(float(asked[worst]), 2)
                entry.at = (float(eastings[columns[worst]]), float(northings[rows[worst]]))


@dataclass(frozen=True)
class Shaping:
    """What makes the ground of some place out of the shaped terrain. A sample depends only on its
    own position, so any box gives the same heights for it."""

    shaped: Mosaic
    closed: Sequence[Fill]
    lines: Collection[Centreline]
    sites: Sequence[shapely.Polygon]
    options: Profiles

    def joined(self, box: Box, found: Smoothed) -> Metres:
        """The surface that the ways run on, with every gap closed. Decks are a part of it."""
        joined = Joined(self.shaped, self.closed)
        return along_ways(
            joined.read(box),
            box,
            self.lines,
            self.sites,
            self.options,
            found,
            self.closed,
            joined.read,
        )

    def surveyed(self, box: Box) -> Metres:
        """The terrain with its gaps open, apart from those that are filled."""
        return Joined(self.shaped, self._filled).read(box)

    def beneath(self, box: Box, gap: NDArray[np.bool_], under: Collection[str]) -> Metres:
        """The ground under a deck, which only the ways that pass there shape."""
        bar = Bar(box, [(under, np.zeros_like(gap))], gap)
        closed: list[Fill | Bar] = [*self._filled, bar]
        surface = self.surveyed(box)
        return along_ways(surface, box, self.lines, self.sites, self.options, Smoothed(), closed)

    def finished(self, box: Box, slabs: Iterable[Slab], found: Smoothed) -> Metres:
        """The ground: the surface that the ways run on, and where a deck has that, what the survey
        shows beneath."""
        ground = self.joined(box, found)
        for slab in slabs:
            whole = box_of(slab)
            if shared := box.overlap(whole):
                gap = np.array(slab.gap).reshape(whole.rows, whole.columns)[shared.within(whole)]
                here = shared.within(box)
                ground[here] = np.where(gap, self.beneath(shared, gap, slab.under), ground[here])
        return ground

    @property
    def _filled(self) -> list[Fill]:
        return [each for each in self.closed if not each.is_deck]


def box_of(slab: Slab) -> Box:
    return Box(slab.west, slab.south, slab.columns, len(slab.heights) // slab.columns)


def site_polygons(
    sites: Iterable[Version], scheduled: Iterable[Observation] = ()
) -> list[shapely.Polygon]:
    """Every polygon of some sites, and those of scheduled monuments that no site has, each once."""
    chosen = {site.feature: site.geometry for site in sites}
    monuments = {each.obs_id: each.geometry for each in scheduled}
    shapes = [*(chosen[name] for name in sorted(chosen)),
              *(monuments[name] for name in sorted(monuments))]  # fmt: skip
    return list(dict.fromkeys(polygon for shape in shapes for polygon in polygons(shape)))


def ground_task(
    reconstruction: str,
    tile: Tile,
    owners: Collection[Tile],
    options: Profiles = PROFILES,
    monuments: str | None = None,
    water: str | None = None,
) -> Task:
    """Finish the terrain of a tile. `owners` are the tiles whose ways come near it. `monuments` is
    the table of the scheduled monuments that touch it, and `water` has the samples of its water, if
    the reconstruction admits them. The channels of that are cut last."""
    edited = Reconstruction(reconstruction, edited=True)
    ground, covered = ground_key(edited, tile), coverage_key(edited, tile)
    names = {each: f"ways_{each.ea_name.lower()}" for each in sorted(owners)}
    scheduled = {"monuments": monuments} if monuments else {}

    def run(context: TaskContext) -> dict[str, Json]:
        lines = [
            line
            for line in tables.read_all(
                (context.input(each) for each in names.values()), Centreline
            )
            if tables.touches(line.geometry, tile)
        ]
        lines.sort(key=lambda each: (each.way, each.part))
        sites = site_polygons(
            tables.read(context.input("sites"), Version),
            tables.read_all(map(context.input, scheduled), Observation),
        )
        closed = fills(tables.read(context.input("decks"), Deck))
        slabs = tables.read(context.input("slabs"), Slab)
        found = Smoothed()
        path = context.output(ground)
        with Mosaic({tile: context.input("shaped")}) as shaped:
            shaping = Shaping(shaped, closed, lines, sites, options)
            cells = waters.read_cells(context.input("water"))[0] if water else None

            def finish(box: Box) -> Metres:
                ground = shaping.finished(box, slabs, found)
                return ground if cells is None else waters.carve(ground, box, tile, cells)

            write_raster(path, tile, "float32", np.nan, finish)
        coverage = heights.coverage(rasters.valid_samples(path), tile)
        context.output(covered).write_bytes(heights.canonical_json(coverage))
        return {
            "runtime_tiles": len(coverage),
            "smoothed_samples": found.changed,
            "lump_samples": found.lumps,
            "capped": {way: vars(each) for way, each in sorted(found.capped.items())},
        }

    return Task(
        name="reconstruct-ground",
        version="4",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={**options.params(), **({"water": FLOW.params()} if water else {})},
        inputs={
            "shaped": shaped_key(reconstruction, tile),
            "decks": decks_key(reconstruction, tile),
            "slabs": slabs_key(reconstruction, tile),
            "sites": feature_key(reconstruction, "site", tile, "touches"),
            **scheduled,
            **({"water": water} if water else {}),
            **{name: centreline_key(reconstruction, each) for each, name in names.items()},
        },
        outputs=[ground, covered],
        run=run,
        modules=[decking, heights, rasters, tables, tile_grid, *([waters] if water else [])],
    )
