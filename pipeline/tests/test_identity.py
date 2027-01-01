"""Feature IDs, and what the ledger lets through."""

from pathlib import Path

import pytest
import shapely

from cursus_pipeline.authored import AuthoredError
from cursus_pipeline.identity import Known, Ledger, append, mint, problems, read_ledger, retire

ONE, TWO = "osm:way/1#building", "osm:way/2#building"
SQUARE = shapely.box(410_000, 140_000, 410_010, 140_010)
TILE = {"SU1040"}


def known(*foundings: str) -> dict[str, Known]:
    return {mint(each): Known("building", each, SQUARE) for each in foundings}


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
    assert decided.redirects() == {mint(ONE): {"fate": "merged", "into": [mint(TWO)]}}
    (back,) = problems(decided, known(ONE, TWO), TILE)
    assert "is there again" in back


def test_a_feature_can_carry_on_under_another_observation(tmp_path: Path) -> None:
    """The source gave the same building another number, so its entry names the new one."""
    ledger, _ = append(Ledger(), known(ONE))
    path = tmp_path / "ledger.jsonl"
    path.write_text(ledger.text().replace(f'["{ONE}"]', f'["{TWO}"]'))
    assert read_ledger(path).resolve(TWO) == mint(ONE)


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
        (('"active"', '"retired", "fate": "split", "into": []'), "split cannot be into 0"),
        (('"active"', '"retired", "fate": "merged", "into": ["a_x"]'), "cannot go into a_x"),
    ],
)
def test_bad_ledgers_are_refused(tmp_path: Path, change: tuple[str, ...], message: str) -> None:
    ledger, _ = append(Ledger(), known(ONE))
    path = tmp_path / "ledger.jsonl"
    path.write_text(ledger.text().replace(change[0], change[1]))
    with pytest.raises(AuthoredError, match=message):
        read_ledger(path)
