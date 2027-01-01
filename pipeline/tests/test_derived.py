"""Ground classes, trees and chunks: the rules that have to hold at every edge."""

from itertools import pairwise

import brotli
import numpy as np
import pytest
import shapely
from numpy.typing import NDArray

from cursus_pipeline import vectors
from cursus_pipeline.authored import Applies, Cover, Trees
from cursus_pipeline.classes import TABLE, by_priority, coverage, reach, vote
from cursus_pipeline.heights import INTERVALS, TileId, source_start
from cursus_pipeline.tables import Centreline, Station, TreeColumns
from cursus_pipeline.tiles import TILE_SIZE, parse_tile
from cursus_pipeline.trees import maxima, scatter
from cursus_pipeline.vectors import Chunk, chunk_at, chunks_of, cut, pack_trees, unpack_trees

PRIORITY = {0: -1, **{each.code: each.priority for each in TABLE}}


def test_class_table_only_grows() -> None:
    """Published files have these codes, so add to the end and change nothing."""
    assert [(each.code, each.name) for each in TABLE][:3] == [
        (1, "building"),
        (2, "tarmac"),
        (3, "chalk_track"),
    ]
    assert [each.code for each in TABLE] == list(range(1, len(TABLE) + 1))
    assert len(set(PRIORITY.values())) == len(PRIORITY)


def by_hand(codes: NDArray[np.uint8], west: int, south: int, level: int, i: int, j: int) -> int:
    """What the specification says for one coarse sample, without any cleverness."""
    half = reach(level)
    rows, columns = (slice(max(0, at - half), max(0, at + half)) for at in (j - south, i - west))
    found = np.bincount(codes[rows, columns].ravel(), minlength=13)
    found[0] = 0
    if not found.any():
        return 0
    return max(np.flatnonzero(found == found.max()).tolist(), key=PRIORITY.__getitem__)


@pytest.mark.parametrize(("west", "south"), [(0, 0), (40, 24), (-24, 1000)])
def test_coarse_classes_go_by_area(west: int, south: int) -> None:
    """Few classes, so that there are many ties, and a good share of no data."""
    random = np.random.default_rng(7)
    codes = random.choice([0, 0, 2, 3, 9], size=(96, 96)).astype(np.uint8)
    codes[40:60, 30:70] = 0
    counts = (
        (each.code, (codes == each.code).astype(np.uint32))
        for each in by_priority()
        if (codes == each.code).any()
    )
    levels = vote(counts, 0, west, south, 4)
    assert levels.keys() == {1, 2, 3, 4}
    for level, found in levels.items():
        step = 1 << level
        rows, columns = found.codes.shape
        assert rows * step >= 96
        for row in range(rows):
            for column in range(columns):
                i, j = (found.west + column) * step, (found.south + row) * step
                expected = by_hand(codes, west, south, level, i, j)
                assert found.codes[row, column] == expected, (level, i, j)


def test_votes_from_counts_agree_with_votes_from_samples() -> None:
    random = np.random.default_rng(8)
    codes = random.choice([0, 2, 3, 9], size=(128, 128), p=[0.1, 0.3, 0.3, 0.3]).astype(np.uint8)
    samples = {each.code: (codes == each.code).astype(np.uint32) for each in by_priority()}
    blocks = {
        code: each.reshape(16, 8, 16, 8).sum(axis=(1, 3), dtype=np.uint32)
        for code, each in samples.items()
    }
    fine = vote(samples.items(), 0, 0, 0, 6)
    for level, found in vote(blocks.items(), 3, 0, 0, 6).items():
        assert np.array_equal(found.codes, fine[level].codes)


def test_class_coverage_is_every_tile_with_a_sample() -> None:
    """One sample, just west of a tile edge: coarse samples on the edge stand for it too."""
    tile = parse_tile("SU14SW")
    west, south = source_start(tile)
    i, j = 117 * INTERVALS - 1, 30 * INTERVALS + 100
    valid = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.bool_)
    valid[j - south, i - west] = True
    found = set(coverage(valid, tile))
    assert {each for each in found if each.level == 0} == {TileId(0, 116, 30)}
    for each in found:
        half = reach(each.level)
        for at, tile_at in ((i, each.x), (j, each.y)):
            first = tile_at * (INTERVALS << each.level)
            last = first + (INTERVALS << each.level)
            assert first - half <= at < last + max(half, 1)
    assert {each.level for each in found} == set(range(9))


# Trees.


def test_one_tree_from_a_flat_top_whatever_the_window() -> None:
    random = np.random.default_rng(9)
    canopy = random.integers(0, 6, size=(60, 60)).astype(np.float32)
    canopy[20:24, 20:24] = 9
    whole = maxima(canopy, 3.5, 3)
    assert whole[17:21, 17:21].sum() == 1
    part = maxima(canopy[10:50, 5:45], 3.5, 3)
    assert np.array_equal(part, whole[10:44, 5:39])


def test_scattered_trees_do_not_depend_on_the_tile() -> None:
    west, east = parse_tile("SU14SW"), parse_tile("SU14SE")
    wood = shapely.box(414_900, 142_000, 415_100, 142_100)
    always = Applies(("past",), None, None)
    cover = Cover("wood", "woodland", Trees(200, 5, 15, "mixed"), 0, always, wood)
    left, right = scatter(west, cover), scatter(east, cover)
    assert len(left[0]) + len(right[0]) == pytest.approx(400, abs=40)
    assert left[0].max() < 415_000 <= right[0].min()
    assert left[2].min() >= 5 and left[2].max() <= 15
    again = scatter(west, cover)
    assert all(np.array_equal(one, other) for one, other in zip(left, again, strict=True))


# Chunks.

EDGE_EAST, EDGE_NORTH = Chunk(29, 7).corner


def test_chunks_hold_their_west_and_south_edges() -> None:
    assert chunk_at(EDGE_EAST, EDGE_NORTH) == Chunk(29, 7)
    assert chunk_at(EDGE_EAST - 0.01, EDGE_NORTH) == Chunk(28, 7)
    touching = shapely.box(EDGE_EAST - 10, EDGE_NORTH + 5, EDGE_EAST, EDGE_NORTH + 9)
    assert list(chunks_of(touching)) == [Chunk(28, 7)]
    across = shapely.box(EDGE_EAST - 10, EDGE_NORTH - 5, EDGE_EAST + 1, EDGE_NORTH + 9)
    assert list(chunks_of(across)) == [Chunk(28, 6), Chunk(29, 6), Chunk(28, 7), Chunk(29, 7)]


def trees(*positions: tuple[float, float]) -> TreeColumns:
    count = len(positions)
    return {
        "easting": np.array([each[0] for each in positions]),
        "northing": np.array([each[1] for each in positions]),
        "ground": np.full(count, 101.234),
        "height": np.full(count, 12.0),
        "crown": np.zeros(count),
        "type": np.full(count, 2, dtype=np.uint8),
    }


def test_trees_are_packed_as_specified() -> None:
    found = trees(
        (EDGE_EAST, EDGE_NORTH), (EDGE_EAST + 5, EDGE_NORTH + 1), (EDGE_EAST + 3.004, EDGE_NORTH)
    )
    assert vectors.tree_chunks(found).keys() == {Chunk(29, 7)}
    content = pack_trees(Chunk(29, 7), found)
    raw = brotli.decompress(content)
    assert raw[:16] == bytes(8) + (10123).to_bytes(2, "little") + bytes([0xB0, 4, 0, 0, 2, 0])
    assert len(raw) == 48
    records = unpack_trees(content)
    assert [(int(each["east"]), int(each["north"])) for each in records] == [
        (0, 0),
        (300, 0),
        (500, 100),
    ]
    with pytest.raises(vectors.ChunkError, match="height does not fit"):
        pack_trees(Chunk(29, 7), found | {"height": np.full(3, 700.0)})


def line(*points: tuple[float, float, float | None, str | None]) -> Centreline:
    stations = tuple(Station(*each) for each in points)
    shape = shapely.LineString([each[:2] for each in points])
    return Centreline("f_x", 0, "way.track", 3.0, True, stations, shape, "SU1040")


def test_ways_are_cut_at_every_edge_and_join_up_again() -> None:
    """Diagonally over a corner, so it crosses two edges, close together."""
    west, south = EDGE_EAST, EDGE_NORTH
    pieces = cut(
        [line((west - 10, south - 8, 100.0, "a"), (west - 5, south - 3, 101.0, None),
              (west + 10, south + 12, 104.0, "b"))]
    )  # fmt: skip
    assert [chunk for chunk, _ in pieces] == [Chunk(28, 6), Chunk(28, 7), Chunk(29, 7)]
    for (_, before), (_, after) in pairwise(pieces):
        assert before[-1] == after[0]
        assert before[-1].node is None
    # Points between vertices are gone, and the cuts are exactly on the edges.
    first, second = (piece[-1] for _, piece in pieces[:2])
    assert [len(piece) for _, piece in pieces] == [2, 2, 2]
    assert (first.northing, second.easting) == (south, west)
    assert first.height == pytest.approx(101.6) and second.height == pytest.approx(102.0)
    assert Chunk(28, 7).place(second.easting, second.northing)[0] == 102_400
    assert Chunk(29, 7).place(second.easting, second.northing)[0] == 0


def test_a_way_with_a_vertex_on_an_edge_keeps_its_node_there() -> None:
    west, north = EDGE_EAST, EDGE_NORTH + 50
    pieces = cut(
        [line((west - 10, north, None, "a"), (west, north, 1.0, "b"), (west + 10, north, 2.0, "c"))]
    )
    assert [[each.node for each in piece] for _, piece in pieces] == [["a", "b"], ["b", "c"]]


def test_a_way_along_an_edge_is_in_one_chunk() -> None:
    pieces = cut(
        [line((EDGE_EAST, EDGE_NORTH + 5, 1.0, "a"), (EDGE_EAST, EDGE_NORTH + 50, 1.0, "b"))]
    )
    assert [chunk for chunk, _ in pieces] == [Chunk(29, 7)]


def test_rings_are_written_one_way_round() -> None:
    ring = [(0, 0), (0, 10), (10, 10), (10, 0)]
    hole = [(2, 2), (4, 2), (4, 4), (2, 4)]
    outer, inner = ([(EDGE_EAST + x, EDGE_NORTH + y) for x, y in each] for each in (ring, hole))
    polygon = shapely.Polygon(outer, [inner])
    written = vectors._polygon(Chunk(29, 7), polygon)
    assert shapely.LinearRing(written["outer"]).is_ccw
    assert not shapely.LinearRing(written["holes"][0]).is_ccw
    assert len(written["outer"]) == 4
