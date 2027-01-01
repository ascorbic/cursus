import json
from typing import Any

import httpx
import pytest
from fake_sources import SHAPES, FakeSources, openmap_zip

from cursus_pipeline import cli
from cursus_pipeline.store import LocalStore

STORED = "source/os/openmap_local/2026-10/shapefile/SU.zip"


def ingest(*tiles: str) -> int:
    return cli.main(["ingest", "os-openmap-local", "--tile", *(tiles or ("SU14SW",))])


def refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str], message: str
) -> None:
    assert ingest() == 1
    assert message in capsys.readouterr().err
    assert list(local.list("source")) == []


def test_ingest_end_to_end(sources: FakeSources, local: LocalStore) -> None:
    assert ingest("SU14SW", "SU14SE") == 0, "two tiles of one square are one download"
    assert local.path(STORED).read_bytes() == sources.zip
    assert sum(url.host == "blob.test" for url in sources.urls) == 1
    (info,) = local.list("source/_records")
    text = local.path(info.key).read_text()
    record = json.loads(text)
    assert record["identity"] == {
        "source": "os",
        "product": "openmap_local",
        "edition": "2026-10",
        "format": "shapefile",
        "area": "SU",
    }
    assert record["retrieval"]["published_md5"] == sources.downloads[0]["md5"]
    assert "sig=" not in text, "the address redirected to is signed"
    assert "SU_Building" in record["details"]["layers"]
    requests = len(sources.requests)
    assert ingest() == 0
    assert len(sources.requests) == requests


def test_download_must_match_the_published_md5(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.zip = sources.zip[:-1] + b"x"
    refused(sources, local, capsys, "the download is damaged")
    assert sum(url.host == "blob.test" for url in sources.urls) == 4


def test_short_download_is_fetched_again(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.zip = sources.zip[:-10]
    refused(sources, local, capsys, "bytes of")
    assert sum(url.host == "blob.test" for url in sources.urls) == 4


def test_new_release_is_reported(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.product["version"] = "2027-04"
    refused(sources, local, capsys, "the service now has release 2027-04, not 2026-10")


def test_error_document_with_status_200(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.failures = [httpx.Response(200, text="<html>Sorry</html>")]
    refused(sources, local, capsys, "did not return JSON")


@pytest.mark.parametrize(
    "change",
    [
        {"md5": None},
        {"md5": "x"},
        {"size": "139432723"},
        {"format": "Shapefile"},
        {"url": "https://example.test/x.zip"},
    ],
)
def test_changed_list_of_downloads_is_reported(
    sources: FakeSources,
    local: LocalStore,
    capsys: pytest.CaptureFixture[str],
    change: dict[str, Any],
) -> None:
    sources.downloads[0].update(change)
    refused(sources, local, capsys, "list of downloads for SU has changed shape")


@pytest.mark.parametrize(
    ("content", "message"),
    [
        (openmap_zip("ST"), "no SU_Building.shp"),
        (openmap_zip(shapes={"Building": 5}), "no SU_Road.shp"),
        (openmap_zip(shapes={**SHAPES, "Building": 1}), "shapes of type 1, not 5"),
        (openmap_zip(projection=b'GEOGCS["WGS_1984"]'), "not in British National Grid"),
        (openmap_zip(bounds=(300_000, 100_000, 399_000, 200_000)), "outside its square"),
        (b"<html></html>", "not a readable ZIP"),
    ],
)
def test_wrong_contents_are_refused(
    sources: FakeSources,
    local: LocalStore,
    capsys: pytest.CaptureFixture[str],
    content: bytes,
    message: str,
) -> None:
    sources.set_zip(content)
    refused(sources, local, capsys, message)
