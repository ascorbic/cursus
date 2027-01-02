"""The terrain path from mirrored ZIPs to published tiles, on invented terrain."""

import hashlib
import io
import json
import shutil
import zipfile
from collections.abc import Callable, Mapping
from functools import cache
from pathlib import Path

import numpy as np
import pytest
import rasterio
from boundaries import check_boundaries
from fakes import FakeS3Client
from numpy.typing import NDArray
from rasterio.io import MemoryFile
from rasterio.transform import from_origin

from cursus_pipeline import config, heights, terrain
from cursus_pipeline.cli import main
from cursus_pipeline.errors import DamagedObjectError
from cursus_pipeline.heights import NO_DATA, Samples, TileId
from cursus_pipeline.publish import Directory, blob_path, publish
from cursus_pipeline.store import LayeredStore, LocalStore, S3Store
from cursus_pipeline.tasks import Result
from cursus_pipeline.terrain import RECONSTRUCTIONS, Build, Reconstruction, Stages, TerrainError
from cursus_pipeline.tiles import TILE_SIZE, Tile, area_tiles, parse_tile

PRESENT = RECONSTRUCTIONS["present"]
BUILD = Build(PRESENT, "viewer", "plain")
SOURCE_NODATA = float(np.finfo(np.float32).min)

# Four source tiles that meet at lattice position (30000, 10000), in the middle of runtime tiles at
# every level. Only the samples near there have data, so that few runtime tiles are baked.
SW, SE, NW, NE = (parse_tile(name) for name in ("SU14SW", "SU14SE", "SU14NW", "SU14NE"))
WEST, EAST, SOUTH, NORTH = 29_850, 30_250, 9_900, 10_150


def surface(i: NDArray[np.int64], j: NDArray[np.int64]) -> NDArray[np.float32]:
    """Rough terrain that differs in every direction, with a bay in its edge."""
    metres = 60 + 0.01 * (i - WEST) + 0.023 * (j - SOUTH) + 3 * np.sin(i / 17) * np.cos(j / 29)
    metres += (i * 7919 + j * 104_729) % 13 * 0.004
    inside = (i >= WEST) & (i < EAST) & (j >= SOUTH) & (j < NORTH)
    bay = (i >= 29_900) & (i < 29_912) & (j < 9_990)
    heights_: NDArray[np.float32] = np.where(inside & ~bay, metres, np.nan).astype(np.float32)
    return heights_


def expected(tile: TileId, sources: tuple[Tile, ...]) -> Samples:
    """A runtime tile straight from the surface, apron included."""
    step = 1 << tile.level
    i, j = (start + step * np.arange(-1, 258) for start in tile.start)
    columns, rows = np.meshgrid(i, j)
    metres = surface(columns, rows)
    present = np.zeros(metres.shape, dtype=np.bool_)
    for source in sources:
        west, south = heights.source_start(source)
        present |= (
            (columns >= west)
            & (columns < west + TILE_SIZE)
            & (rows >= south)
            & (rows < south + TILE_SIZE)
        )
    return heights.encode(np.where(present, metres, np.nan))


@cache
def surface_zip(tile: Tile) -> bytes:
    west, south = heights.source_start(tile)
    columns, rows = np.meshgrid(west + np.arange(TILE_SIZE), south + np.arange(TILE_SIZE))
    return raster_zip(tile, surface(columns, rows))


def raster_zip(tile: Tile, metres: NDArray[np.float32]) -> bytes:
    """A ZIP as the service makes them, from heights in lattice order."""
    filled = np.where(np.isnan(metres), np.float32(SOURCE_NODATA), metres)[::-1]
    west, _, _, north = tile.bounds
    with MemoryFile() as memory:
        with memory.open(
            driver="GTiff",
            width=TILE_SIZE,
            height=TILE_SIZE,
            count=1,
            dtype="float32",
            crs="EPSG:27700",
            transform=from_origin(west, north, 1, 1),
            nodata=SOURCE_NODATA,
            compress="lzw",
            tiled=True,
        ) as raster:
            raster.write(filled, 1)
        content = memory.read()
    name = f"DTM_{tile.ea_name}_P_1_20210404_20210404"
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as opened:
        opened.writestr(f"{name}.tfw", "1")
        opened.writestr(f"{name}.tif", content)
    return archive.getvalue()


def mirror(store: LayeredStore, tile: Tile, content: bytes | None = None, year: int = 2021) -> None:
    key = f"source/ea/national_lidar_programme_dtm/{year}/{tile.ea_name}.zip"
    path = store.local.path(key)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(surface_zip(tile) if content is None else content)


class Log:
    """Collects what each task did."""

    def __init__(self) -> None:
        self.results: dict[str, Result] = {}

    def __call__(self, label: str, result: Result) -> None:
        self.results[label] = result

    def ran(self) -> list[str]:
        return [label for label, result in self.results.items() if result.status == "ran"]


def prepare(store: LayeredStore, *tiles: Tile) -> Stages:
    """Everything up to baking."""
    stages = Stages(store, Log())
    for tile in tiles:
        mirror(store, tile)
    stages.observe(tiles)
    stages.reconstruct(PRESENT, tiles)
    return stages


def read_tiles(store: LayeredStore, tiles: Mapping[TileId, str]) -> dict[TileId, bytes]:
    return {tile: store.local.path(BUILD.key(tile)).read_bytes() for tile in tiles}


def runtime_files(store: LayeredStore) -> dict[str, str]:
    return {
        info.key: store.sha256(info.key)
        for info in store.list("runtime")
        if "/_records/" not in info.key
    }


@pytest.fixture
def store(local: LocalStore) -> LayeredStore:
    return LayeredStore(local)


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> LayeredStore:
    """All four source tiles, baked. Tests must not change it."""
    store = LayeredStore(LocalStore(tmp_path_factory.mktemp("built")))
    prepare(store, SW, SE, NW, NE).bake(BUILD)
    return store


@pytest.fixture
def copied(built: LayeredStore, local: LocalStore) -> LayeredStore:
    """A copy of the finished build, to change."""
    shutil.copytree(built.local.root, local.root)
    return LayeredStore(local)


# Observe and reconstruct.


def test_measured_terrain_is_a_lossless_cog(built: LayeredStore) -> None:
    survey = terrain.surveys(built)[SW]
    with rasterio.open(built.local_path(terrain.measured_key(survey))) as raster:
        assert raster.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert raster.crs.to_epsg() == 27700
        assert tuple(raster.bounds) == SW.bounds
        assert (raster.dtypes, raster.block_shapes) == (("float32",), [(512, 512)])
        assert raster.overviews(1) == [2, 4, 8, 16]
        assert np.isnan(raster.nodata)
        measured = raster.read(1)[::-1]
    columns, rows = np.meshgrid(25_000 + np.arange(TILE_SIZE), 5_000 + np.arange(TILE_SIZE))
    assert np.array_equal(measured, surface(columns, rows), equal_nan=True)


def test_a_missing_sample_is_filled_and_a_large_gap_is_reported(store: LayeredStore) -> None:
    """The survey had one sample missing at 406000.5, 146946.5, and the sky showed through."""
    metres = np.full((TILE_SIZE, TILE_SIZE), np.nan, dtype=np.float32)
    metres[1000:1300, 1000:1300] = 100 + 0.1 * np.arange(300, dtype=np.float32)
    metres[1100, 1100] = np.nan
    metres[1150:1210, 1150:1210] = np.nan
    mirror(store, SW, raster_zip(SW, metres))
    log = Log()
    stages = Stages(store, log)
    stages.observe()
    stages.reconstruct(PRESENT)
    with rasterio.open(store.local_path(terrain.ground_key(PRESENT, SW))) as raster:
        ground = raster.read(1)[::-1]
    assert ground[1100, 1100] == pytest.approx(110)
    assert log.results["observe SU14SW"].record["details"]["gaps"] == [
        {"at": [411_100.5, 141_100.5], "samples": 1}
    ]
    # No ground is made up over the large one, but `cursus check terrain` fails for it.
    assert np.isnan(ground[1150:1210, 1150:1210]).all()
    (hole,) = stages.holes(BUILD)
    assert hole == "SU14SW: 3600 samples from 411150.5, 141150.5"


def test_reconstruction_without_edits_is_what_was_measured(built: LayeredStore) -> None:
    measured = terrain.measured_key(terrain.surveys(built)[SW])
    assert built.sha256(terrain.ground_key(PRESENT, SW)) == built.sha256(measured)


def test_edited_terrain_is_kept_apart_from_bare_terrain() -> None:
    edited = Reconstruction("present", edited=True)
    assert terrain.ground_key(edited, SW) != terrain.ground_key(PRESENT, SW)


def test_most_recent_survey_is_used(store: LayeredStore) -> None:
    mirror(store, SW)
    assert terrain.surveys(store)[SW].year == 2021
    mirror(store, SW, year=2023)
    assert terrain.surveys(store)[SW].year == 2023


# Bake.


def test_tiles_hold_the_surface(built: LayeredStore) -> None:
    """Every sample of every tile, which covers row order and source tiles that meet inside one."""
    tiles = Stages(built, Log()).baked(BUILD)
    assert {TileId(0, 117, 39), TileId(4, 7, 2), TileId(8, 0, 0)} <= tiles.keys()
    assert {tile.level for tile in tiles} == set(range(9))
    for tile, content in read_tiles(built, tiles).items():
        assert np.array_equal(heights.unpack(content), expected(tile, (SW, SE, NW, NE))), tile


def test_exactly_the_tiles_with_data_are_written(built: LayeredStore) -> None:
    every = {
        tile
        for source in (SW, SE, NW, NE)
        for level in range(9)
        for tile in heights.tiles_touching(source, level)
    }
    with_data = {
        tile for tile in every if (expected(tile, (SW, SE, NW, NE))[1:-1, 1:-1] != NO_DATA).any()
    }
    assert Stages(built, Log()).baked(BUILD).keys() == with_data
    assert runtime_files(built).keys() == {BUILD.key(tile) for tile in with_data}


def test_boundaries(built: LayeredStore) -> None:
    content = read_tiles(built, Stages(built, Log()).baked(BUILD))
    checked = check_boundaries({tile: lambda c=c: c for tile, c in content.items()})
    assert checked.keys() == {"edge", "corner", "apron", "level"}


@pytest.mark.parametrize("sample", [(0, 100), (100, 0), (1, 1), (257, 257), (129, 200), (258, 30)])
def test_boundary_checks_notice_one_wrong_sample(
    built: LayeredStore, sample: tuple[int, int]
) -> None:
    content = read_tiles(built, Stages(built, Log()).baked(BUILD))
    tile = TileId(1, 58, 19)
    wrong = heights.unpack(content[tile])
    wrong[sample] ^= 1
    content[tile] = heights.pack(wrong)
    with pytest.raises(AssertionError, match="disagree"):
        check_boundaries({tile: lambda c=c: c for tile, c in content.items()})


@pytest.mark.parametrize("present", [(SW,), (SW, SE), (SW, SE, NW), (SE, NW)])
def test_absent_source_tiles_are_no_data(store: LayeredStore, present: tuple[Tile, ...]) -> None:
    stages = prepare(store, *present)
    stages.bake(BUILD)
    tiles = stages.baked(BUILD)
    for tile, content in read_tiles(store, tiles).items():
        assert np.array_equal(heights.unpack(content), expected(tile, present)), tile
    # The middle of this one is where all four meet.
    meeting = heights.unpack(store.local.path(BUILD.key(TileId(0, 117, 39))).read_bytes())
    for source, here in {SW: (16, 48), SE: (16, 60), NW: (28, 48)}.items():
        assert (meeting[here] != NO_DATA) == (source in present)
    assert meeting[28, 60] == NO_DATA


def test_data_only_in_an_apron_writes_no_tile(store: LayeredStore) -> None:
    """One sample next to a tile edge, at odd positions so that no coarser level has it."""
    i, j = 117 * 256 - 1, 39 * 256 + 5
    metres = np.full((TILE_SIZE, TILE_SIZE), np.nan, dtype=np.float32)
    metres[j - 5_000, i - 25_000] = 100
    mirror(store, SW, raster_zip(SW, metres))
    stages = Stages(store, Log())
    stages.observe()
    stages.reconstruct(PRESENT)
    stages.bake(BUILD)
    assert stages.baked(BUILD).keys() == {TileId(0, 116, 39)}
    assert runtime_files(store).keys() == {BUILD.key(TileId(0, 116, 39))}


def test_bad_heights_stop_the_bake(store: LayeredStore) -> None:
    metres = np.full((TILE_SIZE, TILE_SIZE), np.nan, dtype=np.float32)
    metres[2000, 2000] = -0.5
    mirror(store, SW, raster_zip(SW, metres))
    stages = Stages(store, Log())
    stages.observe()
    stages.reconstruct(PRESENT)
    with pytest.raises(heights.HeightError, match=r"SU14SW: 1 heights are negative.*-0\.5 m"):
        stages.bake(BUILD)
    assert not runtime_files(store)


def test_baking_again_gives_the_same_bytes(copied: LayeredStore) -> None:
    before, tiles = runtime_files(copied), Stages(copied, Log()).baked(BUILD)
    again = Log()
    stages = Stages(copied, again, force=True)
    stages.observe()
    stages.reconstruct(PRESENT)
    stages.bake(BUILD)
    assert len(again.ran()) == len(again.results) == 4 + 4 + 2
    assert runtime_files(copied) == before
    assert stages.baked(BUILD) == tiles


def test_incremental_build_equals_a_clean_one(
    store: LayeredStore, built: LayeredStore, tmp_path: Path
) -> None:
    for tile in (SW, NE, NW, SE):
        stages = prepare(store, tile)
        stages.bake(BUILD)
    assert runtime_files(store) == runtime_files(built)
    incremental, clean = (
        publish(BUILD, Stages(each, Log()).baked(BUILD), each, Directory(tmp_path / name))
        for name, each in (("incremental", store), ("clean", built))
    )
    assert incremental.manifest == clean.manifest


def test_separate_jobs_give_the_same_build(store: LayeredStore, built: LayeredStore) -> None:
    prepare(store, SW, SE, NW, NE)
    # This block has no terrain, so its job does nothing.
    Stages(store, Log()).bake(BUILD, blocks=[TileId(4, 0, 0)], coarse=False)
    assert not runtime_files(store)
    with pytest.raises(TerrainError, match="block 7,2 is out of date"):
        Stages(store, Log()).bake(BUILD, blocks=[])
    Stages(store, Log()).bake(BUILD, blocks=[TileId(4, 7, 2)], coarse=False)
    with pytest.raises(TerrainError, match="coarse levels are out of date"):
        Stages(store, Log()).baked(BUILD)
    Stages(store, Log()).bake(BUILD, blocks=[])
    assert runtime_files(store) == runtime_files(built)


def full(tiles: list[Tile]) -> dict[Tile, list[TileId]]:
    valid = np.ones((TILE_SIZE, TILE_SIZE), dtype=np.bool_)
    return {tile: heights.coverage(valid, tile) for tile in tiles}


def test_plan_for_the_whole_area() -> None:
    plan = terrain.plan_bake(BUILD, full(area_tiles()))
    assert len(plan.blocks) == 11 * 7
    assert plan.coarse is not None
    assert len(plan.coarse.inputs) == 11 * 7
    outputs = [key for task in (*plan.blocks.values(), plan.coarse) for key in task.outputs]
    assert len(set(outputs)) == len(outputs)
    assert {terrain.tile_of(key) for key in outputs} == {
        tile
        for source in area_tiles()
        for lv in range(9)
        for tile in heights.tiles_touching(source, lv)
    }
    for block, task in plan.blocks.items():
        west, south = (start - 16 for start in block.start)
        reads = {
            tile.ea_name.lower()
            for tile in area_tiles()
            for i, j in [heights.source_start(tile)]
            if not (i > west + 4128 or i + 4999 < west or j > south + 4128 or j + 4999 < south)
        }
        assert task.inputs.keys() == reads
        assert 1 <= len(reads) <= 4


def test_new_source_tile_changes_only_the_blocks_it_touches() -> None:
    every = full(area_tiles())
    before = terrain.plan_bake(BUILD, {tile: each for tile, each in every.items() if tile != SW})
    after = terrain.plan_bake(BUILD, every)
    changed = {
        block
        for block, task in after.blocks.items()
        if block not in before.blocks
        or (task.inputs, task.outputs)
        != (before.blocks[block].inputs, before.blocks[block].outputs)
    }
    assert changed == {TileId(4, x, y) for x in (6, 7) for y in (1, 2)}


def test_out_of_date_terrain_is_not_baked_or_published(copied: LayeredStore) -> None:
    mirror(copied, SE, year=2023)
    stages = Stages(copied, Log())
    with pytest.raises(TerrainError, match="terrain of SU14SE is out of date"):
        stages.bake(BUILD)
    with pytest.raises(TerrainError, match="terrain of SU14SE is out of date"):
        stages.baked(BUILD)
    with pytest.raises(TerrainError, match=r"SU14SE needs `cursus observe terrain`"):
        stages.reconstruct(PRESENT)


def test_builds_are_kept_apart(copied: LayeredStore) -> None:
    before = runtime_files(copied)
    other = Build(PRESENT, "viewer", "dark")
    Stages(copied, Log()).bake(other)
    after = runtime_files(copied)
    assert before.items() < after.items()
    assert len(after) == 2 * len(before)
    with pytest.raises(TerrainError, match="not a valid name"):
        Build(PRESENT, "..", "plain")


# Publish.


class Recorder(Directory):
    def __init__(self, root: Path) -> None:
        super().__init__(root)
        self.written: list[str] = []

    def write(self, path: str, content: bytes) -> None:
        super().write(path, content)
        self.written.append(path)


def files(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
    }


def test_published_layout(built: LayeredStore, tmp_path: Path) -> None:
    tiles = Stages(built, Log()).baked(BUILD)
    destination = Recorder(tmp_path)
    published = publish(BUILD, tiles, built, destination)
    found = files(tmp_path)

    pointer = json.loads(found["current/viewer/plain/present.json"])
    assert pointer == {"manifest": published.manifest}
    name = hashlib.sha256(found[published.manifest]).hexdigest()[:16]
    assert published.manifest == f"manifests/viewer/plain/present/{name}.json"
    listed = json.loads(found[published.manifest])["heights"]["tiles"]
    assert sum(map(len, listed.values())) == len(tiles)
    for (level, x, y), content in read_tiles(built, tiles).items():
        digest = listed[str(level)][f"{x},{y}"]
        assert digest == hashlib.sha256(content).hexdigest()[:16]
        assert found[f"blobs/{digest[:2]}/{digest}.u16.br"] == content
    # Nothing is written before what it refers to, and nothing else is there.
    assert destination.written[-2:] == [published.manifest, published.pointer]
    assert found.keys() == set(destination.written)


def test_publishing_again_writes_nothing(built: LayeredStore, tmp_path: Path) -> None:
    tiles = Stages(built, Log()).baked(BUILD)
    first = publish(BUILD, tiles, built, Directory(tmp_path))
    before = files(tmp_path)
    again = Recorder(tmp_path)
    second = publish(BUILD, tiles, built, again)
    assert (second.written, again.written, second.manifest) == (0, [], first.manifest)
    assert files(tmp_path) == before

    # A damaged file is put right.
    blob = tmp_path / blob_path(next(iter(tiles.values())))
    blob.write_bytes(b"damaged")
    assert publish(BUILD, tiles, built, Directory(tmp_path)).written == 1
    assert files(tmp_path) == before


def test_identical_tiles_are_shared_between_builds(copied: LayeredStore, tmp_path: Path) -> None:
    dark = Build(PRESENT, "viewer", "dark")
    stages = Stages(copied, Log())
    stages.bake(dark)
    first = publish(BUILD, stages.baked(BUILD), copied, Directory(tmp_path))
    second = publish(dark, stages.baked(dark), copied, Directory(tmp_path))
    assert second.blobs == first.blobs
    assert second.written == 2
    assert second.manifest != first.manifest


def test_changed_tile_is_not_published(copied: LayeredStore, tmp_path: Path) -> None:
    tiles = Stages(copied, Log()).baked(BUILD)
    copied.local.path(BUILD.key(TileId(8, 0, 0))).write_bytes(b"changed")
    with pytest.raises(DamagedObjectError, match="changed while"):
        publish(BUILD, tiles, copied, Directory(tmp_path))
    assert not (tmp_path / "current").exists()
    with pytest.raises(TerrainError, match="coarse levels are out of date"):
        Stages(copied, Log()).baked(BUILD)


# With a remote store, and from the command line.


def test_unchanged_work_is_not_pulled(
    copied: LayeredStore,
    remote: S3Store,
    tmp_path: Path,
) -> None:
    """A bake split between machines, where this one gets what another has baked."""
    for layer in ("source", "work", "runtime"):
        LayeredStore(copied.local, remote).push(layer)
    elsewhere = LayeredStore(LocalStore(tmp_path / "elsewhere"), remote)
    elsewhere.pull("runtime")
    log = Log()
    Stages(elsewhere, log).bake(BUILD)
    assert not log.ran()
    pulled = {info.key for info in elsewhere.local.list("work")}
    assert pulled and not any(key.endswith(".tif") for key in pulled)
    assert not list(elsewhere.local.list("source"))


def test_baked_files_stay_out_of_the_remote(
    store: LayeredStore,
    cursus: Callable[..., int],
    remote: S3Store,
    bucket: FakeS3Client,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With no options, work is shared, and a bake reaches the bucket by being published."""
    mirror(store, SW)
    monkeypatch.setattr(config, "remote_store", lambda: remote)
    assert cursus("terrain", "--to-bucket") == 0
    assert {key.split("/")[0] for key in bucket.objects} == {"public", "work"}
    assert list(store.local.list("runtime"))
    bucket.events.clear()
    for command in (["bake", "terrain"], ["publish", "terrain", "--to-bucket"]):
        assert cursus(*command) == 0
    assert not bucket.events


@pytest.fixture
def cursus(local: LocalStore) -> Callable[..., int]:
    return lambda *arguments: main(["--data-dir", str(local.root), *arguments])


def test_whole_path_from_the_command_line(
    store: LayeredStore, cursus: Callable[..., int], capsys: pytest.CaptureFixture[str]
) -> None:
    mirror(store, SW)
    assert cursus("terrain", "--tile", "SU1040") == 0
    public = files(store.local.root / "public")
    pointer = json.loads(public["current/viewer/plain/present.json"])
    assert pointer["manifest"] in public
    assert "already made" not in capsys.readouterr().out

    for command in ("observe", "reconstruct", "bake", "publish"):
        assert cursus(command, "terrain") == 0
    output = capsys.readouterr().out
    assert "made:" in output and ": made:" not in output
    assert "written   0 files" in output
    assert files(store.local.root / "public") == public
    assert cursus("bake", "terrain", "--block", "7,2", "0,0") == 0
    assert cursus("bake", "terrain", "--coarse") == 0


def test_command_line_problems(
    store: LayeredStore, cursus: Callable[..., int], capsys: pytest.CaptureFixture[str]
) -> None:
    for arguments, message in (
        (["terrain"], "no terrain is mirrored yet"),
        (["terrain", "--tile", "SU14SW"], "no terrain is mirrored for SU14SW"),
        (["bake", "terrain"], "there is no terrain for present yet"),
        (["publish", "terrain", "--game", "a/b"], "not a valid name"),
    ):
        assert cursus(*arguments) == 1
        assert message in capsys.readouterr().err
    with pytest.raises(SystemExit):
        cursus("bake", "terrain", "--block", "7")
