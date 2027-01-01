import json
from pathlib import Path

import numpy as np
import pytest
from fake_sources import FakeSources, terrain50_tile, terrain50_zip

from cursus_pipeline import cli, os_terrain50
from cursus_pipeline.errors import IngestError
from cursus_pipeline.store import LocalStore

SU14 = terrain50_tile((410_000, 140_000), lambda e, n: (e - 410_000) / 100 + (n - 140_000) / 1000)


def test_ingest_end_to_end(sources: FakeSources, local: LocalStore) -> None:
    assert cli.main(["ingest", "os-terrain-50"]) == 0, "it is the same for every tile"
    assert local.path(os_terrain50.KEY).read_bytes() == sources.terrain50
    (info,) = local.list("source/_records")
    text = local.path(info.key).read_text()
    assert json.loads(text)["details"]["tiles"] == 1
    assert "sig=" not in text, "the address redirected to is signed"
    requests = len(sources.requests)
    assert cli.main(["ingest", "os-terrain-50"]) == 0
    assert len(sources.requests) == requests


def test_new_release_is_reported(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.terrain50_release = "2027-07"
    assert cli.main(["ingest", "os-terrain-50"]) == 1
    assert "the service now has release 2027-07, not 2026-07" in capsys.readouterr().err
    assert list(local.list("source")) == []


@pytest.mark.parametrize(
    ("content", "message"),
    [
        (terrain50_zip({}), "no tiles of heights"),
        (terrain50_zip({"SU15": SU14}), "unexpected header"),
        (terrain50_zip({"SU14": b"x"}), "not a readable ZIP"),
        (b"<html></html>", "not a readable ZIP"),
    ],
)
def test_wrong_contents_are_refused(tmp_path: Path, content: bytes, message: str) -> None:
    path = tmp_path / "GB.zip"
    path.write_bytes(content)
    with pytest.raises(IngestError, match=message):
        os_terrain50.validate(path)


def test_read_puts_tiles_in_place(tmp_path: Path) -> None:
    path = tmp_path / "GB.zip"
    path.write_bytes(terrain50_zip({"SU14": SU14}))
    metres, tiles = os_terrain50.read(path, 400_000, 130_000, 420_000, 150_000)
    assert tiles == 1 and metres.shape == (400, 400)
    # Rows run from south to north, and a height is at the middle of its cell.
    assert metres[200, 200] == pytest.approx(0.3, abs=0.06)
    assert metres[200, 399] == pytest.approx(99.8, abs=0.06)
    assert metres[399, 200] == pytest.approx(10.2, abs=0.06)
    assert np.count_nonzero(metres) == 200 * 200, "what the product leaves out is sea"
