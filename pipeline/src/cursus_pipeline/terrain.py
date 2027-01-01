"""The terrain path: from mirrored lidar to baked height tiles.

Observe and reconstruct have one task per source tile. Bake has one per block: a level 4 tile with
everything below it, about 4 km across. Blocks nest exactly in the quadtree, so each runtime tile
belongs to one, and a block with its apron touches at most four source tiles. Levels 5 to 8 are one
more task over the whole area, which reads the level 4 tiles instead of any source tile.

Reconstruct records which runtime tiles each source tile has data for. That decides what bake
declares as outputs, because a runtime tile with no data is not written.
"""

import json
import os
import re
import shutil
import zipfile
from collections.abc import Callable, Collection, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import rasterio
import rasterio.shutil
from numpy.typing import NDArray
from rasterio.transform import from_origin
from rasterio.windows import Window

from cursus_pipeline import heights
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.ea_lidar import DESTINATION, PRODUCTS, Survey, mirrored
from cursus_pipeline.errors import CursusError, TaskError
from cursus_pipeline.heights import HeightError, Patch, TileId
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Json, Result, Task, TaskContext, completed, run_task
from cursus_pipeline.tiles import TILE_SIZE, Tile, area_tiles, parse_tile

BLOCK_LEVEL = 4
TOP = TileId(heights.LEVELS - 1, 0, 0)

# Rasters are read and written this many rows at a time, which is also their block size.
STRIP = 512

type Report = Callable[[str, Result], None]


class TerrainError(CursusError):
    """A stage was asked for before what it needs was ready."""


@dataclass(frozen=True)
class Reconstruction:
    """A named version of the world.

    `edits` are the changes it makes to the measured terrain, in the order they apply. They go into
    the key of every tile's task, so once there are any, pass a task only those that touch its tile.
    """

    name: str
    edits: tuple[Mapping[str, Json], ...] = ()


RECONSTRUCTIONS = {"present": Reconstruction("present")}


@dataclass(frozen=True)
class Build:
    """What runtime tiles are made for."""

    reconstruction: Reconstruction
    game: str
    style: str

    def __post_init__(self) -> None:
        for name in (self.reconstruction.name, self.game, self.style):
            if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", name):
                raise TerrainError(f"{name!r} is not a valid name: use a-z, 0-9, - and _")

    @property
    def scope(self) -> dict[str, str]:
        return {"game": self.game, "style": self.style, "reconstruction": self.reconstruction.name}

    def key(self, tile: TileId) -> str:
        scope = "/".join(f"{name}={value}" for name, value in self.scope.items())
        return f"runtime/{scope}/heights/{tile.level}/{tile.x}/{tile.y}{heights.SUFFIX}"


# Observe: the measured terrain, as a cloud-optimised GeoTIFF.


def surveys(store: LayeredStore) -> dict[Tile, Survey]:
    """The most recent mirrored terrain survey of each tile of the area."""
    area = set(area_tiles())
    found = [each for each in mirrored(store) if each.product == PRODUCTS["dtm"]]
    return {
        each.tile: each
        for each in sorted(found, key=lambda each: (each.tile, each.year))
        if each.tile in area
    }


def mirrored_key(survey: Survey) -> str:
    return DESTINATION.format(product=survey.product.id, year=survey.year, tile=survey.tile.ea_name)


def measured_key(survey: Survey) -> str:
    return f"work/terrain/measured/tile={survey.tile.ea_name}/year={survey.year}/dtm.tif"


def observe_task(survey: Survey) -> Task:
    return Task(
        name="observe-terrain",
        version="1",
        scope={"tile": survey.tile.ea_name},
        params={"year": survey.year},
        inputs={"dtm": mirrored_key(survey)},
        outputs=[measured_key(survey)],
        run=lambda context: _observe(context, survey),
        modules=[tile_grid],
    )


def _observe(context: TaskContext, survey: Survey) -> dict[str, Json]:
    archive = context.input("dtm")
    with zipfile.ZipFile(archive) as opened:
        rasters = [name for name in opened.namelist() if name.lower().endswith((".tif", ".tiff"))]
    if len(rasters) != 1:
        raise TaskError(f"expected one raster in {archive.name}, found {rasters}")
    west, _, _, north = survey.tile.bounds
    profile = {
        "width": TILE_SIZE,
        "height": TILE_SIZE,
        "count": 1,
        "dtype": "float32",
        "crs": "EPSG:27700",
        "transform": from_origin(west, north, 1, 1),
        "nodata": np.nan,
    }
    # The COG driver can only copy, so the raster is first written out plainly.
    plain = context.workspace / "plain.tif"
    missing, low, high = 0, np.inf, -np.inf
    with (
        rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_PAM_ENABLED=False),
        rasterio.open(f"/vsizip/{{{archive}}}/{rasters[0]}", driver="GTiff") as source,
    ):
        if source.shape != (TILE_SIZE, TILE_SIZE):
            raise TaskError(f"{rasters[0]} is {source.shape}, not {TILE_SIZE} samples square")
        with rasterio.open(
            plain, "w", driver="GTiff", tiled=True, blockxsize=STRIP, blockysize=STRIP, **profile
        ) as target:
            for window in _strips():
                strip = source.read(1, window=window).astype(np.float32)
                valid = np.isfinite(strip)
                if source.nodata is not None:
                    valid &= strip != source.nodata
                strip[~valid] = np.nan
                target.write(strip, 1, window=window)
                missing += int(strip.size - valid.sum())
                if valid.any():
                    low, high = min(low, strip[valid].min()), max(high, strip[valid].max())
        rasterio.shutil.copy(
            plain,
            context.output(measured_key(survey)),
            driver="COG",
            blocksize=STRIP,
            overview_resampling="average",
            compress="deflate",
            predictor="floating_point",
        )
    plain.unlink()
    return {
        "nodata_share": missing / TILE_SIZE**2,
        "min": float(low) if np.isfinite(low) else None,
        "max": float(high) if np.isfinite(high) else None,
    }


def _strips(first: int = 0, last: int = TILE_SIZE - 1) -> Iterator[Window]:
    """Windows of whole blocks that cover a range of raster rows."""
    for row in range(first // STRIP * STRIP, last + 1, STRIP):
        yield Window(0, row, TILE_SIZE, min(STRIP, TILE_SIZE - row))


# Reconstruct: the terrain of one version of the world.


def _reconstructed(reconstruction: Reconstruction, tile: Tile) -> str:
    return f"work/terrain/reconstruction={reconstruction.name}/tile={tile.ea_name}"


def ground_key(reconstruction: Reconstruction, tile: Tile) -> str:
    return f"{_reconstructed(reconstruction, tile)}/ground.tif"


def coverage_key(reconstruction: Reconstruction, tile: Tile) -> str:
    return f"{_reconstructed(reconstruction, tile)}/coverage.json"


def reconstruct_task(survey: Survey, reconstruction: Reconstruction) -> Task:
    tile = survey.tile
    ground, covered = ground_key(reconstruction, tile), coverage_key(reconstruction, tile)

    def run(context: TaskContext) -> dict[str, Json]:
        if reconstruction.edits:
            raise TaskError("terrain edits cannot be applied yet")
        path = context.output(ground)
        shutil.copyfile(context.input("measured"), path)
        found = heights.coverage(_valid(path), tile)
        context.output(covered).write_bytes(heights.canonical_json(found))
        return {"runtime_tiles": len(found)}

    return Task(
        name="reconstruct-terrain",
        version="1",
        scope={"reconstruction": reconstruction.name, "tile": tile.ea_name},
        params={"edits": list(reconstruction.edits)},
        inputs={"measured": measured_key(survey)},
        outputs=[ground, covered],
        run=run,
        modules=[heights, tile_grid],
    )


def _valid(path: Path) -> NDArray[np.bool_]:
    """Which samples of a raster have data, in lattice order."""
    valid = np.empty((TILE_SIZE, TILE_SIZE), dtype=np.bool_)
    with rasterio.open(path) as raster:
        for window in _strips():
            rows = slice(window.row_off, window.row_off + window.height)
            valid[rows] = np.isfinite(raster.read(1, window=window))
    return valid[::-1]


def reconstructed_tiles(store: LayeredStore, reconstruction: Reconstruction) -> list[Tile]:
    """Source tiles that have terrain in a reconstruction."""
    prefix = f"work/terrain/reconstruction={reconstruction.name}"
    matches = (
        re.fullmatch(rf"{prefix}/tile=(\w+)/coverage\.json", info.key)
        for info in store.list(prefix)
    )
    return sorted(parse_tile(match[1]) for match in matches if match)


# Bake: runtime tiles.


@dataclass(frozen=True)
class Plan:
    """Every bake task of a build, given the source tiles that there are."""

    blocks: dict[TileId, Task]
    coarse: Task | None


def plan_bake(build: Build, covered: Mapping[Tile, Collection[TileId]]) -> Plan:
    """Lay out the tasks, given what each source tile covers."""
    tiles = {tile for each in covered.values() for tile in each}
    fine = [tile for tile in tiles if tile.level <= BLOCK_LEVEL]
    blocks = {
        block: _block_task(build, block, members, _sources(block, covered))
        for block, members in heights.group_by(fine, BLOCK_LEVEL).items()
    }
    coarse = sorted(tile for tile in tiles if tile.level > BLOCK_LEVEL)
    parts = sorted(tile for tile in tiles if tile.level == BLOCK_LEVEL)
    return Plan(blocks, _coarse_task(build, coarse, parts) if coarse else None)


def _sources(block: TileId, tiles: Collection[Tile]) -> list[Tile]:
    """Source tiles that a block or its apron reads, out of those there are."""
    patch_margin = heights.APRON << block.level
    west, south = (start - patch_margin for start in block.start)
    side = (heights.INTERVALS << block.level) + 2 * patch_margin
    found = []
    for tile in sorted(tiles):
        i, j = heights.source_start(tile)
        if west - TILE_SIZE < i <= west + side and south - TILE_SIZE < j <= south + side:
            found.append(tile)
    return found


def _block_task(build: Build, block: TileId, tiles: list[TileId], sources: list[Tile]) -> Task:
    def run(context: TaskContext) -> None:
        patch = Patch(block, base=0)
        for source in sources:
            try:
                _paste_ground(patch, context.input(source.ea_name.lower()), source)
            except HeightError as error:
                raise HeightError(f"{source.os_name}: {error}") from error
        _write_tiles(context, build, patch, tiles)

    return Task(
        name="bake-heights",
        version="1",
        scope=build.scope,
        params={"block": [block.x, block.y]},
        inputs={
            source.ea_name.lower(): ground_key(build.reconstruction, source) for source in sources
        },
        outputs=[build.key(tile) for tile in tiles],
        run=run,
        modules=[heights, tile_grid],
    )


def _paste_ground(patch: Patch, path: Path, source: Tile) -> None:
    """Copy into a patch the part of a source tile's terrain that it covers."""
    west, south = heights.source_start(source)
    top = south + TILE_SIZE - 1
    # Raster rows run north to south.
    first = max(0, top - (patch.south + len(patch.samples) - 1))
    last = min(TILE_SIZE - 1, top - patch.south)
    with rasterio.open(path) as raster:
        for window in _strips(first, last):
            samples = heights.encode(raster.read(1, window=window))[::-1]
            patch.paste(samples, west, top - (window.row_off + window.height - 1))


def _coarse_task(build: Build, tiles: list[TileId], parts: list[TileId]) -> Task:
    def name(part: TileId) -> str:
        return f"{part.level}_{part.x}_{part.y}"

    def run(context: TaskContext) -> None:
        patch = Patch(TOP, base=BLOCK_LEVEL)
        for part in parts:
            samples = heights.unpack(context.input(name(part)).read_bytes())
            inner = samples[heights.APRON : -heights.APRON, heights.APRON : -heights.APRON]
            patch.paste(inner, part.x * heights.INTERVALS, part.y * heights.INTERVALS)
        _write_tiles(context, build, patch, tiles)

    return Task(
        name="bake-heights-coarse",
        version="1",
        scope=build.scope,
        inputs={name(part): build.key(part) for part in parts},
        outputs=[build.key(tile) for tile in tiles],
        run=run,
        modules=[heights],
    )


def _write_tiles(context: TaskContext, build: Build, patch: Patch, tiles: list[TileId]) -> None:
    def write(tile: TileId) -> None:
        samples = patch.cut(tile)
        inner = samples[heights.APRON : -heights.APRON, heights.APRON : -heights.APRON]
        if (inner == heights.NO_DATA).all():
            raise TaskError(f"{tile} has no data, although a source tile says that it covers it")
        context.output(build.key(tile)).write_bytes(heights.pack(samples))

    # Brotli lets other threads run while it compresses, and takes nearly all of the time.
    with ThreadPoolExecutor(min(4, os.cpu_count() or 1)) as pool:
        for _ in pool.map(write, tiles):
            pass


# Running the stages.


class Stages:
    """Runs each stage over a store. Tasks whose result is still good are skipped."""

    def __init__(
        self, store: LayeredStore, report: Report, *, force: bool = False, verify: bool = False
    ) -> None:
        self._store = store
        self._report = report
        self._force = force
        self._verify = verify

    def _run(self, label: str, task: Task) -> None:
        # This check does not pull the inputs, so unchanged parts of the area cost no downloads.
        done = None if self._force or self._verify else completed(task, self._store)
        result = done or run_task(task, self._store, force=self._force, verify=self._verify)
        self._report(label, result)

    def _surveys(self, tiles: Collection[Tile] | None) -> list[Survey]:
        """The surveys of some tiles, or of all that are mirrored."""
        found = surveys(self._store)
        if tiles is None:
            if not found:
                raise TerrainError("no terrain is mirrored yet: see `cursus ingest ea-lidar`")
            return list(found.values())
        if missing := [tile.os_name for tile in tiles if tile not in found]:
            raise TerrainError(
                f"no terrain is mirrored for {', '.join(missing)}: it may be outside the area, or "
                "need `cursus ingest ea-lidar --product dtm`"
            )
        return [found[tile] for tile in dict.fromkeys(tiles)]

    def observe(self, tiles: Collection[Tile] | None = None) -> None:
        for survey in self._surveys(tiles):
            self._run(f"observe {survey.tile.os_name}", observe_task(survey))

    def reconstruct(
        self, reconstruction: Reconstruction, tiles: Collection[Tile] | None = None
    ) -> None:
        for survey in self._surveys(tiles):
            observed = observe_task(survey)
            self._require(
                [observed], f"{survey.tile.os_name} needs `cursus observe terrain` to be run"
            )
            label = f"reconstruct {survey.tile.os_name} {reconstruction.name}"
            self._run(label, reconstruct_task(survey, reconstruction))

    def plan(self, build: Build) -> Plan:
        """The bake tasks for all the terrain there is, having checked that it is up to date."""
        found = surveys(self._store)
        covered = {}
        for tile in reconstructed_tiles(self._store, build.reconstruction):
            advice = (
                f"the terrain of {tile.os_name} is out of date: run `cursus observe terrain` and "
                "`cursus reconstruct terrain` again"
            )
            if tile not in found:
                raise TerrainError(advice)
            survey = found[tile]
            tasks = [observe_task(survey), reconstruct_task(survey, build.reconstruction)]
            self._require(tasks, advice)
            with self._store.open(coverage_key(build.reconstruction, tile)) as stream:
                covered[tile] = [TileId(*each) for each in json.load(stream)]
        plan = plan_bake(build, covered)
        if not plan.blocks:
            raise TerrainError(f"there is no terrain for {build.reconstruction.name} yet")
        return plan

    def bake(
        self, build: Build, *, blocks: Collection[TileId] | None = None, coarse: bool = True
    ) -> None:
        """Bake some blocks or all of them, and then the coarse levels, which need every block."""
        plan = self.plan(build)
        for block, task in plan.blocks.items():
            if blocks is None or block in blocks:
                self._run(f"bake block {block.x},{block.y}", task)
        if coarse and plan.coarse:
            self._require_blocks(plan)
            self._run(f"bake levels {BLOCK_LEVEL + 1}-{TOP.level}", plan.coarse)

    def baked(self, build: Build) -> dict[TileId, str]:
        """Hashes of every tile of a finished bake."""
        plan = self.plan(build)
        results = self._require_blocks(plan)
        if plan.coarse:
            advice = "the coarse levels are out of date: bake them again"
            results += self._require([plan.coarse], advice)
        digests = {
            key: entry["sha256"]
            for result in results
            for key, entry in result.record["outputs"].items()
        }
        return {tile_of(key): digest for key, digest in digests.items()}

    def _require_blocks(self, plan: Plan) -> list[Result]:
        return [
            result
            for block, task in plan.blocks.items()
            for result in self._require(
                [task], f"block {block.x},{block.y} is out of date: bake it again"
            )
        ]

    def _require(self, tasks: Collection[Task], advice: str) -> list[Result]:
        results = [completed(task, self._store) for task in tasks]
        if any(result is None for result in results):
            raise TerrainError(advice)
        return [result for result in results if result]


def tile_of(key: str) -> TileId:
    """Which runtime tile a key is for."""
    level, x, y = key.removesuffix(heights.SUFFIX).split("/")[-3:]
    return TileId(int(level), int(x), int(y))
