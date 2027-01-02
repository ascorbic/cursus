"""Plots: the land that goes with each building, what bounds it and what is inside it.

What is mapped or measured comes first: drives and yards on the map, hard ground found in lidar,
and the hedges, fences and walls that there are already. Nothing else says where one garden ends
and the next begins, so the rest is made up, and is marked as inferred.

A home's plot is the land nearer to it than to its neighbours, from the edge of the road in front to
a believable depth behind. Which side of a line between two homes is whose is worked out from the
corners of both, in this module's own arithmetic, so that both get the same line on any machine, and
whichever tile asks. What is chosen by chance goes by a hash of the home's ID.

`gardens` puts the boundaries on the ground. Nothing here is in the identity ledger: to say what is
really there, override the building that it goes with.
"""

import hashlib
import itertools
import math
from collections import Counter
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass, field, replace
from typing import Any

import numpy as np
import shapely

from cursus_pipeline import hardstanding, rasters, tables, way_widths
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.identity import mint
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Hem, Observation, Version, Yard, middle, owner_of, polygons
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_widths import width_of

type Point = tuple[float, float]
type Shares = Mapping[str, float]

HOMES = frozenset({"house", "terrace", "bungalow", "flats"})
CHURCHES = frozenset({"church", "chapel"})
# What has a yard for its visitors between it and the road.
TRADES = frozenset({"shop", "fuel_shop", "canopy", "pub", "hall", "office", "school"})
FARMS = frozenset({"barn", "farm_shed"})
# Roads that are streets of homes, and were laid out with them.
ESTATE = frozenset({"highway=residential", "highway=living_street"})
# Land that is not a garden, whatever is beside it.
OTHER_LAND = frozenset(
    {"landuse=farmland", "landuse=farmyard", "landuse=meadow", "landuse=allotments",
     "landuse=recreation_ground", "leisure=pitch", "leisure=playground", "amenity=parking",
     "landuse=industrial", "landuse=cemetery", "amenity=grave_yard"}
)  # fmt: skip


@dataclass(frozen=True)
class Plotting:
    """How plots are laid out. In metres, all provisional."""

    # How far from a road a home can be and still front it.
    fronts: float = 42.0
    # What counts as a home where nothing says: its area in square metres, and how wide it is.
    home: tuple[float, float] = (44.0, 420.0)
    narrowest: float = 4.6
    # How near another home has to be for either to be in a village.
    village: float = 70.0
    # How much of the side of a home and of what is behind it is garden, by what sort of plot it is.
    sides: Mapping[str, float] = field(
        default_factory=lambda: {"old": 9.0, "estate": 5.0, "quarters": 5.0}
    )
    depths: Mapping[str, float] = field(
        default_factory=lambda: {"old": 26.0, "estate": 15.0, "quarters": 13.0}
    )
    # Between the tarmac and the front of a plot: a pavement, where there can be one, and a little
    # more, which is wider on a main road.
    pavement: float = 1.7
    spare: float = 0.35
    verge: float = 0.35
    # A home that is nearer to the front of its plot than this is at the edge of the street itself.
    on_street: float = 0.9
    # How far from the edge of a road the front of a plot can be, with a footway between them.
    footway: float = 5.0
    drive: float = 2.8
    path: float = 1.1
    bed: float = 0.9
    # A gap for a drive in lidar is no wider than this.
    widest_gap: float = 6.0
    # Hard ground that stops this far short of the front still comes in from the road.
    short_of: float = 2.6
    churchyard: float = 24.0
    forecourt: float = 11.0
    farmyard: float = 9.0
    # What is this near to a barrier that is there already is that barrier.
    there: float = 1.6


PLOTTING = Plotting()

# A survey of 316 buildings in four villages has what stands along the front of 175 of them: a wall
# before 2 in 5, a hedge before 1 in 3, and a fence before 1 in 5. Nothing that is known of a home
# says which it is much better than chance: not its street, its neighbours, its age or its walls.
# So where lidar does not show a hedge, each has the plainest boundary for its sort of street.
HEDGES: Mapping[str, str] = {"old": "mixed", "estate": "privet", "quarters": "privet"}
# What garden walls are of, by what the home is of. Of those before brick houses 2 in 3 are brick.
WALLS: Mapping[str, str] = {"render": "render"}
OTHER_WALLS = "brick"
DRIVES: Mapping[str, Shares] = {
    "old": {"gravel": 0.55, "tarmac": 0.25, "concrete": 0.08, "paving": 0.12},
    "estate": {"tarmac": 0.38, "paving": 0.32, "concrete": 0.24, "gravel": 0.06},
    "quarters": {"tarmac": 0.7, "concrete": 0.3},
}
# Lowest and highest, in metres.
HEIGHTS: Mapping[str, tuple[float, float]] = {
    "wall old": (0.85, 1.05),
    "wall estate": (0.55, 0.7),
    "wall quarters": (0.55, 0.7),
    "hedge": (1.2, 1.6),
    "hedge side": (1.5, 1.9),
    "boards": (1.5, 1.7),
    "boards side": (1.7, 1.8),
    "pickets": (0.9, 1.0),
    "rails": (1.05, 1.2),
    "bars": (1.0, 1.2),
    "wire": (1.0, 1.15),
    "mesh": (1.2, 1.5),
}
WIDTHS = {"barrier.wall": 0.25, "barrier.hedge": 0.8, "barrier.fence": 0.08, "barrier.gate": 0.06}
OVER_HEIGHTS = {"hedge": 1.5, "boards": 1.7, "pickets": 1.3, "bars": 1.3}


# A strip in front of a home that is narrower than this has no room for a hedge.
HEDGE_ROOM = 1.5
# The share of a boundary that has to have something growing along it to be a hedge, how high that
# is in metres, and how far to each side it can be.
GROWN = 0.5
HEDGE_HIGH = (0.8, 3.2)
ASIDE = (-1.5, 3.0)
# The share of the ground between a home and the road that is hard where cars stand on it.
STANDING = 0.6


def chance(name: str, salt: str) -> float:
    """A number from 0 to 1 that is a thing's own."""
    return int(hashlib.sha256(f"{name}/{salt}".encode()).hexdigest()[:8], 16) / 2**32


def pick(shares: Shares, number: float) -> str:
    left = number * sum(shares.values())
    for name, share in shares.items():
        left -= share
        if left < 0:
            return name
    return next(reversed(list(shares)))


def between(limits: tuple[float, float], number: float) -> float:
    return round(limits[0] + (limits[1] - limits[0]) * number, 2)


def _corners(geometry: shapely.Geometry) -> list[Point]:
    return [(x, y) for x, y in shapely.get_coordinates(geometry).tolist()]


def _span(points: Sequence[Point], way: Point) -> tuple[float, float]:
    """How far some points reach along a direction."""
    along = [x * way[0] + y * way[1] for x, y in points]
    return min(along), max(along)


def _unit(x: float, y: float) -> Point:
    length = math.hypot(x, y) or 1.0
    return x / length, y / length


@dataclass(frozen=True)
class Frame:
    """Positions as metres along a road, to the right as seen from it, and out from its middle."""

    at: Point
    along: Point
    out: Point

    def of(self, point: Point) -> Point:
        x, y = point[0] - self.at[0], point[1] - self.at[1]
        return x * self.along[0] + y * self.along[1], x * self.out[0] + y * self.out[1]

    def place(self, u: float, v: float) -> Point:
        return (
            self.at[0] + u * self.along[0] + v * self.out[0],
            self.at[1] + u * self.along[1] + v * self.out[1],
        )

    def box(self, left: float, near: float, right: float, far: float) -> shapely.Polygon:
        return shapely.Polygon(
            [self.place(*each) for each in ((left, near), (right, near), (right, far), (left, far))]
        )


@dataclass(frozen=True)
class Home:
    """A building with a road in front of it, if it has one."""

    version: Version
    use: str
    # `old`, `estate` or `quarters`.
    sort: str
    shape: shapely.Polygon
    corners: tuple[Point, ...]
    frame: Frame
    # How far it reaches in its frame.
    left: float
    right: float
    near: float
    far: float
    # The road that it fronts, or None.
    street: Version | None

    @property
    def id(self) -> str:
        return self.version.feature


def use_of(version: Version) -> str | None:
    found = version.attrs.get("use") or version.attrs.get("use_mapped")
    return None if found is None else str(found)


def _value(version: Version) -> str:
    return str(version.attrs.get("value") or "")


def _largest(geometry: shapely.Geometry) -> shapely.Polygon | None:
    found = tables.by_size(polygons(geometry))
    return found[0] if found else None


def _rectangle(shape: shapely.Polygon) -> tuple[Point, tuple[float, float], tuple[float, float]]:
    """The narrowest rectangle around a building that lies along one of its walls: the way that it
    lies, and how far it reaches that way and to the left of it. Of two as narrow, to the
    centimetre, it is the one along the first wall."""
    points = _corners(shape)
    best: tuple[float, Point, tuple[float, float], tuple[float, float]] | None = None
    for a, b in itertools.pairwise(points):
        if math.dist(a, b) < 0.1:
            continue
        way = _unit(b[0] - a[0], b[1] - a[1])
        along, across = _span(points, way), _span(points, (-way[1], way[0]))
        narrow = round(min(along[1] - along[0], across[1] - across[0]), 2)
        if best is None or narrow < best[0]:
            best = narrow, way, along, across
    if best is None:
        return (1.0, 0.0), _span(points, (1.0, 0.0)), _span(points, (0.0, 1.0))
    return best[1:]


def _narrowness(shape: shapely.Polygon) -> float:
    """How wide a building is, the least way across."""
    _, along, across = _rectangle(shape)
    return min(along[1] - along[0], across[1] - across[0])


def _on_ground(way: Version) -> bool:
    return not any(way.attrs.get(name) for name in ("bridge", "tunnel", "layer"))


def street_edge(way: Version, options: Plotting) -> float:
    """How far from the middle of a road the plots beside it start. There is room for a pavement
    wherever clients draw one: see `pavementsOf` in the client."""
    half = width_of(way) / 2
    value, sidewalk = _value(way), way.attrs.get("sidewalk")
    slow = int(way.attrs.get("speed_limit") or 60) <= 30
    paved = value in ESTATE or sidewalk in ("both", "left", "right")
    paved = paved or (slow and value in ("highway=primary", "highway=trunk"))
    if sidewalk == "no":
        paved = False
    more = options.verge if way.class_ == "way.road.major" else 0.0
    return half + options.spare + more + (options.pavement if paved else 0.0)


def _front_of(
    shape: shapely.Polygon,
    roads: Sequence[Version],
    tree: Any,  # noqa: ANN401 (no types)
    options: Plotting,
) -> tuple[Version, Frame] | None:
    """The road that a building fronts, and its frame there."""
    here = shapely.Point(middle(shape))
    best: tuple[float, str, Version] | None = None
    for index in sorted(tree.query(shape, "dwithin", options.fronts).tolist()):
        road = roads[index]
        away = float(road.geometry.distance(here))
        # A way to somewhere's back door is only its front if there is no street.
        if road.class_ == "way.road.service":
            away += 25
        found = (round(away, 2), road.feature, road)
        if best is None or found[:2] < best[:2]:
            best = found
    if best is None:
        return None
    line = best[2].geometry
    along = line.project(here)
    at = line.interpolate(along)
    start = line.interpolate(max(along - 6, 0))
    end = line.interpolate(min(along + 6, line.length))
    way = _unit(end.x - start.x, end.y - start.y)
    out = (-way[1], way[0])
    if (here.x - at.x) * out[0] + (here.y - at.y) * out[1] < 0:
        out = (-out[0], -out[1])
    # To the right as seen from the road.
    return best[2], Frame((at.x, at.y), (out[1], -out[0]), out)


def _no_street(shape: shapely.Polygon) -> Frame:
    """A frame along the longest side of a building with no road near it."""
    points = _corners(shape)
    sides = [(round(math.dist(a, b), 2), a, b) for a, b in itertools.pairwise(points)]
    _, a, b = max(sides, key=lambda each: each[0])
    along = _unit(b[0] - a[0], b[1] - a[1])
    return Frame(middle(shape), along, (-along[1], along[0]))


def homes_of(
    buildings: Sequence[Version],
    ways: Sequence[Version],
    land: Sequence[Observation],
    options: Plotting = PLOTTING,
) -> tuple[list[Home], list[Home]]:
    """The homes among some buildings, and the other buildings that have land of their own."""
    roads = [each for each in ways if each.class_.startswith("way.road.") and _on_ground(each)]
    tree = shapely.STRtree([each.geometry for each in roads])
    grounds: dict[str, Any] = {}
    for name in ("landuse=residential", "landuse=farmyard", "landuse=industrial",
                 "landuse=military", "landuse=retail"):  # fmt: skip
        shapes = [each.geometry for each in land if _land(each) == name and each.geometry.area > 0]
        grounds[name] = shapely.union_all(shapes) if shapes else shapely.Polygon()
        shapely.prepare(grounds[name])
    made: list[tuple[Version, str | None, shapely.Polygon, bool]] = []
    for each in sorted(buildings, key=lambda each: each.feature):
        if (shape := _largest(each.geometry)) is None:
            continue
        use, here = use_of(each), shapely.Point(middle(shape))
        inside = {name: bool(ground.contains(here)) for name, ground in grounds.items()}
        plain = use is None and options.home[0] <= shape.area <= options.home[1]
        plain = plain and _narrowness(shape) >= options.narrowest
        other = inside["landuse=farmyard"] or inside["landuse=industrial"]
        if plain and not other and not inside["landuse=retail"]:
            if inside["landuse=military"] and not inside["landuse=residential"]:
                continue
            use = "house" if inside["landuse=residential"] else "perhaps"
        made.append((each, use, shape, inside["landuse=military"]))
    # Away from a village nothing says that a plain building is a home.
    known = [shape for _, use, shape, _ in made if use in HOMES or use == "perhaps"]
    beside = shapely.STRtree(known)
    homes: list[Home] = []
    others: list[Home] = []
    for version, use, shape, military in made:
        found = _front_of(shape, roads, tree, options)
        if use == "perhaps":
            near = len(beside.query(shape, "dwithin", options.village)) - 1
            if near < 2 or found is None:
                continue
            use = "house"
        if use is None or use in ("garage", "outbuilding", "shelter", "utility", "tank"):
            continue
        street, frame = found if found else (None, _no_street(shape))
        corners = [frame.of(each) for each in _corners(shape)]
        if military and use in HOMES:
            sort = "quarters"
        else:
            modern = street is not None and _value(street) in ESTATE
            sort = "estate" if modern and not version.attrs.get("listed_grade") else "old"
        home = Home(
            version=version,
            use=use,
            sort=sort,
            shape=shape,
            corners=tuple(_corners(shape)),
            frame=frame,
            left=min(u for u, _ in corners),
            right=max(u for u, _ in corners),
            near=min(v for _, v in corners),
            far=max(v for _, v in corners),
            street=street,
        )
        (homes if use in HOMES else others).append(home)
    return homes, others


def _land(row: Observation) -> str:
    return str(row.attrs.get("value") or "") if row.role == "landuse" else ""


def dividing_line(one: Home, other: Home) -> tuple[Point, float]:
    """The line between two buildings, as a direction from `one` to `other` and how far along it the
    line is. It is the same line whichever is asked first."""
    if other.id < one.id:
        way, at = dividing_line(other, one)
        return (-way[0], -way[1]), -at
    a, b = one.frame, other.frame
    facing = a.out[0] * b.out[0] + a.out[1] * b.out[1]
    ways: list[tuple[Point, float]]
    if facing > 0.8:
        # Side by side on one street: the line runs straight back from it, unless one is behind.
        along = _unit(a.along[0] + b.along[0], a.along[1] + b.along[1])
        out = _unit(a.out[0] + b.out[0], a.out[1] + b.out[1])
        ways = [(along, 3.0), (out, 0.0)]
    else:
        ways = [(each, 0.0) for each in (a.out, a.along, b.out, b.along)]
    best: tuple[float, Point, float] | None = None
    for way, favour in ways:
        low, high = _span(one.corners, way), _span(other.corners, way)
        for sign, gap, at in (
            (1, high[0] - low[1], (high[0] + low[1]) / 2),
            (-1, low[0] - high[1], (low[0] + high[1]) / 2),
        ):
            # To the centimetre, so that of two as good the first is the same one everywhere.
            worth = round(gap, 2) + (favour if gap > -0.6 else 0)
            if best is None or worth > best[0]:
                best = worth, (sign * way[0], sign * way[1]), sign * at
    assert best is not None
    return best[1], best[2]


def clipped(points: Sequence[Point], way: Point, at: float) -> list[Point]:
    """What of a convex outline is no further along a direction than a line across it."""
    found: list[Point] = []
    for k, here in enumerate(points):
        before = points[k - 1]
        a = before[0] * way[0] + before[1] * way[1] - at
        b = here[0] * way[0] + here[1] * way[1] - at
        if (a > 0) != (b > 0):
            t = a / (a - b)
            found.append(
                (before[0] + t * (here[0] - before[0]), before[1] + t * (here[1] - before[1]))
            )
        if b <= 0:
            found.append(here)
    return found


@dataclass
class Plot:
    """A home's land, and how its front is made."""

    home: Home
    shape: shapely.Polygon
    front: shapely.Geometry
    # Ways in, each with the ground that it is over, as far as the road.
    ways_in: list[shapely.Polygon] = field(default_factory=list)


def _holding(geometry: shapely.Geometry, shape: shapely.Polygon) -> shapely.Polygon | None:
    """The part of some land that a building stands on."""
    parts = [
        (round(float(each.intersection(shape).area), 2), index, each)
        for index, each in enumerate(polygons(geometry))
    ]
    best = max(parts, key=lambda each: (each[0], -each[1]), default=None)
    return best[2] if best and best[0] > 0 else None


class Ground:
    """What is around the plots of a tile, indexed."""

    def __init__(
        self,
        buildings: Sequence[Version],
        ways: Sequence[Version],
        barriers: Sequence[Version],
        land: Sequence[Observation],
        hard: Sequence[Observation],
        options: Plotting,
        canopy: Mosaic | None = None,
    ) -> None:
        self.options = options
        self._canopy = canopy
        self.homes, self.others = homes_of(buildings, ways, land, options)
        self.taken = [*self.homes, *self.others]
        self._near = shapely.STRtree([each.shape for each in self.taken])
        self.buildings = [
            shape for each in buildings if (shape := _largest(each.geometry)) is not None
        ]
        self.built = shapely.STRtree(self.buildings)
        self.sheds = [
            shape
            for each in buildings
            if (shape := _largest(each.geometry)) is not None
            and (use_of(each) == "garage" or (use_of(each) is None and 12 <= shape.area < 44))
        ]
        self.shedded = shapely.STRtree(self.sheds)
        self.ways = [each for each in ways if _on_ground(each)]
        self.edges = [
            each.geometry.buffer(
                street_edge(each, options)
                if each.class_.startswith("way.road.") and each.class_ != "way.road.service"
                else width_of(each) / 2 + options.spare
            )
            for each in self.ways
        ]
        self.edged = shapely.STRtree(self.edges)
        lines = shapely.STRtree([each.geometry for each in self.ways])
        # Where a service road stops without meeting another way.
        self.ends = {
            index: [
                end
                for end in map(shapely.Point, (each.geometry.coords[0], each.geometry.coords[-1]))
                if len(lines.query(end, "dwithin", 0.5)) < 2
            ]
            for index, each in enumerate(self.ways)
            if each.class_ == "way.road.service" and each.geometry.length < 90
        }
        self.streets = [
            index
            for index, each in enumerate(self.ways)
            if each.class_ in ("way.road.major", "way.road.minor") or _value(each) in ESTATE
        ]
        self.surfaces = [each.geometry.buffer(width_of(each) / 2) for each in self.ways]
        self.barriers = [each.geometry for each in barriers if each.class_ != "barrier.gate"]
        self.barred = shapely.STRtree(self.barriers)
        self.land = [
            (each.geometry, _land(each) or each.class_) for each in land if each.geometry.area > 0
        ]
        self.landed = shapely.STRtree([each for each, _ in self.land])
        self.hard = [(each.geometry, float(each.attrs.get("reflects") or 0.6)) for each in hard]
        self.hardened = shapely.STRtree([each for each, _ in self.hard])

    def around(self, shape: shapely.Geometry, reach: float) -> list[Home]:
        found = self._near.query(shape, "dwithin", reach).tolist()
        return [self.taken[each] for each in sorted(found)]

    def corridor(self, shape: shapely.Geometry) -> shapely.Geometry:
        """The roads, tracks and paths near a place, with their pavements. Corners are cut, as they
        are for what turns there. A drive that ends there goes with the home and is no road."""
        near = [
            each
            for each in sorted(self.edged.query(shape, "intersects").tolist())
            if not any(shape.dwithin(end, 2) for end in self.ends.get(each, ()))
        ]
        if not near:
            return shapely.Polygon()
        whole = shapely.union_all([self.edges[each] for each in near])
        return whole.buffer(2.5).buffer(-2.5) if len(near) > 1 else whole

    def grown(self, line: shapely.Geometry, out: Point, aside: tuple[float, float]) -> float:
        """The largest share of a line, or of one a little way to either side of it, along which
        lidar shows something as high as a hedge."""
        parts = [each for each in shapely.get_parts(line) if each.length > 0]
        if self._canopy is None or not parts:
            return 0.0
        places = [
            _corners(part.interpolate(np.arange(0.25, max(part.length, 0.3), 0.5)))
            for part in map(shapely.LineString, parts)
        ]
        points = np.array([each for part in places for each in part])
        box = Box.around(shapely.MultiPoint(points).bounds, 6)
        samples = np.nan_to_num(self._canopy.read(box), nan=0.0)
        corner = np.array([AREA_EAST[0] + box.west, AREA_NORTH[0] + box.south])
        best = 0.0
        for by in np.arange(aside[0], aside[1] + 0.1, 0.5):
            column, row = np.floor(points + np.array(out) * by - corner).astype(int).T
            high = samples[row, column]
            there = (high > HEDGE_HIGH[0]) & (high < HEDGE_HIGH[1])
            best = max(best, float(there.mean()))
        return best

    def street(self, street: Version, shape: shapely.Geometry) -> shapely.Geometry:
        """A road near a place, with all that goes on from it under the same name."""
        name = street.attrs.get("name")
        return shapely.union_all(
            [
                self.edges[each]
                for each in sorted(self.edged.query(shape, "intersects").tolist())
                if self.ways[each].feature == street.feature
                or (name is not None and self.ways[each].attrs.get("name") == name)
            ]
        )

    def near(self, tree: Any, shapes: Sequence[Any], shape: shapely.Geometry) -> list[Any]:  # noqa: ANN401
        return [shapes[each] for each in sorted(tree.query(shape, "intersects").tolist())]


def _across(home: Home, other: Home) -> bool:
    """Whether the road that a home fronts goes between it and another."""
    if home.street is None:
        return False
    between = shapely.LineString([middle(home.shape), middle(other.shape)])
    return bool(between.intersects(home.street.geometry))


def plot_of(home: Home, ground: Ground) -> Plot | None:
    """The land that goes with a home, or None if there is none to speak of."""
    options = ground.options
    side, depth = options.sides[home.sort], options.depths[home.sort]
    frame = home.frame
    low = home.near - 3 if home.street is None else 0.0
    cell = _corners(frame.box(home.left - side, low, home.right + side, home.far + depth))[:-1]
    for other in ground.around(home.shape, 75):
        # One on the other side of the road has the road between them.
        if other.id != home.id and not _across(home, other):
            cell = clipped(cell, *dividing_line(home, other))
            if len(cell) < 3:
                return None
    whole = shapely.Polygon(cell)
    if not whole.is_valid or whole.area < 1:
        return None
    here = shapely.Point(middle(home.shape))
    corridor = ground.corridor(whole)
    rest = whole.difference(corridor)
    for geometry, kind in ground.near(ground.landed, ground.land, whole):
        if kind == "landuse=residential" and geometry.contains(here):
            rest = rest.intersection(geometry.buffer(3))
        elif (kind in OTHER_LAND or kind in ("water.area", "wood")) and not geometry.contains(here):
            rest = rest.difference(geometry)
    lines = [
        each.buffer(0.3, cap_style="flat")
        for each in ground.near(ground.barred, ground.barriers, whole)
        if each.distance(home.shape) > 0.5
    ]
    if lines:
        rest = rest.difference(shapely.union_all(lines))
    found = _holding(shapely.union(rest, home.shape.buffer(0.1)), home.shape)
    if found is None:
        return None
    # Without slivers and threads, but with the building itself.
    found = _holding(found.buffer(-0.5, join_style="mitre").buffer(0.5, join_style="mitre"),
                     home.shape) or found  # fmt: skip
    found = shapely.Polygon(found.exterior).intersection(whole)
    found = _holding(found, home.shape)
    if found is None or found.area < home.shape.area * 1.1:
        return None
    found = found.simplify(0.1)
    # Its front is along the street that it faces, and not along one at its side.
    front = found.exterior.intersection(corridor.boundary.buffer(0.5))
    if home.street is not None:
        # A footway that is mapped beside the road can be between the two.
        front = front.intersection(ground.street(home.street, whole).buffer(options.footway))
        front = _along(front, frame)
    # A home can stand out past the front of its plot, whose wall then goes on beside it.
    edge = street_edge(home.street, options) + 1.5 if home.street is not None else 0.0
    near = max(home.near + 0.5, edge)
    clip = frame.box(home.left - side - 2, -1, home.right + side + 2, near)
    front = _lines(front.intersection(clip))
    return Plot(home, found, front if home.street is not None else shapely.LineString())


def _along(line: shapely.Geometry, frame: Frame) -> shapely.Geometry:
    """What of a line goes along the road, rather than away from it."""
    kept = []
    for part in shapely.get_parts(line):
        for a, b in itertools.pairwise(_corners(part)):
            way = _unit(b[0] - a[0], b[1] - a[1])
            if abs(way[0] * frame.along[0] + way[1] * frame.along[1]) > 0.7:
                kept.append(shapely.LineString([a, b]))
    return shapely.MultiLineString(kept)


def _lines(geometry: shapely.Geometry) -> shapely.Geometry:
    parts = [
        each
        for each in shapely.get_parts(geometry)
        if each.geom_type == "LineString" and each.length > 0.05
    ]
    if not parts:
        return shapely.LineString()
    return shapely.line_merge(shapely.MultiLineString(parts)) if len(parts) > 1 else parts[0]


def _pieces(geometry: shapely.Geometry, least: float = 0.6) -> list[shapely.LineString]:
    """The lines of a geometry, joined where they meet, in an order of their own."""
    lines = _lines(geometry)
    return sorted(
        (each for each in shapely.get_parts(lines) if not each.is_empty and each.length >= least),
        key=lambda each: (each.bounds, each.wkb),
    )


@dataclass(frozen=True)
class Made:
    """What a boundary is made of."""

    class_: str
    form: str | None
    material: str | None
    height: float
    source: str = "inferred"
    over: str | None = None


def _made(what: str, sort: str, name: str, home: Home, place: str = "") -> Made:
    """A boundary of some kind, as plain as such things are."""
    limits = HEIGHTS.get(f"{what} {place}") or HEIGHTS.get(f"{what} {sort}") or HEIGHTS[what]
    height = between(limits, chance(name, "height"))
    if what == "wall":
        known = str(home.version.attrs.get("wall") or home.version.attrs.get("wall_mapped") or "")
        return Made("barrier.wall", None, WALLS.get(known, OTHER_WALLS), height)
    if what == "hedge":
        return Made("barrier.hedge", HEDGES[sort], None, height)
    return Made("barrier.fence", what, "metal" if what in ("bars", "mesh") else "wood", height)


def front_of(home: Home, setback: float, grown: float, hard: float) -> Made | None:
    """What is along the front of a home's plot, or None if nothing is.

    What somebody saw comes first. Then what lidar shows: `hard` is the share of the ground before
    the home that is hard, where cars stand, and `grown` is the share of its front that has
    something growing along it as high as a hedge. Otherwise it is a low wall.
    """
    attrs = home.version.attrs
    if seen := attrs.get("front"):
        if seen in ("open", "none"):
            return None
        form, material = attrs.get("front_form"), attrs.get("front_material")
        what = str(form or "boards") if seen == "fence" else str(seen)
        guess = _made(what, home.sort, home.id, home)
        banded = form == "banded"
        return Made(
            class_=f"barrier.{seen}",
            form=str(form or guess.form) if form or guess.form else None,
            material=str(material) if material else "flint" if banded else guess.material,
            height=float(attrs.get("front_height") or guess.height),
            source="seen",
            over=None if attrs.get("front_over") is None else str(attrs["front_over"]),
        )
    if home.street is None or home.street.class_ == "way.road.service" or home.sort == "quarters":
        return None
    if hard >= STANDING:
        return None
    hedge = grown >= GROWN and setback >= HEDGE_ROOM
    return _made("hedge" if hedge else "wall", home.sort, home.id, home)


def _tie(number: float) -> int:
    return round(number * 100)


@dataclass
class Laid:
    """Everything that is made for some plots."""

    yards: list[Yard] = field(default_factory=list)
    hems: list[Hem] = field(default_factory=list)
    counts: Counter[str] = field(default_factory=Counter)
    _parts: Counter[str] = field(default_factory=Counter)

    def yard(
        self, name: str, kind: str, geometry: shapely.Geometry, source: str,
        building: str | None, least: float = 0.8,
    ) -> None:  # fmt: skip
        confidence = {"seen": "surveyed", "mapped": "mapped"}.get(source, "inferred")
        for index, shape in enumerate(polygons(geometry)):
            if shape.area < least:
                continue
            self.yards.append(
                Yard(
                    feature=mint(f"plots:{name}:{kind}:{index}"),
                    class_=kind,
                    building=building,
                    source=source,
                    confidence=confidence,
                    geometry=shapely.orient_polygons(shape),
                    owner_tile=owner_of(shape).ea_name,
                )
            )
            self.counts[f"{kind} {source}"] += round(shape.area)

    def hem(
        self,
        home: Home,
        side: str,
        line: shapely.LineString,
        made: Made,
        *,
        gate: str | None = None,
    ) -> None:
        feature = mint(f"plots:{home.id}:{side}")
        class_ = "barrier.gate" if gate else made.class_
        self.hems.append(
            Hem(
                feature=feature,
                part=self._parts[feature],
                class_=class_,
                form=gate or made.form,
                material="wood" if gate else made.material,
                height=made.height,
                width=WIDTHS[class_],
                source=made.source,
                building=home.id,
                geometry=line,
                owner_tile=home.version.owner_tile,
            )
        )
        self._parts[feature] += 1
        self.counts[f"{class_} {made.source}"] += round(line.length)


def _before(front: shapely.Geometry, home: Home) -> float:
    """How far from the middle of the road the front of a plot is, right before the home."""
    points = [home.frame.of(each) for each in _corners(front)]
    found = [
        a[1] + (b[1] - a[1]) * (u - a[0]) / (b[0] - a[0])
        for u in (home.left, (home.left + home.right) / 2, home.right)
        for a, b in itertools.pairwise(points)
        if min(a[0], b[0]) <= u <= max(a[0], b[0]) and abs(b[0] - a[0]) > 1e-3
    ]
    return max(found, default=min((v for _, v in points), default=home.near))


def _reach(line: shapely.Geometry, frame: Frame) -> tuple[float, float, float, float]:
    points = [frame.of(each) for each in _corners(line)]
    return (min(u for u, _ in points), min(v for _, v in points),
            max(u for u, _ in points), max(v for _, v in points))  # fmt: skip


def _drive(
    plot: Plot, ground: Ground, hard: shapely.Geometry, laid: Laid
) -> tuple[list[shapely.Polygon], shapely.Geometry]:
    """The ways in for vehicles: the gaps that they make in the front, and all of the ground that
    they cover."""
    home, options, frame = plot.home, ground.options, plot.home.frame
    attrs = home.version.attrs
    if plot.front.is_empty or attrs.get("drive") == "none":
        return [], shapely.Polygon()
    left, _, right, _ = _reach(plot.front, frame)
    far = _before(plot.front, home)
    seen = attrs.get("drive")
    kind = str(seen) if seen else pick(DRIVES[home.sort], chance(home.id, "drive"))
    # One that is on the map already.
    for index in sorted(ground.edged.query(plot.front, "intersects").tolist()):
        way = ground.ways[index]
        drives = index not in ground.streets and way.class_ in ("way.road.service", "way.track")
        if drives and way.geometry.distance(plot.front) < 0.5:
            laid.counts["drives mapped"] += 1
            return [], shapely.Polygon()
    # One that lidar shows: hard ground that comes up to the front.
    close = plot.front.buffer(options.short_of, cap_style="flat").intersection(hard)
    gaps = []
    for piece in polygons(close):
        a, _, b, _ = _reach(piece, frame)
        if b - a < 1.9 or piece.area < 2:
            continue
        if b - a > options.widest_gap:
            # All of the front is hard. The way in is at the end away from the middle of the house.
            centre = (home.left + home.right) / 2
            a, b = (a, a + 4.2) if centre - a > b - centre else (b - 4.2, b)
        gaps.append(frame.box(a - 0.1, 0, b + 0.1, far + options.short_of + 0.1))
    if gaps:
        laid.counts["drives measured"] += 1
        joined = shapely.union_all(gaps)
        over = ground_clear(joined.difference(hard), ground)
        kind = _of_hard(home, close.intersection(joined), ground)
        laid.yard(f"{home.id}:way in", f"yard.{kind}", over, "measured", home.id)
        return gaps, shapely.union(joined, hard.intersection(plot.shape))
    setback = home.near - far
    if seen is None and chance(home.id, "has drive") > {"old": 0.72, "estate": 0.9}.get(
        home.sort, 0.5
    ):
        return [], shapely.Polygon()
    wide = options.drive + 0.4 * chance(home.id, "wide")
    # To a garage, if it has one that a drive can go straight to.
    strip: shapely.Polygon | None = None
    for shed in ground.near(ground.shedded, ground.sheds, plot.shape):
        a, v, b, _ = _reach(shed, frame)
        centre = (a + b) / 2
        fits = centre + wide / 2 < home.left or centre - wide / 2 > home.right or v < home.near
        if fits and left + 0.3 < centre - wide / 2 and centre + wide / 2 < right - 0.3:
            strip = frame.box(centre - wide / 2, 0, centre + wide / 2, v + 0.2)
            break
    # Then beside the house, on the side with more room, or else in front of it.
    if strip is None:
        spaces = [(home.left - left, -1), (right - home.right, 1)]
        room, sign = max(spaces, key=lambda each: (_tie(each[0]), each[1]))
        if room >= wide + 0.5:
            edge = home.left - 0.3 if sign < 0 else home.right + 0.3
            a, b = (edge - wide, edge) if sign < 0 else (edge, edge + wide)
            strip = frame.box(a, 0, b, home.near + min(6.0, (home.far - home.near) * 0.7))
        elif setback >= 4.8 and home.right - home.left >= 5:
            edge = max(home.left, left + 0.3) if sign < 0 else min(home.right, right - 0.3)
            a, b = (edge, edge + wide) if sign < 0 else (edge - wide, edge)
            strip = frame.box(a, 0, b, home.near - 0.5)
    if strip is None:
        return [], shapely.Polygon()
    laid.counts["drives inferred"] += 1
    inside = strip.intersection(
        shapely.union(plot.shape, frame.box(left - 9, 0, right + 9, far + 0.3))
    )
    laid.yard(f"{home.id}:drive", f"yard.{kind}", ground_clear(inside, ground),
              "seen" if seen else "inferred", home.id, 4)  # fmt: skip
    return [strip], strip


def ground_clear(shape: shapely.Geometry, ground: Ground) -> shapely.Geometry:
    """Some ground without the buildings on it."""
    near = ground.near(ground.built, ground.buildings, shape)
    return shape.difference(shapely.union_all(near)) if near else shape


def _of_hard(home: Home | None, piece: shapely.Geometry, ground: Ground) -> str:
    """What some hard ground that lidar shows is made of, which it only half says: what gives back
    the least is tarmac."""
    shares = [(share, each.intersection(piece).area)
              for each, share in ground.near(ground.hardened, ground.hard, piece)]  # fmt: skip
    total = sum(area for _, area in shares)
    share = sum(each * area for each, area in shares) / total if total else 0.6
    if share < 0.5:
        return "tarmac"
    if home is None:
        return "concrete"
    pale = {name: each for name, each in DRIVES[home.sort].items() if name != "tarmac"}
    return pick(pale, chance(home.id, "drive"))


def furnish(plot: Plot, ground: Ground, done: list[shapely.Geometry], laid: Laid) -> None:
    """Everything in a plot and around it. `done` has the boundaries of the plots before it."""
    home, options, frame = plot.home, ground.options, plot.home.frame
    hard = shapely.union_all(
        [each for each, _ in ground.near(ground.hardened, ground.hard, plot.shape)]
    ).buffer(0)
    gaps, covered = _drive(plot, ground, hard, laid)
    covered = shapely.union(covered, hard.intersection(plot.shape))
    far = _before(plot.front, home)
    setback = home.near - far
    on_street = setback < options.on_street
    made = None
    if not plot.front.is_empty:
        before = frame.box(home.left, far - 1, home.right, max(home.near, far + 0.5))
        before = before.difference(home.shape)
        share = before.intersection(hard).area / before.area if before.area > 1 else 0.0
        made = front_of(home, setback, ground.grown(plot.front, frame.out, ASIDE), share)
    openings = [each.buffer(0.3, join_style="mitre") for each in gaps]

    # A path to the door, unless the drive goes there.
    path = None
    if not on_street and not plot.front.is_empty and setback > 1.5:
        middle_u = home.left + (home.right - home.left) * (0.35 + 0.3 * chance(home.id, "door"))
        left, _, right, _ = _reach(plot.front, frame)
        if left + 1 < middle_u < right - 1:
            half = options.path / 2
            reach = _face(home, middle_u)
            strip = frame.box(middle_u - half, 0, middle_u + half, reach + 0.05)
            paved = strip.difference(covered.buffer(0.1))
            if paved.area > strip.area * 0.55:
                path = strip
                kind = pick({"concrete": 0.4, "paving": 0.45, "gravel": 0.15},
                            chance(home.id, "path"))  # fmt: skip
                laid.yard(f"{home.id}:path", f"yard.{kind}", ground_clear(paved, ground),
                          "inferred", home.id)  # fmt: skip
                covered = shapely.union(covered, strip)

    if made:
        line = plot.front
        if on_street:
            # The house itself is at the edge of the street, and a wall goes on from it.
            line = line.difference(frame.box(home.left, 0, home.right, home.far))
        ways_in = [*openings, *([path.buffer(0.1, join_style="mitre")] if path else [])]
        rest = line.difference(shapely.union_all(ways_in)) if ways_in else line
        for each in _pieces(rest, 1.5 if on_street else 0.6):
            laid.hem(home, "front", each, made)
            if made.over:
                top = Made(
                    "barrier.hedge" if made.over == "hedge" else "barrier.fence",
                    "privet" if made.over == "hedge" else made.over,
                    None if made.over == "hedge" else "metal" if made.over == "bars" else "wood",
                    max(OVER_HEIGHTS[made.over], made.height + 0.35),
                    made.source,
                )
                behind = _offset(each, frame, 0.55 if made.over == "hedge" else 0.0)
                laid.hem(home, "over the front", behind, top)
        if path is not None and chance(home.id, "gate") < 0.7:
            for each in _pieces(line.intersection(ways_in[-1]))[:1]:
                laid.hem(home, "gate", each, Made("barrier.gate", None, "wood",
                         min(made.height + 0.05, 1.05), made.source), gate="garden")  # fmt: skip
        gated = {"old": 0.25, "estate": 0.05}.get(home.sort, 0.0)
        if gaps and chance(home.id, "drive gate") < gated:
            for each in _pieces(line.intersection(openings[0]), 2)[:1]:
                laid.hem(home, "drive gate", each, Made("barrier.gate", None, "wood", 1.17,
                         "inferred"), gate="field")  # fmt: skip

    _sides(plot, ground, done, made, openings, laid)

    # Flowers along the inside of the front, and along the foot of the house.
    soft = covered.buffer(0.12, join_style="mitre")
    inside = plot.shape.buffer(-0.1)
    if (
        not plot.front.is_empty
        and setback > 3
        and chance(home.id, "border") < (0.65 if made else 0.25)
    ):
        bed = plot.front.buffer(options.bed + 0.15, cap_style="flat").intersection(inside)
        laid.yard(f"{home.id}:border", "yard.bed", ground_clear(bed.difference(soft), ground),
                  "inferred", home.id, 1.2)  # fmt: skip
    if not on_street and chance(home.id, "foot") < 0.6:
        foot = home.shape.buffer(0.75, join_style="mitre").difference(home.shape)
        before = frame.box(home.left - 0.2, far - 0.5, home.right + 0.2, home.near + 1.0)
        bed = foot.intersection(before).intersection(inside)
        laid.yard(f"{home.id}:foot", "yard.bed", ground_clear(bed.difference(soft), ground),
                  "inferred", home.id, 1.0)  # fmt: skip
    laid.yard(f"{home.id}:plot", "plot.garden", plot.shape, "inferred", home.id)


def _face(home: Home, u: float) -> float:
    """How far from the road the front of a home is, at a place along it."""
    points = [home.frame.of(each) for each in home.corners]
    found = [
        a[1] + (b[1] - a[1]) * (u - a[0]) / (b[0] - a[0])
        for a, b in itertools.pairwise(points)
        if min(a[0], b[0]) <= u <= max(a[0], b[0]) and abs(b[0] - a[0]) > 1e-6
    ]
    return min(found, default=home.near)


def _offset(line: shapely.LineString, frame: Frame, by: float) -> shapely.LineString:
    return shapely.LineString(
        [(x + frame.out[0] * by, y + frame.out[1] * by) for x, y in line.coords]
    )


def _sides(
    plot: Plot, ground: Ground, done: list[shapely.Geometry], made: Made | None,
    openings: list[shapely.Polygon], laid: Laid,
) -> None:  # fmt: skip
    """The boundaries at the sides and the back. One that two plots share is the first one's."""
    home, frame, options = plot.home, plot.home.frame, ground.options
    ring = plot.shape.exterior
    away = [plot.front.buffer(0.4)] if not plot.front.is_empty else []
    close = ground.near(ground.barred, ground.barriers, plot.shape.buffer(options.there))
    away += [each.buffer(options.there, cap_style="flat") for each in close]
    if done:
        beside = shapely.dwithin(np.array(done, dtype=object), ring, 0.7)
        away += [done[each].buffer(0.7) for each in np.flatnonzero(beside).tolist()]
    rest = ring.difference(shapely.union_all(away)) if away else ring
    wide = frame.box(home.left - 60, -5, home.right + 60, home.near + 0.3)
    for place, part in (("front side", rest.intersection(wide)), ("side", rest.difference(wide))):
        for line in _turns(part):
            name = f"{home.id}:{place}:{_heading(line, frame)}"
            if place == "front side":
                # A wall at the front goes back along the sides as far as the house, unless a hedge
                # does. Over a shared drive there is nothing.
                if made is None or line.length < 2:
                    continue
                hedge = _hedged(line, ground)
                if not hedge and made.class_ != "barrier.wall":
                    continue
                found = _made("hedge", home.sort, name, home) if hedge else replace(made, over=None)
                clear = line.difference(shapely.union_all(openings)) if openings else line
                for each in _pieces(clear, 1.5):
                    laid.hem(home, name, each, found)
                continue
            if line.length < 1.5:
                continue
            what = "hedge" if _hedged(line, ground) else "boards"
            laid.hem(home, name, line, _made(what, home.sort, name, home, "side"))
    done.append(ring)


def _hedged(line: shapely.LineString, ground: Ground) -> bool:
    """Whether lidar shows a hedge along a boundary."""
    a, b = line.coords[0], line.coords[-1]
    way = _unit(b[0] - a[0], b[1] - a[1])
    return ground.grown(line, (-way[1], way[0]), (-1.5, 1.5)) >= GROWN


def _heading(line: shapely.LineString, frame: Frame) -> str:
    """Which side of a home a boundary is on, by its middle."""
    x, y = middle(line)
    u, v = frame.of((x, y))
    points = _corners(line)
    a, b = frame.of(points[0]), frame.of(points[-1])
    if abs(a[0] - b[0]) > abs(a[1] - b[1]):
        return f"back {_tie(v) // 300}"
    return f"{'left' if u < 0 else 'right'} {_tie(v) // 800}"


def _turns(geometry: shapely.Geometry) -> Iterator[shapely.LineString]:
    """Lines cut at their corners, so that each side of a plot is made on its own."""
    for line in _pieces(geometry, 0.4):
        points = _corners(line)
        start = 0
        for k in range(1, len(points) - 1):
            a = _unit(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1])
            b = _unit(points[k + 1][0] - points[k][0], points[k + 1][1] - points[k][1])
            if a[0] * b[0] + a[1] * b[1] < 0.75:
                yield shapely.LineString(points[start : k + 1])
                start = k
        yield shapely.LineString(points[start:])


def churchyard(home: Home, ground: Ground, plots: Any, laid: Laid) -> None:  # noqa: ANN401
    """The ground around a church, as far as the roads and the gardens beside it, with a wall."""
    options = ground.options
    mapped = [
        geometry
        for geometry, kind in ground.near(ground.landed, ground.land, home.shape)
        if kind in ("amenity=grave_yard", "landuse=cemetery", "landuse=churchyard",
                    "landuse=religious")
    ]  # fmt: skip
    reach = options.churchyard if home.use == "church" else 7.0
    way, along, across = _rectangle(home.shape)
    box = shapely.Polygon(
        [
            (way[0] * a - way[1] * b, way[1] * a + way[0] * b)
            for a, b in (
                (along[0], across[0]),
                (along[1], across[0]),
                (along[1], across[1]),
                (along[0], across[1]),
            )
        ]
    )
    whole = shapely.union_all(mapped) if mapped else box.buffer(reach, join_style="mitre")
    corridor = ground.corridor(whole.buffer(1))
    rest = whole.difference(corridor)
    near = [each for each in ground.near(ground.built, ground.buildings, whole)
            if each.area > 30 and not each.intersects(home.shape.buffer(1))]  # fmt: skip
    taken = [*(each.buffer(3) for each in near), *plots]
    other = ("landuse=farmland", "landuse=farmyard", "water.area", "landuse=residential")
    here = shapely.Point(middle(home.shape))
    taken += [
        geometry
        for geometry, kind in ground.near(ground.landed, ground.land, whole)
        if kind in other and not geometry.contains(here)
    ]
    rest = rest.difference(shapely.union_all(taken))
    found = _holding(shapely.union(rest, home.shape), home.shape)
    if found is None:
        return
    found = (
        shapely.Polygon(found.buffer(-1).buffer(1, join_style="mitre").exterior)
        if not found.buffer(-1).is_empty
        else found
    )
    found = _holding(found, home.shape) or found
    found = found.simplify(0.3)
    source = "mapped" if mapped else "inferred"
    laid.counts["churchyards"] += 1
    frame = home.frame
    u = (home.left + home.right) / 2
    path = frame.box(u - 0.8, 0, u + 0.8, _face(home, u) + 0.1)
    if home.street is not None and home.near < 45:
        laid.yard(f"{home.id}:path", "yard.gravel", ground_clear(path.intersection(
            shapely.union(found, corridor)), ground), "inferred", home.id)  # fmt: skip
    laid.yard(f"{home.id}:churchyard", "plot.churchyard", found, source, home.id)
    made = Made("barrier.wall", "banded", "flint", 1.1)
    if seen := front_of(home, 9, 0, 0) if home.version.attrs.get("front") else None:
        made = seen
    away = [each.buffer(options.there, cap_style="flat") for each in
            ground.near(ground.barred, ground.barriers, found.buffer(2))]  # fmt: skip
    ring = found.exterior.difference(shapely.union_all([*away, path.buffer(0.15)]))
    for line in _pieces(ring, 1.5):
        laid.hem(home, "churchyard", line, made)
    for line in _pieces(found.exterior.intersection(path.buffer(0.15)), 1)[:1]:
        laid.hem(home, "gate", line, Made("barrier.gate", None, "wood", 1.1), gate="garden")


def forecourts(ground: Ground, gardens: shapely.Geometry, laid: Laid) -> None:
    """Hard ground that is not a home's: on the map, in front of shops and pubs, in farmyards, and
    wherever else lidar shows it."""
    options = ground.options
    for geometry, kind in ground.land:
        if kind != "amenity=parking":
            continue
        east, north = middle(geometry)
        name = f"land:{east:.0f}-{north:.0f}"
        laid.yard(name, "yard.tarmac", ground_clear(geometry, ground), "mapped", None, 8)
    pumps = [geometry for geometry, kind in ground.land if kind == "amenity=fuel"]
    for home in ground.others:
        if home.use in TRADES and home.street is not None:
            seen = home.version.attrs.get("drive")
            if seen == "none" or home.near > 30:
                continue
            reach = options.forecourt
            front = home.frame.box(home.left - 3, 0, home.right + 3, home.near + 0.5)
            around = home.shape.buffer(reach / 2 if home.use == "school" else reach * 0.6,
                                       join_style="mitre")  # fmt: skip
            yard = shapely.union(front, around.intersection(
                home.frame.box(home.left - reach, 0, home.right + reach, home.far)))  # fmt: skip
            yard = shapely.union_all(
                [yard, *(each for each in pumps if each.distance(home.shape) < 30)]
            )
            kind = str(seen or "tarmac")
        elif home.use in FARMS:
            inside = [geometry for geometry, kind in ground.near(
                ground.landed, ground.land, home.shape) if kind == "landuse=farmyard"]  # fmt: skip
            if not inside:
                continue
            yard = home.shape.buffer(options.farmyard, join_style="mitre").intersection(
                shapely.union_all(inside))  # fmt: skip
            kind = "concrete" if chance(home.id, "yard") < 0.6 else "gravel"
        else:
            continue
        yard = ground_clear(yard.difference(gardens), ground).buffer(-0.3).buffer(0.3)
        laid.yard(f"{home.id}:yard", f"yard.{kind}", yard,
                  "seen" if seen_drive(home) else "inferred", home.id, 6)  # fmt: skip


def seen_drive(home: Home) -> bool:
    return home.version.attrs.get("drive") is not None


def measured_yards(ground: Ground, gardens: shapely.Geometry, tile: Tile, laid: Laid) -> None:
    """All of the hard ground that lidar shows, each piece made of what the nearest building's would
    be."""
    for geometry, share in ground.hard:
        if owner_of(geometry) != tile:
            continue
        # A small one that is beside no building, road or drive is mostly dug ground.
        if geometry.area < 60 and not any(
            len(tree.query(geometry, "dwithin", 1.5))
            for tree in ((ground.built, ground.edged) if geometry.intersects(gardens)
                         else (ground.edged,))
        ):  # fmt: skip
            continue
        near = ground.around(geometry, 12)
        here = middle(geometry)
        best = min(
            near, key=lambda each: (_tie(each.shape.distance(shapely.Point(here))), each.id),
            default=None,
        )  # fmt: skip
        if share < 0.5:
            kind = "tarmac"
        elif best is not None and best.use in HOMES:
            kind = str(best.version.attrs.get("drive") or _of_hard(best, geometry, ground))
            kind = "gravel" if kind == "none" else kind
        else:
            kind = "concrete"
        name = f"hard:{here[0]:.0f}-{here[1]:.0f}"
        building = best.id if best else None
        laid.yard(name, f"yard.{kind}", ground_clear(geometry, ground), "measured", building, 6)


def lay_out(
    tile: Tile,
    buildings: Sequence[Version],
    ways: Sequence[Version],
    barriers: Sequence[Version],
    land: Sequence[Observation],
    hard: Sequence[Observation],
    options: Plotting = PLOTTING,
    canopy: Mosaic | None = None,
) -> Laid:
    """The plots of the buildings that a tile owns, given what is in it and around it."""
    ground = Ground(buildings, ways, barriers, land, hard, options, canopy)
    laid = Laid()
    shapes: dict[str, shapely.Polygon] = {}
    done: list[shapely.Geometry] = []
    plots = [(home, plot_of(home, ground)) for home in ground.homes]
    for home, plot in sorted(plots, key=lambda each: each[0].id):
        if plot is None:
            laid.counts["homes without a plot"] += home.version.owner_tile == tile.ea_name
            continue
        shapes[home.id] = plot.shape
        if home.version.owner_tile == tile.ea_name:
            laid.counts[f"plots {home.sort}"] += 1
            furnish(plot, ground, done, laid)
        else:
            # The next tile's, whose boundaries are still in the way of this one's.
            done.append(plot.shape.exterior)
    mine = [each for each in ground.others if each.version.owner_tile == tile.ea_name]
    tree = shapely.STRtree(list(shapes.values()))
    for home in mine:
        if home.use in CHURCHES:
            near = tree.query(home.shape, "dwithin", 60).tolist()
            taken = list(shapes.values())
            churchyard(home, ground, [taken[each] for each in sorted(near)], laid)
    gardens = shapely.union_all(list(shapes.values()))
    everything = ground.others
    ground.others = mine
    forecourts(ground, gardens, laid)
    ground.others = everything
    measured_yards(ground, gardens, tile, laid)
    return laid


def plots_key(reconstruction: str, tile: Tile, table: str) -> str:
    """Where a tile's `yards` or `hems` are."""
    within = f"work/reconstruct/reconstruction={reconstruction}/plots"
    return f"{within}/tile={tile.ea_name}/{table}.parquet"


def plots_task(
    reconstruction: str,
    tile: Tile,
    osm: str,
    hard: Mapping[Tile, str],
    canopies: Mapping[Tile, Survey],
    options: Plotting = PLOTTING,
) -> Task:
    """Lay out the plots of a tile. `osm` is the key of the tile's `touches` table, `hard` has those
    of the hard ground of it and its neighbours, and `canopies` has the surveys of those with a
    canopy height model."""
    above = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}
    names = {each: f"hard_{each.ea_name.lower()}" for each in sorted(hard)}
    yards, hems = (plots_key(reconstruction, tile, table) for table in ("yards", "hems"))
    kinds = ("building", "way", "barrier")

    def run(context: TaskContext) -> dict[str, Json]:
        found = {kind: tables.read(context.input(kind), Version) for kind in kinds}
        rows = tables.read(context.input("osm"), Observation)
        with Mosaic({each: context.input(name) for each, name in above.items()}) as canopy:
            laid = lay_out(
                tile,
                found["building"],
                found["way"],
                found["barrier"],
                [each for each in rows if each.role in ("landuse", "wood", "water", "place")],
                [
                    each
                    for each in tables.read_all(map(context.input, names.values()), Observation)
                    if tables.touches(each.geometry, tile)
                ],
                options,
                canopy if above else None,
            )
        tables.write(context.output(yards), Yard, laid.yards)
        tables.write(context.output(hems), Hem, laid.hems)
        return {"counts": dict(sorted(laid.counts.items()))}

    return Task(
        name="reconstruct-plots",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={
            **asdict(options),
            "hedges": [GROWN, *HEDGE_HIGH, *ASIDE, HEDGE_ROOM],
            "standing": STANDING,
        },
        inputs={
            "osm": osm,
            **{kind: feature_key(reconstruction, kind, tile, "touches") for kind in kinds},
            **{name: hard[each] for each, name in names.items()},
            **{name: canopy_key(canopies[each]) for each, name in above.items()},
        },
        outputs=[yards, hems],
        run=run,
        modules=[hardstanding, rasters, tables, tile_grid, way_widths],
    )
