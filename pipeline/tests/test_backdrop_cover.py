"""What is on the land beyond a world, and the cut of the map that it is from."""

from collections.abc import Mapping
from itertools import pairwise
from pathlib import Path

import numpy as np
import pytest
import shapely
from extracts import area, extract, line, place

from cursus_pipeline import backdrop_cover, surroundings
from cursus_pipeline.backdrop import Frame
from cursus_pipeline.backdrop_cover import FIELD, NEAR, Beside, Grid, fields, lines_of, paint
from cursus_pipeline.classes import CODES, NO_DATA
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.surroundings import Cover, Line
from cursus_pipeline.tiles import parse_tile

FRAME = Frame.around([parse_tile("SU14SW")])
WEST, SOUTH, EAST, NORTH = FRAME.bounds


class Turf(Mosaic):
    """A world that is turf, but for a field of rape in the south of its western edge, and a road
    that leaves it there."""

    def __init__(self) -> None:
        super().__init__({})

    def read(self, box: Box) -> np.ndarray:
        codes = np.full((box.rows, box.columns), CODES["chalk_grassland"], dtype=np.uint8)
        north = np.arange(box.south, box.south + box.rows) - FRAME.south
        if box.west - FRAME.west < 100:
            codes[north < 2_000] = CODES["oilseed_rape"]
            codes[np.abs(north - 1_000) < 5] = CODES["tarmac"]
        return codes


@pytest.fixture(scope="module")
def grid() -> Grid:
    return Grid(FRAME, NEAR, backdrop_cover.NEAR_REACH)


def at(grid: Grid, codes: np.ndarray, east: float, north: float) -> int:
    return int(
        codes[round((north - grid.south) / grid.spacing), round((east - grid.west) / grid.spacing)]
    )


def test_what_is_by_the_edge_goes_on_over_it(grid: Grid) -> None:
    codes = paint(grid, [], Beside(Turf(), FRAME))
    for out in (5, 60, 110):
        for north in range(50, 1_950, 130):
            assert at(grid, codes, WEST - out, SOUTH + north) == CODES["oilseed_rape"]
        for north in range(2_100, 4_900, 130):
            assert at(grid, codes, WEST - out, SOUTH + north) == CODES["chalk_grassland"]
        assert at(grid, codes, EAST + out, SOUTH + 700) == CODES["chalk_grassland"]
    # Further out there are fields of every sort, and no roads.
    there = codes[:, : 2_000 // NEAR]
    found = {name for name, code in CODES.items() if (there == code).any()}
    assert found == set(backdrop_cover.FIELDS)


def test_the_map_goes_over_the_fields(grid: Grid) -> None:
    wood = shapely.box(WEST - 900, SOUTH + 100, WEST + 50, SOUTH + 400)
    lake = shapely.box(WEST - 500, SOUTH + 200, WEST - 300, SOUTH + 300)
    covers = [Cover("water", lake), Cover("woodland", wood)]
    codes = paint(grid, covers, Beside(Turf(), FRAME))
    assert at(grid, codes, WEST - 30, SOUTH + 250) == CODES["woodland"], "right up to the edge"
    assert at(grid, codes, WEST - 400, SOUTH + 250) == CODES["water"]
    assert at(grid, codes, WEST - 400, SOUTH + 600) != CODES["woodland"]


def test_the_middle_of_the_world_is_left_out(grid: Grid) -> None:
    codes = paint(grid, [], Beside(Turf(), FRAME))
    assert at(grid, codes, WEST + 2_500, SOUTH + 2_500) == NO_DATA
    # With some to spare, so that colours can be blended across the edge.
    assert at(grid, codes, WEST + 50, SOUTH + 2_500) == CODES["chalk_grassland"]
    assert (codes == NO_DATA).sum() == pytest.approx((5_000 - 200) ** 2 / NEAR**2, rel=0.02)


def test_fields_go_by_where_they_are() -> None:
    """Whatever grid they are asked for on."""
    east, north = np.meshgrid(np.arange(0, 2_000, 10.0), np.arange(0, 2_000, 10.0))
    codes, _ = fields(400_000 + east, 140_000 + north)
    other, _ = fields(400_000 + east[5:, 7:], 140_000 + north[5:, 7:])
    assert np.array_equal(codes[5:, 7:], other)
    # Most samples are like the next one: it is fields, not noise.
    assert (codes[:, 1:] == codes[:, :-1]).mean() > 1 - 3 * 10 / FIELD


def piece_of(record: Mapping[str, object]) -> np.ndarray:
    """The places along a line, in metres from the world's first sample."""
    steps = np.array(record["points"], dtype=np.int64).reshape(-1, 2)
    found: np.ndarray = np.cumsum(steps, axis=0) / 10
    return found


def test_roads_start_at_the_edge_and_go_outwards() -> None:
    road = shapely.LineString([(WEST + 300, SOUTH + 1_000), (WEST - 400, SOUTH + 1_100),
                               (WEST - 9_000, SOUTH + 4_000)])  # fmt: skip
    lane = shapely.LineString([(WEST - 10, SOUTH + 50), (WEST - 9_000, SOUTH + 50)])
    records = lines_of(FRAME, [Line("trunk", False, road), Line("minor", False, lane)])
    by_ground = {name: [each for each in records if each["ground"] == CODES[name]]
                 for name in ("dark_tarmac", "tarmac")}  # fmt: skip
    pieces = [piece_of(each) for each in by_ground["dark_tarmac"]]
    places = sorted((tuple(point) for piece in pieces for point in piece), reverse=True)
    assert places[0][0] == pytest.approx(0, abs=0.06), "it meets the road that the world has"
    assert places[0][1] == pytest.approx(1_000 + 300 / 7, abs=0.2)
    assert places[-1] == pytest.approx((-9_000, 4_000), abs=0.1)
    # It is cut where it starts to lose detail, and each piece goes on from the one before.
    ends = sorted((tuple(piece[index]) for piece in pieces for index in (0, -1)), reverse=True)
    for one, other in pairwise(ends[1:-1:1]):
        assert np.hypot(one[0] - other[0], one[1] - other[1]) < 0.2 or one in places
    lanes = [piece_of(each) for each in by_ground["tarmac"]]
    assert min(piece[:, 0].min() for piece in lanes) == pytest.approx(-5_000, abs=0.2)


def test_cut_has_cover_and_lines_near_the_area(tmp_path: Path) -> None:
    edge = [
        line(1, {11: (-1.80, 51.17), 12: (-1.79, 51.17), 13: (-1.79, 51.175)}),
        line(2, {13: (-1.79, 51.175), 14: (-1.80, 51.175), 11: (-1.80, 51.17)}),
    ]
    hole = line(3, {31: (-1.796, 51.172), 32: (-1.794, 51.172), 33: (-1.795, 51.173),
                    34: (-1.796, 51.172)})  # fmt: skip
    hole["nodes"][-1] = 31
    far = {51: (-0.2, 51.5), 52: (-0.19, 51.5), 53: (-0.19, 51.51)}
    elements = [
        *edge,
        hole,
        area(9, {"outer": edge, "inner": [hole]}, natural="wood"),
        line(4, {41: (-1.90, 51.2), 42: (-1.85, 51.21), 43: (-1.80, 51.2)}, highway="trunk",
             oneway="yes"),
        line(5, far, highway="trunk"),
        line(6, {61: (-1.90, 51.1), 62: (-1.89, 51.1)}, highway="footway"),
        line(7, {71: (-1.90, 51.1), 72: (-1.89, 51.1)}, waterway="river", tunnel="culvert"),
        place(80, -1.9, 51.1, natural="stone"),
    ]  # fmt: skip
    path = tmp_path / "extract.osm.pbf"
    path.write_bytes(extract(elements))
    records = list(surroundings.cut(path, (400_000, 130_000, 420_000, 150_000)))
    woods = [each for each in records if each.get("ground")]
    roads = [each for each in records if each.get("line")]
    assert [each["ground"] for each in woods] == ["woodland"]
    shape = shapely.from_wkt(woods[0]["shape"])
    assert len(shape.interiors) == 1
    assert shape.area == pytest.approx(700 * 556 - 140 * 111 / 2, rel=0.02)
    assert [(each["line"], each["one_way"]) for each in roads] == [("trunk", True)]
    assert shapely.from_wkt(roads[0]["shape"]).length == pytest.approx(7_340, rel=0.02)
