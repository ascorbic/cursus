import pytest

from cursus_pipeline import signs_reading as reading
from cursus_pipeline.signs_reading import Plate, Reading, View, agree

NATIONAL = "white disc with black diagonal: national speed limit"
LIMIT = "red ring: speed number"


def view(
    drive: str, *plates: Plate, size: float = 80, clear: str = "yes", side: str = "front"
) -> View:
    found = Reading(side, plates, 10, 20, clear)
    return View(f"{drive}{size}{[p.sign + p.value + p.text for p in plates]}", found, drive, size)


def test_every_sign_that_can_be_picked_is_in_one_list() -> None:
    offered = reading.SCHEMA["properties"]["plates"]["items"]["properties"]["sign"]["enum"]
    assert offered == list(reading.SIGNS)
    for some in (reading.NOTICES, reading.VAGUE, reading.WORDED, reading.LIMITS, *reading.CONFUSED):
        assert some <= set(reading.SIGNS)


def test_two_drives_that_agree_settle_a_sign() -> None:
    found = agree([view("a", Plate(LIMIT, "30")), view("b", Plate(LIMIT, "30"))])
    assert [(p.diagram, p.value) for p in found.plates] == [("670", "30")]
    assert found.support == [(2, 2)]
    assert not found.doubts


def test_one_view_alone_is_doubted() -> None:
    assert agree([view("a", Plate(LIMIT, "30"))]).doubts == ["only one good view shows it"]


def test_a_30_and_a_50_are_not_one_sign() -> None:
    assert reading.alike(Plate(LIMIT, "30"), Plate(LIMIT, "50")) == 0
    found = agree([view("a", Plate(LIMIT, "30")), view("b", Plate(LIMIT, "50"))])
    assert found.doubts


def test_a_plate_that_a_view_does_not_show_is_not_contradicted_by_it() -> None:
    both = [Plate(NATIONAL), Plate("red ring: lorry weight limit", "18T")]
    found = agree([view("a", *both), view("b", *both), view("c", Plate(NATIONAL))])
    assert [p.diagram for p in found.plates] == ["671", "622.1A"]
    assert not found.doubts


def test_one_drive_is_one_witness_however_often_it_looked() -> None:
    often = [view("a", Plate(LIMIT, "30"), size=s) for s in (70, 75, 80, 85)]
    found = agree([*often, view("b", Plate(NATIONAL)), view("c", Plate(NATIONAL))])
    assert found.plates[0].sign == NATIONAL


def test_a_back_says_nothing_but_its_shape() -> None:
    plain = agree([view("a", side="back"), view("b", side="back")])
    assert (plain.side, plain.plates) == ("back", [])
    stop = Plate("octagon: stop", text="STOP")
    shape = agree([view("a", stop, side="back"), view("b", stop, side="back")])
    assert [(p.diagram, p.text) for p in shape.plates] == [("601.1", "")]


def test_a_word_is_never_changed_to_a_name_near_by() -> None:
    said = "ROSE & CROWN"
    found, _ = reading.one_text([(view("a"), said), (view("b", size=70), said)], ["Chapter Rise"])
    assert found == said


def test_words_that_nothing_backs_are_left_out() -> None:
    texts = [(view("a"), "Chitterne / Lavingten"), (view("b", size=70), "Chitterne")]
    assert reading.one_text(texts, [])[0] == "Chitterne"
    # A name near here backs what one view alone read.
    alone = [(view("a"), "Chitterne / Lavington"), (view("b", size=70), "Chitterne")]
    assert reading.one_text(alone, ["West Lavington"])[0] == "Chitterne / Lavington"


@pytest.mark.parametrize(
    ("one", "other", "same_side", "least", "most"),
    [
        (Plate(NATIONAL), Plate(NATIONAL), True, 1.0, 1.0),
        (Plate(NATIONAL), Plate("octagon: stop"), True, 0.0, 0.0),
        # From the other side of a post another sign is seen.
        (Plate(NATIONAL), Plate("octagon: stop"), False, 0.3, 0.9),
        (Plate("street name", text="MILL LANE"), Plate("street name", text="BROOK"), True, 0, 0.2),
    ],
)  # fmt: skip
def test_which_readings_go_together(
    one: Plate, other: Plate, same_side: bool, least: float, most: float
) -> None:
    both = [Reading("front", (each,), 0, 1, "yes") for each in (one, other)]
    assert least <= reading.likeness(both[0], both[1], same_side) <= most
