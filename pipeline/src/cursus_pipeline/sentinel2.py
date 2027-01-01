"""Mirror parts of the Copernicus Sentinel-2 quarterly mosaics, and read reflectances from them.

Each file is one band of one quarter over 100 km, as a cloud-optimised GeoTIFF of about 170 MB. It
starts with an index of its blocks, so two sorts of object are mirrored, both byte for byte as the
server sent them: the start of a file, and the blocks of one square of 1,024 pixels. The squares
are those of the file's own grid and not of our tiles, so neighbouring tiles share them.

`assembled` puts the pieces back where they were in the file, and GDAL reads that.
"""

import os
import re
from collections.abc import Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from itertools import pairwise, product
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, NamedTuple

import numpy as np
import rasterio
from numpy.typing import NDArray
from rasterio.errors import RasterioError
from rasterio.windows import Window

from cursus_pipeline.errors import IngestError, TaskError
from cursus_pipeline.fetching import Fetcher, ServiceError, TransientError, check_status
from cursus_pipeline.osgb import to_utm30
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest
from cursus_pipeline.tiles import TILE_SIZE, Tile

TASK_NAME = "sentinel-2"
SERVICE = "https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics"
# The name that requests to this server carry says nothing about who is asking.
USER_AGENT = "geo-data-client/1.0"
LICENCE = (
    "Legal Notice on the use of Copernicus Sentinel Data and Service Information: "
    "https://sentinels.copernicus.eu/documents/247904/690755/Sentinel_Data_Legal_Notice"
)

# What each snapshot is made of. To take newer quarters, add a snapshot and pin it.
SNAPSHOTS: Mapping[str, tuple[str, ...]] = {"2023-2025-q2": ("2023Q2", "2024Q2", "2025Q2")}
LATEST = "2023-2025-q2"
# Red and near-infrared.
RED, NIR = "B04", "B08"
BANDS = (RED, NIR)
# The one square of the mosaic that holds the whole area.
MOSAIC = "30UWB_0_0"
DESTINATION = "source/copernicus/sentinel2_quarterly_mosaics/{quarter}/{mosaic}/{band}/{part}"

# In UTM zone 30N: the north-west corner of the mosaic, and its size in pixels.
WEST, NORTH = 499_980, 5_700_000
PIXEL = 10
SIDE = 10_008
NO_DATA = -32768

START = "start.bin"
START_BYTES = 65_536
# Pixels along a side of the squares that blocks are mirrored in.
SQUARE = 1_024
MAX_RANGE_BYTES = 20_000_000
# A cloud-optimised file has a few bytes between blocks.
MAX_GAP = 64

type Values = NDArray[np.int16]


class Part(NamedTuple):
    """A square of a file, counted from the north-west corner."""

    row: int
    column: int

    @property
    def name(self) -> str:
        return f"{self.row:02}-{self.column:02}.bin"


@dataclass(frozen=True)
class Range:
    """Where some bytes are in a file."""

    start: int
    size: int


def key(quarter: str, band: str, part: str) -> str:
    return DESTINATION.format(quarter=quarter, mosaic=MOSAIC, band=band, part=part)


def pixels_around(tile: Tile, margin: float) -> Window:
    """The pixels that cover a tile and a margin in metres around it."""
    along = np.linspace(-margin, TILE_SIZE + margin, 41)
    first, last = np.full(41, along[0]), np.full(41, along[-1])
    eastings = tile.easting + np.concatenate([along, along, first, last])
    northings = tile.northing + np.concatenate([first, last, along, along])
    x, y = to_utm30(eastings=eastings.tolist(), northings=northings.tolist())
    left, right = int((min(x) - WEST) // PIXEL), int((max(x) - WEST) // PIXEL)
    top, bottom = int((NORTH - max(y)) // PIXEL), int((NORTH - min(y)) // PIXEL)
    if left < 0 or top < 0 or right >= SIDE or bottom >= SIDE:
        raise TaskError(f"{tile.os_name} is not inside the mosaic {MOSAIC}")
    return Window(left, top, right - left + 1, bottom - top + 1)


def parts_of(window: Window) -> list[Part]:
    """The squares that hold a window."""
    rows, columns = (
        range(first // SQUARE, (first + size - 1) // SQUARE + 1)
        for first, size in (
            (window.row_off, window.height),
            (window.col_off, window.width),
        )
    )
    return [Part(row, column) for row, column in product(rows, columns)]


def sources(snapshot: str, tile: Tile, margin: float) -> dict[str, str]:
    """Every object that a tile needs from a snapshot, by a name for it."""
    names = [START, *(each.name for each in parts_of(pixels_around(tile, margin)))]
    return {
        f"{band}_{quarter}_{name.removesuffix('.bin')}".lower(): key(quarter, band, name)
        for quarter, band, name in product(SNAPSHOTS[snapshot], BANDS, names)
    }


# Where things are in a file.


def _open(path: Path) -> Any:  # noqa: ANN401 (rasterio has no types)
    raster = rasterio.open(path, driver="GTiff")
    if (raster.width, raster.height, raster.count, raster.dtypes[0], raster.nodata) != (
        SIDE,
        SIDE,
        1,
        "int16",
        NO_DATA,
    ) or tuple(raster.transform)[:6] != (PIXEL, 0, WEST, 0, -PIXEL, NORTH):
        raster.close()
        raise IngestError("the mosaic is not the grid of 10 m pixels that is expected")
    if raster.crs.to_epsg() != 32630:
        raster.close()
        raise IngestError(f"the mosaic is in {raster.crs}, not UTM zone 30N")
    return raster


def ranges(raster: Any, part: Part) -> list[Range]:  # noqa: ANN401
    """The bytes of a square: one range for each row of its blocks, without any that are empty."""
    ((size, width),) = raster.block_shapes
    if size != width or SQUARE % size:
        raise IngestError(f"the blocks of the mosaic are {size} by {width} pixels")
    each, last = SQUARE // size, (SIDE - 1) // size

    def value(what: str, column: int, row: int) -> int:
        found = raster.get_tag_item(f"BLOCK_{what}_{column}_{row}", "TIFF", bidx=1)
        return int(found or 0)

    found = []
    for row in range(part.row * each, min((part.row + 1) * each, last + 1)):
        columns = range(part.column * each, min((part.column + 1) * each, last + 1))
        blocks = [(value("OFFSET", column, row), value("SIZE", column, row)) for column in columns]
        blocks = [block for block in blocks if block[1]]
        if not blocks:
            continue
        for (start, length), (following, _) in pairwise(blocks):
            if not 0 <= following - start - length <= MAX_GAP:
                raise IngestError("the blocks of the mosaic are not side by side")
        first, (start, length) = blocks[0][0], blocks[-1]
        found.append(Range(first, start + length - first))
    return found


@contextmanager
def assembled(start: Path, parts: Mapping[Part, Path]) -> Iterator[Any]:
    """Open a file of which only the start and some squares are there. The rest reads as errors."""
    with TemporaryDirectory(prefix="cursus-") as directory:
        path = Path(directory) / "mosaic.tif"
        path.write_bytes(start.read_bytes())
        # Long enough for the blocks that are wanted, with holes that take no space on disk.
        os.truncate(path, max(path.stat().st_size, 1 << 30))
        with _open(path) as raster:
            places = {part: ranges(raster, part) for part in parts}
        with path.open("r+b") as target:
            for part, source in parts.items():
                if source.stat().st_size != sum(each.size for each in places[part]):
                    raise IngestError(f"the square {part.name} is not the size that the file says")
                with source.open("rb") as stream:
                    for each in places[part]:
                        target.seek(each.start)
                        target.write(stream.read(each.size))
        with _open(path) as raster:
            yield raster


def read(start: Path, parts: Mapping[Part, Path], window: Window) -> Values:
    """The pixels of a window, with north at the top."""
    if missing := set(parts_of(window)) - parts.keys():
        raise TaskError(f"squares of the mosaic are missing: {sorted(missing)}")
    with assembled(start, parts) as raster:
        found: Values = raster.read(1, window=window)
    return found


# Ingest.


def ingest(
    tile: Tile,
    margin: float,
    fetcher: Fetcher,
    store: LayeredStore,
    *,
    snapshot: str = LATEST,
    verify: bool = False,
) -> list[Result]:
    """Mirror everything that a tile needs from a snapshot."""
    wanted = parts_of(pixels_around(tile, margin))
    found = []
    for quarter, band in product(SNAPSHOTS[snapshot], BANDS):
        first = _ingest_start(quarter, band, fetcher, store, verify=verify)
        start = store.local_path(key(quarter, band, START))
        tag = ((first.record["retrieval"] or {}).get("headers") or {}).get("etag")
        found.append(first)
        found += [
            _ingest_part(quarter, band, part, start, tag, fetcher, store, verify=verify)
            for part in wanted
        ]
    return found


def _identity(quarter: str, band: str, part: str) -> dict[str, Json]:
    return {"quarter": quarter, "mosaic": MOSAIC, "band": band, "part": part}


def _ingest_start(
    quarter: str, band: str, fetcher: Fetcher, store: LayeredStore, *, verify: bool
) -> Result:
    def validate(path: Path) -> dict[str, Json]:
        try:
            with assembled(path, {}) as raster:
                ((size, _),) = raster.block_shapes
        except RasterioError as error:
            raise IngestError(f"this is not the start of a GeoTIFF: {error}") from error
        return {"epsg": 32630, "block_pixels": size, "licence": LICENCE}

    task = Ingest(
        name=TASK_NAME,
        identity=_identity(quarter, band, START),
        destination=DESTINATION,
        fetch=partial(_fetch, fetcher, quarter, band, [Range(0, START_BYTES)], None),
        validate=validate,
    )
    return run_ingest(task, store, verify=verify)


def _ingest_part(
    quarter: str,
    band: str,
    part: Part,
    start: Path,
    tag: str | None,
    fetcher: Fetcher,
    store: LayeredStore,
    *,
    verify: bool,
) -> Result:
    with assembled(start, {}) as raster:
        wanted = ranges(raster, part)

    def validate(path: Path) -> dict[str, Json]:
        """Every block is decoded, which also compares it with the checksum in it."""
        row, column = part.row * SQUARE, part.column * SQUARE
        window = Window(column, row, min(SQUARE, SIDE - column), min(SQUARE, SIDE - row))
        try:
            values = read(start, {part: path}, window)
        except RasterioError as error:
            raise IngestError(f"the blocks cannot be read: {error}") from error
        return {
            "no_data": round(float((values == NO_DATA).mean()), 6),
            "licence": LICENCE,
        }

    task = Ingest(
        name=TASK_NAME,
        identity=_identity(quarter, band, part.name),
        destination=DESTINATION,
        fetch=partial(_fetch, fetcher, quarter, band, wanted, tag),
        validate=validate,
    )
    return run_ingest(task, store, verify=verify)


def _fetch(
    fetcher: Fetcher,
    quarter: str,
    band: str,
    wanted: Sequence[Range],
    tag: str | None,
    path: Path,
) -> dict[str, Json]:
    """Fetch some ranges of a file, one after another, and keep them end to end."""
    url = f"{SERVICE}/{quarter[:4]}/{quarter[4:]}/{MOSAIC}/{band}.tif"
    retrieved = datetime.now(UTC).isoformat(timespec="seconds")
    headers: dict[str, Json] = {}

    def request(each: Range, target: Path, deadline: float) -> dict[str, Json]:
        last = each.start + each.size - 1
        asked = {"Range": f"bytes={each.start}-{last}", "User-Agent": USER_AGENT}
        with fetcher.client.stream("GET", url, headers=asked) as response:
            if response.status_code != 206:
                check_status(response)
                raise ServiceError("the server sent the whole file, not the part asked for")
            sent = response.headers.get("content-range", "")
            if not re.fullmatch(rf"bytes {each.start}-{last}/\d+", sent):
                raise ServiceError(f"asked for bytes {each.start}-{last}, and got {sent!r}")
            if tag is not None and response.headers.get("etag") != tag:
                raise ServiceError(f"{url} has changed since its start was mirrored")
            with target.open("wb") as stream:
                fetcher.receive(response, stream, MAX_RANGE_BYTES, deadline)
            if (size := target.stat().st_size) != each.size:
                raise TransientError(f"got {size} bytes of {each.size}")
            return {name: value for name, value in response.headers.items() if name != "set-cookie"}

    with path.open("wb") as whole:
        for each in wanted:
            piece = path.with_suffix(".part")
            headers = fetcher.retry(partial(request, each, piece), f"fetch part of {url}")
            whole.write(piece.read_bytes())
            piece.unlink()
    return {
        "url": url,
        "retrieved": retrieved,
        "ranges": [[each.start, each.size] for each in wanted],
        "headers": headers,
    }


def mirrored(
    store: LayeredStore, snapshot: str, tiles: Collection[Tile], margin: float
) -> dict[Tile, dict[str, str]]:
    """The objects for each tile, of some, that has them all."""
    there = {
        info.key
        for quarter in SNAPSHOTS[snapshot]
        for info in store.list(key(quarter, RED, START).split(f"/{MOSAIC}/")[0])
    }
    found = {tile: sources(snapshot, tile, margin) for tile in sorted(tiles)}
    return {tile: each for tile, each in found.items() if there.issuperset(each.values())}
