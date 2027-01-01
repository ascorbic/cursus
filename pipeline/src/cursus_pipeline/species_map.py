"""Mirror Forest Research's Tree Species Map of England, and observe the part around each tile.

The map is one GeoTIFF of 287 MB for all of England, with a species and a confidence for each 10 m
pixel of woodland. Each row of pixels is compressed on its own, so two parts are mirrored, byte for
byte as the server sent them: the start of the file, which says where the rows are, and the rows
that cross our area, which are as wide as England.
"""

import os
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import numpy as np
import rasterio
from numpy.typing import NDArray
from rasterio.errors import RasterioError
from rasterio.windows import Window

from cursus_pipeline import osgb, pixels, sentinel2
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.errors import IngestError
from cursus_pipeline.features import OGL
from cursus_pipeline.fetching import Fetcher, Range, fetch_ranges
from cursus_pipeline.pixels import PIXEL, Pixels
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Ingest, Json, Result, Task, TaskContext, run_ingest
from cursus_pipeline.tiles import Tile, area_tiles

LAYER = "species"
TASK_NAME = "tree-species"
# This address allows a part of the file to be asked for. It redirects to one that is signed.
SERVICE = (
    "https://environment.data.gov.uk/api/datasets/38274bbb-1d8c-455c-bdf1-61a6cc87687c/files/"
    "Tree%20Species%20Map%20England.tif/download"
)
# The years of the images that the map was made from.
EDITION = "2019-2022"
DESTINATION = "source/fr/tree_species_map_england/{edition}/{part}"
START, AREA = "start.bin", "area.bin"

# In UTM zone 30N: the north-west corner of the file, and its size in pixels and bytes.
WEST, NORTH = 285_660, 6_191_190
COLUMNS, ROWS = 56_222, 66_970
SIZE = 286_566_420
# Everything before the first row.
START_BYTES = 536_156
MAX_BYTES = 40_000_000
# How far around a tile is kept, in metres.
MARGIN = 100.0

NO_SPECIES = 255
# The classes of the map, in the order of their codes, as its methodology report lists them.
SPECIES = (
    "alder",
    "ash",
    "beech",
    "birch",
    "bishop pine",
    "coast redwood",
    "common alder",
    "corsican pine",
    "douglas fir",
    "european larch",
    "grand fir",
    "hazel",
    "holly",
    "hornbeam",
    "hybrid larch",
    "hybrid poplar",
    "japanese larch",
    "lawson cypress",
    "lodgepole pine",
    "monterey pine",
    "norway maple",
    "norway spruce",
    "oak",
    "other broadleaf",
    "other conifer",
    "red oak",
    "scots pine",
    "serbian spruce",
    "sessile oak",
    "sitka spruce",
    "sweet chestnut",
    "sycamore",
    "western hemlock",
    "western red cedar",
    "yew",
)


def key(edition: str, part: str) -> str:
    return DESTINATION.format(edition=edition, part=part)


def window_of(tile: Tile, margin: float = MARGIN) -> Window:
    """The pixels of the file that cover a tile and a margin in metres around it."""
    found = sentinel2.pixels_around(tile, margin)
    return Window(
        found.col_off + (sentinel2.WEST - WEST) // PIXEL,
        found.row_off + (NORTH - sentinel2.NORTH) // PIXEL,
        found.width,
        found.height,
    )


def area_rows() -> tuple[int, int]:
    """The first row of the file that crosses our area, and the one after the last."""
    windows = [window_of(tile) for tile in area_tiles()]
    return (
        min(each.row_off for each in windows),
        max(each.row_off + each.height for each in windows),
    )


@contextmanager
def assembled(start: Path, area: Path | None = None) -> Iterator[Any]:
    """Open the file with only its start, and the rows of our area if they are given. The rest
    reads as errors."""
    with TemporaryDirectory(prefix="cursus-") as directory:
        path = Path(directory) / "species.tif"
        path.write_bytes(start.read_bytes())
        # With a hole, which takes no space on disk.
        os.truncate(path, SIZE)
        if area is not None:
            with _open(path) as raster:
                place = range_of_area(raster)
            if area.stat().st_size != place.size:
                raise IngestError("the rows of the species map are not the size that the file says")
            with path.open("r+b") as target:
                target.seek(place.start)
                target.write(area.read_bytes())
        with _open(path) as raster:
            yield raster


def _open(path: Path) -> Any:  # noqa: ANN401 (rasterio has no types)
    raster = rasterio.open(path, driver="GTiff")
    found = (raster.width, raster.height, raster.count, raster.dtypes[0], raster.nodata)
    if (
        found != (COLUMNS, ROWS, 2, "uint8", NO_SPECIES)
        or tuple(raster.transform)[:6] != (PIXEL, 0, WEST, 0, -PIXEL, NORTH)
        or raster.crs.to_epsg() != 32630
        or raster.block_shapes[0] != (1, COLUMNS)
    ):
        raster.close()
        raise IngestError(
            "the species map is not laid out as it was: there is a new release, which needs "
            "adding here"
        )
    return raster


def range_of_area(raster: Any) -> Range:  # noqa: ANN401
    """Where the rows of our area are in the file."""
    first, end = area_rows()

    def value(what: str, row: int) -> int:
        return int(raster.get_tag_item(f"BLOCK_{what}_0_{row}", "TIFF", bidx=1) or 0)

    start, last = value("OFFSET", first), value("OFFSET", end - 1)
    size = last + value("SIZE", end - 1) - start
    if start <= 0 or not 0 < size <= MAX_BYTES:
        raise IngestError("the rows of the species map are not where they are expected")
    return Range(start, size)


def read(start: Path, area: Path, window: Window) -> NDArray[np.uint8]:
    """The species and the confidence, in percent, of a window of the file."""
    with assembled(start, area) as raster:
        found: NDArray[np.uint8] = raster.read(window=window)
    species, confidence = found
    known = species != NO_SPECIES
    if (species[known] >= len(SPECIES)).any() or (confidence[known] > 100).any():
        raise IngestError("the species map has values that mean nothing")
    return found


# Ingest.


def ingest(fetcher: Fetcher, store: LayeredStore, *, verify: bool = False) -> list[Result]:
    """Mirror what our whole area needs, which takes two requests."""

    def check_start(path: Path) -> dict[str, Json]:
        with _opened_start(path) as raster:
            rows = range_of_area(raster)
        return {"epsg": 32630, "area": [rows.start, rows.size], "licence": OGL}

    first = _ingest_part(START, Range(0, START_BYTES), None, check_start, fetcher, store, verify)
    start = store.local_path(key(EDITION, START))
    tag = ((first.record["retrieval"] or {}).get("headers") or {}).get("etag")
    with _opened_start(start) as raster:
        wanted = range_of_area(raster)

    def check_area(path: Path) -> dict[str, Json]:
        """Every row of our area is decoded."""
        windows = [window_of(tile) for tile in area_tiles()]
        west = min(each.col_off for each in windows)
        east = max(each.col_off + each.width for each in windows)
        row, end = area_rows()
        try:
            species, _ = read(start, path, Window(west, row, east - west, end - row))
        except RasterioError as error:
            raise IngestError(f"the rows cannot be read: {error}") from error
        known = int((species != NO_SPECIES).sum())
        if not known:
            raise IngestError("the species map has no woods in our area")
        return {"hectares": known * PIXEL**2 / 10_000, "licence": OGL}

    second = _ingest_part(AREA, wanted, tag, check_area, fetcher, store, verify)
    return [first, second]


@contextmanager
def _opened_start(path: Path) -> Iterator[Any]:
    try:
        with assembled(path) as raster:
            yield raster
    except RasterioError as error:
        raise IngestError(f"this is not the start of a GeoTIFF: {error}") from error


def _ingest_part(
    part: str,
    wanted: Range,
    tag: str | None,
    validate: Callable[[Path], Mapping[str, Json]],
    fetcher: Fetcher,
    store: LayeredStore,
    verify: bool,
) -> Result:
    def fetch(path: Path) -> Mapping[str, Json]:
        return fetch_ranges(fetcher, SERVICE, [wanted], path, limit=MAX_BYTES, tag=tag, signed=True)

    task = Ingest(
        name=TASK_NAME,
        identity={"source": "fr", "edition": EDITION, "part": part},
        destination=DESTINATION,
        fetch=fetch,
        validate=validate,
    )
    return run_ingest(task, store, verify=verify)


def mirrored(store: LayeredStore, edition: str) -> bool:
    return all(store.exists(key(edition, part)) for part in (START, AREA))


# Observe.


def species_key(snapshot: str, tile: Tile) -> str:
    return f"work/observe/{LAYER}/snapshot={snapshot}/tile={tile.ea_name}/species.tif"


def observe_task(snapshot: str, tile: Tile) -> Task:
    """Cut out the pixels around a tile: the code of the species, and the confidence in percent."""
    output = species_key(snapshot, tile)

    def run(context: TaskContext) -> dict[str, Json]:
        window = window_of(tile)
        found = read(context.input("start"), context.input("area"), window)
        west, north = WEST + window.col_off * PIXEL, NORTH - window.row_off * PIXEL
        Pixels(found, west, north).write(context.output(output), NO_SPECIES)
        counts = np.bincount(found[0].ravel(), minlength=256)
        return {
            "hectares": {
                name: round(int(count) * PIXEL**2 / 10_000, 2)
                for name, count in zip(SPECIES, counts.tolist(), strict=False)
                if count
            }
        }

    return Task(
        name="observe-species",
        version="1",
        scope={"tile": tile.ea_name, "snapshot": snapshot},
        params={"observed": LAYER, "margin": MARGIN},
        inputs={"start": key(snapshot, START), "area": key(snapshot, AREA)},
        outputs=[output],
        run=run,
        modules=[osgb, pixels, sentinel2, tile_grid],
    )
