"""Gaps in the survey, and the feet of trees that it takes for ground."""

import numpy as np
import pytest
import shapely
from numpy.typing import NDArray

from cursus_pipeline.mending import TRUNKS, fill_gaps, holes, kept_by, level_trunks
from cursus_pipeline.tables import Observation

type Metres = NDArray[np.float32]

SIDE = 80


def slope() -> Metres:
    """Ground that rises to the east and north, as steeply as a hillside does."""
    rows, columns = np.indices((SIDE, SIDE))
    return (100 + 0.3 * columns + 0.1 * rows).astype(np.float32)


def nowhere() -> NDArray[np.bool_]:
    return np.zeros((SIDE, SIDE), dtype=np.bool_)


def under(height: float) -> Metres:
    return np.full((SIDE, SIDE), height, dtype=np.float32)


def test_gaps_are_filled_from_the_ground_around_them() -> None:
    whole = slope()
    heights = whole.copy()
    heights[40, 40] = heights[10:13, 20:25] = heights[0, 0] = np.nan
    assert sorted(fill_gaps(heights)) == [(0, 0, 1), (10, 20, 15), (40, 40, 1)]
    assert heights[40, 40] == pytest.approx(whole[40, 40], abs=1e-4)
    assert np.abs(heights - whole).max() < 0.5


def test_only_a_gap_with_ground_all_round_is_a_hole() -> None:
    valid = ~nowhere()
    valid[:20] = valid[50, 50] = valid[60:62, 79] = False
    assert holes(valid) == [(50, 50, 1)]


def test_a_trunk_is_levelled() -> None:
    heights = slope()
    heights[40, 40] += 3
    heights[41, 40] += 1.5
    level, found = level_trunks(heights, under(9), nowhere())
    ((row, column, height, count),) = found
    assert (row, column, count) == (40, 40, 2) and 2.7 < height <= 3
    assert np.abs(level - slope()).max() < 0.1
    # Nothing else is touched.
    assert ((level != heights).sum()) == 2


def barrow() -> Metres:
    rows, columns = np.indices((SIDE, SIDE))
    away = np.hypot(rows - 40, columns - 40)
    return (slope() + 2.5 * np.clip(1 - (away / 10) ** 2, 0, None)).astype(np.float32)


def bank() -> Metres:
    heights = slope()
    heights[:, 40:42] += 1.5
    return heights


def hummock() -> Metres:
    """Low and rounded, as a tussock or the heave of a tree's roots is."""
    heights = slope()
    heights[39:42, 39:42] += 0.5
    heights[40, 40] += 0.3
    return heights


def pit() -> Metres:
    """Narrow, with a step in its side."""
    rows, columns = np.indices((SIDE, SIDE))
    heights = slope() - 5 * np.clip(1 - np.hypot(rows - 40, columns - 40) / 5, 0, None)
    heights[39:41, 38:40] += 1.5
    return heights.astype(np.float32)


def wall() -> Metres:
    """A terrace, with a few samples half way up its face."""
    heights = slope()
    heights[:, 40:] += 2.5
    heights[30:32, 39] += 1.5
    return heights


@pytest.mark.parametrize("ground", [slope, barrow, bank, hummock, pit, wall])
def test_real_ground_under_trees_is_left_alone(ground: object) -> None:
    assert callable(ground)
    heights = ground()
    level, found = level_trunks(heights, under(12), nowhere())
    assert not found and np.array_equal(level, heights)


def test_a_spike_is_only_a_trunk_if_a_tree_is_there_and_nothing_else() -> None:
    heights = slope()
    heights[40, 40] += 2
    assert not level_trunks(heights, under(0.5), nowhere())[1]
    kept = nowhere()
    kept[30:50, 30:50] = True
    assert not level_trunks(heights, under(9), kept)[1]


def test_what_is_found_does_not_depend_on_where_the_array_starts() -> None:
    random = np.random.default_rng(1)
    heights = slope() + random.normal(0, 0.05, (SIDE, SIDE)).astype(np.float32)
    for row, column in random.integers(5, SIDE - 5, (25, 2)):
        heights[row, column] += 1.5
    whole, _ = level_trunks(heights, under(9), nowhere())
    margin = TRUNKS.margin
    part = np.s_[11:70, 7:66]
    some, _ = level_trunks(heights[part], under(9)[part], nowhere()[part])
    inner = np.s_[margin:-margin, margin:-margin]
    assert np.array_equal(whole[part][inner], some[inner])


def test_sites_and_buildings_are_kept_with_room_around_them() -> None:
    def row(role: str, shape: shapely.Geometry) -> Observation:
        return Observation(
            obs_id="osm:way/1", role=role, source="osm", source_version="1", retrieved=None,
            observed_from=None, observed_to=None, observed_basis="unknown", class_="site.barrow",
            attrs={}, tags={}, nodes=(), geometry=shape, owner_tile="SU1040",
        )  # fmt: skip

    area, point = shapely.box(0, 0, 10, 10), shapely.Point(100, 100)
    rows = [row("site", area), row("site", point), row("building", area), row("wood", area)]
    shapes = [shape for shape, _ in kept_by(rows)]
    assert len(shapes) == 3
    assert shapes[0].contains(shapely.Point(12, 5)) and shapes[1].contains(shapely.Point(118, 100))
