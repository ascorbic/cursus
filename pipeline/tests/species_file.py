"""An invented species map, laid out as the real one is: see `species_map.py`."""

import struct
from collections.abc import Callable
from functools import cache

import numpy as np
from numpy.typing import NDArray
from rasterio.io import MemoryFile
from rasterio.transform import from_origin
from rasterio.windows import Window

from cursus_pipeline.species_map import (
    COLUMNS,
    NO_SPECIES,
    NORTH,
    ROWS,
    START_BYTES,
    WEST,
    area_rows,
)

# Where the real file has the sizes of its rows, where they are, and where it is in the world.
SIZES, OFFSETS, PLACE = 230, 268_110, 535_990

type Paint = Callable[[NDArray[np.uint8], int], object]


@cache
def _blank() -> bytes:
    return _packed(np.full((2, 1, COLUMNS), NO_SPECIES, dtype=np.uint8))[0]


def _packed(bands: NDArray[np.uint8]) -> list[bytes]:
    """Each row, compressed on its own."""
    rows = bands.shape[1]
    with MemoryFile() as memory:
        with memory.open(
            driver="GTiff",
            width=COLUMNS,
            height=rows,
            count=2,
            dtype="uint8",
            compress="lzw",
            interleave="pixel",
            blockysize=1,
            transform=from_origin(0, rows, 1, 1),
        ) as raster:
            raster.write(bands)
        content: bytes = memory.read()
        with memory.open() as raster:
            places = [
                [
                    int(raster.get_tag_item(f"BLOCK_{what}_0_{row}", "TIFF", bidx=1))
                    for what in ("OFFSET", "SIZE")
                ]
                for row in range(rows)
            ]
    return [content[start : start + size] for start, size in places]


def species_file(paint: Paint) -> tuple[bytes, bytes]:
    """The start of the file, and the rows of our area. `paint` changes the species and confidence
    of the rows that matter, given them and the number of the first. No other row has a tree."""
    first, end = area_rows()
    bands = np.full((2, end - first, COLUMNS), NO_SPECIES, dtype=np.uint8)
    paint(bands, first)
    used = np.flatnonzero((bands[0] != NO_SPECIES).any(axis=1))
    rows = [_blank()] * (end - first)
    for row, content in zip(
        used.tolist(), _packed(bands[:, used]) if len(used) else [], strict=True
    ):
        rows[row] = content

    sizes = np.full(ROWS, len(_blank()), dtype="<u4")
    sizes[first:end] = [len(row) for row in rows]
    offsets = (START_BYTES + np.cumsum(sizes) - sizes).astype("<u4")
    place = (
        struct.pack("<3d", 10, 10, 0)
        + struct.pack("<6d", 0, 0, 0, WEST, NORTH, 0)
        # A projected system, with values for areas, and its code.
        + struct.pack("<16H", 1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 32630)
    )
    # Number, type, count, and either a value or where the values are.
    tags = [
        (256, 3, 1, COLUMNS),
        (257, 4, 1, ROWS),
        (258, 3, 2, 8 | 8 << 16),
        (259, 3, 1, 5),
        (262, 3, 1, 1),
        (273, 4, ROWS, OFFSETS),
        (277, 3, 1, 2),
        (278, 3, 1, 1),
        (279, 4, ROWS, SIZES),
        (284, 3, 1, 1),
        (338, 3, 1, 0),
        (33550, 12, 3, PLACE),
        (33922, 12, 6, PLACE + 24),
        (34735, 3, 16, PLACE + 72),
        (42113, 2, 4, int.from_bytes(b"255\0", "little")),
    ]
    start = bytearray(START_BYTES)
    header = struct.pack("<2sHIH", b"II", 42, 8, len(tags))
    header += b"".join(struct.pack("<HHII", *tag) for tag in tags) + bytes(4)
    for at, content in (
        (0, header),
        (SIZES, sizes.tobytes()),
        (OFFSETS, offsets.tobytes()),
        (PLACE, place),
    ):
        start[at : at + len(content)] = content
    return bytes(start), b"".join(rows)


def wood(window: Window, species: int, confidence: int) -> Paint:
    """A block of one species, by rows and columns of the whole file."""

    def paint(bands: NDArray[np.uint8], first: int) -> None:
        rows = slice(window.row_off - first, window.row_off - first + window.height)
        columns = slice(window.col_off, window.col_off + window.width)
        bands[0, rows, columns], bands[1, rows, columns] = species, confidence

    return paint
