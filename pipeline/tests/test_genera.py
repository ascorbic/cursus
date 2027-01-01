"""What kind of tree each one is: the rule, its evidence and the codes that are published."""

from pathlib import Path
from typing import Any

import numpy as np
import pytest
import shapely
import spot_checks
from fake_sources import FakeSources, beeches
from test_derived import observation

from cursus_pipeline import cli, genera, greenness, species_map, tables
from cursus_pipeline.errors import IngestError, TaskError
from cursus_pipeline.genera import INVENTORY, NAMES, RULE, Evidence, decide, genus_of
from cursus_pipeline.osgb import to_utm30
from cursus_pipeline.pixels import Floats, Pixels
from cursus_pipeline.species_map import NO_SPECIES, SPECIES
from cursus_pipeline.store import LocalStore
from cursus_pipeline.tables import TREE_KINDS, TreeKind
from cursus_pipeline.tiles import area_tiles, parse_tile

GREEN, BETWEEN, BARE, UNSEEN = 0.02, 0.09, 0.2, float("nan")
type Row = tuple[str | None, float, str]


def kinds(
    rows: list[Row],
    *,
    confidence: int = 90,
    wood: int = 0,
    tagged: str | None = None,
    company: Row | None = None,
) -> list[tuple[TreeKind | None, str, set[str]]]:
    """Apply the rule to trees of one wood: what the map says, the drop in winter and what the
    inventory says. `company` is another 20 trees of the wood, whose kinds are not given back."""
    everything = rows + [company] * 20 if company else rows
    count = len(everything)
    found = decide(
        Evidence(
            species=np.array(
                [SPECIES.index(name) if name else NO_SPECIES for name, _, _ in everything], "u1"
            ),
            confidence=np.full(count, confidence, dtype=np.uint8),
            drop=np.array([drop for _, drop, _ in everything]),
            inventory=np.array([INVENTORY.index(each) for _, _, each in everything], "u1"),
            wood=np.full(count, wood),
            tagged=np.full(count, NAMES.index(tagged) if tagged else -1),
        ),
        RULE,
    )
    return [
        (
            TREE_KINDS[found.kind[k]],
            genera.DECIDED[found.decided[k]],
            {name for name, bit in genera.OVERRULED.items() if found.overruled[k] & bit},
        )
        for k in range(len(rows))
    ]


def conjectural(habit: str, genus: str | None, leaf: str = "inferred") -> TreeKind:
    return TreeKind(habit, leaf, genus, "conjectural" if genus else None)


LARCHES = ("european larch", "hybrid larch", "japanese larch")


@pytest.mark.parametrize("name", LARCHES)
def test_larch_on_the_map_says_nothing(name: str) -> None:
    """Neither of its genus nor of its leaves, whether or not the wood stays green."""
    for drop, inventory, habit, leaf in (
        (GREEN, "Conifer", "evergreen", "inferred"),
        (BARE, "Conifer", "deciduous", "inferred"),
        (BARE, "Broadleaved", "deciduous", "inferred"),
        (UNSEEN, "Conifer", "evergreen", "conjectural"),
        (BETWEEN, "Broadleaved", "deciduous", "conjectural"),
    ):
        ((kind, _, overruled),) = kinds([(name, drop, inventory)])
        assert kind == conjectural(habit, "pine" if habit == "evergreen" else None, leaf)
        # What was set aside is recorded, so that it can be looked at again.
        assert "larch" in overruled and "species map" not in overruled
    # It takes the genus of the rest of its wood, and lends it none.
    ((kind, _, _),) = kinds([(name, BARE, "Broadleaved")], company=("oak", BARE, "Broadleaved"))
    assert kind == conjectural("deciduous", "oak")
    ((kind, _, _),) = kinds(
        [("sitka spruce", BARE, "Broadleaved")],
        company=(name, BARE, "Broadleaved"),
    )
    assert kind == conjectural("deciduous", None)
    assert not any(
        kind and kind.genus == "larch" for kind, _, _ in kinds([(name, BARE, "Broadleaved")])
    )


def test_greenness_overrules_the_inventory_and_the_map() -> None:
    ((kind, step, overruled),) = kinds([("ash", BARE, "Conifer")])
    assert (kind, step) == (conjectural("deciduous", None), "loses leaves")
    assert overruled == {"inventory"}
    # What the map calls spruce cannot be, so it takes the commonest genus there.
    ((kind, _, overruled),) = kinds(
        [("sitka spruce", BARE, "Broadleaved")], company=("birch", BARE, "Broadleaved")
    )
    assert kind == conjectural("deciduous", "birch")
    assert overruled == {"species map"}
    # And has no genus if there is none.
    ((kind, _, _),) = kinds([("sitka spruce", BARE, "Broadleaved")])
    assert kind == conjectural("deciduous", None)


def test_only_beech_is_more_than_a_guess_and_only_where_all_agree() -> None:
    beech, sure = (
        ("beech", BARE, "Broadleaved"),
        TreeKind("deciduous", "inferred", "beech", "inferred"),
    )
    guess = conjectural("deciduous", "beech")
    assert kinds([beech], company=beech) == [(sure, "beech", set())]
    assert kinds([beech], company=beech, confidence=RULE.sure)[0][0] == sure
    assert kinds([beech], company=beech, confidence=RULE.sure - 1)[0][0] == guess
    assert kinds([beech], company=("oak", BARE, "Broadleaved"))[0][0] == guess
    assert kinds([beech])[0][0] == guess, "too few trees to lead a wood"
    for drop in (BETWEEN, UNSEEN):
        between = kinds([("beech", drop, "Broadleaved")], company=beech)
        assert between[0][:2] == (
            conjectural("deciduous", "beech", "conjectural"),
            "map and inventory",
        )
    oak = ("oak", BARE, "Broadleaved")
    assert kinds([oak], company=oak)[0][0] == conjectural("deciduous", "oak")


def test_evergreens_take_the_best_guess_there_is() -> None:
    own, other, larch = (
        kind
        for kind, _, _ in kinds(
            [(name, GREEN, "Conifer") for name in ("douglas fir", "ash", "hybrid larch")],
            company=("norway spruce", GREEN, "Conifer"),
        )
    )
    assert own == conjectural("evergreen", "douglas_fir")
    assert other == larch == conjectural("evergreen", "spruce")


@pytest.mark.parametrize("name", ["oak", "norway spruce", "japanese larch"])
def test_a_broadleaved_wood_that_stays_green_could_be_either(name: str) -> None:
    """With ivy on bare trees, or with evergreens that the inventory missed: both have been seen."""
    for inventory in ("Broadleaved", "Mixed mainly broadleaved"):
        ((kind, step, overruled),) = kinds([(name, GREEN, inventory)])
        assert (kind, step) == (TreeKind("mixed", "conjectural"), "broadleaved but green")
        assert overruled <= {"larch"}
    ((kind, _, _),) = kinds([(name, GREEN, "Mixed mainly conifer")])
    assert kind and kind.habit == "evergreen"


@pytest.mark.parametrize("inventory", ["Conifer", "Mixed mainly conifer"])
def test_the_genus_is_open_where_conifers_lose_their_leaves(inventory: str) -> None:
    """They could be larch, or broadleaves that the inventory has wrong: both have been seen."""
    beech = ("beech", BARE, inventory)
    ((kind, step, _),) = kinds([beech], company=beech)
    assert (kind, step) == (conjectural("deciduous", None), "loses leaves")
    ((kind, _, _),) = kinds([("beech", UNSEEN, inventory)], company=beech)
    assert kind == conjectural("deciduous", None, "conjectural")


def test_the_inventory_and_the_map_without_greenness() -> None:
    def one(name: str, inventory: str) -> TreeKind | None:
        return kinds([(name, UNSEEN, inventory)])[0][0]

    assert one("oak", "Conifer") == conjectural("deciduous", None, "conjectural")
    assert one("oak", "Broadleaved") == conjectural("deciduous", "oak", "conjectural")
    assert one("scots pine", "Mixed mainly conifer") == conjectural(
        "evergreen", "pine", "conjectural"
    )
    assert one("scots pine", "Broadleaved") == conjectural("deciduous", None, "conjectural")
    assert one("european larch", "unknown") is None


def test_what_openstreetmap_names_comes_first() -> None:
    ((kind, step, overruled),) = kinds([("beech", BARE, "Broadleaved")], tagged="yew")
    assert kind == TreeKind("evergreen", "mapped", "yew", "mapped")
    assert (step, overruled) == ("map tag", {"inventory", "species map"})
    assert genus_of({"genus": "Fagus"}) == "beech"
    assert genus_of({"species": "Pinus sylvestris", "genus": "Fagus"}) == "pine"
    assert genus_of({"species": "Prunus spinosa"}) == "blackthorn"
    for tags in ({}, {"genus": "Prunus"}, {"genus": "Fagus;Quercus"}, {"leaf_type": "mixed"}):
        assert genus_of(tags) is None


def test_a_mixed_wood_comes_out_mixed() -> None:
    """Each tree goes by the pixels that it stands in, and not by most of its wood."""
    found = kinds([("scots pine", GREEN, "Conifer")], company=("oak", BARE, "Conifer"))
    found += kinds([("oak", BARE, "Conifer")], company=("scots pine", GREEN, "Conifer"))
    assert [kind.habit for kind, _, _ in found if kind] == ["evergreen", "deciduous"]


CHECKS = spot_checks.read()
CHOSEN = [check for check in CHECKS if "sampled" not in check]
SAMPLED = [check for check in CHECKS if "sampled" in check]


@pytest.mark.parametrize("check", CHOSEN, ids=lambda check: str(check["check"]))
def test_trees_that_someone_has_looked_at(check: dict[str, Any]) -> None:
    evidence = spot_checks.evidence_of(check)
    found = [TREE_KINDS[code] for code in decide(evidence, RULE).kind]
    habits = [kind.habit for kind in found if kind]
    genera_ = {kind.genus for kind in found if kind and kind.genus}
    if "genus" in check:
        assert genera_ <= {check["genus"]}, "a genus is named that is not the one seen"
    if (evidence.wood < 0).all():
        assert not habits, "nothing is said of trees outside woods"
    elif check["seen"] == "mixed":
        assert "mixed" in habits or {"evergreen", "deciduous"} <= set(habits)
    else:
        other = {"evergreen": "deciduous", "deciduous": "evergreen"}[check["seen"]]
        assert habits and habits.count(other) < 0.2 * len(habits)


# The least share of the sampled places of each habit that the rule has to get right, a little under
# what it does now: 10 of 13, 87 of 90 and 3 of 20. Raise these when it does better.
LEAST = {"evergreen": 0.7, "deciduous": 0.94, "mixed": 0.1}
# The sampled places that it is known to get wrong, by why.
WRONG = {
    "pines among bare broadleaves, which lose enough greenness together to count as bare": {
        *(101, 115, 128, 151, 166, 169, 173, 189, 191, 192, 194, 198, 199, 202, 207, 220),
    },
    "pines at the edge of a wood that is otherwise bare": {114, 136},
    "pines with a few broadleaves, too few to see or to count": {155, 204},
    "bare broadleaves with ivy, or with a few evergreens beyond": {141, 170, 174},
}


def test_the_rule_agrees_with_most_of_a_sample() -> None:
    """What is wrong can stay so, but a change that gets another place wrong has to say so above,
    and cannot get many wrong."""
    places: dict[str, int] = {}
    wrong: dict[str, dict[int, str]] = {habit: {} for habit in LEAST}
    for check in SAMPLED:
        found = [TREE_KINDS[code] for code in decide(spot_checks.evidence_of(check), RULE).kind]
        says = spot_checks.verdict([kind.habit for kind in found if kind])
        places[check["seen"]] = places.get(check["seen"], 0) + 1
        if says != check["seen"]:
            wrong[check["seen"]][check["check"]] = says
    shares = {habit: 1 - len(wrong[habit]) / count for habit, count in places.items()}
    assert all(shares[habit] >= least for habit, least in LEAST.items()), (shares, wrong)
    known = set().union(*WRONG.values())
    new = {check: says for each in wrong.values() for check, says in each.items()}
    assert set(new) <= known, {check: says for check, says in new.items() if check not in known}


def test_trees_outside_woods_get_nothing() -> None:
    """Neither a tree that a pixel of the map spills over, nor one in a wood that the map lacks."""
    assert kinds([("beech", BARE, "unknown")], wood=-1) == [(None, "nothing", set())]
    assert kinds([(None, BARE, "Broadleaved")]) == [(None, "nothing", set())]


def test_greenness_is_only_for_blocks_of_woodland() -> None:
    woods = [
        observation("cover.wood.conifer", shapely.box(0, 0, 100, 20)),
        # Two halves of one block, of which neither is wide enough alone.
        observation("cover.wood.conifer", shapely.box(0, 100, 100, 120)),
        observation("cover.wood.broadleaved", shapely.box(0, 120, 100, 140)),
        # A wood that has gone.
        observation("cover.wood.felled", shapely.box(200, 0, 300, 100)),
        observation("cover.scrub", shapely.box(400, 0, 500, 100)),
    ]
    x, y = np.array([50.0, 50, 50, 250, 450, 600]), np.array([10.0, 110, 139, 50, 50, 50])
    assert genera.in_block(x, y, woods, 30).tolist()[:3] == [False, True, True]
    assert genera.wood_at(x, y, woods).tolist() == [0, 1, 2, -1, -1, -1]
    assert not genera.in_block(x, y, [], 30).any()


def test_codes_only_grow() -> None:
    """Worlds have been published with these. Add what is new at the end, and never change this
    list otherwise."""
    published = (
        *("alder", "ash", "beech", "birch", "blackthorn", "chestnut", "cypress", "douglas_fir"),
        *("fir", "hawthorn", "hazel", "hemlock", "holly", "hornbeam", "larch", "maple", "oak"),
        *("pine", "poplar", "red_cedar", "redwood", "spruce", "yew"),
    )
    evergreen = {
        *("cypress", "douglas_fir", "fir", "hemlock", "holly", "pine"),
        *("red_cedar", "redwood", "spruce", "yew"),
    }
    expected: list[TreeKind | None] = [
        None,
        TreeKind("evergreen", "conjectural"),
        TreeKind("evergreen", "inferred"),
        TreeKind("deciduous", "conjectural"),
        TreeKind("deciduous", "inferred"),
    ]
    for genus in published:
        habit = "evergreen" if genus in evergreen else "deciduous"
        expected += [
            TreeKind(habit, "conjectural", genus, "conjectural"),
            TreeKind(habit, "inferred", genus, "conjectural"),
            TreeKind(habit, "inferred", genus, "inferred"),
            TreeKind(habit, "mapped", genus, "mapped"),
        ]
    expected.append(TreeKind("mixed", "conjectural"))
    assert list(TREE_KINDS[: len(expected)]) == expected
    assert len(set(TREE_KINDS)) == len(TREE_KINDS) <= 256
    assert set(genera.GENUS_OF) == set(SPECIES)
    assert set(genera.SCIENTIFIC.values()) <= set(tables.GENERA)


# The observations.


def test_greenness_is_the_middle_of_three_years() -> None:
    def years(*values: float) -> list[Floats]:
        return [np.array([[each]]) for each in values]

    nan = float("nan")
    assert greenness.drop(years(0.5, 0.9, 0.6), years(0.8, 0.1, 0.9))[0, 0] == pytest.approx(0.2)
    assert greenness.typical(years(0.5, nan, 0.7))[0, 0] == pytest.approx(0.6)
    assert greenness.typical(years(0.5, 0.7))[0, 0] == pytest.approx(0.6)
    assert np.isnan(greenness.typical(years(0.5, nan, nan))[0, 0])


def test_pixels_are_looked_up_where_they_are(tmp_path: Path) -> None:
    """The grid of the images is at an angle to the British one, so a pixel that is taken for
    square to it would be metres out."""
    tile = parse_tile("SU14SW")
    window = species_map.window_of(tile)
    west = species_map.WEST + window.col_off * 10
    north = species_map.NORTH - window.row_off * 10
    x = west + 5 + 10 * np.arange(window.width)
    y = north - 5 - 10 * np.arange(window.height)
    bands = (np.add.outer(y - north, x - west)[None]).astype(np.float64)
    path = tmp_path / "pixels.tif"
    Pixels(bands, west, north).write(path, np.nan)
    pixels = Pixels.read(path)
    eastings = np.array([410_000.5, 412_345.0, 414_999.5])
    northings = np.array([140_000.5, 144_999.5, 141_234.0])
    at = to_utm30(eastings=eastings.tolist(), northings=northings.tolist())
    exact = np.array(at[0]) - west + np.array(at[1]) - north
    assert pixels.between(eastings, northings) == pytest.approx(exact, abs=1e-6)
    assert pixels.at(eastings, northings)[0] == pytest.approx(exact, abs=10)
    with pytest.raises(TaskError, match="outside the pixels"):
        pixels.at(np.array([tile.easting - 500.0]), np.array([140_000.0]))


def test_ingest_of_the_species_map(sources: FakeSources, local: LocalStore) -> None:
    """Two requests do for the whole area, and nothing of a signed address is kept."""
    command = ["ingest", "tree-species", "--tile", *(tile.os_name for tile in area_tiles())]
    assert cli.main(command) == 0
    start, area = (
        local.path(species_map.key(species_map.EDITION, part)) for part in ("start.bin", "area.bin")
    )
    assert start.read_bytes() + area.read_bytes() == sources.species
    asked = len(sources.requests)
    assert asked == 4, "each of them is redirected"
    assert {request.headers["user-agent"] for request in sources.requests} == {
        "geo-data-client/1.0"
    }
    assert cli.main(command) == 0
    assert len(sources.requests) == asked
    for path in local.root.glob("source/_records/*/*"):
        assert "secret" not in path.read_text()
    window = species_map.window_of(parse_tile("SU14SW"))
    species, confidence = species_map.read(start, area, window)
    assert (species != NO_SPECIES).sum() == 400
    assert species[260, 260] == 2 and confidence[260, 260] == 70


def test_a_species_map_that_has_changed_is_refused(
    sources: FakeSources,
    local: LocalStore,
    capsys: pytest.CaptureFixture[str],
) -> None:
    sources.species = beeches(len(SPECIES))
    assert cli.main(["ingest", "tree-species"]) == 1
    assert "values that mean nothing" in capsys.readouterr().err
    assert not local.path(species_map.key(species_map.EDITION, "area.bin")).exists()
    sources.species = bytes(len(sources.species))
    with pytest.raises(IngestError, match="not the start of a GeoTIFF"):
        path = local.root / "start"
        path.write_bytes(sources.species[: species_map.START_BYTES])
        with species_map._opened_start(path):
            pass
