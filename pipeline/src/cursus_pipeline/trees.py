"""Trees: found in the canopy height model for the present day, or scattered over cover polygons.

Both producers write the same table. A tree belongs to the source tile that it stands in.
"""

import hashlib
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass

import numpy as np
import rasterio
import shapely
from numpy.typing import NDArray

from cursus_pipeline import rasters, solids, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.authored import Cover, Plan
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.rasters import Box, Mosaic, burn, strip_boxes, tile_box
from cursus_pipeline.solids import STANDING
from cursus_pipeline.tables import TREE_TYPES, TreeColumns, Version
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.tiles import TILE_SIZE, Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_profiles import PROFILES


@dataclass(frozen=True)
class Detection:
    """What counts as a tree, in metres. All provisional."""

    lowest: float = 3.0
    # Higher than this is a mast or a fault.
    highest: float = 45.0
    # A tree is the highest thing within this many samples each way.
    window: int = 3
    # No tree stands this near a building or a standing stone.
    clearance: float = 2.0


DETECTION = Detection()

type Points = tuple[NDArray[np.float64], NDArray[np.float64], NDArray[np.float64]]


def maxima(canopy: NDArray[np.floating], window: int) -> NDArray[np.bool_]:
    """Samples higher than all those around them, leaving out a border of `window` samples.

    Of several neighbours that are equally high, the first from the south and then from the west
    counts, so the result does not depend on where the array starts.
    """
    samples = np.nan_to_num(canopy, nan=-1.0)
    rows, columns = samples.shape
    middle = samples[window : rows - window, window : columns - window]
    highest = np.ones(middle.shape, dtype=np.bool_)
    for dy in range(-window, window + 1):
        for dx in range(-window, window + 1):
            if dx == dy == 0:
                continue
            other = samples[window + dy : rows - window + dy, window + dx : columns - window + dx]
            earlier = (dy, dx) < (0, 0)
            highest &= middle > other if earlier else middle >= other
    return highest


def detect(tile: Tile, canopy: Mosaic, blocked: NDArray[np.uint8], options: Detection) -> Points:
    """Eastings, northings and heights of the trees that a canopy height model shows."""
    found: list[Points] = []
    whole, margin = tile_box(tile), options.window
    for box in strip_boxes(tile):
        wider = Box(
            box.west - margin, box.south - margin, box.columns + 2 * margin, box.rows + 2 * margin
        )
        samples = canopy.read(wider)
        here = samples[margin:-margin, margin:-margin]
        with np.errstate(invalid="ignore"):
            trees = (here >= options.lowest) & (here <= options.highest)
        trees &= maxima(samples, margin) & (blocked[box.within(whole)] == 0)
        rows, columns = np.nonzero(trees)
        eastings, northings = box.positions()
        found.append((eastings[columns], northings[rows], here[rows, columns].astype(np.float64)))
    return _join(found)


def _join(parts: Sequence[Points]) -> Points:
    first, second, third = (
        np.concatenate([part[index] for part in parts] or [np.empty(0)]) for index in range(3)
    )
    return first, second, third


def scatter(tile: Tile, cover: Cover) -> Points:
    """Trees over a cover polygon, one at random in each cell of a grid.

    Where a tree stands depends only on its cell and the polygon's name, so it is the same from
    whichever tile it is worked out.
    """
    assert cover.trees
    side = (10_000 / cover.trees.per_hectare) ** 0.5
    outline = shapely.box(*tile.bounds)
    shared = cover.geometry.intersection(outline)
    if shared.is_empty:
        return _join([])
    west, south, east, north = shared.bounds
    rows = []
    for row in range(int(south // side), int(north // side) + 1):
        for column in range(int(west // side), int(east // side) + 1):
            seed = hashlib.sha256(f"{cover.name}/{column}/{row}".encode()).digest()
            x, y, tall = (
                int.from_bytes(seed[start : start + 4], "big") / 2**32 for start in (0, 4, 8)
            )
            height = cover.trees.lowest + tall * (cover.trees.highest - cover.trees.lowest)
            rows.append(((column + x) * side, (row + y) * side, height))
    points = np.array(rows)
    west, south, east, north = tile.bounds
    inside = shapely.contains_xy(cover.geometry, points[:, 0], points[:, 1])
    inside &= (points[:, 0] >= west) & (points[:, 0] < east)
    inside &= (points[:, 1] >= south) & (points[:, 1] < north)
    chosen = points[inside]
    return chosen[:, 0], chosen[:, 1], chosen[:, 2]


def blocked_by(
    buildings: Iterable[Version],
    ways: Iterable[Version],
    sites: Iterable[Version],
    widths: Mapping[str, float],
    clearance: float,
) -> list[tuple[shapely.Geometry, int]]:
    """Where no tree can stand. The canopy height model shows buildings and stones too."""
    return [
        *((each.geometry.buffer(clearance), 1) for each in buildings),
        *((each.geometry.buffer(widths[each.class_] / 2), 1) for each in ways),
        *((each.geometry.buffer(clearance), 1) for each in sites if each.class_ in STANDING),
    ]


def trees_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/trees"
    return f"{within}/tile={tile.ea_name}/trees.parquet"


def trees_task(
    plan: Plan,
    tile: Tile,
    canopies: Mapping[Tile, Survey],
    cover: Sequence[Cover],
    options: Detection = DETECTION,
    widths: Mapping[str, float] = PROFILES.widths,
) -> Task:
    """Place the trees of a tile.

    `canopies` are the surveys of the tile and its neighbours that have a canopy height model, for
    a reconstruction that detects trees. `cover` is for one that generates them.
    """
    producer = plan.producers["vegetation"]
    names = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}
    wooded = [each for each in cover if each.trees and tables.touches(each.geometry, tile, 0)]

    def run(context: TaskContext) -> dict[str, Json]:
        buildings, ways, sites = (
            tables.read(context.input(name), Version) for name in ("building", "way", "site")
        )
        blocked = burn(tile, blocked_by(buildings, ways, sites, widths, options.clearance))
        if producer == "detected":
            with Mosaic({each: context.input(name) for each, name in names.items()}) as canopy:
                parts = [(detect(tile, canopy, blocked, options), 0)]
        else:
            parts = [
                (scatter(tile, each), TREE_TYPES.index(each.trees.type))
                for each in wooded
                if each.trees
            ]
        eastings, northings, tall = _join([points for points, _ in parts])
        kinds = np.concatenate(
            [np.full(len(points[0]), kind, dtype=np.uint8) for points, kind in parts]
            or [np.empty(0, dtype=np.uint8)]
        )
        rows = (northings - tile.northing).astype(np.int64)
        columns = (eastings - tile.easting).astype(np.int64)
        with rasterio.open(context.input("ground")) as raster:
            ground = raster.read(1)[::-1][rows, columns].astype(np.float64)
        kept = np.isfinite(ground) & (blocked[rows, columns] == 0)
        found: TreeColumns = {
            "easting": eastings[kept],
            "northing": northings[kept],
            "ground": ground[kept],
            "height": tall[kept],
            "crown": np.zeros(int(kept.sum())),
            "type": kinds[kept],
        }
        return {"trees": tables.write_trees(context.output(trees_key(plan.name, tile)), found)}

    edited = Reconstruction(plan.name, edited=True)
    return Task(
        name="reconstruct-trees",
        version="1",
        scope={"reconstruction": plan.name, "tile": tile.ea_name},
        params={
            "producer": producer,
            "options": asdict(options),
            "widths": dict(widths),
            "cover": [
                {
                    "name": each.name,
                    "trees": asdict(each.trees) if each.trees else None,
                    "geometry": each.geometry.wkt,
                }
                for each in wooded
            ],
        },
        inputs={
            "ground": ground_key(edited, tile),
            **{
                kind: feature_key(plan.name, kind, tile, "touches")
                for kind in ("building", "way", "site")
            },
            **{name: canopy_key(canopies[each]) for each, name in names.items()},
        },
        outputs=[trees_key(plan.name, tile)],
        run=run,
        modules=[rasters, solids, tables, tile_grid],
    )


def near(tile: Tile, tiles: Collection[Tile]) -> set[Tile]:
    """A tile and its neighbours, out of those there are."""
    return {
        each
        for each in tiles
        if max(abs(each.easting - tile.easting), abs(each.northing - tile.northing)) <= TILE_SIZE
    }
