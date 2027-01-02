import json
import zlib
from base64 import b64decode
from pathlib import Path

import numpy as np
import pytest
import shapely
from numpy.typing import NDArray

from cursus_pipeline import hedges, tables
from cursus_pipeline.hedges import CELL, MARGIN, find
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Observation
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, Tile

CHECKS = Path(__file__).parent / "fixtures" / "hedge-checks.json"

type Samples = NDArray[np.float32]


def field(size: int = 160) -> Samples:
    """Grass, with the noise that lidar has."""
    noise = np.random.default_rng(7).uniform(0, 0.15, (size, size))
    return noise.astype(np.float32)


def grow(canopy: Samples, line: shapely.Geometry, height: float, width: float) -> Samples:
    """Something along a line or around a point, with a ragged top."""
    rows, columns = canopy.shape
    x, y = np.meshgrid(np.arange(columns), np.arange(rows))
    there = shapely.contains_xy(line.buffer(width / 2), x, y)
    top = height * (0.85 + 0.3 * np.random.default_rng(3).random(canopy.shape))
    return np.where(there, np.maximum(canopy, top), canopy).astype(np.float32)


def lengths(canopy: Samples) -> list[float]:
    return sorted(shapely.LineString(each.path).length for each in find(canopy))


ACROSS = shapely.LineString([(20, 60), (140, 85)])


def test_a_hedge_is_found_where_it_is() -> None:
    (strip,) = find(grow(field(), ACROSS, 2, 2.5))
    line = shapely.LineString(strip.path[:, ::-1])
    assert line.length == pytest.approx(ACROSS.length, abs=3)
    assert shapely.hausdorff_distance(line, ACROSS) < 2
    assert np.median(strip.height) == pytest.approx(2.1, abs=0.3)
    assert np.median(strip.width) == pytest.approx(2.5, abs=0.8)


def test_a_gateway_parts_a_hedge_and_a_tree_does_not() -> None:
    canopy = grow(field(), ACROSS, 2, 2.5)
    middle = ACROSS.interpolate(0.5, normalized=True)
    x, y = np.meshgrid(np.arange(160), np.arange(160))
    gateway = canopy.copy()
    gateway[shapely.contains_xy(middle.buffer(2.5), x, y)] = 0
    parts = lengths(gateway)
    assert len(parts) == 2
    assert sum(parts) == pytest.approx(ACROSS.length - 5, abs=4)
    (strip,) = find(grow(canopy, middle, 9, 9))
    # The tree is no part of the hedge's height.
    assert strip.height.max() < 3.5


@pytest.mark.parametrize(
    ("what", "canopy"),
    [
        ("the edge of a wood", grow(field(), shapely.box(0, 0, 160, 60), 9, 1)),
        ("a young wood", grow(field(), shapely.box(40, 40, 90, 100), 3, 1)),
        ("a patch of scrub", grow(field(), shapely.Point(80, 80), 2, 24)),
        ("a lorry", grow(field(), shapely.LineString([(60, 60), (76, 60)]), 3.5, 2.5)),
        ("long grass", grow(field(), ACROSS, 0.5, 2.5)),
    ],
)
def test_what_is_no_hedge(what: str, canopy: Samples) -> None:
    assert lengths(canopy) == [], what


def test_a_row_of_separate_trees_is_no_hedge() -> None:
    for spacing in (7, 12):
        canopy = field()
        for along in range(0, 120, spacing):
            canopy = grow(canopy, ACROSS.interpolate(along), 6, 5)
        assert lengths(canopy) == []


def test_two_hedges_along_a_lane_are_two() -> None:
    other = shapely.affinity.translate(ACROSS, 0, 7)
    found = lengths(grow(grow(field(), ACROSS, 2, 2), other, 2, 2))
    assert found == pytest.approx([ACROSS.length] * 2, abs=4)


class Canopy(Mosaic):
    """An invented canopy, with its south-west corner at a place on the lattice."""

    def __init__(self, samples: Samples, west: int, south: int) -> None:
        super().__init__({})
        self._samples, self._box = samples, Box(west, south, samples.shape[1], samples.shape[0])

    def read(self, box: Box) -> Samples:
        found = np.zeros((box.rows, box.columns), dtype=np.float32)
        if shared := box.overlap(self._box):
            found[shared.within(box)] = self._samples[shared.within(self._box)]
        return found


def observation(role: str, class_: str, geometry: shapely.Geometry) -> Observation:
    return Observation(
        obs_id="osm:way/1", role=role, source="osm", source_version="", retrieved=None,
        observed_from=None, observed_to=None, observed_basis="unknown", class_=class_, attrs={},
        tags={}, nodes=(), geometry=geometry, owner_tile="",
    )  # fmt: skip


WEST, EAST = Tile(410_000, 140_000), Tile(415_000, 140_000)
# The corner of the invented canopy, which the edge between the tiles and that of a cell go through.
CORNER = (414_940, 140_950)


def invented(samples: Samples) -> Canopy:
    return Canopy(samples, CORNER[0] - AREA_EAST[0], CORNER[1] - AREA_NORTH[0])


def test_hedges_meet_at_the_edges_of_tiles_and_cells() -> None:
    canopy = invented(grow(field(), ACROSS, 2, 2.5))
    lines = {
        tile: [line for line, _ in hedges.hedges_of(tile, canopy, [])] for tile in (WEST, EAST)
    }
    assert all(lines.values())
    for tile, found in lines.items():
        assert all(shapely.box(*tile.bounds).covers(line) for line in found)
        assert {tables.owner_of(line) for line in found} == {tile}
    every = [line for found in lines.values() for line in found]
    # Nothing is in two, and nothing is lost between one piece and the next.
    assert sum(line.length for line in every) == pytest.approx(ACROSS.length, abs=3)
    whole = shapely.union_all([line.buffer(0.3) for line in every])
    assert len(shapely.get_parts(whole)) == 1
    assert MARGIN < CELL


def test_what_the_map_says_is_no_new_hedge() -> None:
    canopy = invented(grow(field(), ACROSS, 2, 2.5))
    here = shapely.affinity.translate(ACROSS, CORNER[0] + 0.5, CORNER[1] + 0.5)

    def metres(*rows: Observation) -> float:
        return sum(line.length for line, _ in hedges.hedges_of(WEST, canopy, rows))

    alone = metres()
    assert alone > 35
    for role, class_, geometry in (
        ("building", "building", here.buffer(3)),
        ("wood", "wood", here.buffer(30)),
        ("way", "way.road.minor", here),
        ("barrier", "barrier.hedge", shapely.affinity.translate(here, 1.5, 1.5)),
        ("barrier", "barrier.wall", here),
    ):
        assert metres(observation(role, class_, geometry)) == 0, class_
    # A hedge has a fence along it, or a track, as often as not.
    for role, class_ in (("barrier", "barrier.fence"), ("way", "way.track")):
        assert metres(observation(role, class_, here)) == pytest.approx(alone)


def test_places_in_photographs() -> None:
    """Whether there was a hedge beside a road, out of photographs that were looked at without
    knowing what the finder says. This runs it on the lidar around each."""
    checks = [each for each in json.loads(CHECKS.read_text()) if each["seen"] != "unseen"]
    right: dict[bool, list[bool]] = {True: [], False: []}
    for check in checks:
        raw = np.frombuffer(zlib.decompress(b64decode(check["canopy"])), dtype=np.uint8)
        side = int(len(raw) ** 0.5)
        lines = [
            shapely.LineString(strip.path[:, ::-1])
            for strip in find((raw.reshape(side, side) / 10).astype(np.float32))
        ]
        rays = shapely.linestrings(check["rays"])
        share = np.mean([any(line.intersects(ray) for line in lines) for ray in rays])
        if 0.1 < share < 0.7:
            # Part of the stretch has one, and the photograph may show the other part.
            continue
        right[bool(share >= 0.7)].append((check["seen"] == "hedge") == (share >= 0.7))
    assert min(map(len, right.values())) >= 35
    # Four in five is what it takes for hedges to be published at all.
    assert np.mean(right[True]) >= 0.8
    assert np.mean(right[False]) >= 0.85


def test_a_cell_leaves_no_crumb_of_a_hedge() -> None:
    def lengths(*points: tuple[float, float]) -> list[float]:
        parts = hedges.split_at_cells(shapely.LineString(points), 10)
        assert sum(each.length for each in parts) == pytest.approx(
            shapely.LineString(points).length
        )
        return [round(each.length) for each in parts]

    assert lengths((400_950, 140_500), (401_080, 140_500)) == [50, 80]
    # Cut at the edge, there would be 4 m of it in the next cell.
    assert lengths((400_900, 140_500), (401_004, 140_500)) == [104]
    assert lengths((400_996, 140_500), (401_060, 140_500)) == [64]
    # Across a corner, where a cell has only a little of it.
    assert lengths((400_960, 140_960), (401_040, 141_034)) == [54, 54]
    assert lengths((400_900, 140_500), (400_930, 140_500)) == [30]
