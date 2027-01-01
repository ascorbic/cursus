"""Way profiles: centrelines in three dimensions, and the ground smoothed along them.

Every height here is a fixed function of the shaped terrain near one place, or lies between two
that are, so nothing depends on which tile is being built or on the rest of the network.
"""

from collections import Counter
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from itertools import pairwise

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import heights, rasters, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.rasters import Box, Mosaic, write_raster
from cursus_pipeline.tables import Centreline, GraphEdge, Station, Version, polygons
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, coverage_key, ground_key
from cursus_pipeline.terrain_edits import shaped_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.waygraph import graph_key

type Metres = NDArray[np.float64]


@dataclass(frozen=True)
class Profiles:
    """How ways shape the ground. Distances are in metres. All provisional."""

    # Width by class, because no source has widths.
    widths: Mapping[str, float] = field(
        default_factory=lambda: {
            "way.road.major": 7.5,
            "way.road.minor": 5.5,
            "way.road.service": 4.0,
            "way.track": 3.0,
            "way.path": 1.5,
        }
    )
    # The height at a point of a centreline is the mean of the terrain within this distance.
    radius: float = 3.0
    # The longest gap between points along a centreline.
    spacing: float = 5.0
    # How many times each point is moved half way to the line between its neighbours.
    passes: int = 10
    # Over this distance beyond its edge, a way blends back into the ground. With the cap, it
    # limits the gradient that is added, to 1.5 times the cap over the shoulder.
    shoulder: float = 2.0
    # The most that the ground may change.
    cap: float = 0.3
    # How far inside the edge of a site the change has faded to nothing.
    site_fade: float = 5.0

    def params(self) -> dict[str, Json]:
        return asdict(self)


PROFILES = Profiles()


def is_on_ground(bridge: object, tunnel: object, layer: object) -> bool:
    """Whether a way lies on the ground, and not over or under something."""
    return not (bridge or tunnel or layer)


# Centrelines.


def _mean_height(terrain: Mosaic, easting: float, northing: float, radius: float) -> float:
    """Mean of the terrain within a distance of a point. NaN if there is none."""
    box = Box.around((easting, northing, easting, northing), radius)
    samples = terrain.read(box).astype(np.float64)
    x, y = box.positions()
    square = (x[None, :] - easting) ** 2 + (y[:, None] - northing) ** 2
    near = samples[(square <= radius**2) & np.isfinite(samples)]
    return float(near.mean()) if near.size else np.nan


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


def smooth(along: Metres, metres: Metres, passes: int) -> Metres:
    """Smooth heights along an edge, leaving its two ends where they are.

    Heights next to a gap in the terrain stay where they are too.
    """
    metres = metres.copy()
    before, after = np.diff(along)[:-1], np.diff(along)[1:]
    span = np.where(before + after > 0, before + after, np.nan)
    for _ in range(passes):
        between = (metres[:-2] * after + metres[2:] * before) / span
        middle = metres[1:-1]
        metres[1:-1] = np.where(np.isfinite(between), (middle + between) / 2, middle)
    return metres


def centreline(edge: GraphEdge, terrain: Mosaic, options: Profiles) -> Centreline:
    places = _places(edge, options.spacing)
    points = np.array([place[:2] for place in places])
    along = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(points, axis=0).T))])
    on_ground = is_on_ground(edge.bridge, edge.tunnel, edge.layer)
    shapes_terrain = on_ground and edge.class_ != "way.path"
    if on_ground:
        metres = np.array([_mean_height(terrain, x, y, options.radius) for x, y in points])
        if shapes_terrain:
            metres = smooth(along, metres, options.passes)
    else:
        # A bridge or a tunnel goes straight from one end to the other.
        first, last = (
            _mean_height(terrain, x, y, options.radius) for x, y in (points[0], points[-1])
        )
        metres = first + (last - first) * along / along[-1]
    return Centreline(
        way=edge.way,
        part=edge.part,
        class_=edge.class_,
        width=options.widths[edge.class_],
        shapes_terrain=shapes_terrain,
        stations=tuple(
            Station(x, y, float(height) if np.isfinite(height) else None, node)
            for (x, y, node), height in zip(places, metres, strict=True)
        ),
        geometry=edge.geometry,
        owner_tile=edge.owner_tile,
    )


def centreline_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/centrelines"
    return f"{within}/tile={tile.ea_name}/centrelines.parquet"


def centreline_task(
    reconstruction: str, tile: Tile, sources: Collection[Tile], options: Profiles = PROFILES
) -> Task:
    """Give heights to the ways that a tile owns. `sources` are the tiles that they reach."""
    names = {each: each.ea_name.lower() for each in sorted(sources)}

    def run(context: TaskContext) -> dict[str, Json]:
        with Mosaic({each: context.input(name) for each, name in names.items()}) as terrain:
            lines = [
                centreline(edge, terrain, options)
                for edge in tables.read(context.input("edges"), GraphEdge)
            ]
        tables.write(context.output(centreline_key(reconstruction, tile)), Centreline, lines)
        return {"edges": len(lines)}

    return Task(
        name="reconstruct-centrelines",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params=options.params(),
        inputs={
            "edges": graph_key(reconstruction, "edges", tile),
            **{name: shaped_key(reconstruction, each) for each, name in names.items()},
        },
        outputs=[centreline_key(reconstruction, tile)],
        run=run,
        modules=[rasters, tables, tile_grid],
    )


# The ground along them.


def _nearest(
    line: Centreline, box: Box, reach: float
) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    """For each sample of a box: the distance to a centreline, and its height where it is nearest.

    Samples further than `reach` from it have an infinite distance.
    """
    distance = np.full((box.rows, box.columns), np.inf)
    height = np.zeros_like(distance)
    for start, end in pairwise(line.stations):
        if start.height is None or end.height is None:
            continue
        x, y = (start.easting, end.easting), (start.northing, end.northing)
        here = box.overlap(Box.around((min(x), min(y), max(x), max(y)), reach))
        if here is None:
            continue
        eastings, northings = here.positions()
        east, north = eastings[None, :] - x[0], northings[:, None] - y[0]
        dx, dy = x[1] - x[0], y[1] - y[0]
        square = dx * dx + dy * dy
        share = np.clip((east * dx + north * dy) / square, 0, 1) if square else np.zeros(1)
        away = np.sqrt((east - share * dx) ** 2 + (north - share * dy) ** 2)
        part = here.within(box)
        closer = (away < distance[part]) & (away < reach)
        distance[part] = np.where(closer, away, distance[part])
        level = start.height + share * (end.height - start.height)
        height[part] = np.where(closer, level, height[part])
    return distance, height


@dataclass
class Smoothed:
    """How far the ground has been changed, for the record."""

    # Samples where a way asked for more than the cap, by way.
    capped: Counter[str] = field(default_factory=Counter)
    changed: int = 0


def along_ways(
    surface: Metres,
    box: Box,
    lines: Iterable[Centreline],
    sites: Sequence[shapely.Polygon],
    options: Profiles,
    found: Smoothed,
) -> Metres:
    """Flatten the ground across every way in a box.

    Where ways run together, each counts in proportion to how near it is. `lines` must always be
    in the same order, because adding in another order can change the last digit.
    """
    total, weight = np.zeros_like(surface), np.zeros_like(surface)
    for line in lines:
        half = line.width / 2
        reach = half + options.shoulder
        here = box.overlap(Box.around(line.geometry.bounds, reach))
        if here is None or not line.shapes_terrain:
            continue
        distance, height = _nearest(line, here, reach)
        out = np.clip((distance - half) / options.shoulder, 0, 1)
        share = 1 - out * out * (3 - 2 * out)
        part = here.within(box)
        wanted = np.where(share > 0, height - surface[part], 0)
        over = int((np.abs(wanted) > options.cap).sum())
        if over:
            found.capped[line.way] += over
        change = np.clip(wanted, -options.cap, options.cap)
        # No terrain is not a height to work from.
        share = np.where(np.isfinite(change), share, 0)
        total[part] += share * share * np.nan_to_num(change)
        weight[part] += share
    touched = weight > 0
    change = np.divide(total, weight, out=np.zeros_like(total), where=touched)
    if sites and touched.any():
        eastings, northings = box.positions()
        for site in sites:
            here = box.overlap(Box.around(site.bounds))
            if here is None:
                continue
            rows, columns = np.nonzero(touched[here.within(box)])
            rows, columns = rows + here.south - box.south, columns + here.west - box.west
            points = shapely.points(eastings[columns], northings[rows])
            inside = shapely.covers(site, points)
            depth = np.where(inside, shapely.distance(site.exterior, points), 0)
            change[rows, columns] *= 1 - np.clip(depth / options.site_fade, 0, 1)
    found.changed += int((change != 0).sum())
    return surface + change


def ground_task(
    reconstruction: str, tile: Tile, owners: Collection[Tile], options: Profiles = PROFILES
) -> Task:
    """Finish the terrain of a tile. `owners` are the tiles whose ways come near it."""
    edited = Reconstruction(reconstruction, edited=True)
    ground, covered = ground_key(edited, tile), coverage_key(edited, tile)
    names = {each: f"ways_{each.ea_name.lower()}" for each in sorted(owners)}

    def run(context: TaskContext) -> dict[str, Json]:
        lines = [
            line
            for line in tables.read_all(
                (context.input(each) for each in names.values()), Centreline
            )
            if tables.touches(line.geometry, tile)
        ]
        lines.sort(key=lambda each: (each.way, each.part))
        sites = [
            polygon
            for site in tables.read(context.input("sites"), Version)
            for polygon in polygons(site.geometry)
        ]
        found = Smoothed()
        path = context.output(ground)
        with Mosaic({tile: context.input("shaped")}) as shaped:

            def finish(box: Box) -> Metres:
                surface = shaped.read(box).astype(np.float64)
                return along_ways(surface, box, lines, sites, options, found)

            write_raster(path, tile, "float32", np.nan, finish)
        coverage = heights.coverage(rasters.valid_samples(path), tile)
        context.output(covered).write_bytes(heights.canonical_json(coverage))
        return {
            "runtime_tiles": len(coverage),
            "smoothed_samples": found.changed,
            "capped": dict(found.capped),
        }

    return Task(
        name="reconstruct-ground",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params=options.params(),
        inputs={
            "shaped": shaped_key(reconstruction, tile),
            "sites": feature_key(reconstruction, "site", tile, "touches"),
            **{name: centreline_key(reconstruction, each) for each, name in names.items()},
        },
        outputs=[ground, covered],
        run=run,
        modules=[heights, rasters, tables, tile_grid],
    )
