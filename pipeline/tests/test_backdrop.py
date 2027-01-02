"""The land beyond the area, and how it meets the terrain."""

import json
import shutil
from collections.abc import Sequence
from itertools import pairwise

import numpy as np
import pytest
from fake_sources import terrain50_tile, terrain50_zip
from numpy.typing import NDArray

from cursus_pipeline import backdrop, heights, os_terrain50, rasters, terrain
from cursus_pipeline.backdrop import HEIGHT, OFFSETS, SIDES, WIDTH, Side
from cursus_pipeline.cli import main
from cursus_pipeline.heights import Patch, Samples, TileId
from cursus_pipeline.rasters import Box
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tasks import Result
from cursus_pipeline.terrain import Build, Reconstruction, ground_key
from cursus_pipeline.tiles import Tile, parse_tile

type Metres = NDArray[np.float64]

BUILD = Build(Reconstruction("present"), "viewer", "plain")
# The source tiles at the south-west and north-east corners of the area, and one at no edge.
SW, NE, INNER = Tile(385_000, 135_000), Tile(425_000, 155_000), parse_tile("SU14SW")
# A gap in the lidar on the eastern edge, in lattice positions northwards.
HOLE = (22_000, 22_100)


def land(i: Metres, j: Metres) -> Metres:
    """What OS Terrain 50 has: a plane, so that it is the same however it is interpolated."""
    return np.asarray(120 + 0.001 * i - 0.0015 * j, dtype=np.float64)


def ground(i: Metres, j: Metres) -> Metres:
    """Lidar: higher than that, with ditches and bumps, and steep in places."""
    metres = land(i, j) + 2 + 1.5 * np.sin(i / 7) * np.cos(j / 5)
    metres += 12 * np.sin(i / 90) * np.sin(j / 70)
    hole = (i > WIDTH - 30) & (j >= HOLE[0]) & (j < HOLE[1])
    found: Metres = np.where(hole, np.nan, metres)
    return found


@pytest.fixture(scope="module")
def product() -> bytes:
    def metres(easting: Metres, northing: Metres) -> Metres:
        return land(easting - heights.ORIGIN_EAST, northing - heights.ORIGIN_NORTH)

    tiles = {}
    for west in range(backdrop.LAND_WEST, backdrop.LAND_EAST, 10_000):
        for south in range(backdrop.LAND_SOUTH, backdrop.LAND_NORTH, 10_000):
            name = Tile(west, south).os_name[:4]
            tiles[name] = terrain50_tile((west, south), metres)
    return terrain50_zip(tiles)


def put_ground(store: LayeredStore, build: Build, tile: Tile) -> None:
    path = store.local.path(ground_key(build.reconstruction, tile))
    path.parent.mkdir(parents=True, exist_ok=True)

    def fill(box: Box) -> Metres:
        columns, rows = np.meshgrid(np.arange(box.columns), np.arange(box.rows))
        return ground(columns + float(box.west), rows + float(box.south))

    rasters.write_raster(path, tile, "float32", np.nan, fill)


def bake(
    store: LayeredStore, product: bytes, tiles: Sequence[Tile], build: Build = BUILD
) -> list[str]:
    """Gives the labels of the tasks that ran."""
    path = store.local.path(os_terrain50.KEY)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(product)
    for tile in tiles:
        if not store.exists(ground_key(build.reconstruction, tile)):
            put_ground(store, build, tile)
    ran = []

    def report(label: str, result: Result) -> None:
        if result.status == "ran":
            ran.append(label)

    backdrop.bake(build, tiles, store, report)
    return ran


def files(store: LayeredStore, build: Build = BUILD) -> dict[str, bytes]:
    return {name: store.local.path(key).read_bytes() for name, key in backdrop.files(build).items()}


def unpack(content: bytes, rows: int) -> Samples:
    """Undo `uint16-delta-planes` as the format describes it, one sample at a time."""
    import brotli

    raw = np.frombuffer(brotli.decompress(content), np.uint8).astype(np.int64)
    low, high = raw.reshape(2, rows, -1)
    values = np.cumsum(np.cumsum(low + 256 * high - 128, axis=1), axis=0) % 65536
    return values.astype(np.uint16)


def by_side(row: NDArray[np.uint16], spacing: int) -> dict[str, NDArray[np.uint16]]:
    """Split columns into the four sides, in the published order."""
    counts = [len(backdrop.stops(side.length, spacing)) for side in SIDES]
    assert row.shape[-1] == sum(counts)
    parts = np.split(row, np.cumsum(counts)[:-1], axis=-1)
    return {side.name: part for side, part in zip(SIDES, parts, strict=True)}


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory, product: bytes) -> LayeredStore:
    store = LayeredStore(LocalStore(tmp_path_factory.mktemp("backdrop")))
    assert bake(store, product, [SW, INNER, NE]) == [
        "observe OS Terrain 50",
        f"edge {SW.os_name} present",
        f"edge {NE.os_name} present",
        "bake backdrop",
    ]
    return store


@pytest.fixture(scope="module")
def edge(built: LayeredStore) -> dict[str, NDArray[np.uint16]]:
    return by_side(unpack(files(built)["edge"], 1)[0], backdrop.EDGE_SPACING)


@pytest.fixture(scope="module")
def rings(built: LayeredStore) -> dict[str, Metres]:
    rows = unpack(files(built)["land"], len(OFFSETS))
    return {
        name: backdrop.LAND_OFFSET + part * backdrop.LAND_SCALE
        for name, part in by_side(rows, backdrop.LAND_SPACING).items()
    }


def edge_positions(side: Side) -> tuple[Metres, Metres]:
    return backdrop.positions(side, 0, backdrop.EDGE_SPACING)


def measured(i: Metres, j: Metres) -> NDArray[np.bool_]:
    """Where there is lidar."""
    tiles = ((i < 5000) & (j < 5000)) | ((i >= 40_000) & (j >= 20_000))
    return tiles & np.isfinite(ground(i, j))


def test_join_is_the_published_edge(
    built: LayeredStore, edge: dict[str, NDArray[np.uint16]]
) -> None:
    """Against samples of tiles, as the terrain path cuts them, at levels 0 and 3."""
    checked = 0
    for level in (0, 3):
        for tile, source in (
            (TileId(level, 0, 0), SW),
            (TileId(level, WIDTH >> (8 + level), HEIGHT >> (8 + level)), NE),
        ):
            patch = Patch(tile, base=0)
            path = built.local.path(ground_key(BUILD.reconstruction, source))
            terrain._paste_ground(patch, path, source)
            samples = patch.cut(tile)[1:-1, 1:-1]
            for side in SIDES:
                i, j = (each.astype(int) for each in edge_positions(side))
                a, b = i - tile.start[0], j - tile.start[1]
                step = 1 << level
                here = (a >= 0) & (b >= 0) & (a <= 256 * step) & (b <= 256 * step)
                here &= (a % step == 0) & (b % step == 0)
                published = samples[b[here] // step, a[here] // step]
                assert np.array_equal(edge[side.name][here], published)
                checked += int(here.sum())
    assert checked > 600


def test_all_of_the_measured_edge_is_kept(edge: dict[str, NDArray[np.uint16]]) -> None:
    for side in SIDES:
        i, j = edge_positions(side)
        known = measured(i, j)
        assert known.sum() >= 600
        expected = heights.encode(ground(i, j)[known].astype(np.float32))
        assert np.array_equal(edge[side.name][known], expected)
    # No data in the lidar is not a hole in the join, nor a step.
    east = heights.decode(edge["east"])
    at = edge_positions(SIDES[3])[1]
    missing = (at >= HOLE[0]) & (at < HOLE[1])
    assert missing.any() and np.isfinite(east).all()
    assert np.abs(np.diff(east[np.flatnonzero(missing)])).max() < 1


def test_land_goes_from_the_terrain_to_os_terrain_50(rings: dict[str, Metres]) -> None:
    for side in SIDES:
        metres = rings[side.name]
        for row, offset in enumerate(OFFSETS):
            if offset <= 0:
                continue
            away = metres[row] - land(*backdrop.positions(side, offset, backdrop.LAND_SPACING))
            if offset >= backdrop.BLEND:
                # Both are rounded to 0.1 m.
                assert np.abs(away).max() < 0.11, f"{side.name} at {offset} m"
            elif offset == backdrop.NEAREST:
                # The lidar is 2 m higher on average, where there is any.
                near = measured(*backdrop.positions(side, 0, backdrop.LAND_SPACING))
                assert away[near].mean() == pytest.approx(2, abs=0.7)
    assert OFFSETS[-1] == backdrop.REACH
    assert all(a < b for a, b in pairwise(OFFSETS))


def test_sides_agree_at_corners(
    edge: dict[str, NDArray[np.uint16]], rings: dict[str, Metres]
) -> None:
    for first, at_first, second, at_second in (
        ("south", 0, "west", 0),
        ("south", -1, "east", 0),
        ("north", 0, "west", -1),
        ("north", -1, "east", -1),
    ):
        assert edge[first][at_first] == edge[second][at_second]
        assert np.array_equal(rings[first][:, at_first], rings[second][:, at_second])


def surface(level: int, i: float, j: float) -> float:
    """Height of the terrain as drawn at one level, or NaN where it draws nothing."""
    step = 1 << level
    west, south = int(i // step) * step, int(j // step) * step
    if west + step > WIDTH or south + step > HEIGHT:
        return float("nan")
    corners = np.array([[0, 0], [step, 0], [0, step], [step, step]])
    sw, se, nw, ne = ground(
        (west + corners[:, 0]).astype(float), (south + corners[:, 1]).astype(float)
    )
    u, v = (i - west) / step, (j - south) / step
    metres = sw + u * (se - sw) + v * (ne - se) if u >= v else sw + v * (nw - sw) + u * (ne - nw)
    return float(metres if np.isfinite(sw + se + nw + ne) else np.nan)


def test_floor_is_under_the_terrain_at_every_level(rings: dict[str, Metres]) -> None:
    rng = np.random.default_rng(1)
    checked = np.zeros(heights.LEVELS, dtype=int)
    for side in SIDES:
        grid = np.array(
            [
                backdrop.positions(side, offset, backdrop.LAND_SPACING)
                for offset in OFFSETS[: backdrop.FLOORS]
            ]
        )
        columns = grid.shape[2]
        # By the corner of the area where the lidar is.
        near = range(40) if side.outward < 0 else range(columns - 41, columns - 1)
        for column in near:
            row = int(rng.integers(0, backdrop.FLOORS - 1))
            triangle = [(row, column), (row, column + 1), (row + 1, column + int(rng.integers(2)))]
            weights = rng.dirichlet((1, 1, 1))
            i, j = (
                sum(w * grid[r, axis, c] for w, (r, c) in zip(weights, triangle, strict=True))
                for axis in (0, 1)
            )
            floor = sum(
                w * rings[side.name][r, c] for w, (r, c) in zip(weights, triangle, strict=True)
            )
            for level in range(heights.LEVELS):
                if not np.isnan(metres := surface(level, i, j)):
                    assert floor < metres, f"{side.name} at {i}, {j}, level {level}"
                    checked[level] += 1
    assert (checked > 50).all()


def test_same_whichever_tiles_came_first(
    built: LayeredStore, product: bytes, local: LocalStore
) -> None:
    store = LayeredStore(local)
    bake(store, product, [NE])
    alone = files(store)
    assert bake(store, product, [NE, SW]) == [f"edge {SW.os_name} present", "bake backdrop"]
    assert files(store) == files(built) != alone
    assert bake(store, product, [SW, NE, INNER]) == [], "only tiles at the edge matter"
    # Another game, with the same ground.
    other = Build(BUILD.reconstruction, "another", "dark")
    assert bake(store, product, [SW, NE], other) == ["bake backdrop"]
    assert files(store, other) == files(store)


def test_from_the_command_line(local: LocalStore, product: bytes, built: LayeredStore) -> None:
    """A world has a backdrop only if OS Terrain 50 is mirrored."""
    from test_terrain import SW as FIRST
    from test_terrain import mirror

    store = LayeredStore(local)
    mirror(store, FIRST)

    def manifest() -> dict[str, object]:
        pointer = json.loads((local.root / "public/current/viewer/plain/present.json").read_text())
        found: dict[str, object] = json.loads(
            (local.root / "public" / pointer["manifest"]).read_text()
        )
        return found

    command = ["--data-dir", str(local.root), "terrain"]
    assert main(command) == 0
    before = manifest()
    assert "backdrop" not in before
    source = local.path(os_terrain50.KEY)
    source.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(built.local.path(os_terrain50.KEY), source)
    assert main([*command[:2], "publish", "terrain"]) == 1, "it has to be baked first"
    assert main(command) == 0
    after = manifest()
    entry = after.pop("backdrop")
    assert after == before, "nothing else of the world changes"
    assert isinstance(entry, dict)
    for name, content in files(store).items():
        digest = entry[name]["hash"]
        assert (local.root / f"public/blobs/{digest[:2]}/{digest}.u16.br").read_bytes() == content
    assert entry["land"]["rows"] == list(OFFSETS)


def test_out_of_range_land_is_refused() -> None:
    with pytest.raises(heights.HeightError, match="does not fit"):
        backdrop._encode_land(np.full((len(OFFSETS), 3), -60.0))


# A world of only some of the tiles.

# Four tiles in the middle of the area.
PART = [INNER, Tile(INNER.easting - 5_000, INNER.northing),
        Tile(INNER.easting, INNER.northing + 5_000),
        Tile(INNER.easting - 5_000, INNER.northing + 5_000)]  # fmt: skip


@pytest.fixture(scope="module")
def part(tmp_path_factory: pytest.TempPathFactory, product: bytes) -> LayeredStore:
    store = LayeredStore(LocalStore(tmp_path_factory.mktemp("part")))
    bake(store, product, PART)
    return store


def sides_of(row: NDArray[np.uint16], frame: backdrop.Frame, spacing: int) -> list[Samples]:
    counts = [len(backdrop.stops(side.length, spacing)) for side in frame.sides]
    assert row.shape[-1] == sum(counts)
    return np.split(row, np.cumsum(counts)[:-1], axis=-1)


def test_a_world_of_a_few_tiles_has_land_right_up_to_it(part: LayeredStore) -> None:
    """All the way round, the edge is the published ground, sample for sample, and the land outside
    starts from it."""
    frame = backdrop.Frame.around(PART)
    assert (frame.width, frame.height) == (9_999, 9_999)
    edge = sides_of(unpack(files(part)["edge"], 1)[0], frame, backdrop.EDGE_SPACING)
    rows = unpack(files(part)["land"], len(OFFSETS))
    rings = sides_of(rows, frame, backdrop.LAND_SPACING)
    first = OFFSETS.index(backdrop.NEAREST)
    for side, line, ring in zip(frame.sides, edge, rings, strict=True):
        i, j = backdrop.positions(side, 0, backdrop.EDGE_SPACING)
        on_edge = {"south": j == frame.south, "west": i == frame.west}
        assert on_edge.get(side.name, np.array(True)).all()
        assert np.array_equal(line, heights.encode(ground(i, j).astype(np.float32))), side.name
        # By 50 m out it is no further from the edge than the ground can go in that distance.
        metres = backdrop.LAND_OFFSET + ring * backdrop.LAND_SCALE
        lidar = ground(*backdrop.positions(side, 0, backdrop.LAND_SPACING))
        outside = land(*backdrop.positions(side, backdrop.NEAREST, backdrop.LAND_SPACING))
        gap = lidar - land(*backdrop.positions(side, 0, backdrop.LAND_SPACING))
        assert np.abs(metres[first] - outside - gap).max() < 6
        far = land(*backdrop.positions(side, OFFSETS[-1], backdrop.LAND_SPACING))
        assert np.abs(metres[-1] - far).max() < 0.11


def test_the_floor_of_a_part_is_under_its_terrain(part: LayeredStore) -> None:
    frame = backdrop.Frame.around(PART)
    rings = sides_of(unpack(files(part)["land"], len(OFFSETS)), frame, backdrop.LAND_SPACING)
    for side, ring in zip(frame.sides, rings, strict=True):
        for row, offset in enumerate(OFFSETS[: backdrop.FLOORS]):
            metres = ground(*backdrop.positions(side, offset, backdrop.LAND_SPACING))
            assert (backdrop.LAND_OFFSET + ring[row] * backdrop.LAND_SCALE < metres - 0.4).all()


def test_only_a_part_says_where_its_edge_is(built: LayeredStore, part: LayeredStore) -> None:
    def entry(store: LayeredStore, tiles: Sequence[Tile]) -> dict[str, object]:
        baked = backdrop.baked(BUILD, tiles, store)
        assert baked
        return backdrop.describe(BUILD, baked)

    assert "frame" not in entry(built, [SW, INNER, NE]), "so that older clients can read it"
    assert entry(part, PART)["frame"] == {
        "west": 20_000, "south": 5_000, "width": 9_999, "height": 9_999
    }  # fmt: skip
