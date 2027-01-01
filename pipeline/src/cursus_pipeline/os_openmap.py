"""Mirror Ordnance Survey OS OpenMap Local, one ZIP of shapefiles per 100 km square."""

import struct
import zipfile
import zlib
from functools import partial
from pathlib import Path, PurePosixPath

from cursus_pipeline import os_downloads
from cursus_pipeline.errors import IngestError
from cursus_pipeline.features import OGL
from cursus_pipeline.fetching import Fetcher
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest
from cursus_pipeline.tiles import SQUARE_SIZE, Tile

TASK_NAME = "os-openmap-local"
# The service only ever has the latest release. A new one needs adding here.
RELEASE = "2026-10"
FORMAT = "ESRI® Shapefile"

# The square SU is 139 MB, and unpacks to 426 MB in 84 files.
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
        fetch=partial(
            os_downloads.fetch,
            fetcher,
            product="OpenMapLocal",
            title="OpenMap Local",
            release=RELEASE,
            area=square,
            format_=FORMAT,
            limit=MAX_ZIP_BYTES,
        ),
        validate=partial(validate, square, corner),
    )
    return run_ingest(task, store, verify=verify)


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
