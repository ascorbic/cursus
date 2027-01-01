"""Ground classes: what the ground is, at each sample of the terrain's lattice.

The class table here is the one that every reconstruction shares and that the manifest carries.
Codes are never reused or renumbered: only add to the end.

Coarse levels go by area. The sample of level L at a lattice position stands for the square of side
2^L around it, which holds its west and south edges but not the other two, so that each level 0
sample counts once. The class with the most samples there wins.
"""

import json
from collections.abc import Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import brotli
import numpy as np
from numpy.typing import NDArray

from cursus_pipeline import heights, rasters, tables, way_profiles
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.authored import Cover, Plan
from cursus_pipeline.errors import CursusError, TaskError
from cursus_pipeline.heights import APRON, INTERVALS, LEVELS, SIDE, TileId, source_start
from cursus_pipeline.rasters import Box, Mosaic, burn, write_raster
from cursus_pipeline.tables import Version
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import BLOCK_LEVEL, Build, Reconstruction, ground_key
from cursus_pipeline.tiles import TILE_SIZE, Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_profiles import PROFILES, is_on_ground

type Codes = NDArray[np.uint8]
# The coarsest samples stand for 65,536 others, which is one too many for 16 bits.
type Counts = NDArray[np.uint32]


@dataclass(frozen=True)
class GroundClass:
    code: int
    name: str
    # Which class wins where two cover as much of a coarse sample: the higher.
    priority: int


TABLE = (
    GroundClass(1, "building", 120),
    GroundClass(2, "tarmac", 110),
    GroundClass(3, "chalk_track", 100),
    GroundClass(4, "path", 90),
    GroundClass(5, "water", 80),
    GroundClass(6, "woodland", 70),
    GroundClass(7, "chalk_grassland", 60),
    GroundClass(8, "arable", 50),
    GroundClass(9, "grassland", 40),
    GroundClass(10, "scrub", 30),
    GroundClass(11, "bare_ground", 20),
    GroundClass(12, "built_up", 10),
)
CODES = {each.name: each.code for each in TABLE}
NO_DATA = 0
SUFFIX = ".u8.br"

# Counts for the coarsest levels are kept for blocks of this many samples a side, the largest
# power of two that divides a source tile.
COUNT_LEVEL = 3
COUNT_SIDE = TILE_SIZE >> COUNT_LEVEL

PAVED = frozenset({"asphalt", "concrete", "paved", "paving_stones", "sett", "chipseal"})


class ClassError(CursusError):
    """A ground class is not in the table, or a tile of them is the wrong shape."""


def code_of(name: str) -> int:
    if name not in CODES:
        raise ClassError(f"{name!r} is not a ground class: see classes.TABLE")
    return CODES[name]


def pack(codes: Codes) -> bytes:
    """Contents of a class tile file, from its samples and apron."""
    if codes.shape != (SIDE, SIDE) or codes.dtype != np.uint8:
        raise ClassError(f"a tile has {SIDE} x {SIDE} bytes, not {codes.shape}")
    packed: bytes = brotli.compress(codes.tobytes(), **heights.BROTLI)
    return packed


def unpack(content: bytes) -> Codes:
    return np.frombuffer(brotli.decompress(content), np.uint8).reshape(SIDE, SIDE)


# What covers the ground of a source tile.


def way_class(way: Version) -> str:
    """The class of a way's surface. Roads are paved unless they say otherwise."""
    surface = way.attrs.get("surface")
    if surface in PAVED or (surface is None and way.class_.startswith("way.road.")):
        return "tarmac"
    return "path" if way.class_ == "way.path" else "chalk_track"


def class_keys(reconstruction: str, tile: Tile) -> dict[str, str]:
    """Where a source tile's class raster is, with its counts and the runtime tiles it covers."""
    within = f"work/reconstruct/reconstruction={reconstruction}/classes/tile={tile.ea_name}"
    return {
        "classes": f"{within}/classes.tif",
        "counts": f"{within}/counts.npz",
        "coverage": f"{within}/coverage.json",
    }


def classes_task(
    plan: Plan, tile: Tile, cover: Sequence[Cover], widths: Mapping[str, float] = PROFILES.widths
) -> Task:
    """Classify a source tile: the fallback, then cover polygons, then ways, then buildings.

    `cover` is the cover polygons of a reconstruction whose classes come from those. A source of
    cover that is observed goes in the same place, below the ways.
    """
    edited = Reconstruction(plan.name, edited=True)
    keys = class_keys(plan.name, tile)
    near = [each for each in cover if tables.touches(each.geometry, tile)]
    for each in near:
        code_of(each.ground_class)

    def run(context: TaskContext) -> dict[str, Json]:
        ways = sorted(
            (
                way
                for way in tables.read(context.input("ways"), Version)
                if is_on_ground(*(way.attrs.get(name) for name in ("bridge", "tunnel", "layer")))
            ),
            # Where two meet, the one of higher priority is on top.
            key=lambda way: (-CODES[way_class(way)], way.feature),
        )
        codes = burn(
            tile,
            [
                *((each.geometry, code_of(each.ground_class)) for each in near),
                *((way.geometry.buffer(widths[way.class_] / 2), CODES[way_class(way)])
                  for way in ways),
                *(
                    (building.geometry, CODES["building"])
                    for building in tables.read(context.input("buildings"), Version)
                ),
            ],
        )  # fmt: skip
        valid = rasters.valid_samples(context.input("ground"))
        codes = np.where(codes == NO_DATA, np.uint8(code_of(plan.fallback)), codes)
        codes[~valid] = NO_DATA
        whole = rasters.tile_box(tile)
        write_raster(
            context.output(keys["classes"]),
            tile,
            "uint8",
            NO_DATA,
            lambda box: codes[box.within(whole)],
        )
        np.savez_compressed(context.output(keys["counts"]), **count_blocks(codes))
        covered = coverage(valid, tile)
        context.output(keys["coverage"]).write_bytes(heights.canonical_json(covered))
        found = np.bincount(codes.ravel(), minlength=len(TABLE) + 1)
        return {"samples": {each.name: int(found[each.code]) for each in TABLE}}

    return Task(
        name="reconstruct-classes",
        version="1",
        scope={"reconstruction": plan.name, "tile": tile.ea_name},
        params={
            "producer": plan.producers["classes"],
            "fallback": plan.fallback,
            "widths": dict(widths),
            "cover": [{"class": each.ground_class, "geometry": each.geometry.wkt} for each in near],
        },
        inputs={
            "ground": ground_key(edited, tile),
            "ways": feature_key(plan.name, "way", tile, "touches"),
            "buildings": feature_key(plan.name, "building", tile, "touches"),
        },
        outputs=list(keys.values()),
        run=run,
        modules=[heights, rasters, tables, tile_grid, way_profiles],
    )


def count_blocks(codes: Codes) -> dict[str, Any]:
    """How many samples of each class there are in each small block of a source tile."""
    size = 1 << COUNT_LEVEL
    return {
        str(each.code): (codes == each.code)
        .reshape(COUNT_SIDE, size, COUNT_SIDE, size)
        .sum(axis=(1, 3), dtype=np.uint8)
        for each in TABLE
        if (codes == each.code).any()
    }


def reach(level: int) -> int:
    """How far a sample of a level stands for, to the west and south of itself."""
    return (1 << level) >> 1


def coverage(valid: NDArray[np.bool_], tile: Tile) -> list[TileId]:
    """Runtime class tiles for which a source tile has data. Aprons do not count.

    There can be more of them than height tiles, as a coarse class stands for an area.
    """
    west, south = source_start(tile)
    found = []
    for level in range(LEVELS):
        span, before = INTERVALS << level, reach(level)
        # The last sample of a tile stands for this much beyond the tile's edge.
        after = before or 1
        for y in range(max(0, (south - after) // span), (south + TILE_SIZE + before) // span + 1):
            for x in range(max(0, (west - after) // span), (west + TILE_SIZE + before) // span + 1):
                rows, columns = (
                    slice(max(0, first - before), max(0, first + span + after))
                    for first in (y * span - south, x * span - west)
                )
                if valid[rows, columns].any():
                    found.append(TileId(level, x, y))
    return found


# Coarse levels.


@dataclass(frozen=True)
class Level:
    """The samples of one level over some area. Positions count steps of that level."""

    codes: Codes
    west: int
    south: int

    def cut(self, tile: TileId) -> Codes:
        """A tile with its apron. Samples outside the area are no data."""
        samples = np.full((SIDE, SIDE), NO_DATA, dtype=np.uint8)
        rows, columns = self.codes.shape
        here = Box(self.west, self.south, columns, rows)
        wanted = Box(tile.x * INTERVALS - APRON, tile.y * INTERVALS - APRON, SIDE, SIDE)
        if shared := here.overlap(wanted):
            samples[shared.within(wanted)] = self.codes[shared.within(here)]
        return samples


def vote(
    counts: Iterable[tuple[int, Counts]], base: int, west: int, south: int, top: int
) -> dict[int, Level]:
    """The levels above `base`, up to `top`, from how many samples of each class are in each block.

    A block is 2^base samples a side. `west` and `south` are where the first is, counted in
    blocks. Classes must come highest priority first, as the first to reach a count keeps it.
    """
    best: dict[int, tuple[Counts, Codes, int, int]] = {}
    for code, blocks in counts:
        column, row = west, south
        for level in range(base + 1, top + 1):
            # A sample stands for the four blocks that meet at it, and is at an even position. So
            # start at an odd one.
            pad = [(1 - at % 2, 0) for at in (row, column)]
            row, column = row - pad[0][0], column - pad[1][0]
            pad = [(first, (size + first) % 2)
                   for (first, _), size in zip(pad, blocks.shape, strict=True)]  # fmt: skip
            blocks = np.pad(blocks, pad)
            samples = _pairs(blocks)
            if level not in best:
                nothing = np.zeros_like(samples), np.zeros(samples.shape, dtype=np.uint8)
                best[level] = (*nothing, (column + 1) // 2, (row + 1) // 2)
            most, codes, _, _ = best[level]
            more = samples > most
            most[more], codes[more] = samples[more], code
            # Blocks twice the size start at even positions instead.
            blocks = _pairs(np.pad(blocks[1:, 1:], ((0, 1), (0, 1))))
            column, row = (column + 1) // 2, (row + 1) // 2
    return {level: Level(codes, x, y) for level, (_, codes, x, y) in best.items()}


def _pairs(blocks: Counts) -> Counts:
    """Add up two by two."""
    summed: Counts = blocks[::2, ::2] + blocks[1::2, ::2] + blocks[::2, 1::2] + blocks[1::2, 1::2]
    return summed


def by_priority() -> list[GroundClass]:
    return sorted(TABLE, key=lambda each: -each.priority)


def _votes_of(codes: Codes) -> Iterator[tuple[int, Counts]]:
    for each in by_priority():
        if (here := codes == each.code).any():
            yield each.code, here.astype(np.uint32)


# Bake.


def class_tile_key(build: Build, tile: TileId) -> str:
    return f"{build.prefix}/classes/{tile.level}/{tile.x}/{tile.y}{SUFFIX}"


def _write_tiles(
    context: TaskContext, build: Build, tiles: Iterable[TileId], levels: Mapping[int, Level]
) -> None:
    for tile in tiles:
        codes = levels[tile.level].cut(tile)
        if (codes[APRON:-APRON, APRON:-APRON] == NO_DATA).all():
            raise TaskError(f"{tile} has no class, although a source tile says that it covers it")
        context.output(class_tile_key(build, tile)).write_bytes(pack(codes))


def plan_classes(build: Build, covered: Mapping[Tile, Collection[TileId]]) -> dict[str, Task]:
    """The bake tasks by label, given what each source tile covers. The coarse one is last."""
    tiles = {tile for each in covered.values() for tile in each}
    fine = heights.group_by((tile for tile in tiles if tile.level <= BLOCK_LEVEL), BLOCK_LEVEL)
    tasks = {
        f"bake classes block {block.x},{block.y}": _block_task(build, block, members, covered)
        for block, members in fine.items()
    }
    if coarse := sorted(tile for tile in tiles if tile.level > BLOCK_LEVEL):
        label = f"bake classes levels {BLOCK_LEVEL + 1}-{LEVELS - 1}"
        tasks[label] = _coarse_task(build, coarse, sorted(covered))
    return tasks


def _block_task(
    build: Build, block: TileId, members: list[TileId], tiles: Collection[Tile]
) -> Task:
    # The apron of the coarsest level, and as far again as its samples stand for.
    margin = (APRON << block.level) + reach(block.level)
    west, south = block.start
    side = (INTERVALS << block.level) + 2 * margin
    box = Box(west - margin, south - margin, side, side)
    sources = {
        tile: tile.ea_name.lower() for tile in sorted(tiles) if box.overlap(rasters.tile_box(tile))
    }
    name = build.reconstruction.name

    def run(context: TaskContext) -> None:
        paths = {tile: context.input(each) for tile, each in sources.items()}
        with Mosaic(paths, "uint8", NO_DATA) as mosaic:
            codes = mosaic.read(box)
        levels = {
            0: Level(codes, box.west, box.south),
            **vote(_votes_of(codes), 0, box.west, box.south, block.level),
        }
        _write_tiles(context, build, members, levels)

    return Task(
        name="bake-classes",
        version="1",
        scope=build.scope,
        params={"block": [block.x, block.y]},
        inputs={each: class_keys(name, tile)["classes"] for tile, each in sources.items()},
        outputs=[class_tile_key(build, tile) for tile in members],
        run=run,
        modules=[heights, rasters, tile_grid],
    )


def _coarse_task(build: Build, members: list[TileId], tiles: list[Tile]) -> Task:
    name = build.reconstruction.name

    def run(context: TaskContext) -> None:
        def counts() -> Iterator[tuple[int, Counts]]:
            paths = {tile: context.input(tile.ea_name.lower()) for tile in tiles}
            for each in by_priority():
                if (found := _gather(paths, str(each.code))) is not None:
                    yield each.code, found

        _write_tiles(context, build, members, vote(counts(), COUNT_LEVEL, 0, 0, LEVELS - 1))

    return Task(
        name="bake-classes-coarse",
        version="1",
        scope=build.scope,
        inputs={tile.ea_name.lower(): class_keys(name, tile)["counts"] for tile in tiles},
        outputs=[class_tile_key(build, tile) for tile in members],
        run=run,
        modules=[heights, rasters, tile_grid],
    )


def _gather(paths: Mapping[Tile, Path], code: str) -> Counts | None:
    """The counts of one class over the whole area, or None if it is nowhere."""
    area: Counts | None = None
    for tile, path in paths.items():
        with np.load(path) as counts:
            if code not in counts:
                continue
            if area is None:
                size = (heights.HEIGHT >> COUNT_LEVEL, heights.WIDTH >> COUNT_LEVEL)
                area = np.zeros(size, dtype=np.uint32)
            column, row = (start >> COUNT_LEVEL for start in source_start(tile))
            area[row : row + COUNT_SIDE, column : column + COUNT_SIDE] = counts[code]
    return area


def read_coverage(path: Path) -> list[TileId]:
    return [TileId(*each) for each in json.loads(path.read_bytes())]
