"""Invented satellite mosaics, laid out as the real ones are: see `sentinel2.py`."""

from collections.abc import Callable, Collection

import numpy as np
from numpy.typing import NDArray
from rasterio.io import MemoryFile
from rasterio.transform import from_origin
from rasterio.windows import Window

from cursus_pipeline.sentinel2 import NO_DATA, NORTH, PIXEL, SIDE, SQUARE, WEST, Part

# Reflectances, times 10,000, of turf and of ground with nothing on it: red, then near-infrared.
TURF = (400.0, 4600.0)
BARE = (2200.0, 3100.0)

type Shares = NDArray[np.float64]


def mosaic(
    band: int, parts: Collection[Part], share: Callable[[Part], Shares | None], block: int = 1024
) -> bytes:
    """A file that has only some squares. `share` says how bare each pixel of one is, or gives None
    for a square that is turf all over."""
    with MemoryFile() as memory:
        with memory.open(
            driver="GTiff",
            width=SIDE,
            height=SIDE,
            count=1,
            dtype="int16",
            crs="EPSG:32630",
            transform=from_origin(WEST, NORTH, PIXEL, PIXEL),
            nodata=NO_DATA,
            compress="deflate",
            predictor=2,
            tiled=True,
            blockxsize=block,
            blockysize=block,
            sparse_ok=True,
        ) as raster:
            for part in sorted(parts):
                found = share(part)
                bare = np.zeros((SQUARE, SQUARE)) if found is None else found
                values = np.rint(TURF[band] + (BARE[band] - TURF[band]) * bare).astype(np.int16)
                for row in range(0, SQUARE, block):
                    for column in range(0, SQUARE, block):
                        raster.write(
                            values[row : row + block, column : column + block],
                            1,
                            window=Window(
                                part.column * SQUARE + column, part.row * SQUARE + row, block, block
                            ),
                        )
        content: bytes = memory.read()
    return content
