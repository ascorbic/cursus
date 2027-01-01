import hashlib
import json

import brotli
import numpy as np
import pytest
from bake_client_fixture import HEIGHT_TILES, height_tiles
from height_cases import cases

from cursus_pipeline import heights
from cursus_pipeline.heights import NO_DATA, HeightError, Patch, TileId
from cursus_pipeline.tiles import TILE_SIZE, area_tiles, parse_tile

SU14SW = parse_tile("SU14SW")


# The lattice and tile indices.


def test_worked_example() -> None:
    assert heights.source_start(SU14SW) == (25000, 5000)
    touching = list(heights.tiles_touching(SU14SW, 0))
    assert {tile.x for tile in touching} == set(range(97, 118))
    assert {tile.y for tile in touching} == set(range(19, 40))
    assert len(touching) == 21 * 21

    tile = TileId(0, 97, 19)
    assert tile.start == (24832, 4864)
    patch = Patch(tile, base=0)
    patch.paste(np.array([[7]], dtype=np.uint16), 25000, 5000)
    assert np.argwhere(patch.cut(tile) == 7).tolist() == [[137, 169]]
    assert (heights.ORIGIN_EAST + 25000, heights.ORIGIN_NORTH + 5000) == (410000.5, 140000.5)


def test_lattice_covers_the_area() -> None:
    assert (heights.WIDTH, heights.HEIGHT) == (45000, 25000)
    starts = {heights.source_start(tile) for tile in area_tiles()}
    assert (min(starts), max(starts)) == ((0, 0), (40000, 20000))
    for tile in area_tiles():
        assert list(heights.tiles_touching(tile, 8)) == [TileId(8, 0, 0)]
        assert all(min(each) >= 0 for each in heights.tiles_touching(tile, 0))
    with pytest.raises(HeightError, match="outside the area"):
        heights.source_start(parse_tile("TQ38SW"))


def test_tiles_touching_a_source_tile() -> None:
    """Runtime tiles include both of their edges, so one that only shares its last row counts."""
    for tile in area_tiles():
        i, j = heights.source_start(tile)
        for level in range(heights.LEVELS):
            span = 256 << level
            found = set(heights.tiles_touching(tile, level))
            expected = {
                TileId(level, x, y)
                for x in range(heights.WIDTH // span + 1)
                for y in range(heights.HEIGHT // span + 1)
                if x * span <= i + TILE_SIZE - 1 and (x + 1) * span >= i
                if y * span <= j + TILE_SIZE - 1 and (y + 1) * span >= j
            }
            assert found == expected


def test_ancestors() -> None:
    assert TileId(0, 97, 19).ancestor(4) == TileId(4, 6, 1)
    assert TileId(0, 97, 19).ancestor(8) == TileId(8, 0, 0)
    groups = heights.group_by([TileId(0, 97, 19), TileId(4, 6, 1), TileId(3, 14, 2)], 4)
    assert groups == {
        TileId(4, 6, 1): [TileId(0, 97, 19), TileId(4, 6, 1)],
        TileId(4, 7, 1): [TileId(3, 14, 2)],
    }


@pytest.mark.parametrize("sample", [(0, 0), (4999, 4999), (4951, 4989), (4952, 120), (120, 120)])
def test_coverage_of_one_sample(sample: tuple[int, int]) -> None:
    """A tile is covered if the sample is on its own grid, its edges included."""
    valid = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.bool_)
    valid[sample[1], sample[0]] = True
    i, j = 25000 + sample[0], 5000 + sample[1]
    expected = {
        TileId(level, x, y)
        for level in range(heights.LEVELS)
        if i % (1 << level) == 0 and j % (1 << level) == 0
        for x in {i // (256 << level), (i - 1) // (256 << level)}
        for y in {j // (256 << level), (j - 1) // (256 << level)}
    }
    assert set(heights.coverage(valid, SU14SW)) == expected


# Encoding.


def encode(*values: float) -> list[int]:
    return [int(value) for value in heights.encode(np.array(values, dtype=np.float64))]


def test_encoding() -> None:
    assert encode(0.0, 0.005, 100.0, 61.783, np.nan) == [0, 1, 20000, 12357, NO_DATA]
    # Nearest, and ties to the even integer.
    assert encode(0.0124, 0.0126, 0.0125, 0.0175) == [2, 3, 2, 4]


def test_round_trip() -> None:
    samples = np.arange(NO_DATA + 1, dtype=np.uint16)
    metres = heights.decode(samples)
    assert np.isnan(metres[-1]) and metres[-2] == pytest.approx(327.67)
    assert np.array_equal(heights.encode(metres), samples)
    # The sources hold single precision, which is finer than the step at these heights.
    assert np.array_equal(heights.encode(metres.astype(np.float32)), samples)


@pytest.mark.parametrize("height", [-0.001, -3.0, -np.inf])
def test_negative_heights_are_refused(height: float) -> None:
    with pytest.raises(HeightError, match="1 heights are negative"):
        encode(10.0, height, np.nan)


def test_high_heights_are_refused() -> None:
    assert encode(327.67, 327.6724) == [65534, 65534]
    for height in (327.675, 327.68, 5000.0, np.inf):
        with pytest.raises(HeightError, match="1 heights are too high"):
            encode(10.0, height)


# Files.


RAMP = cases()["ramp"]


def test_file_layout() -> None:
    raw = brotli.decompress(heights.pack(RAMP))
    assert len(raw) == 134_162
    low, high = raw[: heights.SIDE**2], raw[heights.SIDE**2 :]
    # Along the southern row first, where there is nothing to the south: 0, 3 and 6.
    assert low[:3] == bytes([128, 131, 131])
    # Then 200, 204 and 208.
    assert low[heights.SIDE :][:3] == bytes([(128 + 200) % 256, 129, 129])
    assert (high[0], high[heights.SIDE]) == (0, 1)
    with pytest.raises(HeightError, match="257"):
        heights.pack(RAMP[1:-1, 1:-1])


@pytest.mark.parametrize("name", cases())
def test_tiles_survive(name: str) -> None:
    """Written as the specification says, worked out one sample at a time, and read back."""
    samples = cases()[name]
    content = heights.pack(samples)
    assert np.array_equal(heights.unpack(content), samples)
    values = samples.tolist()
    low, high = bytearray(), bytearray()
    for b, row in enumerate(values):
        south = values[b - 1] if b else [0] * heights.SIDE
        for a, value in enumerate(row):
            west, south_west = (row[a - 1], south[a - 1]) if a else (0, 0)
            difference = ((value - west) - (south[a] - south_west) + 128) % 65536
            low.append(difference % 256)
            high.append(difference // 256)
    assert brotli.decompress(content) == bytes(low + high)


def test_client_fixture_is_what_the_pipeline_makes() -> None:
    committed = {path.name: path.read_bytes() for path in HEIGHT_TILES.iterdir()}
    assert committed == height_tiles(), "run tests/bake_client_fixture.py"


def test_compression_is_fixed() -> None:
    """The name of every published file depends on this. If it changes, they all do."""
    content = heights.pack(RAMP)
    assert content == heights.pack(RAMP.copy(order="F"))
    assert hashlib.sha256(content).hexdigest() == GOLDEN


GOLDEN = "3971152bb751cce842df4c622f722f3ba228cb20746ee91f1bd48e41de88d822"


# The manifest.


def test_manifest() -> None:
    tiles = {TileId(0, 97, 19): "b" * 64, TileId(0, 100, 2): "c" * 64, TileId(8, 0, 0): "a" * 64}
    described = heights.manifest(
        game="viewer", style="plain", reconstruction="present", tiles=tiles
    )
    text = heights.canonical_json(described).decode()
    # Sorted by code point at every depth, with no spaces, final newline or empty levels.
    assert text == (
        '{"crs":"EPSG:27700","format":"cursus-world","game":"viewer","heights":{"apron":1,'
        '"blobSuffix":".u16.br","encoding":"uint16-delta-planes","levels":9,"noData":65535,"offset":0,'
        '"rowOrder":"south-to-north","scale":0.005,"tileIntervals":256,"tiles":{'
        f'"0":{{"100,2":"{"c" * 16}","97,19":"{"b" * 16}"}},"8":{{"0,0":"{"a" * 16}"}}}}}},'
        '"lattice":{"height":25000,"originE":385000.5,"originN":135000.5,"spacing":1,'
        '"width":45000},"reconstruction":"present","style":"plain","version":0,'
        '"verticalDatum":"ODN"}'
    )
    assert json.loads(text) == described
    reordered = dict(reversed(tiles.items()))
    assert text.encode() == heights.canonical_json(
        heights.manifest(game="viewer", style="plain", reconstruction="present", tiles=reordered)
    )


def test_json_is_utf8() -> None:
    assert heights.canonical_json({"é": 1, "z": 2}) == '{"z":2,"é":1}'.encode()
