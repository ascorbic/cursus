"""Feature IDs, and what the ledger lets through."""

from dataclasses import replace
from pathlib import Path

import pytest
import shapely

from cursus_pipeline import identity
from cursus_pipeline.authored import AuthoredError
from cursus_pipeline.identity import (
    Known,
    Ledger,
    append,
    fits,
    mint,
    misplaced,
    read_ledger,
    retire,
)

ONE, TWO = "osm:way/1#building", "osm:way/2#building"
SQUARE = shapely.box(410_000, 140_000, 410_010, 140_010)
TILE = {"SU1040"}


def known(*foundings: str) -> dict[str, Known]:
    return {mint(each): Known("building", each, SQUARE) for each in foundings}


def problems(ledger: Ledger, known: dict[str, Known], tiles: set[str]) -> list[str]:
    return identity.problems(ledger, known, tiles, {"present"})


def test_ids_do_not_change() -> None:
    """Saved games have them, so this must never be changed to make the test pass."""
    assert mint(ONE) == "f_f5ae03547efddd06"


def test_append_only_adds(tmp_path: Path) -> None:
    ledger, added = append(Ledger(), known(ONE))
    assert added == [mint(ONE)]
    assert ledger.entries[mint(ONE)].tile == "SU1040"
    longer, more = append(ledger, known(ONE, TWO))
    assert more == [mint(TWO)]
    assert longer.entries[mint(ONE)] is ledger.entries[mint(ONE)]
    path = tmp_path / "ledger.jsonl"
    path.write_text(longer.text())
    assert read_ledger(path).entries == longer.entries


def test_what_blocks_publishing() -> None:
    ledger, _ = append(Ledger(), known(ONE, TWO))
    assert problems(ledger, known(ONE, TWO), TILE) == []
    (gone,) = problems(ledger, known(TWO), TILE)
    assert mint(ONE) in gone and "no longer there" in gone
    # Nothing can be said about a tile that is not mirrored.
    assert problems(ledger, known(TWO), set()) == []
    (new,) = problems(Ledger(), known(ONE), TILE)
    assert "identity append" in new

    decided = retire(ledger, mint(ONE), "merged", [mint(TWO)])
    assert problems(decided, known(TWO), TILE) == []
    assert decided.redirects("present") == {mint(ONE): {"fate": "merged", "into": [mint(TWO)]}}
    # A reconstruction that never had it says nothing of it.
    assert decided.redirects("past") == {}
    (back,) = problems(decided, known(ONE, TWO), TILE)
    assert "is there again" in back


def test_a_feature_can_carry_on_under_another_observation(tmp_path: Path) -> None:
    """The source gave the same building another number, so its entry names the new one."""
    ledger, _ = append(Ledger(), known(ONE))
    path = tmp_path / "ledger.jsonl"
    path.write_text(ledger.text().replace(f'["{ONE}"]', f'["{TWO}"]'))
    assert read_ledger(path).resolve(TWO) == mint(ONE)


def test_an_observation_that_only_the_authored_files_make_up_for() -> None:
    """A demolished house that the past still has is not retired, but its going is explained."""
    ledger, _ = append(Ledger(), known(ONE))
    past = {mint(ONE): Known("building", None, SQUARE)}
    (lost,) = problems(ledger, past, TILE)
    assert "only in the authored files now" in lost and ONE in lost
    (entry,) = ledger.entries.values()
    bare = ledger.with_rows([replace(entry, observations=())])
    (unsaid,) = problems(bare, past, TILE)
    assert "has no fate" in unsaid
    left = replace(entry, observations=(), fate="gone", reconstructions=("present",))
    decided = ledger.with_rows([left])
    assert problems(decided, past, TILE) == []
    assert decided.redirects("present") == {mint(ONE): {"fate": "gone", "into": []}}
    # It may not be somewhere that it has left.
    assert misplaced(decided, "past", past, []) == []
    (still,) = misplaced(decided, "present", past, [])
    assert "says that it has left it (gone)" in still


def test_replaced_under_the_same_identifier(tmp_path: Path) -> None:
    ledger, _ = append(Ledger(), known(ONE))
    (old,) = ledger.entries.values()
    assert ledger.unused(ONE) == f"{ONE}#2" and ledger.unused(TWO) == TWO
    new = replace(old, feature=mint(f"{ONE}#2"), founding=f"{ONE}#2")
    decided = retire(ledger, old.feature, "gone").with_rows([new])
    path = tmp_path / "ledger.jsonl"
    path.write_text(decided.text())
    assert read_ledger(path).entries == decided.entries
    assert read_ledger(path).resolve(ONE) == new.feature
    assert decided.unused(ONE) == f"{ONE}#3"


def test_a_shape_that_no_longer_fits_its_entry_has_to_be_looked_at() -> None:
    ledger, _ = append(Ledger(), known(ONE))
    (entry,) = ledger.entries.values()
    for shape, good in (
        (shapely.box(410_003, 140_003, 410_013, 140_013), True),
        (shapely.box(410_020, 140_000, 410_030, 140_010), False),
        (shapely.box(410_000, 140_000, 410_030, 140_010), False),
    ):
        assert fits(entry, shape) == good
        found = problems(ledger, {mint(ONE): Known("building", ONE, shape)}, TILE)
        assert bool(found) != good
    assert "no longer like its entry" in found[0]


def test_reconstructions_and_redirects_have_to_exist() -> None:
    ledger, _ = append(Ledger(), known(ONE, TWO))
    (wrong,) = problems(retire(ledger, mint(ONE), "gone", [], ["presnt"]), known(TWO), TILE)
    assert "has left presnt, which is no reconstruction" in wrong
    round_trip = retire(ledger, mint(ONE), "merged", [mint(TWO)])
    round_trip = retire(round_trip, mint(TWO), "merged", [mint(ONE)])
    with pytest.raises(AuthoredError, match="goes into itself"):
        identity.check_ledger(round_trip, "ledger.jsonl")


def test_a_removal_needs_a_fate() -> None:
    ledger, _ = append(Ledger(), known(ONE))
    (found,) = misplaced(ledger, "present", [], [mint(ONE)])
    assert "needs a fate for present" in found
    assert misplaced(retire(ledger, mint(ONE), "gone"), "present", [], [mint(ONE)]) == []


def test_authored_version_of_an_unknown_feature_is_not_recorded() -> None:
    mistyped = {"f_0000000000000000": Known("building", None, SQUARE)}
    ledger, added = append(Ledger(), mistyped)
    assert not added
    assert "never recorded" in problems(ledger, mistyped, TILE)[0]


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (("building", "barn", 1), "must be one of"),
        ((mint(ONE), mint("else")), "is not the ID of"),
        (
            ('"active"', '"retired", "fate": "split", "into": [], "reconstructions": []'),
            "split cannot be into 0",
        ),
        (('"active"', '"retired"'), "has no 'fate'"),
        (('"active"', '"active", "fate": "gone", "into": []'), "has no 'reconstructions'"),
        (
            ('"active"', '"retired", "fate": "merged", "into": ["a_x"], "reconstructions": []'),
            "cannot go into a_x",
        ),
    ],
)
def test_bad_ledgers_are_refused(tmp_path: Path, change: tuple[str, ...], message: str) -> None:
    ledger, _ = append(Ledger(), known(ONE))
    path = tmp_path / "ledger.jsonl"
    path.write_text(ledger.text().replace(change[0], change[1]))
    with pytest.raises(AuthoredError, match=message):
        read_ledger(path)
