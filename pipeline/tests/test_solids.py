"""The shapes of stones: a taper, a lean and a slope, and what each does to a published block."""

from dataclasses import replace
from typing import Any

import building_checks
import pytest
import shapely

from cursus_pipeline import authored
from cursus_pipeline.solids import fabric, type_of
from cursus_pipeline.tables import COVERS, ROOFS, SHAPE, USES, WALLS, Roof, Solid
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
    type=None,
    use=None,
    use_source=None,
    storeys=None,
    open=False,
    wall=None,
    wall_source=None,
    wall_colour=None,
    cover=None,
    cover_source=None,
    details=(),
    class_="site.stone",
    list_entry=None,
    listed_name=None,
    listed_grade=None,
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


def test_only_a_building_says_what_it_is_made_of() -> None:
    cottage = replace(
        PLAIN, record="building", class_="building", type="barn", wall="brick", cover="slate"
    )
    record = solid_record(CHUNK, cottage)
    assert (record["roofs"], record["wall"], record["cover"]) == ([], "brick", "slate")
    assert record["type"] == "barn"
    assert (
        not {"roofs", "type", "wall", "wallSource", "cover", "coverSource"}
        & solid_record(CHUNK, PLAIN).keys()
    )


@pytest.mark.parametrize(
    ("value", "kind"),
    [
        ("building=barn", "barn"),
        ("man_made=silo", "silo"),
        ("amenity=place_of_worship", "place_of_worship"),
        ("building=yes", None),
        (None, None),
    ],
)
def test_the_type_of_a_building_is_what_the_source_says_beyond_that_it_is_one(
    value: str | None, kind: str | None
) -> None:
    assert type_of(value) == kind


def test_what_was_seen_goes_before_what_is_mapped() -> None:
    mapped: dict[str, Any] = {"wall_mapped": "brick"}
    assert fabric(mapped, "wall") == ("brick", "mapped")
    assert fabric({**mapped, "wall": "render"}, "wall") == ("render", "seen")
    assert fabric(mapped, "cover") == (None, None)


def test_a_roof_is_published_in_whole_units() -> None:
    whole = Roof("hipped", 359.97, False, True, 2.504, 5.006, "measured", 0.1, PLAIN.geometry)
    only = replace(PLAIN, record="building", class_="building", roofs=(whole,))
    (roof,) = solid_record(CHUNK, only)["roofs"]
    assert roof == {
        "form": "hipped",
        "direction": 0,
        "hips": [False, True],
        "eaves": 250,
        "ridge": 501,
        "source": "measured",
        # It covers everything.
        "outline": None,
    }
    parts = solid_record(CHUNK, replace(only, roofs=(whole, whole)))["roofs"]
    assert parts[1]["outline"] == [[1200, 1000], [1200, 1100], [1000, 1100], [1000, 1000]]


def test_what_was_seen_from_the_road_is_in_words_that_are_known() -> None:
    checks = building_checks.read()
    assert len({each["feature"] for each in checks}) == len(checks) > 50
    for each in checks:
        assert each["wall"] is None or each["wall"] in WALLS
        assert each["cover"] is None or each["cover"] in COVERS
        assert each["form"] is None or each["form"] in ROOFS
        assert each["use"] is None or each["use"] in USES


def test_most_roofs_are_what_was_seen_from_the_road() -> None:
    found = building_checks.agreement(building_checks.read())
    # It was 49 of 54 for the first that were looked at, and is 268 of 323 now that the sample has
    # every building that photographs show in three villages. Most of the rest are hips that were
    # taken for gables, or the other way about.
    assert found["right"] / found.total() > 0.82, found


def test_uses_are_what_was_seen_from_the_road_or_not_known() -> None:
    # The map has most bungalows and terraces as houses, which is right as far as it goes.
    homes = ("house", "terrace", "bungalow", "flats")
    checks = [each for each in building_checks.read() if each["use"] and each["derived"]]
    assert len(checks) > 140
    right = [
        each["derived"][0] == each["use"] or (each["derived"][0] in homes and each["use"] in homes)
        for each in checks
    ]
    assert sum(right) / len(right) > 0.95


def test_a_canopy_is_held_up_and_its_record_says_so() -> None:
    building = replace(PLAIN, record="building", class_="building", material=None)
    canopy = replace(building, use="canopy", use_source="seen", open=True, min_height=3.5)
    record = solid_record(CHUNK, canopy)
    assert (record["use"], record["useSource"], record["open"]) == ("canopy", "seen", True)
    assert (record["minHeight"], record["storeys"]) == (350, None)
    assert solid_record(CHUNK, replace(building, storeys=1.5))["storeys"] == 15
    assert solid_record(CHUNK, building)["open"] is False
    # A stone has none of these.
    assert not {"use", "storeys", "open"} & solid_record(CHUNK, PLAIN).keys()
