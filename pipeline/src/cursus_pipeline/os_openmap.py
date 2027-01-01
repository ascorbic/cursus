"""Mirror Ordnance Survey OS OpenMap Local, one ZIP of shapefiles per 100 km square."""

import hashlib
import re
import struct
import zipfile
import zlib
from functools import partial
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from typing import Any

import httpx

from cursus_pipeline.errors import IngestError
from cursus_pipeline.features import OGL
from cursus_pipeline.fetching import Fetcher, ServiceError, TransientError
from cursus_pipeline.store import CHUNK_SIZE, LayeredStore
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest
from cursus_pipeline.tiles import SQUARE_SIZE, Tile

TASK_NAME = "os-openmap-local"
SERVICE = "https://api.os.uk/downloads/v1/products/OpenMapLocal"
# The service only ever has the latest release. A new one needs adding here.
RELEASE = "2026-10"
FORMAT = "ESRI® Shapefile"

# The square SU is 139 MB, and unpacks to 426 MB in 84 files.
MAX_ANSWER_BYTES = 1_000_000
MAX_ZIP_BYTES = 600_000_000
MAX_EXPANDED_BYTES = 2_000_000_000
MAX_MEMBERS = 200

# Layers that must be there, with their shape types: 3 is a line and 5 a polygon.
LAYERS = {"Building": 5, "Road": 3, "SurfaceWater_Area": 5, "SurfaceWater_Line": 3, "Woodland": 5}


def square_of(tile: Tile) -> str:
    return tile.os_name[:2]


def ingest(tile: Tile, fetcher: Fetcher, store: LayeredStore, *, verify: bool = False) -> Result:
    """Mirror the 100 km square that a tile is in."""
    square = square_of(tile)
    corner = (tile.easting // SQUARE_SIZE, tile.northing // SQUARE_SIZE)
    task = Ingest(
        name=TASK_NAME,
        identity={
            "source": "os",
            "product": "openmap_local",
            "edition": RELEASE,
            "format": "shapefile",
            "area": square,
        },
        destination="source/{source}/{product}/{edition}/{format}/{area}.zip",
        fetch=partial(_fetch, square, fetcher),
        validate=partial(validate, square, corner),
    )
    return run_ingest(task, store, verify=verify)


def _fetch(square: str, fetcher: Fetcher, path: Path) -> dict[str, Json]:
    def request(deadline: float) -> dict[str, Json]:
        product = _ask(fetcher, SERVICE, deadline)
        if not isinstance(product, dict) or product.get("id") != "OpenMapLocal":
            raise ServiceError("the product description has changed shape")
        if product.get("version") != RELEASE:
            raise ServiceError(
                f"the service now has release {product.get('version')}, not {RELEASE}: "
                "the new one needs adding here"
            )
        size, md5, url = _find_download(
            _ask(fetcher, f"{SERVICE}/downloads?{httpx.QueryParams({'area': square})}", deadline),
            square,
        )
        retrieval = fetcher.download(
            url, path, limit=MAX_ZIP_BYTES, deadline=deadline, follow_redirects=True
        )
        if (actual := path.stat().st_size) != size:
            raise TransientError(f"got {actual} bytes of {size}")
        if (digest := _md5(path)) != md5:
            raise TransientError(f"the download is damaged: its MD5 is {digest}, not {md5}")
        return {**retrieval, "published_md5": md5}

    return fetcher.retry(request, f"fetch OpenMap Local for {square}")


def _ask(fetcher: Fetcher, url: str, deadline: float) -> Any:  # noqa: ANN401 (unchecked JSON)
    import json

    with TemporaryDirectory(prefix="cursus-") as directory:
        path = Path(directory) / "answer.json"
        fetcher.download(url, path, limit=MAX_ANSWER_BYTES, deadline=deadline)
        try:
            return json.loads(path.read_bytes())
        except ValueError as error:
            raise ServiceError(f"{url} did not return JSON") from error


def _find_download(entries: Any, square: str) -> tuple[int, str, str]:  # noqa: ANN401
    try:
        (entry,) = (each for each in entries if each["format"] == FORMAT and each["area"] == square)
        size, md5, url = entry["size"], entry["md5"], entry["url"]
        if type(size) is not int or not re.fullmatch(r"[0-9a-f]{32}", md5):
            raise ValueError(f"size {size!r} and MD5 {md5!r}")
        if not url.startswith(f"{SERVICE}/downloads?"):
            raise ValueError(f"unexpected download address {url!r}")
    except (AttributeError, KeyError, TypeError, ValueError) as error:
        raise ServiceError(
            f"the list of downloads for {square} has changed shape "
            f"({type(error).__name__}: {error})"
        ) from error
    return size, md5, url


def _md5(path: Path) -> str:
    digest = hashlib.md5(usedforsecurity=False)
    with path.open("rb") as stream:
        while chunk := stream.read(CHUNK_SIZE):
            digest.update(chunk)
    return digest.hexdigest()


def validate(square: str, corner: tuple[int, int], path: Path) -> dict[str, Json]:
    """Check that a ZIP is whole and holds this square's layers in British National Grid."""
    try:
        with zipfile.ZipFile(path) as archive:
            members = archive.infolist()
            expanded = sum(member.file_size for member in members)
            if len(members) > MAX_MEMBERS or expanded > MAX_EXPANDED_BYTES:
                raise IngestError(f"the ZIP has {len(members)} members of {expanded} bytes")
            for member in members:
                parts = PurePosixPath(member.orig_filename).parts
                if member.orig_filename.startswith("/") or ".." in parts:
                    raise IngestError(f"unsafe name in the ZIP: {member.orig_filename!r}")
                if member.flag_bits & 0x1:
                    raise IngestError(f"{member.filename} in the ZIP is encrypted")
            if damaged := archive.testzip():
                raise IngestError(f"{damaged} in the ZIP fails its checksum")
            names = {PurePosixPath(member.filename).name: member for member in members}
            layers = sorted(name[:-4] for name in names if name.endswith(".shp"))
            for layer, shape in LAYERS.items():
                _check_layer(archive, names, f"{square}_{layer}", shape, corner)
    except (
        zipfile.BadZipFile,
        zlib.error,
        EOFError,
        NotImplementedError,
        RuntimeError,
        struct.error,
    ) as error:
        raise IngestError(f"the download is not a readable ZIP: {error}") from error
    return {
        "epsg": 27700,
        "layers": layers,
        "edition_basis": "the version the service gives for the product",
        "licence": OGL,
    }


def _check_layer(
    archive: zipfile.ZipFile,
    names: dict[str, zipfile.ZipInfo],
    name: str,
    shape: int,
    corner: tuple[int, int],
) -> None:
    if missing := [end for end in ("shp", "shx", "dbf", "prj") if f"{name}.{end}" not in names]:
        raise IngestError(f"the ZIP has no {name}.{missing[0]}")
    projection = archive.read(names[f"{name}.prj"])
    if b'"British_National_Grid"' not in projection:
        raise IngestError(f"{name} is not in British National Grid: {projection[:80]!r}")
    with archive.open(names[f"{name}.shp"]) as stream:
        header = stream.read(100)
    (code,), (kind,) = struct.unpack(">i", header[:4]), struct.unpack("<i", header[32:36])
    if (code, kind) != (9994, shape):
        raise IngestError(f"{name} holds shapes of type {kind}, not {shape}")
    west, south, east, north = struct.unpack("<4d", header[36:68])
    left, bottom = corner[0] * SQUARE_SIZE, corner[1] * SQUARE_SIZE
    if not (
        west <= left + SQUARE_SIZE
        and east >= left
        and south <= bottom + SQUARE_SIZE
        and north >= bottom
    ):
        raise IngestError(f"{name} covers {west, south, east, north}, outside its square")
