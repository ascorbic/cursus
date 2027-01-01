"""A rebuild from the synthetic world's second snapshot, and what a saved game makes of it."""

import json
import shutil
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import brotli
import pytest
import synthetic
from synthetic import EAST, SECOND, SNAPSHOT, WEST
from test_world import (
    AUTHORED,
    BARROW,
    BYPASS,
    COTTAGE,
    ENCLOSURE,
    FOOTPATH,
    LANE,
    LINTEL,
    ROAD,
    STONE,
    STUMP,
    TRACK,
    UPRIGHTS,
    WOOD,
    Log,
    Reader,
    publish,
)

from cursus_pipeline import identity, tables
from cursus_pipeline.authored import Authored
from cursus_pipeline.cli import main
from cursus_pipeline.identity import IdentityError, mint
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tables import Version
from cursus_pipeline.versions import feature_key
from cursus_pipeline.world import World

BARN, BARN_SINCE = "a_barn", mint("osm:way/9140#building")
HALL = mint("osm:way/9010#building#2")
SOUTH, NORTH = mint("osm:way/9003#way#2"), mint("osm:way/9103#way")
BRIDLEWAY = mint("osm:way/9105#way")


@dataclass
class Rebuilt:
    """The first snapshot published, and then the second in the same place."""

    store: LayeredStore
    files: Authored
    before: dict[str, Reader]
    after: dict[str, Reader]
    told: list[str]


@pytest.fixture(scope="module")
def rebuilt(tmp_path_factory: pytest.TempPathFactory) -> Rebuilt:
    store = LayeredStore(LocalStore(tmp_path_factory.mktemp("rebuilt") / "data"))
    synthetic.mirror(store.local)
    files = synthetic.authored(tmp_path_factory.mktemp("second") / "authored", SECOND)
    readers, names = [], ("present", "past")
    for each in (AUTHORED, files):
        for name in names:
            publish(store, name, each)
        readers.append({name: Reader(store, name) for name in names})
    told: list[str] = []
    World(store, files, "present", Log(), tell=told.append).features()
    return Rebuilt(store, files, readers[0], readers[1], told)


def features(world: Reader) -> set[str]:
    kinds = ("buildings", "ways", "sites", "blocks")
    return {feature for kind in kinds for feature, _ in world.records(kind)}


def redirects(world: Reader) -> dict[str, Any]:
    found: dict[str, Any] = json.loads(
        brotli.decompress(world.blob("redirects", world.manifest["redirects"]["hash"]))
    )
    return found


def load(saved: Iterable[str], world: Reader) -> tuple[set[str], dict[str, tuple[str, set[str]]]]:
    """What a game does with the features that a save has marks on. Gives those that are still
    there, and for the others what became of them."""
    marks, table = set(saved), redirects(world)
    here = marks & features(world)
    lost = {each: (table[each]["fate"], set(table[each]["into"])) for each in marks - here}
    # An ID never means two things at once.
    assert not table.keys() & features(world)
    return here, lost


def test_a_save_still_points_at_the_right_features(rebuilt: Rebuilt) -> None:
    """Every feature of the first world has a mark on it."""
    before, after = rebuilt.before["present"], rebuilt.after["present"]
    # Woods are not in the vector files, but a game could still have one's ID.
    saved = features(before) | {WOOD}
    authored = {*UPRIGHTS, LINTEL, STUMP}
    assert saved == {
        *(COTTAGE, BARROW, STONE, ENCLOSURE, TRACK, FOOTPATH, ROAD, BYPASS, LANE, WOOD),
        *authored,
    }
    here, lost = load(saved, after)
    assert here == {TRACK, FOOTPATH, BYPASS, LANE, BARROW, ENCLOSURE, *authored}
    assert lost == {
        WOOD: ("gone", set()),
        # Not silently the hall, although that has the cottage's identifier in the source.
        COTTAGE: ("gone", set()),
        ROAD: ("split", {SOUTH, NORTH}),
        STONE: ("merged", {BARROW}),
    }
    # What is still there is the same thing as before.
    for feature in (TRACK, BARROW):
        kind = "ways" if feature == TRACK else "sites"
        names = [world.records(kind)[feature, 0]["name"] for world in (before, after)]
        assert names[0] == names[1] is not None
    buildings = after.records("buildings")
    assert {each: buildings[each, 0]["name"] for each, _ in buildings} == {
        HALL: "Pretend Hall",
        BARN_SINCE: "Pretend Barn",
    }
    assert {SOUTH, NORTH} <= features(after)


def test_a_save_of_the_past(rebuilt: Rebuilt) -> None:
    """Of everything that became of modern features, only the barn is any of its business."""
    before, after = rebuilt.before["past"], rebuilt.after["past"]
    saved = features(before)
    assert {COTTAGE, STONE, BARN} <= saved
    here, lost = load(saved, after)
    assert here == saved - {BARN}
    assert lost == {BARN: ("continues", {BARN_SINCE})}
    assert redirects(after).keys() == {BARN}
    assert after.records("buildings")[BARN_SINCE, 0]["version"] == "standing"


def test_retiring_modern_features_leaves_the_past_the_same(
    rebuilt: Rebuilt, tmp_path: Path
) -> None:
    """Everything in the second snapshot is decided, except that the barn stays two features."""
    files = synthetic.authored(tmp_path / "authored", SECOND)
    shutil.copy(AUTHORED.root / "features" / "barn.geojson", files.root / "features")
    first = identity.read_ledger(AUTHORED.ledger)
    ledger = identity.read_ledger(files.ledger).with_rows([first.entries[BARN]])
    files.ledger.write_text(ledger.text())
    assert ledger.redirects("present")
    store = LayeredStore(LocalStore(tmp_path / "data"))
    shutil.copytree(rebuilt.store.local.root, store.local.root)
    assert publish(store, "past", files)[0].manifest == rebuilt.before["past"].path


def test_rebuilt_is_the_same_as_clean(rebuilt: Rebuilt, tmp_path: Path) -> None:
    clean = LayeredStore(LocalStore(tmp_path / "clean"))
    synthetic.mirror(clean.local)
    assert publish(clean, "present", rebuilt.files)[0].manifest == rebuilt.after["present"].path


def test_an_override_moves_a_feature_to_another_tile(rebuilt: Rebuilt, tmp_path: Path) -> None:
    """The footpath was the west tile's. It was renumbered too, and the override still finds it."""
    owners = {
        tile: {
            each.feature
            for each in tables.read(
                rebuilt.store.local_path(feature_key("present", "way", tile, "features")), Version
            )
        }
        for tile in (WEST, EAST)
    }
    assert FOOTPATH in owners[EAST] - owners[WEST]
    # No line of it is where it was, in any chunk.
    world = rebuilt.after["present"]
    grid = world.manifest["vectors"]
    eastings = [
        grid["originE"] + int(chunk.split(",")[0]) * grid["chunkSize"] + point[0] / 100
        for chunk, digest in grid["chunks"].items()
        for way in json.loads(brotli.decompress(world.blob("vectors", digest)))["ways"]
        if way["id"] == FOOTPATH
        for point in way["line"]
    ]
    assert eastings and min(eastings) >= 415_000
    # A release of its old owner alone does not have it.
    store = LayeredStore(LocalStore(tmp_path / "data"))
    shutil.copytree(rebuilt.store.local.root, store.local.root)
    publish(store, "present", rebuilt.files, [WEST])
    west = features(Reader(store, "present"))
    assert west == {TRACK, BYPASS, HALL, ENCLOSURE}


def test_a_feature_whose_owner_is_outside_the_patch(rebuilt: Rebuilt) -> None:
    """The bridleway starts here, but belongs to a tile that is not mirrored."""
    assert "left out: 1 observations of SU1545, not mirrored" in rebuilt.told
    assert (
        BRIDLEWAY
        not in features(rebuilt.after["present"]) | redirects(rebuilt.after["present"]).keys()
    )
    assert BRIDLEWAY not in identity.read_ledger(rebuilt.files.ledger).entries


# Deciding.


def test_publishing_refuses_what_is_not_decided(rebuilt: Rebuilt, tmp_path: Path) -> None:
    files = synthetic.authored(tmp_path / "authored", SECOND)
    shutil.copy(AUTHORED.ledger, files.ledger)
    for name in ("present", "past"):
        with pytest.raises(IdentityError) as error:
            World(rebuilt.store, files, name, Log()).release()
        listed = str(error.value)
        for feature in (COTTAGE, ROAD, STONE, WOOD, FOOTPATH, BARN):
            assert f"{feature} (" in listed
        assert "run `cursus identity review`" in listed
        # What changed least is not in question.
        assert TRACK not in listed


def test_from_review_to_ledger(
    rebuilt: Rebuilt, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """The commands, with the one decision that a person has to add, make the fixture's ledger."""
    files = synthetic.authored(tmp_path / "authored")
    proposals = tmp_path / "proposals.jsonl"

    def cursus(*arguments: str) -> tuple[int, str]:
        place = ["--data-dir", str(rebuilt.store.local.root)]
        status = main([*place, "identity", *arguments, "--authored-dir", str(files.root)])
        output = capsys.readouterr()
        return status, output.out + output.err

    status, output = cursus("review", "--to", SECOND, "--proposals", str(proposals))
    assert status == 0
    assert "osm:way/9105#way" in output and "belongs to SU1545" in output
    assert files.ledger.read_text() == AUTHORED.ledger.read_text()

    # The pin moves, and so does the barn in its authored file.
    for name in ("sources.json", "features/barn.geojson"):
        shutil.copy(synthetic.FIXTURE / "authored-second" / name, files.root / name)
    status, output = cursus("append")
    assert status == 1 and "settle these before adding new features" in output

    barn = identity.read_ledger(rebuilt.files.ledger).entries
    with proposals.open("a") as rows:
        rows.writelines(f"{barn[each].line()}\n" for each in (BARN, BARN_SINCE))
    assert cursus("apply", str(proposals))[0] == 0
    assert "added 0 features" in cursus("append")[1]
    assert files.ledger.read_text() == rebuilt.files.ledger.read_text()
    assert "0 problems" in cursus("check")[1]
    # Nothing is left to decide, and a snapshot is the same as itself.
    for before in (SNAPSHOT, SECOND):
        output = cursus("review", "--from", before, "--to", SECOND)[1]
        assert "no longer in the source: 0" in output and "changed suspiciously: 0" in output


def test_a_removal_is_explained_and_only_where_it_applies(rebuilt: Rebuilt, tmp_path: Path) -> None:
    """The track is taken out of the present by hand. The past has its own version of it."""
    store = LayeredStore(LocalStore(tmp_path / "data"))
    shutil.copytree(rebuilt.store.local.root, store.local.root)
    files = synthetic.authored(tmp_path / "authored", SECOND)
    path = store.local.path(feature_key("present", "way", WEST, "features"))
    (track,) = (each for each in tables.read(path, Version) if each.feature == TRACK)
    removal = {"feature": TRACK, "version": "observed", "remove": True, "digest": track.revision}
    (files.root / "overrides" / "removal.json").write_text(json.dumps({"overrides": [removal]}))
    with pytest.raises(IdentityError, match="needs a fate for present"):
        publish(store, "present", files)
    ledger = identity.read_ledger(files.ledger)
    row = json.loads(ledger.entries[TRACK].line())
    row |= {"fate": "gone", "into": [], "reconstructions": ["present"]}
    files.ledger.write_text(files.ledger.read_text().replace(
        ledger.entries[TRACK].line(), json.dumps(row)
    ))  # fmt: skip
    publish(store, "present", files)
    here, lost = load([TRACK, BARROW], Reader(store, "present"))
    assert here == {BARROW} and lost == {TRACK: ("gone", set())}
    assert publish(store, "past", files)[0].manifest == rebuilt.after["past"].path
