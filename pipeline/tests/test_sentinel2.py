import json
from pathlib import Path

import numpy as np
import pytest
from fake_sources import FakeSources
from mosaics import mosaic
from rasterio.errors import RasterioError
from rasterio.windows import Window

from cursus_pipeline import cli, sentinel2
from cursus_pipeline.errors import IngestError
from cursus_pipeline.sentinel2 import NIR, RED, START, Part, key
from cursus_pipeline.store import LocalStore
from cursus_pipeline.tiles import area_tiles, parse_tile

TILE = parse_tile("SU14SW")
INGEST = ["ingest", "sentinel-2", "--tile", "SU14SW"]


@pytest.mark.parametrize(("block", "each"), [(1024, 1), (256, 4)])
def test_ingest_keeps_what_was_sent(
    sources: FakeSources, local: LocalStore, block: int, each: int
) -> None:
    """Only the blocks around the tile, in few requests, that say nothing of who is asking."""
    sources.mosaic_block = block
    assert cli.main(INGEST) == 0
    parts = sentinel2.parts_of(sentinel2.pixels_around(TILE, 150))
    assert len(parts) == 4
    assert len(sources.requests) == 18 * (1 + len(parts) * each)
    for request in sources.requests:
        assert request.headers["user-agent"] == sentinel2.USER_AGENT
        assert "cursus" not in str(request.headers).lower()
    whole = mosaic(1, sources.mosaic_parts, lambda _: None, block)
    part = local.path(key("2024Q2", NIR, parts[0].name)).read_bytes()
    assert part and part in whole
    window = Window(parts[0].column * 1024 + 1000, parts[0].row * 1024 + 1000, 20, 20)
    start = local.path(key("2024Q2", NIR, START))
    found = {each: local.path(key("2024Q2", NIR, each.name)) for each in parts}
    assert (sentinel2.read(start, found, window) == 4600).all()
    assert cli.main(INGEST) == 0
    assert len(sources.requests) == 18 * (1 + len(parts) * each), "it is not fetched again"
    records = [json.loads(path.read_text()) for path in local.root.glob("source/_records/*/*")]
    assert {each["details"]["licence"] for each in records} == {sentinel2.LICENCE}


def test_a_file_that_changes_half_way_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.mosaic_parts = sources.mosaic_parts[:1]
    assert cli.main(INGEST) == 0
    local.path(key("2023Q2", RED, "02-07.bin")).unlink()
    for path in local.root.glob("source/_records/*/*"):
        if json.loads(path.read_text())["identity"] == {
            "quarter": "2023Q2", "mosaic": sentinel2.MOSAIC, "band": RED, "part": "02-07.bin",
        }:  # fmt: skip
            path.unlink()
    sources.mosaic_tag = '"2"'
    assert cli.main(INGEST) == 1
    assert "has changed since its start was mirrored" in capsys.readouterr().err


def test_damaged_blocks_are_noticed(tmp_path: Path) -> None:
    part = Part(2, 7)
    random = np.random.default_rng(1).random((1024, 1024))
    content = mosaic(0, [part], lambda _: random, 256)
    start, blocks = tmp_path / "start", tmp_path / "blocks"
    # All of the blocks are beyond what the start has.
    start.write_bytes(content[: sentinel2.START_BYTES // 4])
    with sentinel2.assembled(start, {}) as raster:
        ranges = sentinel2.ranges(raster, part)
    whole = b"".join(content[each.start : each.start + each.size] for each in ranges)
    window = Window(part.column * 1024, part.row * 1024, 1024, 1024)
    blocks.write_bytes(whole)
    assert sentinel2.read(start, {part: blocks}, window).shape == (1024, 1024)
    middle = len(whole) // 2
    blocks.write_bytes(whole[:middle] + bytes(200) + whole[middle + 200 :])
    with pytest.raises(RasterioError):
        sentinel2.read(start, {part: blocks}, window)
    blocks.write_bytes(whole[:-1])
    with pytest.raises(IngestError, match="not the size"):
        sentinel2.read(start, {part: blocks}, window)


def test_one_mosaic_holds_the_whole_area() -> None:
    parts = {
        part
        for tile in area_tiles()
        for part in sentinel2.parts_of(sentinel2.pixels_around(tile, 150))
    }
    assert len(parts) <= 24
