"""What a comparison of two snapshots finds, and what it proposes."""

from collections.abc import Mapping
from dataclasses import replace

import pytest
import shapely
from shapely.geometry.base import BaseGeometry

from cursus_pipeline import identity
from cursus_pipeline.identity import Known, Ledger, mint
from cursus_pipeline.review import Finding, Review, compare
from cursus_pipeline.tables import Observation, owner_of


def box(west: float, south: float, east: float, north: float) -> BaseGeometry:
    return shapely.box(410_000 + west, 140_100 + south, 410_000 + east, 140_100 + north)


def line(*points: tuple[float, float]) -> BaseGeometry:
    return shapely.LineString([(410_000 + x, 140_100 + y) for x, y in points])


def observed(number: int, shape: BaseGeometry, class_: str | None = None) -> Observation:
    role = "building" if shape.area else "way"
    return Observation(
        obs_id=f"osm:way/{number}",
        role=role,
        source="osm",
        source_version="",
        retrieved="",
        observed_from=None,
        observed_to=None,
        observed_basis="unknown",
        class_=class_ or ("building" if shape.area else "way.track"),
        attrs={},
        tags={},
        nodes=(),
        geometry=shape,
        owner_tile=owner_of(shape).ea_name,
    )


def feature(number: int, kind: str = "building") -> str:
    return mint(f"osm:way/{number}#{kind}")


def review(
    old: list[Observation], new: list[Observation], ledger: Ledger | None = None
) -> tuple[Review, Ledger]:
    """Compare them, and apply whatever is proposed."""
    if ledger is None:
        known = {mint(e.founding): Known(e.role, e.founding, e.geometry) for e in old}
        ledger, _ = identity.append(Ledger(), known)
    shown: Mapping[str, Mapping[str, str]] = {
        "past": {},
        "present": dict.fromkeys(ledger.entries, "observed"),
    }
    sure = {each.founding for each in old}
    found = compare(old, sure, new, ledger, [], shown, {"SU1040"})
    after = ledger.with_rows(found.rows().values())
    identity.check_ledger(after, "ledger.jsonl")
    return found, after


SHAPE = box(0, 0, 10, 10)
HOUSE = observed(1, SHAPE)
ROAD = observed(1, line((0, 0), (100, 0)))


def test_nothing_changed() -> None:
    found, _ = review([HOUSE, observed(2, line((0, 50), (90, 50)))], [
        HOUSE, observed(2, line((0, 50), (90, 50)))
    ])  # fmt: skip
    assert found.compared == 2 and found.findings == []


@pytest.mark.parametrize(
    ("before", "after"),
    [
        # A house moved a little to fit new imagery, and a road with its end trimmed.
        (HOUSE, observed(1, box(1, 1, 11, 11))),
        (ROAD, observed(1, line((0, 2), (88, 2)))),
    ],
)
def test_small_changes_are_not_reported(before: Observation, after: Observation) -> None:
    assert review([before], [after])[0].findings == []


@pytest.mark.parametrize(
    ("before", "after", "reason"),
    [
        (HOUSE, observed(1, box(0, 0, 10, 25)), "share 40% of the larger"),
        (HOUSE, observed(1, box(30, 0, 40, 10)), "its middle moved 30 m"),
        (ROAD, observed(1, line((0, 0), (60, 0))), "its size went from 100 to 60"),
        (ROAD, observed(1, line((0, 0), (100, 0)), "way.path"), "was way.track and is now"),
        (HOUSE, observed(1, box(-7_000, 0, -6_990, 10)), "belongs to SU0040, which is not"),
    ],
)
def test_suspicious_changes(before: Observation, after: Observation, reason: str) -> None:
    (found,) = review([before], [after])[0].changed
    assert reason in " ".join(found.evidence)


def only(found: Review) -> Finding:
    (finding,) = found.findings
    return finding


def test_gone() -> None:
    found, after = review([HOUSE], [observed(9, box(500, 0, 510, 10))])
    assert only(found).proposal == "gone"
    assert after.redirects("present") == {feature(1): {"fate": "gone", "into": []}}
    assert after.redirects("past") == {}


def test_renumbered() -> None:
    found, after = review([HOUSE], [observed(9, box(1, 0, 11, 10))])
    assert "keeps its ID" in only(found).proposal
    assert after.resolve("osm:way/9#building") == feature(1)
    assert after.redirects("present") == {}


def test_split_where_the_identifier_stays_with_one_part() -> None:
    parts = [observed(1, line((0, 0), (50, 0))), observed(9, line((50, 0), (100, 0)))]
    _, after = review([ROAD], parts)
    first, second = (after.resolve(each.founding) for each in parts)
    assert (first, second) == (mint("osm:way/1#way#2"), feature(9, "way"))
    assert after.redirects("present") == {
        feature(1, "way"): {"fate": "split", "into": [first, second]}
    }
    # Once that is decided, there is nothing left to say of it.
    assert review([ROAD], parts, after)[0].findings == []


def test_split_where_the_identifier_goes() -> None:
    parts = [observed(8, line((0, 0), (50, 0))), observed(9, line((50, 0), (100, 0)))]
    _, after = review([ROAD], parts)
    assert after.redirects("present") == {
        feature(1, "way"): {"fate": "split", "into": [feature(8, "way"), feature(9, "way")]}
    }


def test_merged_into_one_that_grew() -> None:
    other = observed(2, line((100, 0), (200, 0)))
    found, after = review([ROAD, other], [observed(2, line((0, 0), (200, 0)))])
    assert [len(found.gone), len(found.changed)] == [1, 1]
    assert after.redirects("present") == {
        feature(1, "way"): {"fate": "merged", "into": [feature(2, "way")]}
    }
    # The one that grew keeps its ID, and its entry says what it is like now.
    assert after.entries[feature(2, "way")].size == 200


def test_merged_into_a_new_one() -> None:
    halves = [HOUSE, observed(2, box(10, 0, 20, 10))]
    _, after = review(halves, [observed(9, box(0, 0, 20, 10))])
    merged = {"fate": "merged", "into": [feature(9)]}
    assert after.redirects("present") == {feature(1): merged, feature(2): merged}


def test_replaced_under_the_same_identifier() -> None:
    hall = observed(1, box(8, 8, 40, 40))
    found, after = review([HOUSE], [hall])
    assert "now stands for a new feature" in only(found).proposal
    assert after.resolve(hall.founding) == mint("osm:way/1#building#2")
    assert after.redirects("present") == {feature(1): {"fate": "gone", "into": []}}


def test_only_published_features_need_a_decision() -> None:
    found, after = review([HOUSE], [], Ledger())
    assert (found.compared, found.unrecorded, found.findings) == (0, 1, [])
    assert after.entries == {}


def test_roles_without_identity_are_passed_over() -> None:
    field = replace(HOUSE, role="landuse", class_="landuse")
    assert review([HOUSE, field], [HOUSE])[0].findings == []


def test_what_only_touches_the_margin_is_neither_gone_nor_new() -> None:
    ledger, _ = identity.append(Ledger(), {feature(1): Known("building", HOUSE.founding, SHAPE)})
    for new in ([], [HOUSE]):
        found = compare([HOUSE], set(), new, ledger, [], {}, set())
        assert (found.compared, found.findings, found.elsewhere) == (0, [], [])


def test_a_feature_goes_on_while_another_source_still_has_it() -> None:
    """Such as a barrow that is deleted from the map, and is still a scheduled monument."""
    _, ledger = review([HOUSE], [HOUSE])
    known = {feature(1): Known("building", HOUSE.founding, SHAPE)}
    ledger, _ = identity.append(ledger, known)
    (entry,) = ledger.entries.values()
    both = (HOUSE.founding, "other:1#building")
    _, after = review([HOUSE], [], ledger.with_rows([replace(entry, observations=both)]))
    assert after.entries[feature(1)].active
    assert after.entries[feature(1)].observations == ("other:1#building",)
