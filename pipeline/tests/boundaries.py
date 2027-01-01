"""The boundary checks that the format specification asks for, over any set of height tiles."""

from collections import Counter
from collections.abc import Callable, Mapping
from functools import lru_cache

import numpy as np

from cursus_pipeline.heights import APRON, INTERVALS, NO_DATA, SIDE, Samples, TileId, unpack


def check_boundaries(tiles: Mapping[TileId, Callable[[], bytes]]) -> dict[str, int]:
    """Compare every pair of tiles that share samples, and return how many samples agreed.

    `tiles` gives a way to read each tile. One that is not there counts as having no data, which
    is what leaving it out means.
    """
    empty = np.full((SIDE, SIDE), NO_DATA, dtype=np.uint16)
    checked: Counter[str] = Counter()

    @lru_cache(maxsize=256)
    def read(tile: TileId) -> Samples:
        return unpack(tiles[tile]()) if tile in tiles else empty

    def compare(what: str, here: Samples, there: Samples, pair: object) -> None:
        assert here.shape == there.shape and here.size
        assert np.array_equal(here, there), f"{what}: {pair} disagree"
        checked[what] += here.size

    def along(offset: int) -> tuple[slice, slice, slice, slice]:
        """Along one axis: the shared samples in a tile and its neighbour, then the apron's."""
        first, last = APRON, APRON + INTERVALS
        whole = slice(first, last + 1)
        if offset == 0:
            return whole, whole, whole, whole
        if offset == 1:
            return slice(last, last + 1), slice(first, first + 1), slice(-1, None), slice(2, 3)
        return slice(first, first + 1), slice(last, last + 1), slice(0, 1), slice(-3, -2)

    for tile in sorted(tiles):
        level, x, y = tile
        here = read(tile)
        assert (here[APRON:-APRON, APRON:-APRON] != NO_DATA).any(), f"{tile} has no data"
        for dx, dy in ((1, 0), (0, 1), (1, 1), (1, -1), (-1, 0), (0, -1), (-1, -1), (-1, 1)):
            other = TileId(level, x + dx, y + dy)
            there = read(other)
            columns, rows = along(dx), along(dy)
            shared = "corner" if dx and dy else "edge"
            compare(shared, here[rows[0], columns[0]], there[rows[1], columns[1]], (tile, other))
            compare("apron", here[rows[2], columns[2]], there[rows[3], columns[3]], (tile, other))
        if level == 0:
            continue
        half = INTERVALS // 2
        for cx, cy in ((0, 0), (1, 0), (0, 1), (1, 1)):
            child = TileId(level - 1, 2 * x + cx, 2 * y + cy)
            rows_, columns_ = (
                slice(APRON + c * half, APRON + c * half + half + 1) for c in (cy, cx)
            )
            finer = read(child)[APRON:-APRON:2, APRON:-APRON:2]
            compare("level", here[rows_, columns_], finer, (tile, child))
    return dict(checked)
