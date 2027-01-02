import math
from collections.abc import Sequence

import numpy as np
import pytest
from test_hedges import Canopy

from cursus_pipeline.power import (
    LAYOUTS,
    Clearance,
    End,
    Line,
    Span,
    Support,
    clearance,
    curves,
    facings,
    hang,
    height_of,
    held,
    judge,
    layout_of,
    line_from,
    line_of,
    raised,
    see_mast,
    see_pylon,
    thing_of,
)
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH

CORNER = (410_000, 140_000)


def raster(samples: np.ndarray) -> Canopy:
    return Canopy(samples.astype(np.float32), CORNER[0] - AREA_EAST[0], CORNER[1] - AREA_NORTH[0])


def flat(level: float = 0.0, size: tuple[int, int] = (60, 400)) -> np.ndarray:
    return np.full(size, level)


def at(east: float, north: float) -> tuple[float, float]:
    return CORNER[0] + east, CORNER[1] + north


def pole(name: str, east: float, north: float = 30.0, **more: object) -> Support:
    known: dict[str, object] = {"height": 9.2, "height_source": "inferred", "ground": 100.0}
    return Support(name, "thing.power_pole", *at(east, north), **{**known, **more})  # type: ignore[arg-type]


def line(names: Sequence[str], layout: str = "11", name: str = "w") -> Line:
    return Line(name, layout, tuple(names), tuple(0.0 for _ in names[1:]))


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"power": "tower"}, "pylon"),
        ({"power": "pole"}, "power_pole"),
        ({"man_made": "utility_pole", "utility": "telecom"}, "telephone_pole"),
        ({"man_made": "utility_pole", "utility": "power"}, "power_pole"),
        ({"man_made": "mast", "tower:type": "communication"}, "mast"),
        ({"man_made": "mast", "building": "yes"}, "mast"),
        ({"man_made": "tower", "tower:type": "communication"}, "tower"),
        ({"man_made": "water_tower"}, "tower"),
        ({"power": "transformer"}, "substation_kit"),
        ({"power": "substation", "substation": "minor_distribution"}, "substation_kit"),
        # A street lamp is mapped as a utility pole too, and is not for wires.
        ({"man_made": "utility_pole", "highway": "street_lamp"}, None),
        ({"man_made": "utility_pole", "utility": "street_lighting"}, None),
        ({"man_made": "tower", "tower:type": "church"}, None),
        ({"man_made": "tower", "tower:type": "observation"}, None),
        ({"man_made": "tower"}, None),
        ({"man_made": "tower", "tower:type": "communication", "building": "yes"}, None),
        ({"power": "substation", "building": "yes"}, None),
        ({"power": "substation", "location": "indoor"}, None),
        ({"power": "generator"}, None),
        ({"highway": "residential"}, None),
    ],
)
def test_the_map_says_what_a_thing_is(tags: dict[str, str], expected: str | None) -> None:
    found = thing_of(tags)
    assert (found and found[0]) == expected


def test_what_a_pole_carries_is_kept() -> None:
    assert thing_of({"power": "pole", "poles": "bipole", "transformer": "distribution"}) == (
        "power_pole",
        {"variant": "twin", "transformer": True},
    )


def test_cables_in_the_ground_and_bars_of_a_substation_are_no_lines() -> None:
    assert line_of({"power": "minor_line"})
    assert not line_of({"power": "cable"})
    assert not line_of({"power": "line", "location": "underground"})
    assert not line_of({"power": "line", "line": "busbar"})


@pytest.mark.parametrize(
    ("tags", "spans", "expected"),
    [
        ({"voltage": "400000", "cables": "6"}, [355], "400"),
        ({"voltage": "132000", "cables": "6"}, [250], "132"),
        ({"voltage": "33000"}, [120], "33"),
        ({"voltage": "33000;11000", "cables": "6"}, [134], "33x2"),
        ({"voltage": "33000;?", "cables": "6"}, [134], "33x2"),
        ({"voltage": "11000"}, [90], "11"),
        ({"voltage": "11000", "cables": "2"}, [90], "11x2wire"),
        ({"voltage": "415"}, [90], "low"),
        ({}, [88, 91, 40], "11"),
        ({}, [35, 41, 38], "low"),
    ],
)
def test_a_line_has_the_wires_of_its_voltage(
    tags: dict[str, str], spans: list[float], expected: str
) -> None:
    assert layout_of(tags, spans) == expected


def lattice(middle: tuple[int, int], half: int = 3, height: float = 9.0) -> np.ndarray:
    """The square of a pylon's legs, with nothing in the middle of it."""
    samples = flat()
    row, column = middle
    samples[row - half : row + half + 1, column - half : column + half + 1] = height
    samples[row - half + 1 : row + half, column - half + 1 : column + half] = 0
    return samples


def test_a_pylon_is_where_lidar_has_it() -> None:
    seen = see_pylon(raster(lattice((30, 106))), at(100.5, 30.5))
    assert seen is not None
    assert (seen.easting, seen.northing) == pytest.approx(at(106.5, 30.5))
    assert seen.top == 9.0


def test_a_pylon_in_a_wood_stays_where_the_map_has_it() -> None:
    samples = lattice((30, 106))
    samples[:, 90:140] = 12
    assert see_pylon(raster(samples), at(100.5, 30.5)) is None


def test_a_bush_by_a_pylon_is_not_taken_for_it() -> None:
    samples = lattice((30, 103), height=20)
    samples[22:24, 94:96] = 3
    seen = see_pylon(raster(samples), at(100.5, 30.5))
    assert seen is not None
    assert seen.easting == pytest.approx(at(103.5, 0)[0])


def test_a_mast_has_to_stand_out() -> None:
    samples = flat()
    samples[30, 101] = 39.5
    seen = see_mast(raster(samples), at(100.5, 30.5))
    assert seen is not None
    assert seen.top == pytest.approx(39.5)
    samples[20:40, 92:112] = 15
    samples[30, 101] = 16
    assert see_mast(raster(samples), at(100.5, 30.5)) is None


def test_a_low_return_is_not_the_top_of_a_pylon() -> None:
    layout = LAYOUTS["400"]
    assert height_of(layout, None, 12.9) == (41.6, "inferred")
    assert height_of(layout, None, 39.2) == (39.2, "measured")
    assert height_of(layout, 45.81, 12.9) == (45.81, "mapped")
    assert height_of(layout, None, None) == (41.6, "inferred")


def test_a_line_has_only_the_nodes_that_hold_it_up() -> None:
    nodes = [("a", at(0, 0)), ("b", at(50, 6)), ("c", at(100, 0)), ("d", at(150, 0))]
    found = line_from("w", {"voltage": "11000"}, nodes, {"a": 1, "c": 1, "d": 1})
    assert found is not None
    assert found.supports == ("a", "c", "d")
    assert found.astray == pytest.approx((6, 0))
    assert line_from("w", {}, nodes, {"a": 1}) is None


def test_arms_are_across_the_middle_of_a_bend() -> None:
    found, ends = facings([at(0, 0), at(0, 100), at(100, 100)])
    assert found == pytest.approx([0, 45, 90])
    assert ends == [True, False, True]


def test_going_past_north_is_a_small_turn() -> None:
    found, _ = facings([at(0, 0), at(-10, 100), at(0, 200)])
    assert min(found[1], 360 - found[1]) == pytest.approx(0, abs=1e-9)


def span(length: float = 90, layout: str = "11", strain: bool = False) -> Span:
    ends = [
        End(name, *at(20 + east, 30), 109.2, 90.0, strain, 9.2)
        for name, east in (("a", 0.0), ("b", length))
    ]
    return Span("w", layout, 0, *ends)


def test_wires_hang_between_the_insulators() -> None:
    found = curves(span(), 2)
    assert found.shape[0] == 3
    # Going east, what is to the right is to the south.
    assert found[2, 0, 1] == pytest.approx(CORNER[1] + 30 - 0.75)
    assert found[1, 0, 2] == pytest.approx(109.4)
    middle = found[1, :, 2].min()
    assert found[1, 0, 2] - middle == pytest.approx(90**2 / 8000, rel=0.01)


def test_a_longer_span_sags_more_for_its_length() -> None:
    assert span(300, "132").sag / 300 > span(200, "132").sag / 200
    assert 0.01 < span(360, "400").sag / 360 < 0.04


def test_strings_hang_from_a_straight_line_and_lie_along_one_that_ends() -> None:
    hanging, pulling = (
        held(span(250, "132", strain).start, LAYOUTS["132"]) for strain in (False, True)
    )
    assert hanging[0] == pulling[0]
    assert pulling[1][2] - hanging[1][2] == pytest.approx(1.6)


def test_what_stands_under_a_line_is_measured_against_it() -> None:
    ground = flat(100)
    canopy = flat()
    canopy[28:33, 60:64] = 12
    found = clearance(span(), raster(ground), raster(canopy))
    assert found.above < -3
    assert 58 < found.place[0] - CORNER[0] < 66
    # The outer wires stand as high as the pole, and hang 1.01 m in the middle.
    assert found.ground == pytest.approx(9.2 - 90**2 / 8000, abs=0.02)


def test_the_foot_of_a_support_is_not_in_the_way() -> None:
    canopy = flat()
    canopy[28:33, 18:23] = 12
    assert clearance(span(), raster(flat(100)), raster(canopy)).above > 5


def clear(ground: float = 8, above: float = 8) -> Clearance:
    return Clearance(ground, above, at(0, 0))


def test_a_span_without_a_support_is_drawn_only_if_it_is_clear() -> None:
    assert judge(span(90), 0, clear()).refused is None
    assert judge(span(90), 0, clear()).notes == ()
    long = judge(span(210), 0, clear())
    assert long.refused is None
    assert long.notes == ("missing support",)
    assert judge(span(210), 0, clear(above=-1)).refused
    assert judge(span(90), 30, clear()).refused
    # Between two supports that are mapped, wires through a tree are only something to look at.
    assert judge(span(90), 0, clear(above=-1)).refused is None


def test_a_line_is_hung_on_its_poles() -> None:
    supports = {each.id: each for each in (pole("a", 10), pole("b", 100), pole("c", 190, 60))}
    spans, carried = hang([line(["a", "b", "c"])], supports)
    assert [(each.start.support, each.end.support) for each in spans] == [("a", "b"), ("b", "c")]
    assert spans[0].end.facing == spans[1].start.facing
    assert carried["b"].attrs["carries"] == "11"
    assert carried["b"].attrs["strain"] is True
    assert "branch" not in carried["b"].attrs


def test_a_line_that_turns_off_has_arms_of_its_own() -> None:
    supports = {
        each.id: each for each in (pole("a", 10), pole("b", 100), pole("c", 190), pole("d", 100, 5))
    }
    spans, carried = hang([line(["a", "b", "c"]), line(["b", "d"], name="x")], supports)
    assert carried["b"].attrs["branch"] == 180
    assert spans[-1].start.level == pytest.approx(spans[0].end.level - 0.9)


def test_a_line_mapped_in_two_pieces_goes_straight_on() -> None:
    supports = {each.id: each for each in (pole("a", 10), pole("b", 100), pole("c", 190))}
    spans, carried = hang([line(["a", "b"]), line(["c", "b"], name="x")], supports)
    assert not any(
        each.strain for span in spans for each in (span.start, span.end) if each.support == "b"
    )
    assert spans[1].end.level == spans[0].end.level
    assert "branch" not in carried["b"].attrs


def test_the_same_wire_is_on_the_same_side_all_along() -> None:
    supports = {each.id: each for each in (pole("a", 10), pole("b", 100), pole("c", 190))}
    spans, _ = hang([line(["a", "b", "c"])], supports)
    assert curves(spans[0], 2)[:, -1] == pytest.approx(curves(spans[1], 2)[:, 0])


def test_a_pole_of_unknown_height_is_as_high_as_its_wires_need() -> None:
    canopy = flat()
    canopy[28:33, 55:58] = 9.5
    supports = {"a": pole("a", 10), "b": pole("b", 100)}
    found, carried = raised([line(["a", "b"])], supports, raster(flat(100)), raster(canopy))
    assert found[0].notes == ()
    assert found[0].clearance.above >= 0
    assert 10 < carried["a"].height < LAYOUTS["11"].highest


def test_a_pole_of_known_height_stays_as_it_is() -> None:
    canopy = flat()
    canopy[28:33, 55:58] = 20
    supports = {
        "a": pole("a", 10, height_source="mapped"),
        "b": pole("b", 100, height_source="mapped"),
    }
    found, carried = raised([line(["a", "b"])], supports, raster(flat(100)), raster(canopy))
    assert carried["a"].height == 9.2
    assert found[0].notes == ("through something",)
    assert math.isfinite(found[0].clearance.above)


def test_lidar_is_believed_unless_the_wires_would_be_plainly_too_low() -> None:
    def height(rise: float) -> tuple[float, str]:
        ground = flat(100)
        ground[:, 40:70] += rise
        supports = {
            each: pole(each, east, height_source="measured")
            for each, east in (("a", 10), ("b", 100))
        }
        _, carried = raised([line(["a", "b"])], supports, raster(ground), raster(flat()))
        return carried["a"].height, carried["a"].height_source

    # The wires are 5.2 m above the ground, and then 3.2 m.
    assert height(3) == (9.2, "measured")
    assert height(5)[0] > 11
    assert height(5)[1] == "inferred"


def test_a_pole_at_an_end_or_a_bend_is_stayed_against_the_pull() -> None:
    supports = {each.id: each for each in (pole("a", 10), pole("b", 100), pole("c", 190, 120))}
    _, carried = hang([line(["a", "b", "c"])], supports)
    assert carried["a"].attrs["stay"] == pytest.approx(270)
    # Its wires go off to the west and to the north-east, so it is held from the south.
    assert carried["b"].attrs["stay"] == pytest.approx(157.5, abs=1)
    straight = {each.id: each for each in (pole("a", 10), pole("b", 100), pole("c", 190, 31))}
    assert "stay" not in hang([line(["a", "b", "c"])], straight)[1]["b"].attrs


def test_a_pole_is_no_higher_for_a_dip_that_is_further_along() -> None:
    ground = flat(100, (60, 600))
    ground[:, 300:340] = 106
    names = ["a", "b", "c", "d", "e", "f"]
    supports = {name: pole(name, 10 + 90 * k) for k, name in enumerate(names)}
    _, carried = raised([line(names)], supports, raster(ground), raster(flat(0, (60, 600))))
    assert [carried[each].height > 9.2 for each in names] == [
        False,
        False,
        False,
        True,
        True,
        False,
    ]


def test_wires_that_can_never_clear_a_wood_leave_the_poles_as_they_are() -> None:
    canopy = flat()
    canopy[:, 40:80] = 25
    supports = {"a": pole("a", 10), "b": pole("b", 100)}
    found, carried = raised([line(["a", "b"])], supports, raster(flat(100)), raster(canopy))
    assert carried["a"].height == 9.2
    assert found[0].refused is None
    assert found[0].notes == ("through something",)
