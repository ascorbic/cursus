"""Mirror Environment Agency National LIDAR Programme rasters into the source layer.

The download service is undocumented and not ours, so everything it says is checked as it is read.
A change on their side is reported as such rather than mirrored.
"""

import io
import json
import math
import re
import time
import zipfile
import zlib
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, BinaryIO

import httpx

from cursus_pipeline.errors import IngestError
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest
from cursus_pipeline.tiles import Tile, parse_tile

TASK_NAME = "ea-lidar"
SERVICE = "https://environment.data.gov.uk/tiles/collections/survey"
USER_AGENT = "cursus-pipeline"
RESOLUTION = "1"
DESTINATION = "source/ea/{product}/{year}/{tile}.zip"


@dataclass(frozen=True)
class Product:
    """A product, and the rasters its ZIPs hold.

    `primary` and `extras` are what comes before the tile name in a raster's filename. There must
    be one primary raster. Extras may be missing, and nothing else may be there.
    """

    id: str
    label: str
    primary: str
    extras: tuple[str, ...] = ()


PRODUCTS = {
    "dtm": Product("national_lidar_programme_dtm", "National LIDAR Programme DTM", "DTM"),
    "dsm": Product(
        "national_lidar_programme_first_return_dsm",
        "National LIDAR Programme First Return DSM",
        "FZ_DSM",
    ),
    "intensity": Product(
        "national_lidar_programme_intensity", "National LIDAR Programme Intensity", "Intensity_LZ"
    ),
    "vom": Product(
        "national_lidar_programme_vom", "National LIDAR Programme VOM", "VOM", extras=("VOM_HS",)
    ),
}

# ZIPs are built on request. The wait for the first byte can be long, and the first answer may be
# 404 until the ZIP is ready.
TIMEOUT = httpx.Timeout(30.0, read=300.0)
SEARCH_ATTEMPTS = 3
DOWNLOAD_ATTEMPTS = 6
FIRST_DELAY = 5.0
LONGEST_DELAY = 120.0

# The largest ZIPs seen are 73 MB, holding one 5000 x 5000 raster of 100 MB unpacked.
MAX_SEARCH_BYTES = 10_000_000
MAX_ZIP_BYTES = 300_000_000
MAX_EXPANDED_BYTES = 600_000_000
MAX_MEMBERS = 20
# Including every attempt and the waits between them.
MAX_SECONDS = 1800.0
SLOW_WINDOW = 60.0
SLOW_BYTES_PER_SECOND = 20_000

# Metres. Some of the service's files have rounding noise of a few nanometres in their corners.
GRID_TOLERANCE = 0.001


class ServiceError(IngestError):
    """The download service is unreachable, refused a request, or has changed."""


class _TransientError(Exception):
    def __init__(self, message: str, retry_after: float | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


@dataclass(frozen=True)
class Survey:
    """One downloadable product, for one tile and year."""

    product: Product
    year: int
    tile: Tile

    @property
    def url(self) -> str:
        return f"{SERVICE}/{self.product.id}/{self.year}/{RESOLUTION}/{self.tile.ea_name}"


def http_client() -> httpx.Client:
    # Plain encoding, so that what is stored is byte for byte what the service sent.
    headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "identity"}
    return httpx.Client(headers=headers, timeout=TIMEOUT)


class Service:
    """The survey download service."""

    def __init__(
        self,
        client: httpx.Client,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._client = client
        self._sleep = sleep
        self._clock = clock

    def search(self, tile: Tile) -> list[Survey]:
        """Every product in `PRODUCTS` that the service lists for a tile."""

        def request(deadline: float) -> Any:  # noqa: ANN401 (unchecked JSON)
            body = io.BytesIO()
            with self._client.stream(
                "POST",
                f"{SERVICE}/search",
                json=_search_polygon(tile),
                headers={"Content-Type": "application/geo+json"},
            ) as response:
                _check_status(response)
                self._receive(response, body, MAX_SEARCH_BYTES, deadline)
            try:
                return json.loads(body.getvalue())
            except ValueError as error:
                raise ServiceError("the search service did not return JSON") from error

        body = self._retry(request, SEARCH_ATTEMPTS, f"search for {tile.os_name}")
        return _read_search(body, tile)

    def download(self, survey: Survey, path: Path) -> dict[str, Json]:
        """Stream a ZIP that the service lists to disk, and describe the retrieval."""

        def request(deadline: float) -> dict[str, Json]:
            retrieved = datetime.now(UTC).isoformat(timespec="seconds")
            with self._client.stream("GET", survey.url) as response:
                _check_status(response, not_ready=404)
                with path.open("wb") as target:
                    self._receive(response, target, MAX_ZIP_BYTES, deadline)
                headers = {
                    name: value for name, value in response.headers.items() if name != "set-cookie"
                }
            # There is no Content-Length to compare with. A ZIP's index is at its end, so a
            # truncated one is not recognised as a ZIP.
            if not zipfile.is_zipfile(path):
                raise _TransientError(
                    f"got {path.stat().st_size} bytes of {headers.get('content-type')} "
                    "that are not a complete ZIP"
                )
            return {"url": survey.url, "retrieved": retrieved, "headers": headers}

        return self._retry(request, DOWNLOAD_ATTEMPTS, f"download {survey.url}")

    def _receive(
        self, response: httpx.Response, target: BinaryIO, limit: int, deadline: float
    ) -> None:
        """Copy a response, giving up if it is too big, too slow or too late."""
        total = window_bytes = 0
        window_start = self._clock()
        for chunk in response.iter_bytes():
            total += len(chunk)
            window_bytes += len(chunk)
            if total > limit:
                raise ServiceError(f"the response is larger than the limit of {limit} bytes")
            now = self._clock()
            if now > deadline:
                raise ServiceError(f"it took longer than the limit of {MAX_SECONDS:.0f} s")
            if (elapsed := now - window_start) >= SLOW_WINDOW:
                if window_bytes < SLOW_BYTES_PER_SECOND * elapsed:
                    raise _TransientError(
                        f"only {window_bytes} bytes arrived in {elapsed:.0f} seconds"
                    )
                window_start, window_bytes = now, 0
            target.write(chunk)

    def _retry[T](self, request: Callable[[float], T], attempts: int, action: str) -> T:
        deadline = self._clock() + MAX_SECONDS
        delay = FIRST_DELAY
        for attempt in range(1, attempts + 1):
            try:
                return request(deadline)
            except (httpx.TransportError, _TransientError) as error:
                reason = str(error) or type(error).__name__
                wait = min(getattr(error, "retry_after", None) or delay, LONGEST_DELAY)
                if attempt == attempts or self._clock() + wait > deadline:
                    raise ServiceError(
                        f"could not {action}: {reason} ({attempt} attempts)"
                    ) from error
                self._sleep(wait)
                delay *= 2
            except (httpx.HTTPError, ServiceError) as error:
                raise ServiceError(f"could not {action}: {error}") from error
        raise AssertionError("unreachable")


def _check_status(response: httpx.Response, not_ready: int | None = None) -> None:
    status = response.status_code
    if status == 200:
        return
    message = f"HTTP {status}"
    if status in {408, 429, not_ready} or status >= 500:
        after = response.headers.get("retry-after", "")
        raise _TransientError(message, float(after) if after.isdecimal() else None)
    raise ServiceError(message)


def _search_polygon(tile: Tile) -> dict[str, Any]:
    """A tile as GeoJSON, in longitude and latitude as the service expects.

    It is drawn 500 m inside the tile, so that neighbours are not matched as well.
    """
    from rasterio.warp import transform

    west, south, east, north = tile.bounds
    west, south, east, north = west + 500, south + 500, east - 500, north - 500
    longitudes, latitudes = transform(
        "EPSG:27700",
        "EPSG:4326",
        [west, east, east, west, west],
        [south, south, north, north, south],
    )
    ring = [
        [round(longitude, 6), round(latitude, 6)]
        for longitude, latitude in zip(longitudes, latitudes, strict=True)
    ]
    return {"type": "Polygon", "coordinates": [ring]}


def _read_search(body: Any, tile: Tile) -> list[Survey]:  # noqa: ANN401 (unchecked JSON)
    surveys = []
    try:
        results = body["results"]
        if body["count"] != len(results):
            raise ValueError(f"{body['count']} results promised, {len(results)} given")
        for result in results:
            identifier, label = result["product"]["id"], result["product"]["label"]
            product = next(
                (
                    each
                    for each in PRODUCTS.values()
                    if identifier == each.id or label == each.label
                ),
                None,
            )
            if (
                product is None
                or result["resolution"]["id"] != RESOLUTION
                or result["tile"]["id"] != tile.ea_name
            ):
                continue
            if (identifier, label) != (product.id, product.label):
                raise ValueError(f"{product.label!r} is now {identifier!r}, {label!r}")
            year = result["year"]["id"]
            if not re.fullmatch(r"[12][0-9]{3}", year):
                raise ValueError(f"unexpected year {year!r}")
            survey = Survey(product, int(year), tile)
            if result["uri"] != survey.url:
                raise ValueError(f"unexpected download address {result['uri']!r}")
            surveys.append(survey)
    except (KeyError, TypeError, ValueError) as error:
        raise ServiceError(
            f"the search response has changed shape ({type(error).__name__}: {error})"
        ) from error
    return surveys


class Catalogue:
    """What can be had: surveys already in the store, and those the service lists.

    The store is listed once. The service is asked at most once per tile, and only when the store
    cannot settle the matter.
    """

    def __init__(self, service: Service, store: LayeredStore, warn: Callable[[str], None]) -> None:
        self._service = service
        self._warn = warn
        self._mirrored = _mirrored(store)
        self._searches: dict[Tile, list[Survey] | ServiceError] = {}

    def choose(self, product: Product, tile: Tile, year: int | None) -> Survey:
        """The requested year of a product, or the most recent one."""
        mirrored = {
            survey.year
            for survey in self._mirrored
            if survey.product == product and survey.tile == tile
        }
        if year in mirrored:
            return Survey(product, year, tile)

        listed: list[int] = []
        try:
            listed = [each.year for each in self._search(tile) if each.product == product]
        except ServiceError as error:
            if year is not None or not mirrored:
                raise
            self._warn(f"{tile.os_name}: {error}; using what is already mirrored")
        if len(set(listed)) != len(listed):
            raise IngestError(f"the service lists {product.label} twice for the same year")
        available = sorted(mirrored.union(listed))
        if not available:
            raise IngestError(f"no 1 m {product.label} found for {tile.os_name}")
        if year is None:
            return Survey(product, available[-1], tile)
        if year not in available:
            years = ", ".join(map(str, available))
            raise IngestError(
                f"no {product.label} from {year} for {tile.os_name}; available: {years}"
            )
        return Survey(product, year, tile)

    def _search(self, tile: Tile) -> list[Survey]:
        if tile not in self._searches:
            try:
                self._searches[tile] = self._service.search(tile)
            except ServiceError as error:
                self._searches[tile] = error
        found = self._searches[tile]
        if isinstance(found, ServiceError):
            raise found
        return found


def _mirrored(store: LayeredStore) -> set[Survey]:
    """Surveys in the store. Keys follow from identities, so the listing is enough."""
    products = {product.id: product for product in PRODUCTS.values()}
    surveys = set()
    for info in store.list("source/ea"):
        match = re.fullmatch(r"source/ea/(\w+)/(\d{4})/(\w+)\.zip", info.key)
        if match and match[1] in products:
            try:
                tile = parse_tile(match[3])
            except ValueError:
                continue
            surveys.add(Survey(products[match[1]], int(match[2]), tile))
    return surveys


def ingest(
    survey: Survey, service: Service, store: LayeredStore, *, verify: bool = False
) -> Result:
    task = Ingest(
        name=TASK_NAME,
        identity={
            "source": "ea",
            "product": survey.product.id,
            "year": survey.year,
            "resolution": RESOLUTION,
            "tile": survey.tile.ea_name,
        },
        destination=DESTINATION,
        fetch=lambda path: service.download(survey, path),
        validate=lambda path: validate_zip(path, survey.product, survey.tile),
    )
    return run_ingest(task, store, verify=verify)


def validate_zip(path: Path, product: Product, tile: Tile) -> dict[str, Json]:
    """Check that a ZIP holds this product for exactly this tile, and measure its rasters."""
    members = _check_archive(path)
    rasters = _identify_rasters(members, product, tile)
    return {
        "members": members,
        "rasters": [
            {"name": name, "role": role, **_measure(path, name, tile)}
            for role, name in rasters.items()
        ],
    }


def _check_archive(path: Path) -> list[str]:
    """Names of a ZIP's members, having checked that it is safe to unpack and undamaged."""
    try:
        with zipfile.ZipFile(path) as archive:
            members = archive.infolist()
            if len(members) > MAX_MEMBERS:
                raise IngestError(f"the ZIP has {len(members)} members, more than {MAX_MEMBERS}")
            names = [member.orig_filename for member in members]
            for member in members:
                # The service's ZIPs are flat, so any kind of path is unexpected.
                if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.() -]*", member.orig_filename):
                    raise IngestError(f"unsafe name in the ZIP: {member.orig_filename!r}")
                if member.flag_bits & 0x1:
                    raise IngestError(f"{member.filename} in the ZIP is encrypted")
                if member.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                    raise IngestError(f"{member.filename} in the ZIP is compressed unusually")
            if len({name.lower() for name in names}) != len(names):
                raise IngestError("the ZIP has two members with the same name")
            packed = sum(member.compress_size for member in members)
            expanded = sum(member.file_size for member in members)
            if packed > MAX_ZIP_BYTES or expanded > MAX_EXPANDED_BYTES:
                raise IngestError(
                    f"the ZIP holds {packed} bytes that unpack to {expanded}, over the limits of "
                    f"{MAX_ZIP_BYTES} and {MAX_EXPANDED_BYTES}"
                )
            # Reads no more of each member than the size checked above.
            if damaged := archive.testzip():
                raise IngestError(f"{damaged} in the ZIP fails its checksum")
    except (zipfile.BadZipFile, zlib.error, EOFError, RuntimeError, ValueError) as error:
        raise IngestError(f"the download is not a readable ZIP: {error}") from error
    return names


def _identify_rasters(members: list[str], product: Product, tile: Tile) -> dict[str, str]:
    """Raster names by role, which is `primary` or the prefix of an extra."""
    roles = {product.primary: "primary", **{extra: extra for extra in product.extras}}
    found: dict[str, str] = {}
    for name in members:
        if not name.lower().endswith((".tif", ".tiff")):
            continue
        match = re.fullmatch(rf"(\w+?)_{tile.ea_name}_\w+\.tiff?", name)
        role = roles.get(match[1]) if match else None
        if role is None:
            raise IngestError(f"{name} is not a raster of {product.label} for {tile.ea_name}")
        if role in found:
            raise IngestError(f"expected one {role} raster, found {found[role]} and {name}")
        found[role] = name
    if "primary" not in found:
        raise IngestError(f"there is no {product.primary}_{tile.ea_name} raster in {members}")
    return found


def _measure(path: Path, name: str, tile: Tile) -> dict[str, Json]:
    """Check a raster's grid and gather statistics.

    It is read in strips straight from the ZIP, never unpacked to disk or held whole.
    """
    import numpy as np
    import rasterio
    from rasterio.windows import Window

    try:
        # Only the GeoTIFF itself counts, not files beside it that could override its contents.
        with (
            rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_PAM_ENABLED=False),
            rasterio.open(f"/vsizip/{{{path}}}/{name}", driver="GTiff") as raster,
        ):
            problems = []
            epsg = raster.crs.to_epsg() if raster.crs else None
            west, south, east, north = tile.bounds
            if epsg != 27700:
                problems.append(f"coordinate system is {raster.crs}, not EPSG:27700")
            grid = raster.transform
            if not _near((grid.a, grid.b, grid.d, grid.e), (1, 0, 0, -1), 1e-6):
                problems.append(f"pixel size is {raster.res} or it is turned, not 1 m north up")
            if not _near(raster.bounds, tile.bounds, GRID_TOLERANCE):
                problems.append(f"bounds are {tuple(raster.bounds)}, not {tile.bounds}")
            if (raster.width, raster.height) != (east - west, north - south):
                problems.append(f"size is {raster.width} x {raster.height}")
            if raster.count != 1:
                problems.append(f"there are {raster.count} bands, not 1")
            elif math.prod(raster.block_shapes[0]) > raster.width * raster.height:
                problems.append(f"its blocks are {raster.block_shapes[0]} pixels")
            if problems:
                raise IngestError(f"{name} is not as expected: {'; '.join(problems)}")

            missing, low, high = 0, math.inf, -math.inf
            for row in range(0, raster.height, 256):
                rows = min(256, raster.height - row)
                strip = raster.read(1, window=Window(0, row, raster.width, rows))
                valid = np.isfinite(strip)
                if raster.nodata is not None:
                    valid &= strip != raster.nodata
                values = strip[valid]
                missing += strip.size - values.size
                if values.size:
                    low = min(low, float(values.min()))
                    high = max(high, float(values.max()))
            return {
                "epsg": epsg,
                "bounds": [round(edge) for edge in raster.bounds],
                "pixel_size": 1,
                "width": raster.width,
                "height": raster.height,
                "data_type": raster.dtypes[0],
                "nodata": _finite(raster.nodata),
                "nodata_share": missing / (raster.width * raster.height),
                "min": _finite(low),
                "max": _finite(high),
            }
    except rasterio.errors.RasterioError as error:
        raise IngestError(f"{name} cannot be read: {error}") from error


def _near(values: Iterable[float], expected: Iterable[float], tolerance: float) -> bool:
    return all(
        abs(value - wanted) <= tolerance for value, wanted in zip(values, expected, strict=True)
    )


def _finite(value: float | None) -> float | str | None:
    """JSON has no NaN or infinity: an empty raster has no minimum, and no-data may be NaN."""
    if value is None or math.isinf(value):
        return None
    return "nan" if math.isnan(value) else float(value)
