"""Small rasters of 10 m satellite pixels around a tile, on the grid that the images have.

That grid is in UTM zone 30N, so positions are converted before a pixel is looked up. Nothing is
resampled on the way, which would blur the edges of woods.
"""

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import rasterio
from numpy.typing import NDArray
from rasterio.transform import from_origin

from cursus_pipeline.errors import TaskError
from cursus_pipeline.osgb import to_utm30

PIXEL = 10

type Floats = NDArray[np.float64]


@dataclass(frozen=True)
class Pixels:
    """Bands of pixels, with north at the top, and where the north-west corner of them is."""

    bands: NDArray[Any]
    west: int
    north: int

    def write(self, path: Path, nodata: float) -> None:
        count, height, width = self.bands.shape
        with rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=width,
            height=height,
            count=count,
            dtype=self.bands.dtype,
            crs="EPSG:32630",
            transform=from_origin(self.west, self.north, PIXEL, PIXEL),
            nodata=nodata,
            compress="deflate",
        ) as target:
            target.write(self.bands)

    @classmethod
    def read(cls, path: Path) -> "Pixels":
        with rasterio.open(path) as raster:
            return cls(raster.read(), round(raster.transform.c), round(raster.transform.f))

    def _places(self, eastings: Floats, northings: Floats) -> tuple[Floats, Floats]:
        """Rows and columns, counted from the corner, of positions in British National Grid."""
        x, y = to_utm30(eastings=eastings.tolist(), northings=northings.tolist())
        return (self.north - np.array(y)) / PIXEL, (np.array(x) - self.west) / PIXEL

    def at(self, eastings: Floats, northings: Floats) -> NDArray[Any]:
        """Each band of the pixel that each position is in."""
        rows, columns = (
            np.floor(each).astype(np.int64) for each in self._places(eastings, northings)
        )
        self._check(rows, columns, 0)
        found: NDArray[Any] = self.bands[:, rows, columns]
        return found

    def between(self, eastings: Floats, northings: Floats) -> Floats:
        """The first band at each position, between the middles of the four pixels around it. NaN
        if any of them is."""
        down, across = (each - 0.5 for each in self._places(eastings, northings))
        rows, columns = np.floor(down).astype(np.int64), np.floor(across).astype(np.int64)
        self._check(rows, columns, 1)
        down, across = down - rows, across - columns
        band = self.bands[0].astype(np.float64)
        found: Floats = (band[rows, columns] * (1 - across) + band[rows, columns + 1] * across) * (
            1 - down
        ) + (band[rows + 1, columns] * (1 - across) + band[rows + 1, columns + 1] * across) * down
        return found

    def _check(self, rows: NDArray[np.int64], columns: NDArray[np.int64], more: int) -> None:
        _, height, width = self.bands.shape
        for each, size in ((rows, height), (columns, width)):
            if ((each < 0) | (each + more >= size)).any():
                raise TaskError("a position is outside the pixels around its tile")
