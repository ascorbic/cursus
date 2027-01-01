"""Mirroring the extract of OpenStreetMap, and reading them as if from Overpass."""

import json
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

import httpx
import osmium
import pytest
import synthetic
from extracts import (
    AROUND,
    DAY,
    ELEMENTS,
    NORTH,
    PATH,
    SOUTH,
    STONE,
    WOOD,
    area,
    boundary,
    extract,
    line,
    place,
)
from fake_sources import FakeSources
from test_world import AUTHORED, Log

from cursus_pipeline import cli, geofabrik, tables
from cursus_pipeline.observe_osm import mirrored, observe_task, table_key
from cursus_pipeline.osm_elements import (
    ExtractError,
    elements_key,
    elements_task,
    narrow,
    read_elements,
)
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tables import Observation
from cursus_pipeline.tasks import run_task
from cursus_pipeline.tiles import Tile, area_tiles, parse_tile
from cursus_pipeline.world import World, WorldError

PREFIX = "source/osm/geofabrik"
SNAPSHOT = f"geofabrik-england-{DAY}"
EAST, WEST = synthetic.EAST, synthetic.WEST


def ingest(*extra: str) -> int:
    return cli.main(["ingest", "openstreetmap", *extra])


def stored(local: LocalStore) -> list[str]:
    return [info.key.removeprefix(f"{PREFIX}/") for info in local.list(PREFIX)]


def files(*days: str) -> list[str]:
    return [f"{day}/england.{end}" for day in days for end in ("osm.pbf", "poly")]


# Mirroring.


def test_latest_is_stored_under_its_date(sources: FakeSources, local: LocalStore) -> None:
    assert ingest() == 0
    assert stored(local) == files(DAY)
    content = sources.extract.content
    assert local.path(f"{PREFIX}/{DAY}/england.osm.pbf").read_bytes() == content
    records = [
        json.loads(local.path(info.key).read_text())
        for info in local.list("source/_records/openstreetmap")
    ]
    (record,) = (each for each in records if "part" not in each["identity"])
    assert record["identity"] == {
        "source": "osm",
        "service": "geofabrik",
        "extract_date": DAY,
        "region": "england",
    }
    assert record["retrieval"]["url"].endswith("/united-kingdom/england/england-261231.osm.pbf")
    assert record["retrieval"]["published_md5"] == sources.extract.md5
    details = record["details"]
    assert details["data_timestamp"] == "2026-12-31T21:24:20Z"
    assert details["elements"] == {"node": 1, "relation": 1, "way": 1}
    assert details["licence"] == "ODbL-1.0"


def test_everything_for_many_tiles_is_one_download(sources: FakeSources, local: LocalStore) -> None:
    """The command that mirrors every source never goes to Overpass."""
    others = ["ea-lidar", "priority-habitats", "living-england", "crop-map",
              "trees-outside-woodland", "forest-inventory", "historic-england", "os-openmap-local",
              "os-terrain-50", "sentinel-2", "tree-species"]  # fmt: skip
    tiles = [tile.os_name for tile in area_tiles()]
    assert cli.main(["ingest", "all", "--tile", *tiles, "--except", *others]) == 0
    assert {url.host for url in sources.urls} == {"download.geofabrik.de"}
    dated = [url for url in sources.urls if url.path.endswith("-261231.osm.pbf")]
    assert len(dated) == 2, "a look at the name, and a download"
    assert sources.slot_requests == 0
    with pytest.raises(SystemExit):
        cli.main(["ingest", "all", "--tile", *tiles, "--except", "overpass"])


def test_a_snapshot_is_kept_until_another_is_asked_for(
    sources: FakeSources, local: LocalStore
) -> None:
    assert ingest() == 0
    later = extract(moment="2027-01-02T21:20:00Z")
    sources.extract.content, sources.extract.latest = later, "2027-01-02"
    asked = len(sources.requests)
    assert ingest("--tile", "SU14SW") == 0
    assert len(sources.requests) == asked
    assert ingest("--refresh") == 0
    assert stored(local) == files(DAY, "2027-01-02")
    assert ingest("--date", DAY, "--verify") == 0


def test_county_extracts_are_not_mistaken_for_one_of_england(
    sources: FakeSources, local: LocalStore
) -> None:
    """Some stores have a later day of the two counties that came before."""
    for county in ("wiltshire", "hampshire"):
        synthetic.put(local, f"{PREFIX}/2027-01-02/{county}.osm.pbf", b"a county")
        synthetic.put(local, f"{PREFIX}/2027-01-02/{county}.poly", b"its boundary")
    store = LayeredStore(local)
    assert not mirrored(store, "geofabrik-england-2027-01-02", area_tiles())
    assert not geofabrik.is_extract("geofabrik-2027-01-02")
    assert ingest() == 0
    assert set(files(DAY)) < set(stored(local))


def test_a_day_that_is_no_longer_there(
    sources: FakeSources, capsys: pytest.CaptureFixture[str]
) -> None:
    assert ingest("--date", "2026-11-13") == 1
    assert "keeps the files of the last week" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        ingest("--date", "latest")


def test_damaged_download_is_tried_again(
    sources: FakeSources, monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[str] = []
    original = FakeSources.__call__

    def cut_short(self: FakeSources, request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path.endswith("england-261231.osm.pbf"):
            sent.append(request.url.path)
            if len(sent) == 1:
                return httpx.Response(200, content=self.extract.content[:-10])
        return original(self, request)

    monkeypatch.setattr(FakeSources, "__call__", cut_short)
    assert ingest() == 0
    assert len(sent) == 2


REFUSED: dict[str, tuple[Callable[[], bytes], str]] = {
    "not an extract": (lambda: b"<html>sorry</html>", "not readable"),
    "no moment": (lambda: extract(moment=None), "does not say when its data is from"),
    "another day": (lambda: extract(moment="2026-12-25T21:00:00Z"), "named for 2026-12-31"),
    "elsewhere": (lambda: extract(box=(7.0, 50.0, 8.0, 51.0)), "not in the area"),
    "unsorted": (lambda: extract(sorting="none"), "does not say that it is sorted"),
    "no relations": (lambda: extract([STONE, PATH]), "not believable"),
}


@pytest.mark.parametrize("name", list(REFUSED))
def test_unusable_extract_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    make, message = REFUSED[name]
    sources.extract.content = make()
    assert ingest() == 1
    assert message in capsys.readouterr().err
    assert stored(local) == []


@pytest.mark.parametrize("content", [b"", b"none\n1\n  1.0  x\nEND\nEND\n", b"none\n1\n -1.9 51\n"])
def test_unusable_boundary_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str], content: bytes
) -> None:
    sources.extract.boundary = content
    assert ingest() == 1
    assert "not in the expected form" in capsys.readouterr().err
    assert stored(local) == ["2026-12-31/england.osm.pbf"]


# Reading.


def put(local: LocalStore, content: bytes, edge: bytes = boundary()) -> LayeredStore:
    synthetic.put(local, geofabrik.source_key(SNAPSHOT), content)
    synthetic.put(local, geofabrik.boundary_key(SNAPSHOT), edge)
    return LayeredStore(local)


def together(responses: dict[Tile, Any], *others: Any) -> list[Any]:  # noqa: ANN401
    """The elements of several responses, each once."""
    found = [*(each for body in responses.values() for each in body["elements"]), *others]
    return list({(each["type"], each["id"]): each for each in found}.values())


def observe(store: LayeredStore, snapshot: str, tiles: Iterable[Tile]) -> dict[Any, Any]:
    """Every row of both tables, less what names the snapshot."""
    found = {}
    tiles = list(tiles)
    for tile in tiles:
        run_task(observe_task(snapshot, tile, tiles), store)
        for table in ("observations", "touches"):
            path = store.local_path(table_key("osm", snapshot, tile, table))
            for row in tables.read(path, Observation):
                assert (row.source_version, row.retrieved) == (
                    snapshot,
                    snapshot.removeprefix("geofabrik-england-"),
                )
                shape = (row.class_, row.attrs, row.tags, row.nodes, row.geometry.wkb)
                found[tile, table, row.founding] = (*shape, row.owner_tile)
    return found


def test_the_same_observations_as_from_overpass(local: LocalStore) -> None:
    """The synthetic world and a wood."""
    responses = synthetic.responses()
    for tile, body in responses.items():
        if tile == WEST:
            body["elements"] += [STONE, PATH, WOOD]
        synthetic.put(local, synthetic.osm_key(tile), json.dumps(body).encode())
    store = put(local, extract(together(responses, SOUTH, NORTH)))
    result = run_task(elements_task(SNAPSHOT), store)
    assert not result.record["details"]["incomplete_relations"]
    assert result.record["details"]["elements"]["relation"] == 1
    expected = observe(store, synthetic.SNAPSHOT, [WEST, EAST])
    assert (WEST, "observations", "osm:relation/700#wood") in expected
    assert (WEST, "observations", "osm:node/7100#site") in expected
    assert observe(store, SNAPSHOT, [WEST, EAST]) == expected


def test_elements_go_to_the_tiles_that_they_reach(local: LocalStore) -> None:
    store = put(local, extract())
    run_task(elements_task(SNAPSHOT), store)
    names = {
        tile.os_name: [f"{each['type']}/{each['id']}" for each in read_elements(path)]
        for tile in area_tiles()
        for path in [store.local_path(elements_key(SNAPSHOT, tile))]
    }
    everything = ["node/7100", "way/703", "relation/700"]
    assert {name: found for name, found in names.items() if found} == {"SU14SW": everything}
    first = {info.key: local.sha256(info.key) for info in local.list("work/observe")}
    run_task(elements_task(SNAPSHOT), store, force=True)
    assert {info.key: local.sha256(info.key) for info in local.list("work/observe")} == first


def test_an_area_around_a_whole_tile_is_found(local: LocalStore) -> None:
    """Overpass only gives what has an edge in the box it is asked for."""
    west, south, east, north = -2.0, 51.1, -1.7, 51.3
    corners = {1: (west, south), 2: (east, south), 3: (east, north), 4: (west, north)}
    ring = line(900, corners, landuse="military")
    ring["nodes"].append(1)
    ring["geometry"].append(ring["geometry"][0])
    store = put(local, extract([*ELEMENTS, ring]))
    run_task(elements_task(SNAPSHOT), store)
    tile = parse_tile("SU14NW")
    found = observe(store, SNAPSHOT, [tile])
    assert (tile, "touches", "osm:way/900#landuse") in found


def test_an_area_without_all_of_its_ways_is_told_of(local: LocalStore) -> None:
    gone = line(799, {1: (-1.80, 51.17), 2: (-1.79, 51.17)})
    wood = area(700, {"outer": [SOUTH, NORTH, gone]}, natural="wood")
    store = put(local, extract([SOUTH, NORTH, wood]))
    details = run_task(elements_task(SNAPSHOT), store).record["details"]
    assert details["incomplete_relations"] == [700]
    assert list(details["notes"].values()) == [1]


def near(tmp_path: Path, elements: list[Any]) -> dict[str, set[int]]:
    """The numbers of what is left of an extract once it is narrowed."""
    source, target = tmp_path / "extract.osm.pbf", tmp_path / "near.osm.pbf"
    source.write_bytes(extract(elements))
    target.unlink(missing_ok=True)
    narrow(source, target)
    found: dict[str, set[int]] = {"Node": set(), "Way": set(), "Relation": set()}
    for each in osmium.FileProcessor(target):
        found[type(each).__name__].add(each.id)
    return found


def test_only_what_is_near_the_area_is_held(tmp_path: Path) -> None:
    far = line(800, {8001: (0.1, 52.0), 8002: (0.2, 52.0)}, highway="path")
    rock = place(8100, 0.1, 52.1, natural="stone")
    edge = line(802, {8003: (0.1, 52.2), 8004: (0.2, 52.2)})
    wood = area(801, {"outer": [edge]}, natural="wood")
    everything = near(tmp_path, list(ELEMENTS))
    assert everything["Way"] == {701, 702, 703}
    assert near(tmp_path, [*ELEMENTS, far, rock, edge, wood]) == everything


def test_what_crosses_the_edge_of_the_area_is_whole(local: LocalStore, tmp_path: Path) -> None:
    """A way with one node here, and a wood that has a way with none, which keep the rest."""
    road = line(
        810, {8101: (-1.795, 51.18), 8102: (-1.0, 51.5), 8103: (0.5, 52.0)}, highway="track"
    )
    far = line(811, {7003: (-1.79, 51.175), 8111: (0.5, 51.5), 8112: (0.5, 51.0)})
    last = line(812, {8112: (0.5, 51.0), 8113: (-0.5, 51.0)})
    close = line(813, {8113: (-0.5, 51.0), 7001: (-1.80, 51.17)})
    wood = area(820, {"outer": [SOUTH, far, last, close]}, natural="wood")
    elements = [road, SOUTH, far, last, close, wood]
    found = near(tmp_path, elements)
    assert found["Way"] == {701, 810, 811, 812, 813} and found["Relation"] == {820}
    assert {8101, 8102, 8103, 8111, 8112, 8113} < found["Node"]
    store = put(local, extract(elements))
    assert not run_task(elements_task(SNAPSHOT), store).record["details"]["incomplete_relations"]
    cut = {
        each["id"]: each for each in read_elements(store.local_path(elements_key(SNAPSHOT, WEST)))
    }
    assert cut[810]["geometry"] == road["geometry"]
    assert [each["geometry"] for each in cut[820]["members"]] == [
        each["geometry"] for each in (SOUTH, far, last, close)
    ]


def test_a_relation_is_not_kept_for_what_it_shares_with_another(tmp_path: Path) -> None:
    far = line(830, {8301: (0.5, 51.5), 8302: (0.6, 51.5)})
    here = area(840, {"outer": [SOUTH, far]}, natural="wood")
    there = area(841, {"outer": [far]}, natural="wood")
    assert near(tmp_path, [SOUTH, far, here, there])["Relation"] == {840}


def test_a_way_without_a_position_for_every_node_is_refused(local: LocalStore) -> None:
    store = put(local, extract(without=[7102]))
    with pytest.raises(ExtractError, match="way/703 does not have a position"):
        run_task(elements_task(SNAPSHOT), store)


def test_a_tile_that_the_extract_does_not_cover_is_not_mirrored(
    local: LocalStore, tmp_path: Path
) -> None:
    _, south, _, north = AROUND
    store = put(local, extract(), boundary(hole=(-1.80, south + 0.01, -1.79, north - 0.01)))
    synthetic.put(local, synthetic.dtm_key(WEST), b"never read")
    missing = set(area_tiles()) - set(mirrored(store, SNAPSHOT, area_tiles()))
    assert WEST in missing and EAST not in missing
    authored = synthetic.authored(tmp_path / "authored")
    (authored.root / "sources.json").write_text(json.dumps({"snapshots": {"osm": SNAPSHOT}}))
    world = World(store, authored, "present", Log())
    with pytest.raises(WorldError, match="england does not cover all of SU14SW"):
        world.observe_osm()
    local.path(geofabrik.boundary_key(SNAPSHOT)).unlink()
    with pytest.raises(WorldError, match=r"there is no source/osm/.*/england\.poly"):
        World(store, authored, "present", Log()).observe_osm()


def test_a_boundary_that_goes_far_out_to_sea(sources: FakeSources, local: LocalStore) -> None:
    """Beyond the correction grid, as that of England does."""
    sources.extract.boundary = boundary((-11.0, 47.0, 4.0, 56.0))
    assert ingest() == 0
    assert set(geofabrik.covered(SNAPSHOT, LayeredStore(local), area_tiles())) == set(area_tiles())


def test_holes_in_a_boundary(tmp_path: Path) -> None:
    path = tmp_path / "region.poly"
    path.write_bytes(boundary(hole=(-2.0, 51.1, -1.9, 51.2)))
    whole = tmp_path / "whole.poly"
    whole.write_bytes(boundary())
    shape = geofabrik.read_boundary(path)
    assert len(shape.interiors) == 1
    assert shape.area < geofabrik.read_boundary(whole).area


def test_a_world_from_an_extract(local: LocalStore, tmp_path: Path) -> None:
    """The same features, and nothing for the identity ledger to settle."""
    synthetic.mirror(local)
    store = put(local, extract(together(synthetic.responses())))
    authored = synthetic.authored(tmp_path / "authored")
    pins = json.loads((authored.root / "sources.json").read_text())
    pins["snapshots"]["osm"] = SNAPSHOT
    (authored.root / "sources.json").write_text(json.dumps(pins))
    log = Log()
    world = World(store, authored, "present", log)
    before = World(store, AUTHORED, "present", Log())
    known, earlier = world.known_features()[1], before.known_features()[1]
    assert known.keys() == earlier.keys()
    assert world.problems(*world.known_features()) == []
    found = world.review(synthetic.SNAPSHOT, SNAPSHOT)
    assert found.compared and not found.findings
