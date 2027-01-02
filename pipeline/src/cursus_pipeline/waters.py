"""The water of a tile, on the lattice: which samples it covers, how high it is there and how deep.

That says where the channel is cut in the ground, what has the class of water, and what surface is
published. `water_courses` has where the water runs and how high it is.
"""

import json
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import heights, rasters, tables, water_courses, way_widths
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.decks import decks_key, slabs_key
from cursus_pipeline.rasters import Box
from cursus_pipeline.tables import Deck, Slab, Version
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.water_courses import FLOW, Channel, Channels, Flow, Waters, courses_key
from cursus_pipeline.way_widths import Widths, width_of

type Metres = NDArray[np.float64]
type Mask = NDArray[np.bool_]

# What a sample of a tile is.
BANK, WATER, CROSSED = 0, 1, 2
CELLS = np.dtype(
    [
        ("row", "<i2"),
        ("column", "<i2"),
        # Which of the stretches of water of the tile it is.
        ("channel", "<u2"),
        # `BANK` for ground beside the water, `WATER`, or `CROSSED` where a way covers it.
        ("what", "u1"),
        ("level", "<f4"),
        # How far down the bed is made, if the ground is not lower. 0 on a bank.
        ("depth", "<f4"),
        # Which way it runs: east and north, or both 0 if it is still.
        ("east", "<f4"),
        ("north", "<f4"),
    ]
)
type Cells = NDArray[Any]


def waters_key(reconstruction: str, tile: Tile) -> str:
    return f"work/reconstruct/reconstruction={reconstruction}/waters/tile={tile.ea_name}/water.npz"


def read_cells(path: Path) -> tuple[Cells, list[dict[str, Any]]]:
    """The samples of a tile with water or a bank, and the stretches of water that they are of."""
    with np.load(path) as found:
        return found["cells"], json.loads(str(found["channels"]))


def lay(tile: Tile, channels: Sequence[Channel], covered: shapely.Geometry,
        fords: shapely.Geometry, options: Flow = FLOW) -> Cells:  # fmt: skip
    """The samples of a tile that are water, or beside it.

    `covered` is where a way is on the ground, so that the water passes beneath it in a pipe, and
    `fords` is where one goes through the water.
    """
    whole = rasters.tile_box(tile)
    best = np.zeros((tile_grid.TILE_SIZE, tile_grid.TILE_SIZE), dtype=CELLS)
    taken = np.zeros(best.shape, dtype=np.uint8)
    # How far each sample is from the course that it goes by.
    nearest = np.full(best.shape, np.inf, dtype=np.float32)
    shapely.prepare(covered)
    shapely.prepare(fords)
    for number, channel in enumerate(channels):
        room = options.margin + 1
        for shape in tables.polygons(channel.shape):
            bounds = shape.bounds
            box = Box.around(bounds, room).overlap(whole)
            if box is None:
                continue
            mask = rasters.burn(tile, [(shape, 1)], room) == 1
            part = Box(whole.west - room, whole.south - room, *(each + 2 * room for each in
                       (whole.columns, whole.rows)))  # fmt: skip
            inside = mask[box.within(part)]
            beside = np.zeros_like(inside)
            # Out by a sample at a time, corners as well.
            wide = mask
            for _ in range(options.margin):
                wide = _grown(wide)
            beside = wide[box.within(part)] & ~inside
            here = taken[box.within(whole)]
            # Where two waters meet, the one that is mapped there counts before the bank of another.
            # Courses that share an outline have the part of it that is nearest to each.
            new = inside | (beside & (here < 2))
            rows, columns = np.nonzero(new)
            if not rows.size:
                continue
            eastings, northings = box.positions()
            points = np.column_stack([eastings[columns], northings[rows]])
            level, ahead, away = channel.at(points)
            at = rows + box.south - whole.south, columns + box.west - whole.west
            wet = inside[rows, columns]
            closer = (wet & (taken[at] < 2)) | (away.astype(np.float32) < nearest[at])
            rows, columns, points = rows[closer], columns[closer], points[closer]
            level, ahead, away = level[closer], ahead[closer], away[closer]
            if not rows.size:
                continue
            places = shapely.points(points)
            cells = np.zeros(len(points), dtype=CELLS)
            cells["row"] = rows + box.south - whole.south
            cells["column"] = columns + box.west - whole.west
            cells["channel"], cells["level"] = number, level
            cells["east"], cells["north"] = ahead.T
            wet = inside[rows, columns]
            out = shapely.distance(shape.boundary, places)
            wide_here = 2 * _half_width(shape)
            deepest = min(options.deepest, max(options.shallowest, options.share * wide_here))
            depth = np.minimum(deepest, options.edge + options.slope * out)
            forded = shapely.contains_xy(fords, *points.T)
            cells["depth"] = np.where(wet, np.where(forded, options.ford, depth), 0)
            crossed = shapely.contains_xy(covered, *points.T) & ~forded
            cells["what"] = np.where(crossed, CROSSED, np.where(wet, WATER, BANK))
            best[cells["row"], cells["column"]] = cells
            taken[cells["row"], cells["column"]] = np.where(wet, 2, 1)
            nearest[cells["row"], cells["column"]] = away
    found: Cells = best[taken > 0]
    return found


def _half_width(shape: shapely.Polygon) -> float:
    """Half of how wide a long shape is, more or less: its area over the length of one side."""
    return float(shape.area / max(shape.length, 1e-9))


def _grown(mask: Mask) -> Mask:
    wide = mask.copy()
    wide[1:] |= mask[:-1]
    wide[:-1] |= mask[1:]
    grown = wide.copy()
    grown[:, 1:] |= wide[:, :-1]
    grown[:, :-1] |= wide[:, 1:]
    return grown


def crossings(
    ways: Iterable[Version],
    decks: Iterable[Deck],
    slabs: Iterable[Slab],
    channels: Sequence[Channel],
    widths: Widths,
) -> tuple[shapely.Geometry, shapely.Geometry, dict[str, list[str]]]:
    """Where ways cover water, where they go through it, and how each way crosses."""
    shapes = [each.shape for each in channels]
    water = shapely.union_all(shapes)
    spans = {way for slab in slabs for way in slab.carries}
    filled = [deck.geometry for deck in decks if deck.treatment == "fill"]
    decked = shapely.union_all([slab.geometry for slab in slabs])
    covered, fords = [], []
    found: dict[str, list[str]] = {"deck": [], "ford": [], "pipe": []}
    for way in sorted(ways, key=lambda each: each.feature):
        if way.attrs.get("tunnel") or not way.geometry.intersects(water):
            continue
        ground = way.geometry.buffer(width_of(way, widths) / 2 + 0.5, cap_style="flat")
        if way.attrs.get("ford"):
            fords.append(ground)
            found["ford"].append(way.feature)
            continue
        if way.feature in spans:
            found["deck"].append(way.feature)
            # Another stretch of the same way may cross other water.
            ground = ground.difference(decked.buffer(2))
            if not ground.intersects(water):
                continue
        found["pipe"].append(way.feature)
        covered.append(ground)
    return (
        shapely.union_all([*covered, *filled]),
        shapely.union_all(fords),
        found,
    )


def waters_task(
    reconstruction: str, tile: Tile, widths: Widths = way_widths.WIDTHS, options: Flow = FLOW
) -> Task:
    """Lay out the water of a tile."""
    key = waters_key(reconstruction, tile)

    def run(context: TaskContext) -> dict[str, Json]:
        area = shapely.box(*tile.bounds).buffer(options.margin + 2, join_style="mitre")
        channels = Channels(Waters.read(context.input("courses"))).near(area)
        covered, fords, how = crossings(
            tables.read(context.input("ways"), Version),
            tables.read(context.input("decks"), Deck),
            tables.read(context.input("slabs"), Slab),
            channels,
            widths,
        )
        cells = lay(tile, channels, covered, fords, options)
        names = [{"id": each.id, "name": each.name, "kind": each.kind, "flow": each.flow}
                 for each in channels]  # fmt: skip
        np.savez_compressed(context.output(key), cells=cells,
                            channels=np.array(json.dumps(names)))  # fmt: skip
        return {
            "samples": int((cells["what"] == WATER).sum()),
            "crossings": {kind: list(each) for kind, each in how.items()},
        }

    return Task(
        name="reconstruct-waters",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={**options.params(), "way_widths": dict(widths)},
        inputs={
            "courses": courses_key(reconstruction),
            "ways": feature_key(reconstruction, "way", tile, "touches"),
            "decks": decks_key(reconstruction, tile),
            "slabs": slabs_key(reconstruction, tile),
        },
        outputs=[key],
        run=run,
        modules=[heights, rasters, tables, tile_grid, water_courses, way_widths],
    )


def carve(ground: Metres, box: Box, tile: Tile, cells: Cells, options: Flow = FLOW) -> Metres:
    """Cut the channel out of the ground, and raise the banks that are below the water."""
    whole = rasters.tile_box(tile)
    rows = cells["row"] + whole.south - box.south
    columns = cells["column"] + whole.west - box.west
    here = (rows >= 0) & (rows < box.rows) & (columns >= 0) & (columns < box.columns)
    rows, columns, cells = rows[here], columns[here], cells[here]
    found = ground.copy()
    before = ground[rows, columns]
    wet, bank = cells["what"] == WATER, cells["what"] == BANK
    level = cells["level"].astype(np.float64)
    after = np.where(wet, np.minimum(before, level - cells["depth"]), before)
    after = np.where(bank, np.maximum(before, level + options.bank), after)
    found[rows, columns] = np.where(np.isfinite(before), after, before)
    return found


def wet_samples(tile: Tile, cells: Cells) -> Mask:
    """Which samples of a tile are water in the open, or under a deck."""
    found = np.zeros((tile_grid.TILE_SIZE, tile_grid.TILE_SIZE), dtype=np.bool_)
    wet = cells[cells["what"] == WATER]
    found[wet["row"], wet["column"]] = True
    return found
