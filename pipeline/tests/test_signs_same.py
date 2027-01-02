"""Which records are one sign, and what a second look at a sign is taken to say."""

import math

from cursus_pipeline import signs_again as again
from cursus_pipeline import signs_same as same
from cursus_pipeline.signs_reading import Plate, Reading, View, agree
from cursus_pipeline.signs_same import Spot

FORTY = Plate("red ring: speed number", "40")
FIFTY = Plate("red ring: speed number", "50")
RANGE = Plate("range warning: barred red ring over a red panel")


def spot(north: float, *plates: Plate, east: float = 4.0, side: float = 1.0) -> Spot:
    """A record by a road that runs north, seen on one side of it."""
    return Spot(east, north, 0.0, (plates,), (f"c{north}",), side)


def test_one_kind_on_one_side_within_reach_is_one_sign() -> None:
    assert same.one_sign(spot(0, FORTY), spot(25, FORTY, east=10))
    assert not same.one_sign(spot(0, FORTY), spot(25, FIFTY))
    assert not same.one_sign(spot(0, RANGE), spot(70, RANGE))


def test_the_signs_on_the_two_sides_of_a_road_are_two() -> None:
    other = spot(2, FORTY, east=-4, side=-1)
    assert not same.one_sign(spot(0, FORTY), other)
    assert not same.maybe_one(spot(0, FORTY), other)
    # A road that is drawn the other way has its left where this one has its right.
    back = Spot(4.0, 2.0, math.pi, ((FORTY,),), ("c",), -1.0)
    assert same.one_sign(spot(0, FORTY), back)


def test_words_that_are_the_same_reach_further() -> None:
    name, other = (Plate("street name", text=text) for text in ("OLD POST LANE", "... POST LANE"))
    assert same.one_sign(spot(0, name), spot(60, other))
    assert not same.one_sign(spot(0, name), spot(60, Plate("street name", text="MILL ROAD")))


def test_what_is_known_to_be_two_signs_is_not_put_together() -> None:
    spots = [spot(0, RANGE), spot(20, RANGE), spot(38, RANGE)]
    assert same.merged(spots, lambda one, other: False, same.one_sign) == [[0, 1, 2]]

    def two(one: Spot, other: Spot) -> bool:
        return {one.north, other.north} == {0, 38}

    assert same.merged(spots, two, same.one_sign) == [[0], [1, 2]]


def test_two_faces_that_do_not_belong_are_two_signs() -> None:
    assert same.belong([FORTY], [FIFTY])
    assert same.belong([FORTY], [Plate("other")]) is False
    assert not same.belong([FIFTY], [Plate("business, farm, house or advertisement")])


def test_words_on_the_back_of_a_board_are_no_sign() -> None:
    graffiti = Reading("front", (Plate("village or town name", text="GRIM"),), 0, 90)
    backs = [View(f"b{n}", Reading("back", (), 0, 90), f"d{n}", 80) for n in range(2)]
    found = agree([View("a", graffiti, "d3", 80), *backs])
    assert (found.side, found.plates) == ("back", [])


def face(*plates: Plate) -> dict[str, object]:
    row = [
        {"sign": p.sign, "value": p.value, "arrow": p.arrow, "text": p.text, "views": 3}
        for p in plates
    ]
    return {"seen": "front", "plates": row, "crops": ["a", "b"]}


def answer(side: str, *plates: Plate) -> dict[str, object]:
    return {"same": "yes", "side": side, "plates": face(*plates)["plates"], "clear": "yes"}


def test_a_second_look_that_says_otherwise_is_a_doubt() -> None:
    bend = Plate("red triangle: bend", arrow="left")
    assert again.differs(face(FORTY), answer("front", FORTY)) == []
    assert again.differs(face(FORTY), answer("front", FIFTY)) == [
        "a second look reads another number"
    ]
    assert again.differs(face(bend), answer("front", Plate(bend.sign, arrow="right"))) == [
        "a second look sees it point the other way"
    ]
    assert again.differs(face(FORTY), answer("back")) == ["a second look sees only its back"]


def test_a_name_has_to_be_one_that_the_map_has() -> None:
    known = {"Nett Road", "Netheravon"}
    assert again.is_named("NETT RD.", known)
    assert again.is_named("Welcome to / NETHERAVON / Please drive carefully", known)
    assert not again.is_named("NEW ROAD", known)
    assert not again.is_named("Grim", known)


def test_only_doubts_that_matter_are_given() -> None:
    record = {"faces": [face(FORTY)], "drives": 2}
    drives = {"a": "x", "b": "y"}
    assert again.doubts(record, {"a|b": answer("front", FORTY)}, drives, ()) == []
    assert again.doubts(record, {}, drives, ()) == ["no second look was taken"]
    once = face(FORTY)
    once["crops"] = ["a"]
    alone = {"faces": [once], "drives": 1}
    found = again.doubts(alone, {"a": answer("front", FORTY)}, drives, ())
    assert found == ["only one photograph shows it"]
