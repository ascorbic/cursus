"""The shapes of stones: a taper, a lean and a slope, and what each does to a published block."""

from dataclasses import replace
from typing import Any

import pytest
import shapely

from cursus_pipeline import authored
from cursus_pipeline.tables import SHAPE, Solid
from cursus_pipeline.vectors import Chunk, solid_record

CHUNK = Chunk(0, 0)
EAST, NORTH = CHUNK.corner
PLAIN = Solid(
    record="block",
    feature="a_stone",
    part=0,
    base=100.0,
    height=4.0,
    min_height=0.0,
    height_source="authored",
    material="sarsen",
    taper=0.0,
    lean_east=0.0,
    lean_north=0.0,
    slope_east=0.0,
    slope_north=0.0,
    roofs=(),
    class_="site.stone",
    name=None,
    state="standing",
    version="v",
    confidence="mapped",
    geometry=shapely.box(EAST + 10, NORTH + 10, EAST + 12, NORTH + 11),
    owner_tile="SU14SW",
)


def test_a_stone_with_no_shape_is_its_outline_raised() -> None:
    assert PLAIN.top == PLAIN.geometry
    assert PLAIN.drop == 0
    record = solid_record(CHUNK, PLAIN)
    assert record["bounds"] == [1000, 1000, 1200, 1100]
    assert (record["taper"], record["lean"], record["slope"]) == (0, [0, 0], [0, 0])


def test_a_top_shrinks_about_its_middle_and_leans() -> None:
    stone = replace(PLAIN, taper=0.5, lean_east=1.5, lean_north=-0.25)
    # The middle goes from 11, 10.5 to 12.5, 10.25, with half the size around it.
    expected = (EAST + 12, NORTH + 10, EAST + 13, NORTH + 10.5)
    assert stone.top.bounds == pytest.approx(expected)
    record = solid_record(CHUNK, stone)
    # What hangs out to the east is within its bounds, and the footprint is still that of its foot.
    assert record["bounds"] == [1000, 1000, 1300, 1100]
    assert record["footprint"]["outer"] == solid_record(CHUNK, PLAIN)["footprint"]["outer"]
    assert (record["taper"], record["lean"]) == (500, [150, -25])


def test_a_slope_lowers_one_end() -> None:
    stone = replace(PLAIN, slope_east=0.25, slope_north=-0.1)
    assert stone.drop == pytest.approx(2 * 0.25 + 1 * 0.1)
    assert solid_record(CHUNK, stone)["slope"] == [250, -100]
    # A narrower top has less far to fall.
    assert replace(stone, taper=0.5).drop == pytest.approx(0.3)


def test_every_lintel_of_stonehenge_still_rests_on_two_uprights() -> None:
    path = authored.DIRECTORY / "features" / "stonehenge.geojson"
    stones = [each for each in authored.read_versions(path) if each.state == "standing"]
    lintels = [each for each in stones if "underside_level" in each.attrs]
    assert len(lintels) == 9
    for lintel in lintels:
        resting = []
        for stone in stones:
            if stone.attrs.get("top_level") != lintel.attrs["underside_level"]:
                continue
            shape: dict[str, Any] = {name: float(stone.attrs.get(name) or 0) for name in SHAPE}
            top = replace(PLAIN, geometry=stone.geometry, **shape).top
            # A good part of its top, and not just a corner.
            if top.intersection(lintel.geometry).area > 0.25 * top.area:
                resting.append(stone.feature)
                # It has to be level.
                assert not shape["slope_east"] and not shape["slope_north"]
        assert len(resting) == 2, lintel.feature
