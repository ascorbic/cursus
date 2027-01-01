"""The terrain grid and height tile format, version 0, as `docs/formats/terrain.md` defines them.

Arrays of heights and samples here are in lattice order: the first axis runs south to north and
the second west to east, as in a tile file. That is the other way up from a raster.
"""

import json
from collections.abc import Iterable, Iterator, Mapping
from typing import Any, NamedTuple

import brotli
import numpy as np
from numpy.typing import NDArray

from cursus_pipeline.errors import CursusError
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, TILE_SIZE, Tile, area_tiles

type Heights = NDArray[np.floating[Any]]
type Samples = NDArray[np.uint16]

WIDTH = AREA_EAST[1] - AREA_EAST[0]
HEIGHT = AREA_NORTH[1] - AREA_NORTH[0]
# Samples are at the centres of the source's 1 m cells.
ORIGIN_EAST = AREA_EAST[0] + 0.5
ORIGIN_NORTH = AREA_NORTH[0] + 0.5

LEVELS = 9
INTERVALS = 256
APRON = 1
SIDE = INTERVALS + 1 + 2 * APRON

SCALE = 0.005
NO_DATA = 65535
# How `pack` arranges samples. Manifests name it, so that clients know how to undo it.
ENCODING = "uint16-delta-planes"
# Added to every difference, so that small ones of either sign have the same high byte.
BIAS = 128
SUFFIX = ".u16.br"
# Published files go by this much of their SHA-256, in hexadecimal characters.
NAME_LENGTH = 16

# Files are named by the hash of their compressed bytes, so these settings are part of the output,
# as is the exact version of the library pinned in pyproject.toml.
BROTLI = {"mode": brotli.MODE_GENERIC, "quality": 11, "lgwin": 18, "lgblock": 0}


class HeightError(CursusError):
    """A height or a tile cannot be written in the published format."""


class TileId(NamedTuple):
    """A runtime tile: its level of detail and its position, counted from the south-west."""

    level: int
    x: int
    y: int

    @property
    def start(self) -> tuple[int, int]:
        """Lattice position `(i, j)` of its south-west sample, leaving out the apron."""
        span = INTERVALS << self.level
        return self.x * span, self.y * span

    def ancestor(self, level: int) -> "TileId":
        """The tile of a coarser level that contains this one."""
        shift = level - self.level
        return TileId(level, self.x >> shift, self.y >> shift)


def source_start(tile: Tile) -> tuple[int, int]:
    """Lattice position `(i, j)` of a source tile's south-west sample."""
    if tile not in area_tiles():
        raise HeightError(f"{tile.os_name} is outside the area of interest")
    return tile.easting - AREA_EAST[0], tile.northing - AREA_NORTH[0]


def tiles_touching(tile: Tile, level: int) -> Iterator[TileId]:
    """Runtime tiles that may share samples with a source tile, leaving out their aprons."""
    (west, south), span = source_start(tile), INTERVALS << level
    for y in range(max(0, (south - 1) // span), (south + TILE_SIZE - 1) // span + 1):
        for x in range(max(0, (west - 1) // span), (west + TILE_SIZE - 1) // span + 1):
            yield TileId(level, x, y)


def coverage(valid: NDArray[np.bool_], tile: Tile) -> list[TileId]:
    """Runtime tiles for which a source tile has data.

    `valid` says which of the source tile's samples have data. Aprons do not count, so the union
    over all source tiles is exactly the set of runtime tiles to write.
    """
    west, south = source_start(tile)
    found = []
    for level in range(LEVELS):
        step = 1 << level
        for runtime in tiles_touching(tile, level):
            i, j = runtime.start
            # The first sample of the runtime tile's own spacing that is inside the source tile.
            column = i - west if i >= west else (i - west) % step
            row = j - south if j >= south else (j - south) % step
            last_column, last_row = (
                start + (INTERVALS << level) for start in (i - west, j - south)
            )
            if valid[row : last_row + 1 : step, column : last_column + 1 : step].any():
                found.append(runtime)
    return found


def encode(heights: Heights) -> Samples:
    """Quantise heights in metres. NaN is no data."""
    missing = np.isnan(heights)
    values = np.rint(heights.astype(np.float64) / SCALE)
    values[missing] = 0
    if (negative := np.where(missing, 0, heights) < 0).any():
        raise HeightError(
            f"{int(negative.sum())} heights are negative, which the format cannot hold: "
            f"the lowest is {float(heights[negative].min())} m"
        )
    if (high := values >= NO_DATA).any():
        raise HeightError(
            f"{int(high.sum())} heights are too high for the format: "
            f"the highest is {float(heights[high].max())} m"
        )
    values[missing] = NO_DATA
    return values.astype(np.uint16)


def decode(samples: Samples) -> NDArray[np.float64]:
    """Heights in metres, with NaN for no data."""
    return np.where(samples == NO_DATA, np.nan, samples * SCALE)


def pack(samples: Samples) -> bytes:
    """Contents of a tile file, from its samples and apron."""
    if samples.shape != (SIDE, SIDE):
        raise HeightError(f"a tile has {SIDE} x {SIDE} samples, not {samples.shape}")
    packed: bytes = brotli.compress(_to_planes(samples), **BROTLI)
    return packed


def unpack(content: bytes) -> Samples:
    return _from_planes(brotli.decompress(content))


def _to_planes(samples: Samples) -> bytes:
    """Differences from the neighbours to the west and south, as low bytes and then high bytes.

    The arithmetic wraps at 16 bits, so every value survives, no data included.
    """
    eastward = np.diff(samples, axis=1, prepend=np.uint16(0))
    differences = np.diff(eastward, axis=0, prepend=np.uint16(0)) + np.uint16(BIAS)
    planes = np.stack([differences & 0xFF, differences >> 8])
    return planes.astype(np.uint8).tobytes()


def _from_planes(raw: bytes) -> Samples:
    low, high = np.frombuffer(raw, np.uint8).reshape(2, SIDE, SIDE).astype(np.uint16)
    differences = (low | high << 8) - np.uint16(BIAS)
    eastward = np.cumsum(differences, axis=0, dtype=np.uint16)
    return np.cumsum(eastward, axis=1, dtype=np.uint16)


class Patch:
    """The samples below one tile, from which it and its descendants are cut.

    It holds every sample at the spacing of `base` that the tile `root` and its apron cover. A
    coarser tile is every second, fourth and so on of the same samples, so levels always agree.
    """

    def __init__(self, root: TileId, base: int) -> None:
        self.root = root
        self.base = base
        # An apron reaches furthest at the coarsest level, which is the root's.
        self.margin = APRON << (root.level - base)
        side = (INTERVALS << (root.level - base)) + 1 + 2 * self.margin
        i, j = root.start
        self.west = (i >> base) - self.margin
        self.south = (j >> base) - self.margin
        self.samples: Samples = np.full((side, side), NO_DATA, dtype=np.uint16)

    def paste(self, samples: Samples, west: int, south: int) -> None:
        """Put samples in place, dropping what is outside. Positions count steps of the base."""
        rows, columns = samples.shape
        side = len(self.samples)
        left, bottom = west - self.west, south - self.south
        x0, x1 = max(left, 0), min(left + columns, side)
        y0, y1 = max(bottom, 0), min(bottom + rows, side)
        if x0 < x1 and y0 < y1:
            self.samples[y0:y1, x0:x1] = samples[y0 - bottom : y1 - bottom, x0 - left : x1 - left]

    def cut(self, tile: TileId) -> Samples:
        """The samples of a tile, apron included."""
        if tile.level < self.base or tile.ancestor(self.root.level) != self.root:
            raise HeightError(f"{tile} is not part of {self.root}")
        step = 1 << (tile.level - self.base)
        i, j = tile.start
        column = (i >> self.base) - APRON * step - self.west
        row = (j >> self.base) - APRON * step - self.south
        end = (SIDE - 1) * step + 1
        return self.samples[row : row + end : step, column : column + end : step]


def canonical_json(value: object) -> bytes:
    """The one way that published JSON is written, so that equal content has an equal hash."""
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    ).encode()


def published_name(digest: str) -> str:
    """What a file with this SHA-256 is called, in its path and in manifests."""
    return digest[:NAME_LENGTH]


def manifest(
    *, game: str, style: str, reconstruction: str, tiles: Mapping[TileId, str]
) -> dict[str, object]:
    """Describe a release, given the SHA-256 of each tile file."""
    levels: dict[str, dict[str, str]] = {}
    for tile, digest in tiles.items():
        levels.setdefault(str(tile.level), {})[f"{tile.x},{tile.y}"] = published_name(digest)
    return {
        "format": "cursus-world",
        "version": 0,
        "game": game,
        "style": style,
        "reconstruction": reconstruction,
        "crs": "EPSG:27700",
        "verticalDatum": "ODN",
        "lattice": {
            "originE": ORIGIN_EAST,
            "originN": ORIGIN_NORTH,
            "spacing": 1,
            "width": WIDTH,
            "height": HEIGHT,
        },
        "heights": {
            "tileIntervals": INTERVALS,
            "apron": APRON,
            "levels": LEVELS,
            "encoding": ENCODING,
            "scale": SCALE,
            "offset": 0,
            "noData": NO_DATA,
            "rowOrder": "south-to-north",
            "blobSuffix": SUFFIX,
            "tiles": levels,
        },
    }


def group_by(tiles: Iterable[TileId], level: int) -> dict[TileId, list[TileId]]:
    """Group tiles by the tile of a coarser level that contains them."""
    groups: dict[TileId, list[TileId]] = {}
    for tile in sorted(set(tiles)):
        groups.setdefault(tile.ancestor(level), []).append(tile)
    return groups
