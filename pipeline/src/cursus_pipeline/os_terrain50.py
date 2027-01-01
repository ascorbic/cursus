"""Mirror Ordnance Survey OS Terrain 50, and read heights from it.

It is a grid of heights of bare ground, 50 m apart, over Great Britain. One ZIP holds a smaller one
for every 10 km tile with any land in it, each with the heights as text.
"""

import io
import re
import zipfile
import zlib
from functools import partial
from pathlib import Path, PurePosixPath

import numpy as np
from numpy.typing import NDArray

from cursus_pipeline import os_downloads
from cursus_pipeline.errors import IngestError
from cursus_pipeline.features import OGL
from cursus_pipeline.fetching import Fetcher
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest
from cursus_pipeline.tiles import parse_tile

TASK_NAME = "os-terrain-50"
# The service only ever has the latest release. A new one needs adding here.
RELEASE = "2026-07"
AREA = "GB"
FORMAT = "ASCII Grid and GML (Grid)"
IDENTITY = {
    "source": "os",
    "product": "terrain50",
    "edition": RELEASE,
    "format": "ascii-grid",
    "area": AREA,
}
DESTINATION = "source/{source}/{product}/{edition}/{format}/{area}.zip"
KEY = DESTINATION.format_map(IDENTITY)

# It is 162 MB, and holds 2,858 tiles.
MAX_ZIP_BYTES = 400_000_000
MAX_MEMBERS = 5_000
MAX_TILE_BYTES = 2_000_000

SPACING = 50
GRID_TILE = 10_000
SIDE = GRID_TILE // SPACING
MEMBER = re.compile(r"data/([a-z]{2})/\1(\d\d)_OST50GRID_\d{8}\.zip")

type Corner = tuple[int, int]
type Metres = NDArray[np.float32]


def ingest(fetcher: Fetcher, store: LayeredStore, *, verify: bool = False) -> Result:
    """Mirror the whole of Great Britain, which is the only area on offer."""
    task = Ingest(
        name=TASK_NAME,
        identity=IDENTITY,
        destination=DESTINATION,
        fetch=partial(
            os_downloads.fetch,
            fetcher,
            product="Terrain50",
            title="OS Terrain 50",
            release=RELEASE,
            area=AREA,
            format_=FORMAT,
            limit=MAX_ZIP_BYTES,
        ),
        validate=validate,
    )
    return run_ingest(task, store, verify=verify)


def validate(path: Path) -> dict[str, Json]:
    """Check that the ZIP is whole, and that each tile in it is where its name says."""
    try:
        with zipfile.ZipFile(path) as archive:
            if (count := len(archive.infolist())) > MAX_MEMBERS:
                raise IngestError(f"the ZIP has {count} members")
            members = _members(archive)
            if not members:
                raise IngestError("the ZIP has no tiles of heights")
            if damaged := archive.testzip():
                raise IngestError(f"{damaged} in the ZIP fails its checksum")
            for corner, name in members.items():
                _header(_text(archive, name)[:200], corner, name)
    except (zipfile.BadZipFile, zlib.error, EOFError, NotImplementedError, RuntimeError) as error:
        raise IngestError(f"the download is not a readable ZIP: {error}") from error
    return {
        "epsg": 27700,
        "tiles": len(members),
        "edition_basis": "the version the service gives for the product",
        "licence": OGL,
    }


def read(path: Path, west: int, south: int, east: int, north: int) -> tuple[Metres, int]:
    """Heights between some bounds, which are on the 10 km grid, in rows from south to north.

    Each is the height at the middle of its 50 m cell. A tile that the product leaves out is all
    sea, and is given a height of 0. Also gives how many tiles there were.
    """
    metres = np.zeros(((north - south) // SPACING, (east - west) // SPACING), dtype=np.float32)
    found = 0
    with zipfile.ZipFile(path) as archive:
        for (left, bottom), name in _members(archive).items():
            if not (west <= left < east and south <= bottom < north):
                continue
            column, row = (left - west) // SPACING, (bottom - south) // SPACING
            metres[row : row + SIDE, column : column + SIDE] = _heights(
                _text(archive, name), (left, bottom), name
            )
            found += 1
    return metres, found


def _members(archive: zipfile.ZipFile) -> dict[Corner, str]:
    """The tiles in the ZIP, by their south-west corners."""
    found = {}
    for name in archive.namelist():
        if match := MEMBER.fullmatch(name):
            tile = parse_tile(f"{match[1]}{match[2]}SW")
            found[tile.easting, tile.northing] = name
    return found


def _text(archive: zipfile.ZipFile, name: str) -> bytes:
    """The heights of one tile, as text."""
    with zipfile.ZipFile(io.BytesIO(archive.read(name))) as tile:
        grids = [each for each in tile.infolist() if each.filename.lower().endswith(".asc")]
        if len(grids) != 1 or grids[0].file_size > MAX_TILE_BYTES:
            raise IngestError(f"{PurePosixPath(name).name} does not hold one grid of heights")
        return tile.read(grids[0])


def _header(text: bytes, corner: Corner, name: str) -> int:
    """Check where a grid is. Gives how many lines the header has."""
    lines = text.decode("ascii", "replace").splitlines()
    found = [line.split() for line in lines[:5]]
    expected = (
        ("ncols", SIDE),
        ("nrows", SIDE),
        ("xllcorner", corner[0]),
        ("yllcorner", corner[1]),
        ("cellsize", SPACING),
    )
    if found != [[key, str(value)] for key, value in expected]:
        raise IngestError(f"{PurePosixPath(name).name} has an unexpected header: {found}")
    return len(expected)


def _heights(text: bytes, corner: Corner, name: str) -> Metres:
    skipped = _header(text, corner, name)
    try:
        values = np.array(b" ".join(text.splitlines()[skipped:]).split(), dtype=np.float32)
        # Rows run north to south.
        metres: Metres = values.reshape(SIDE, SIDE)[::-1]
    except ValueError as error:
        raise IngestError(f"{PurePosixPath(name).name} is not a grid of heights") from error
    return metres
