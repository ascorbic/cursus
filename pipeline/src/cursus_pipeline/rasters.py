"""Rasters of one source tile: 5000 samples square, 1 m apart.

Positions are lattice positions, as in `heights`, and arrays are in lattice order: the first axis
runs south to north. Raster files are the other way up, and only this module turns them over.
"""

import zipfile
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from pathlib import Path
from types import TracebackType
from typing import Any, NamedTuple, Self

import numpy as np
import rasterio
from numpy.typing import NDArray
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.windows import Window

from cursus_pipeline.errors import TaskError
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, TILE_SIZE, Tile

# Rasters are read and written this many rows at a time, which is also their block size.
STRIP = 512


class Box(NamedTuple):
    """A rectangle of lattice samples: its south-west sample, and how many there are each way."""

    west: int
    south: int
    columns: int
    rows: int

    @classmethod
    def around(cls, bounds: tuple[float, float, float, float], margin: float = 0) -> Self:
        """Every sample within some bounds in metres, and a margin of them."""
        west, south = (
            int(np.floor(edge - margin - origin - 0.5))
            for edge, origin in zip(bounds[:2], (AREA_EAST[0], AREA_NORTH[0]), strict=True)
        )
        east, north = (
            int(np.ceil(edge + margin - origin - 0.5))
            for edge, origin in zip(bounds[2:], (AREA_EAST[0], AREA_NORTH[0]), strict=True)
        )
        return cls(west, south, east - west + 1, north - south + 1)

    def overlap(self, other: "Box") -> "Box | None":
        west, south = max(self.west, other.west), max(self.south, other.south)
        columns = min(self.west + self.columns, other.west + other.columns) - west
        rows = min(self.south + self.rows, other.south + other.rows) - south
        return Box(west, south, columns, rows) if columns > 0 and rows > 0 else None

    def within(self, other: "Box") -> tuple[slice, slice]:
        """Where this box is in an array that covers another one."""
        row, column = self.south - other.south, self.west - other.west
        return slice(row, row + self.rows), slice(column, column + self.columns)

    def positions(self) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
        """Easting of each column and northing of each row."""
        return (
            AREA_EAST[0] + 0.5 + self.west + np.arange(self.columns, dtype=np.float64),
            AREA_NORTH[0] + 0.5 + self.south + np.arange(self.rows, dtype=np.float64),
        )


def tile_box(tile: Tile) -> Box:
    return Box(tile.easting - AREA_EAST[0], tile.northing - AREA_NORTH[0], TILE_SIZE, TILE_SIZE)


def strips(first: int = 0, last: int = TILE_SIZE - 1) -> Iterator[Window]:
    """Windows of whole blocks that cover a range of raster rows."""
    for row in range(first // STRIP * STRIP, last + 1, STRIP):
        yield Window(0, row, TILE_SIZE, min(STRIP, TILE_SIZE - row))


def strip_boxes(tile: Tile) -> Iterator[Box]:
    """The same windows over a whole tile, as boxes."""
    west, south, _, _ = tile_box(tile)
    for window in strips():
        row = TILE_SIZE - window.row_off - window.height
        yield Box(west, south + row, TILE_SIZE, window.height)


def raster_profile(tile: Tile, dtype: str, nodata: float) -> dict[str, Any]:
    west, _, _, north = tile.bounds
    return {
        "width": TILE_SIZE,
        "height": TILE_SIZE,
        "count": 1,
        "dtype": dtype,
        "crs": "EPSG:27700",
        "transform": from_origin(west, north, 1, 1),
        "nodata": nodata,
    }


@contextmanager
def zipped_raster(archive: Path) -> Iterator[Any]:
    """Open the one raster of a mirrored ZIP."""
    with zipfile.ZipFile(archive) as opened:
        rasters = [name for name in opened.namelist() if name.lower().endswith((".tif", ".tiff"))]
    if len(rasters) != 1:
        raise TaskError(f"expected one raster in {archive.name}, found {rasters}")
    with (
        rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_PAM_ENABLED=False),
        rasterio.open(f"/vsizip/{{{archive}}}/{rasters[0]}", driver="GTiff") as source,
    ):
        if source.shape != (TILE_SIZE, TILE_SIZE):
            raise TaskError(f"{rasters[0]} is {source.shape}, not {TILE_SIZE} samples square")
        yield source


def read_metres(source: Any, window: Window) -> NDArray[np.float32]:  # noqa: ANN401 (no types)
    """Read a window of a source raster, in the raster's own order, with NaN for no data."""
    strip: NDArray[np.float32] = source.read(1, window=window).astype(np.float32)
    valid = np.isfinite(strip)
    if source.nodata is not None:
        valid &= strip != source.nodata
    strip[~valid] = np.nan
    return strip


def write_raster(
    path: Path, tile: Tile, dtype: str, nodata: float, fill: Callable[[Box], NDArray[Any]]
) -> None:
    """Write a tile's raster a strip at a time, from a function that gives the samples of a box."""
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        tiled=True,
        blockxsize=STRIP,
        blockysize=STRIP,
        compress="deflate",
        zlevel=1,
        **raster_profile(tile, dtype, nodata),
    ) as target:
        for window, box in zip(strips(), strip_boxes(tile), strict=True):
            target.write(fill(box)[::-1].astype(dtype), 1, window=window)


def valid_samples(path: Path) -> NDArray[np.bool_]:
    """Which samples of a raster of heights have data."""
    valid = np.empty((TILE_SIZE, TILE_SIZE), dtype=np.bool_)
    with rasterio.open(path) as raster:
        for window in strips():
            rows = slice(window.row_off, window.row_off + window.height)
            valid[rows] = np.isfinite(raster.read(1, window=window))
    return valid[::-1]


def burn(tile: Tile, shapes: Sequence[tuple[Any, int]], margin: int = 0) -> NDArray[np.uint8]:
    """Paint shapes over a tile, each on top of those before it. A sample is in a shape if its
    position is. Where there is no shape the value is 0. The result can have a margin of samples
    around the tile."""
    west, _, _, north = tile.bounds
    west, north = west - margin, north + margin
    size = (TILE_SIZE + 2 * margin, TILE_SIZE + 2 * margin)
    if not shapes:
        return np.zeros(size, dtype=np.uint8)
    painted: NDArray[np.uint8] = rasterize(
        shapes, out_shape=size, transform=from_origin(west, north, 1, 1), fill=0, dtype="uint8"
    )
    return painted[::-1]


class Mosaic:
    """The rasters of several source tiles, read as one. What no raster covers is no data."""

    def __init__(
        self, paths: Mapping[Tile, Path], dtype: str = "float32", nodata: float = np.nan
    ) -> None:
        self._paths = paths
        self._dtype = dtype
        self._nodata = nodata
        self._open: dict[Tile, Any] = {}

    def __enter__(self) -> Self:
        self._open = {tile: rasterio.open(path) for tile, path in self._paths.items()}
        return self

    def __exit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        trace: TracebackType | None,
    ) -> None:
        for raster in self._open.values():
            raster.close()

    def read(self, box: Box) -> NDArray[Any]:
        samples = np.full((box.rows, box.columns), self._nodata, dtype=self._dtype)
        for tile, raster in self._open.items():
            whole = tile_box(tile)
            if shared := box.overlap(whole):
                top = whole.south + TILE_SIZE - shared.south - shared.rows
                window = Window(shared.west - whole.west, top, shared.columns, shared.rows)
                samples[shared.within(box)] = raster.read(1, window=window)[::-1]
        return samples
