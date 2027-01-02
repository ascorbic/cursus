"""Where a post can stand: on the real verge, going by the lidar and by what the map has there.

A place from bearings is out by some metres, so it can be in the road, a hedge or a house. It is
moved as little as will put it where a sign could be. The edge of the tarmac is measured at the sign
where the lidar shows it, in the strength of its returns, in which tarmac is dark and grass bright.
"""

import math
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
import shapely

from cursus_pipeline import tables
from cursus_pipeline.ea_lidar import PRODUCTS
from cursus_pipeline.rasters import zipped_raster
from cursus_pipeline.signs import Road, along, beside, nearest_road, offset
from cursus_pipeline.tiles import parse_tile

type Array = npt.NDArray[np.float64]

# From the edge of the carriageway to a post: a sign's own edge is kept 0.45 m from it.
CLEAR = 0.6
# The same from walls and hedges.
ROOM = 0.3
# How far along and across the road a better place is looked for, and how finely.
SEARCH = 7.0
STEP = 0.25
# The strength of returns is averaged over this much of the road each way.
SMEAR = 6.0
WATER, BUILDING = 5, 1


def edge_in(distances: Array, strengths: Array, half: float) -> float | None:
    """How far the edge of the tarmac is from the middle of a road, from a profile of the strength
    of the lidar's returns outwards, or None if it does not show one that is likely.

    It is where the strength is half way from that of the tarmac to that of what is beside it, as
    for the widths that the world has (`way_widths.py`).
    """
    road = strengths[distances < min(1.5, half * 0.6)]
    verge = strengths[(distances > half + 1.0) & (distances < half + 4.0)]
    if not (np.isfinite(road).any() and np.isfinite(verge).any()):
        return None
    dark, bright = float(np.nanmedian(road)), float(np.nanmedian(verge))
    if bright < 1.25 * dark:
        return None
    level = (dark + bright) / 2
    out = np.flatnonzero((distances > half * 0.5) & (strengths >= level))
    if not len(out) or out[0] == 0:
        return None
    last = int(out[0])
    low, high = strengths[last - 1], strengths[last]
    share = (level - low) / (high - low) if high > low else 0.5
    edge = float(distances[last - 1] + share * (distances[last] - distances[last - 1]))
    return edge if 0.7 * half <= edge <= 1.5 * half + 0.5 else None


@dataclass(frozen=True)
class Stand:
    """Where a post was put, and why."""

    east: float
    north: float
    moved: float
    # How far its road's edge is from the middle there, and whether the lidar showed it.
    edge: float | None
    measured: bool
    # What it was in, if it had to be moved.
    was_in: str | None
    # Whether there was anywhere near for it.
    free: bool = True


@dataclass
class Ground:
    """What is on the ground beside some roads."""

    # Public roads, which signs belong to, and every other way that vehicles use.
    roads: Sequence[Road]
    others: Sequence[Road] = ()
    buildings: Sequence[shapely.Geometry] = ()
    hedges: Sequence[shapely.Geometry] = ()
    # The strength of the lidar's returns at some points, and the ground class at some points.
    strength: Callable[[Array], Array] | None = None
    classes: Callable[[Array], Array] | None = None
    _trees: dict[str, Any] = field(default_factory=dict)

    def _near(self, kind: str, shapes: Sequence[Any], area: shapely.Geometry) -> list[int]:
        if kind not in self._trees:
            self._trees[kind] = shapely.STRtree(shapes)
        return [int(each) for each in self._trees[kind].query(area)]

    def edge(self, road: Road, distance: float, side: float) -> tuple[float, bool]:
        """How far the edge of a road is from its middle, on one side, and whether that was
        measured."""
        half = road.width / 2
        if self.strength is None:
            return half, False
        out = np.arange(0.0, half + 5.0, 0.5)
        rows = []
        for step in np.arange(-SMEAR, SMEAR + 0.1, 1.0):
            at = distance + float(step)
            if 0 <= at <= road.line.length:
                points = np.array([beside(road.line, at, side * float(each)) for each in out])
                rows.append(self.strength(points))
        if len(rows) < 4:
            return half, False
        found = edge_in(out, np.nanmedian(np.array(rows), axis=0), half)
        return (half, False) if found is None else (found, True)

    def stand(self, east: float, north: float, on_island: bool = False) -> Stand:
        """The nearest place to one where a post could be. It stays on its side of its road. A sign
        on an island is where it should be already."""
        point = shapely.Point(east, north)
        found = nearest_road(self.roads, east, north)
        if found is None or on_island:
            return Stand(east, north, 0.0, None, False, None)
        road = found[0]
        distance, right = offset(road.line, east, north)
        side = math.copysign(1.0, right)
        edge, measured = self.edge(road, distance, side)
        around = point.buffer(SEARCH + 6)
        ways = [self.roads[i] for i in self._near("roads", [r.line for r in self.roads], around)]
        ways += [self.others[i] for i in self._near("ways", [r.line for r in self.others], around)]
        solid = [self.buildings[i] for i in self._near("buildings", self.buildings, around)]
        green = [self.hedges[i] for i in self._near("hedges", self.hedges, around)]

        steps = np.arange(-SEARCH, SEARCH + STEP / 2, STEP)
        _, _, ux, uy = along(road.line, distance)
        length, width = (each.ravel() for each in np.meshgrid(steps, steps))
        points = np.column_stack(
            [east + ux * length + uy * width, north + uy * length - ux * width]
        )
        points = np.vstack([[east, north], points])
        places = shapely.points(points)
        blocked: dict[str, npt.NDArray[np.bool_]] = {}
        carriageway = np.zeros(len(points), dtype=bool)
        for way in ways:
            half = max(edge, 0.0) if way is road else way.width / 2
            carriageway |= shapely.distance(way.line, places) < half + CLEAR
        blocked["the carriageway"] = carriageway
        for name, shapes in (("a building", solid), ("a hedge", green)):
            inside = np.zeros(len(points), dtype=bool)
            for each in shapes:
                inside |= shapely.distance(each, places) < ROOM
            blocked[name] = inside
        if self.classes is not None:
            codes = self.classes(points)
            blocked["water"] = codes == WATER
            blocked["a building"] |= codes == BUILDING
        bad = np.any(list(blocked.values()), axis=0)
        was_in = next((name for name, where in blocked.items() if where[0]), None)
        if was_in is None:
            return Stand(east, north, 0.0, edge, measured, None)
        # On its own side of the road, unless the road ends there.
        far = np.array([offset(road.line, x, y)[1] * side for x, y in points])
        bad |= far < 0
        if bad.all():
            out = edge + CLEAR
            x, y = beside(road.line, distance, side * out)
            return Stand(x, y, math.hypot(x - east, y - north), edge, measured, was_in, False)
        # Places are surer across the road than along it, so to go along it costs less.
        east_by, north_by = points[:, 0] - east, points[:, 1] - north
        cost = np.hypot((east_by * ux + north_by * uy) * 0.7, east_by * uy - north_by * ux)
        best = int(np.argmin(np.where(bad, np.inf, cost)))
        x, y = map(float, points[best])
        return Stand(x, y, math.hypot(x - east, y - north), edge, measured, was_in)


class Raster:
    """Samples of some tiles of a raster, 1 m apart, of which only parts are read."""

    def __init__(self, arrays: dict[tuple[int, int], tuple[int, int, npt.NDArray[Any]]]) -> None:
        self._arrays = arrays

    @classmethod
    def read(
        cls, opened: Iterable[tuple[tuple[int, int, int, int], Any]], area: shapely.Geometry
    ) -> "Raster":
        """Of each tile, by its bounds, the part that an area is in."""
        import rasterio
        from rasterio.windows import Window

        arrays = {}
        for (west, south, east, north), open_it in opened:
            part = area.intersection(shapely.box(west, south, east, north))
            if part.is_empty:
                continue
            x0, y0, x1, y1 = part.bounds
            column, row = int(x0 - west), int(north - y1)
            size = (math.ceil(x1 - west) - column, math.ceil(north - y0) - row)
            with open_it() as source:
                assert isinstance(source, rasterio.DatasetReader)
                arrays[west, north] = (
                    column,
                    row,
                    source.read(1, window=Window(column, row, *size)),
                )
        return cls(arrays)

    def __call__(self, points: Array) -> Array:
        """The sample that each point is in, and NaN where there is none."""
        found = np.full(len(points), np.nan)
        for (west, north), (column, row, values) in self._arrays.items():
            x = np.floor(points[:, 0] - west).astype(int) - column
            y = np.floor(north - points[:, 1]).astype(int) - row
            inside = (x >= 0) & (y >= 0) & (x < values.shape[1]) & (y < values.shape[0])
            found[inside] = values[y[inside], x[inside]]
        return found


def load(
    data: Path,
    tiles: Sequence[str],
    roads: Sequence[Road],
    area: shapely.Geometry,
    reconstruction: str = "present",
) -> Ground:
    """What a build has beside some roads, and the lidar there."""
    import rasterio

    built = data / f"work/reconstruct/reconstruction={reconstruction}"
    others, buildings, hedges = [], [], []
    public = {each.id for each in roads}
    strengths, codes = [], []
    for name in tiles:
        bounds = parse_tile(name).bounds
        for line in tables.read(
            built / f"centrelines/tile={name}/centrelines.parquet", tables.Centreline
        ):
            key = f"{line.way}:{line.part}"
            if key not in public and line.class_ in ("way.road.service", "way.track"):
                others.append(Road(key, line.geometry, line.width))
        for solid in tables.read(built / f"solids/tile={name}/solids.parquet", tables.Solid):
            if solid.geometry.intersects(area):
                buildings.append(solid.geometry)
        for barrier in tables.read(
            built / f"barriers/tile={name}/barriers.parquet", tables.Barrier
        ):
            if barrier.class_ == "barrier.hedge" and barrier.geometry.intersects(area):
                hedges.append(barrier.geometry.buffer(float(np.median(barrier.widths)) / 2))
        archives = sorted((data / f"source/ea/{PRODUCTS['intensity'].id}").glob(f"*/{name}.zip"))
        if archives:
            strengths.append((bounds, lambda path=archives[-1]: zipped_raster(path)))
        raster = built / f"classes/tile={name}/classes.tif"
        if raster.is_file():
            codes.append((bounds, lambda path=raster: rasterio.open(path)))
    return Ground(
        roads,
        others,
        buildings,
        hedges,
        Raster.read(strengths, area) if strengths else None,
        Raster.read(codes, area) if codes else None,
    )
