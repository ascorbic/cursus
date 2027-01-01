import io
import json
import zipfile
from collections.abc import Callable, Iterator
from functools import cache
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import pytest
from fakes import FakeS3Client, client_error
from rasterio.io import MemoryFile
from rasterio.transform import from_origin

from cursus_pipeline import cli, ea_lidar, fetching
from cursus_pipeline.ea_lidar import (
    PRODUCTS,
    SERVICE,
    Service,
    Survey,
    validate_zip,
)
from cursus_pipeline.errors import IngestError
from cursus_pipeline.fetching import ServiceError
from cursus_pipeline.store import LayeredStore, LocalStore, S3Store
from cursus_pipeline.tiles import parse_tile

TILE = parse_tile("SU14SW")
NODATA = -9999.0
SUFFIX = "SU1040_P_11780_20210404_20210404"
# The rasters in the service's real ZIPs for this tile.
RASTERS = {
    "dtm": [f"DTM_{SUFFIX}.tif"],
    "dsm": [f"FZ_DSM_{SUFFIX}.tif"],
    "intensity": [f"Intensity_LZ_{SUFFIX}.tif"],
    "vom": [f"VOM_HS_{SUFFIX}.tif", f"VOM_{SUFFIX}.tif"],
}


@cache
def make_raster(
    west: float = 410_000,
    pixel: float = 1.0,
    size: int = 5000,
    epsg: int = 27700,
    driver: str = "GTiff",
) -> bytes:
    """A flat raster, which compresses to almost nothing at full size."""
    heights = np.full((size, size), 100.0, dtype="float32")
    heights[0, :50] = NODATA
    heights[1, 0] = 61.5
    heights[2, 0] = 138.5
    options = {"compress": "deflate", "tiled": True} if driver == "GTiff" else {}
    with MemoryFile() as memory:
        with memory.open(
            driver=driver,
            width=size,
            height=size,
            count=1,
            dtype="float32",
            crs=f"EPSG:{epsg}",
            transform=from_origin(west, 145_000, pixel, pixel),
            nodata=NODATA,
            **options,
        ) as raster:
            raster.write(heights, 1)
        return bytes(memory.read())


def make_zip(names: list[str], content: bytes | None = None, **options: Any) -> bytes:  # noqa: ANN401
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name in names:
            archive.writestr(name, make_raster(**options) if content is None else content)
            archive.writestr(str(Path(name).with_suffix(".tfw")), "1")
    return buffer.getvalue()


@cache
def product_zip(product: str) -> bytes:
    return make_zip(RASTERS[product])


def entry(product: str, year: str, tile: str = "SU1040", res: str = "1") -> dict[str, Any]:
    identifier = PRODUCTS[product].id
    return {
        "product": {"id": identifier, "label": PRODUCTS[product].label},
        "year": {"id": year, "label": year},
        "resolution": {"id": res, "label": f"{res}m"},
        "tile": {"id": tile, "label": "SU14sw"},
        "label": "",
        "uri": f"{SERVICE}/{identifier}/{year}/{res}/{tile}",
    }


def unrelated(identifier: str, label: str, year: str) -> dict[str, Any]:
    return {**entry("dtm", year), "product": {"id": identifier, "label": label}}


class FakeService:
    def __init__(self) -> None:
        self.results = [
            *(entry(product, "2021") for product in PRODUCTS),
            entry("dtm", "2018"),
            entry("dtm", "2023", tile="SU1540"),
            entry("dtm", "2024", res="2"),
            unrelated("lidar_composite_dtm", "LIDAR Composite DTM", "2025"),
            unrelated("aerial", "Aerial Photography", "NaN"),
        ]
        self.content = {PRODUCTS[product].id: product_zip(product) for product in PRODUCTS}
        self.requests: list[httpx.Request] = []
        self.failures: list[httpx.Response | Exception] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        request.read()
        self.requests.append(request)
        if self.failures:
            failure = self.failures.pop(0)
            if isinstance(failure, Exception):
                raise failure
            return failure
        if request.url.path.endswith("/search"):
            return httpx.Response(200, json={"count": len(self.results), "results": self.results})
        headers = {"content-type": "application/zip", "set-cookie": "session=1"}
        content = self.content[request.url.path.split("/")[-4]]
        return httpx.Response(200, content=content, headers=headers)

    @property
    def downloads(self) -> list[str]:
        return [str(request.url) for request in self.requests if request.method == "GET"]

    @property
    def searches(self) -> int:
        return len(self.requests) - len(self.downloads)


class Clock:
    """Time that passes only when something sleeps."""

    def __init__(self) -> None:
        self.now = 0.0
        self.waits: list[float] = []

    def sleep(self, seconds: float) -> None:
        self.waits.append(seconds)
        self.now += seconds


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeService:
    fake = FakeService()
    real = fetching.http_client

    def client() -> httpx.Client:
        with real() as original:
            headers = original.headers
        return httpx.Client(transport=httpx.MockTransport(fake), headers=headers)

    monkeypatch.setattr(fetching, "http_client", client)
    monkeypatch.setattr(fetching, "FIRST_DELAY", 0.0)
    return fake


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def service(fake: FakeService, clock: Clock, monkeypatch: pytest.MonkeyPatch) -> Iterator[Service]:
    monkeypatch.setattr(fetching, "FIRST_DELAY", 5.0)
    with fetching.http_client() as client:
        yield Service(client, sleep=clock.sleep, clock=lambda: clock.now)


def ingest(*products: str, tile: str = "SU14SW", extra: tuple[str, ...] = ()) -> int:
    return cli.main(["ingest", "ea-lidar", "--product", *products, "--tile", tile, *extra])


def stored(product: str, year: int = 2021) -> str:
    return f"source/ea/{PRODUCTS[product].id}/{year}/SU1040.zip"


@pytest.mark.parametrize("product", list(PRODUCTS))
def test_ingest_end_to_end(
    fake: FakeService, local: LocalStore, capsys: pytest.CaptureFixture[str], product: str
) -> None:
    assert ingest(product) == 0
    assert "2021" in capsys.readouterr().out
    key, identifier = stored(product), PRODUCTS[product].id
    content = fake.content[identifier]
    assert local.path(key).read_bytes() == content
    assert fake.downloads == [f"{SERVICE}/{identifier}/2021/1/SU1040"]

    (info,) = local.list("source/_records")
    record = json.loads(local.path(info.key).read_text())
    assert record["identity"] == {
        "source": "ea",
        "product": identifier,
        "year": 2021,
        "resolution": "1",
        "tile": "SU1040",
    }
    assert record["outputs"] == {key: {"sha256": local.sha256(key), "size": len(content)}}
    assert record["retrieval"]["url"] == fake.downloads[0]
    assert record["retrieval"]["headers"]["content-type"] == "application/zip"
    assert "set-cookie" not in record["retrieval"]["headers"]
    rasters = record["details"]["rasters"]
    assert sorted(raster["name"] for raster in rasters) == RASTERS[product]
    roles = ["VOM_HS", "primary"] if product == "vom" else ["primary"]
    assert sorted(raster["role"] for raster in rasters) == roles
    for raster in rasters:
        assert (raster["min"], raster["max"]) == (61.5, 138.5)
        assert raster["nodata_share"] == 50 / 25_000_000

    assert ingest(product, extra=("--verify",)) == 0
    assert len(fake.downloads) == 1
    assert "already mirrored" in capsys.readouterr().out


def test_requests_are_anonymous_and_ask_in_degrees(fake: FakeService) -> None:
    assert ingest("dtm", "vom") == 0
    assert fake.searches == 1, "one search serves every product of a tile"
    search = fake.requests[0]
    assert {request.headers["user-agent"] for request in fake.requests} == {"cursus-pipeline"}
    assert search.headers["content-type"] == "application/geo+json"
    for longitude, latitude in json.loads(search.content)["coordinates"][0]:
        assert -1.86 < longitude < -1.78
        assert 51.15 < latitude < 51.21


# Choosing a survey.


def test_year(fake: FakeService, capsys: pytest.CaptureFixture[str]) -> None:
    assert ingest("dtm", extra=("--year", "2018")) == 0
    assert fake.downloads == [f"{SERVICE}/{PRODUCTS['dtm'].id}/2018/1/SU1040"]
    assert ingest("dtm", extra=("--year", "1999")) == 1
    assert "available: 2018, 2021" in capsys.readouterr().err


def test_mirrored_year_does_not_ask_the_service(fake: FakeService) -> None:
    assert ingest("dtm") == 0
    requests = len(fake.requests)
    assert ingest("dtm", extra=("--year", "2021")) == 0
    assert len(fake.requests) == requests


def test_mirrored_survey_outlives_the_catalogue(
    fake: FakeService, capsys: pytest.CaptureFixture[str]
) -> None:
    assert ingest("dtm") == 0
    fake.results = [entry("dtm", "2018")]
    assert ingest("dtm") == 0
    fake.results = []
    assert ingest("dtm") == 0
    assert len(fake.downloads) == 1
    assert ingest("vom") == 1
    assert "no 1 m National LIDAR Programme VOM" in capsys.readouterr().err


def test_newer_survey_is_found_beside_a_mirrored_one(fake: FakeService) -> None:
    assert ingest("dtm", extra=("--year", "2018")) == 0
    assert ingest("dtm") == 0
    assert [url.split("/")[-3] for url in fake.downloads] == ["2018", "2021"]


def test_mirrored_tiles_survive_a_broken_service(
    fake: FakeService, capsys: pytest.CaptureFixture[str]
) -> None:
    assert ingest("dtm") == 0
    fake.failures = [httpx.Response(410)]
    assert ingest("dtm") == 0
    assert "using what is already mirrored" in capsys.readouterr().err
    fake.failures = [httpx.Response(410)]
    assert ingest("dtm", tile="SU14SE") == 1


def test_duplicate_results_are_ambiguous(
    fake: FakeService, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.results.append(entry("dtm", "2021"))
    assert ingest("dtm", "vom") == 1
    assert "twice for the same year" in capsys.readouterr().err
    assert len(fake.downloads) == 1


# One failure among several.


def encrypted(content: bytes) -> bytes:
    """Mark the first member as encrypted, in both of the places a ZIP says so."""
    data = bytearray(content)
    data[6] |= 1
    data[data.index(b"PK\x01\x02") + 8] |= 1
    return bytes(data)


def test_bad_product_does_not_stop_the_next(
    fake: FakeService, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.content[PRODUCTS["dtm"].id] = encrypted(product_zip("dtm"))
    assert ingest("dtm", "vom") == 1
    assert "encrypted" in capsys.readouterr().err
    assert not local.exists(stored("dtm"))
    assert local.exists(stored("vom"))


def test_damaged_source_does_not_stop_the_next(
    fake: FakeService, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    assert ingest("dtm") == 0
    local.path(stored("dtm")).write_bytes(b"damaged")
    assert ingest("dtm", "vom") == 1
    assert "no longer matches" in capsys.readouterr().err
    assert local.exists(stored("vom"))


def test_storage_failure_ends_the_command(
    fake: FakeService,
    local: LocalStore,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    class Down(FakeS3Client):
        def head_object(self, **_: str) -> dict[str, Any]:
            raise client_error("403")

    store = LayeredStore(local, S3Store(Down(), "bucket"))
    monkeypatch.setattr(cli, "open_store", lambda _: store)
    assert ingest("dtm", "vom") == 1
    assert "cursus: remote store: could not" in capsys.readouterr().err
    assert len(fake.downloads) <= 1


# Talking to the service.

DTM = Survey(PRODUCTS["dtm"], 2021, TILE)


def test_transient_errors_are_retried(
    fake: FakeService, service: Service, clock: Clock, tmp_path: Path
) -> None:
    content = product_zip("dtm")
    fake.failures = [
        httpx.Response(404),
        httpx.Response(503, headers={"retry-after": "7"}),
        httpx.ReadTimeout("slow"),
        httpx.Response(200, content=content[:-100]),
    ]
    service.download(DTM, tmp_path / "x.zip")
    assert clock.waits == [5.0, 7.0, 20.0, 40.0]
    assert (tmp_path / "x.zip").read_bytes() == content


def test_gives_up(fake: FakeService, service: Service, clock: Clock, tmp_path: Path) -> None:
    fake.failures = [httpx.Response(404) for _ in range(6)]
    with pytest.raises(ServiceError, match=r"HTTP 404 \(6 attempts\)"):
        service.download(DTM, tmp_path / "x.zip")
    assert sum(clock.waits) > 120, "a ZIP has been seen to take a minute to be ready"
    clock.waits.clear()
    fake.failures = [httpx.Response(404)]
    with pytest.raises(ServiceError, match="HTTP 404"):
        service.search(TILE)
    fake.failures = [httpx.Response(403)]
    with pytest.raises(ServiceError, match="HTTP 403"):
        service.download(DTM, tmp_path / "x.zip")
    assert clock.waits == [], "only a listed ZIP may be late, and a refusal is final"


def test_oversized_download_is_cut_off(
    fake: FakeService, service: Service, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(ea_lidar, "MAX_ZIP_BYTES", 1000)
    with pytest.raises(ServiceError, match="larger than the limit"):
        service.download(DTM, tmp_path / "x.zip")
    assert len(fake.downloads) == 1
    assert (tmp_path / "x.zip").stat().st_size <= 1000


class Trickle(httpx.SyncByteStream):
    """A body that sends chunks of one size, one every ten seconds."""

    def __init__(self, clock: Clock, size: int) -> None:
        self.clock = clock
        self.size = size

    def __iter__(self) -> Iterator[bytes]:
        while True:
            self.clock.now += 10
            yield b"x" * self.size


def test_slow_download_is_given_up(
    fake: FakeService, service: Service, clock: Clock, tmp_path: Path
) -> None:
    fake.failures = [httpx.Response(200, stream=Trickle(clock, 100)) for _ in range(6)]
    with pytest.raises(ServiceError, match="bytes arrived in 60 seconds"):
        service.download(DTM, tmp_path / "x.zip")
    assert len(fake.downloads) == 6


def test_download_has_a_total_time_limit(
    fake: FakeService, service: Service, clock: Clock, tmp_path: Path
) -> None:
    fake.failures = [httpx.Response(200, stream=Trickle(clock, 300_000))]
    with pytest.raises(ServiceError, match="longer than the limit of 1800 s"):
        service.download(DTM, tmp_path / "x.zip")
    assert clock.now < 1900


def wrong_count(body: dict[str, Any]) -> None:
    body["count"] = 99


def flat_product(body: dict[str, Any]) -> None:
    body["results"][0]["product"] = "dtm"


def elsewhere(body: dict[str, Any]) -> None:
    body["results"][0]["uri"] = "https://example.test/file.zip"


def other_identifier(body: dict[str, Any]) -> None:
    body["results"][0]["product"]["id"] = "../../work"


def swapped_product(body: dict[str, Any]) -> None:
    body["results"][0]["product"]["id"] = PRODUCTS["dsm"].id


def odd_year(body: dict[str, Any]) -> None:
    body["results"][0]["year"]["id"] = "2021/1"


@pytest.mark.parametrize(
    "change",
    [
        wrong_count,
        flat_product,
        elsewhere,
        other_identifier,
        swapped_product,
        odd_year,
        dict.clear,
    ],
)
def test_changed_search_response_is_reported(
    fake: FakeService, service: Service, change: Callable[[dict[str, Any]], None]
) -> None:
    body = {"count": len(fake.results), "results": fake.results}
    change(body)
    fake.failures = [httpx.Response(200, json=body)]
    with pytest.raises(ServiceError, match="changed shape"):
        service.search(TILE)


# What a ZIP may hold.


def refuse(tmp_path: Path, content: bytes, message: str, product: str = "dtm") -> None:
    path = tmp_path / "x.zip"
    path.write_bytes(content)
    with pytest.raises(IngestError, match=message):
        validate_zip(path, PRODUCTS[product], TILE)


@pytest.mark.parametrize(
    ("options", "message"),
    [
        ({"west": 415_000}, "bounds are"),
        ({"west": 410_000.5}, "bounds are"),
        ({"pixel": 2.0, "size": 2500}, "pixel size"),
        ({"size": 100}, "bounds are"),
        ({"epsg": 3857}, "coordinate system"),
        ({"driver": "HFA", "size": 100}, "cannot be read"),
    ],
)
def test_wrong_raster_is_refused(tmp_path: Path, options: dict[str, Any], message: str) -> None:
    refuse(tmp_path, make_zip(RASTERS["dtm"], **options), message)


@pytest.mark.parametrize("product", list(PRODUCTS))
def test_products_are_told_apart(tmp_path: Path, product: str) -> None:
    for other in PRODUCTS:
        if other != product:
            refuse(tmp_path, product_zip(other), "is not a raster of", product)


@pytest.mark.parametrize(
    ("names", "message"),
    [
        ([], "there is no DTM_SU1040 raster"),
        (["DTM_SU1540_P_1_20210404_20210404.tif"], "is not a raster of"),
        ([f"DTM_{SUFFIX}.tif", "DTM_SU1040_P_2_20210404_20210404.tif"], "expected one primary"),
        ([f"DTM_{SUFFIX}.tif", f"VOM_HS_{SUFFIX}.tif"], "is not a raster of"),
    ],
)
def test_wrong_set_of_rasters_is_refused(tmp_path: Path, names: list[str], message: str) -> None:
    refuse(tmp_path, make_zip(names, content=b"x"), message)


def test_vegetation_needs_its_primary_raster(tmp_path: Path) -> None:
    hillshade = [f"VOM_HS_{SUFFIX}.tif"]
    refuse(tmp_path, make_zip(hillshade, content=b"x"), "there is no VOM_SU1040 raster", "vom")


def test_extra_rasters_are_checked_too(tmp_path: Path) -> None:
    buffer = io.BytesIO(make_zip([f"VOM_{SUFFIX}.tif"]))
    with zipfile.ZipFile(buffer, "a") as archive:
        archive.writestr(f"VOM_HS_{SUFFIX}.tif", make_raster(west=415_000))
    refuse(tmp_path, buffer.getvalue(), "VOM_HS_.* bounds are", "vom")


@pytest.mark.parametrize("name", ["/etc/x.txt", "../x.txt", "a/b.txt", "a\\b.txt", ".hidden", ""])
def test_unsafe_names_are_refused(tmp_path: Path, name: str) -> None:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(zipfile.ZipInfo("placeholder"), "x")
        archive.infolist()[0].filename = name
    content = buffer.getvalue()
    refuse(tmp_path, content, "unsafe name")


def test_duplicate_names_are_refused(tmp_path: Path) -> None:
    refuse(tmp_path, make_zip(["a.txt", "A.txt"], content=b"x"), "same name")


def test_limits_are_checked_before_unpacking(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refuse_to_unpack(_: zipfile.ZipFile) -> None:
        raise AssertionError("unpacked before checking")

    monkeypatch.setattr(zipfile.ZipFile, "testzip", refuse_to_unpack)
    refuse(tmp_path, make_zip([f"{n}.txt" for n in range(11)], content=b"x"), "22 members")
    refuse(tmp_path, encrypted(product_zip("dtm")), "encrypted")
    with monkeypatch.context() as patch:
        patch.setattr(ea_lidar, "MAX_EXPANDED_BYTES", 1_000_000)
        refuse(tmp_path, make_zip(["bomb.txt"], content=bytes(2_000_000)), "over the limits")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_LZMA) as archive:
        archive.writestr("a.txt", "x")
    refuse(tmp_path, buffer.getvalue(), "compressed unusually")


@pytest.mark.parametrize("position", [0.1, 0.3, 0.5, 0.7])
def test_damage_is_refused(tmp_path: Path, position: float) -> None:
    damaged = bytearray(product_zip("dtm"))
    damaged[int(len(damaged) * position)] ^= 0xFF
    refuse(tmp_path, bytes(damaged), "ZIP")


def test_rounding_noise_in_the_grid_is_accepted(tmp_path: Path) -> None:
    """As in the real vegetation rasters, whose corners are off by two nanometres."""
    path = tmp_path / "x.zip"
    path.write_bytes(make_zip(RASTERS["dtm"], west=409_999.999999998))
    details: Any = validate_zip(path, PRODUCTS["dtm"], TILE)
    assert details["rasters"][0]["bounds"] == [410_000, 140_000, 415_000, 145_000]


def test_garbage_is_refused(tmp_path: Path) -> None:
    refuse(tmp_path, b"<!DOCTYPE html>", "not a readable ZIP")
    refuse(tmp_path, product_zip("dtm")[:-10], "not a readable ZIP")
    refuse(tmp_path, make_zip(RASTERS["dtm"], content=b"not a raster"), "cannot be read")
