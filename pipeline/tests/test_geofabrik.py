"""Mirroring the regional extracts of OpenStreetMap, and reading them as if from Overpass."""

import json
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

import httpx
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
)
from fake_sources import FakeSources
from test_world import AUTHORED, Log

from cursus_pipeline import cli, geofabrik, tables
from cursus_pipeline.observe_osm import mirrored, observe_task, table_key
from cursus_pipeline.osm_elements import ExtractError, elements_key, elements_task, read_elements
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tables import Observation
from cursus_pipeline.tasks import run_task
from cursus_pipeline.tiles import Tile, area_tiles, parse_tile
from cursus_pipeline.world import World, WorldError

PREFIX = "source/osm/geofabrik"
SNAPSHOT = f"geofabrik-{DAY}"
EAST, WEST = synthetic.EAST, synthetic.WEST


def ingest(*extra: str) -> int:
    return cli.main(["ingest", "openstreetmap", *extra])


def stored(local: LocalStore) -> list[str]:
    return [info.key.removeprefix(f"{PREFIX}/") for info in local.list(PREFIX)]


def files(*days: str) -> list[str]:
    ends = ("hampshire.osm.pbf", "hampshire.poly", "wiltshire.osm.pbf", "wiltshire.poly")
    return [f"{day}/{end}" for day in days for end in ends]


# Mirroring.


def test_latest_is_stored_under_its_date(sources: FakeSources, local: LocalStore) -> None:
    assert ingest() == 0
    assert stored(local) == files(DAY)
    content = sources.extracts["wiltshire"].content
    assert local.path(f"{PREFIX}/{DAY}/wiltshire.osm.pbf").read_bytes() == content
    records = [
        json.loads(local.path(info.key).read_text())
        for info in local.list("source/_records/openstreetmap")
    ]
    (record,) = (
        each
        for each in records
        if each["identity"]["region"] == "wiltshire" and "part" not in each["identity"]
    )
    assert record["identity"] == {
        "source": "osm",
        "service": "geofabrik",
        "extract_date": DAY,
        "region": "wiltshire",
    }
    assert record["retrieval"]["url"].endswith("/england/wiltshire/wiltshire-261231.osm.pbf")
    assert record["retrieval"]["published_md5"] == sources.extracts["wiltshire"].md5
    details = record["details"]
    assert details["data_timestamp"] == "2026-12-31T21:24:20Z"
    assert details["elements"] == {"node": 1, "relation": 1, "way": 1}
    assert details["classes"] == {"highway": 1, "natural": 2}
    assert details["licence"] == "ODbL-1.0"


def test_everything_for_many_tiles_is_two_downloads(
    sources: FakeSources, local: LocalStore
) -> None:
    """The command that mirrors every source never goes to Overpass."""
    others = ["ea-lidar", "priority-habitats", "living-england", "crop-map",
              "trees-outside-woodland", "forest-inventory", "os-openmap-local",
              "os-terrain-50"]  # fmt: skip
    tiles = [tile.os_name for tile in area_tiles()]
    assert cli.main(["ingest", "all", "--tile", *tiles, "--except", *others]) == 0
    assert {url.host for url in sources.urls} == {"download.geofabrik.de"}
    assert sum(url.path.endswith("61231.osm.pbf") and "latest" not in url.path
               for url in sources.urls) == 4, "a look at each name, and a download"  # fmt: skip
    assert sources.slot_requests == 0
    with pytest.raises(SystemExit):
        cli.main(["ingest", "all", "--tile", *tiles, "--except", "overpass"])


def test_a_snapshot_is_kept_until_another_is_asked_for(
    sources: FakeSources, local: LocalStore
) -> None:
    assert ingest() == 0
    later = extract(moment="2027-01-02T21:20:00Z")
    for region in sources.extracts.values():
        region.content, region.latest = later, "2027-01-02"
    asked = len(sources.requests)
    assert ingest("--tile", "SU14SW") == 0
    assert len(sources.requests) == asked
    assert ingest("--refresh") == 0
    assert stored(local) == files(DAY, "2027-01-02")
    assert ingest("--date", DAY, "--verify") == 0


def test_a_day_that_is_half_published_or_half_fetched(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    """Both regions are always of the same day."""
    sources.extracts["wiltshire"].latest = "2027-01-01"
    assert ingest() == 1
    assert f"wiltshire-{DAY[2:].replace('-', '')}.osm.pbf: HTTP 404" in capsys.readouterr().err
    sources.extracts["wiltshire"].latest = DAY
    content = sources.extracts["hampshire"].content
    sources.extracts["hampshire"].content = b"not an extract"
    assert ingest() == 1
    assert stored(local) == files(DAY)[2:]
    sources.extracts["hampshire"].content = content
    sources.extracts["wiltshire"].latest = "2027-01-01"
    assert ingest() == 0
    assert stored(local) == files(DAY)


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
    region = sources.extracts["wiltshire"]
    sent: list[str] = []
    original = FakeSources.__call__

    def cut_short(self: FakeSources, request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path.endswith("wiltshire-261231.osm.pbf"):
            sent.append(request.url.path)
            if len(sent) == 1:
                return httpx.Response(200, content=region.content[:-10])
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
    "missing position": (lambda: extract(without=[7102]), "way/703 does not have a position"),
    "no relations": (lambda: extract([STONE, PATH]), "not believable"),
}


@pytest.mark.parametrize("name", list(REFUSED))
def test_unusable_extract_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    make, message = REFUSED[name]
    sources.extracts["wiltshire"].content = make()
    assert ingest() == 1
    assert message in capsys.readouterr().err
    assert stored(local) == []


@pytest.mark.parametrize("content", [b"", b"none\n1\n  1.0  x\nEND\nEND\n", b"none\n1\n -1.9 51\n"])
def test_unusable_boundary_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str], content: bytes
) -> None:
    sources.extracts["wiltshire"].boundary = content
    assert ingest() == 1
    assert "not in the expected form" in capsys.readouterr().err
    assert stored(local) == ["2026-12-31/wiltshire.osm.pbf"]


# Reading.


def put(
    local: LocalStore,
    wiltshire: bytes,
    hampshire: bytes,
    boundaries: tuple[bytes, bytes] = (boundary(), boundary()),
) -> LayeredStore:
    extracts = geofabrik.source_keys(SNAPSHOT), geofabrik.boundary_keys(SNAPSHOT)
    for keys, contents in zip(extracts, ((wiltshire, hampshire), boundaries), strict=True):
        for key, content in zip(keys.values(), contents, strict=True):
            synthetic.put(local, key, content)
    return LayeredStore(local)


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
                    snapshot.removeprefix("geofabrik-"),
                )
                shape = (row.class_, row.attrs, row.tags, row.nodes, row.geometry.wkb)
                found[tile, table, row.founding] = (*shape, row.owner_tile)
    return found


def test_the_same_observations_as_from_overpass(local: LocalStore) -> None:
    """The synthetic world and a wood, split over two extracts that share what is on the edge."""
    responses = synthetic.responses()
    for tile, body in responses.items():
        if tile == WEST:
            body["elements"] += [STONE, PATH, WOOD]
        synthetic.put(local, synthetic.osm_key(tile), json.dumps(body).encode())
    # The wood is in both files, but each of them lacks one of its ways.
    west = [*responses[WEST]["elements"], SOUTH]
    east = [*responses[EAST]["elements"], WOOD, NORTH]
    store = put(local, extract(west), extract(east))
    result = run_task(elements_task(SNAPSHOT), store)
    assert not result.record["details"]["incomplete_relations"]
    assert result.record["details"]["elements"]["relation"] == 1
    expected = observe(store, synthetic.SNAPSHOT, [WEST, EAST])
    assert (WEST, "observations", "osm:relation/700#wood") in expected
    assert (WEST, "observations", "osm:node/7100#site") in expected
    assert observe(store, SNAPSHOT, [WEST, EAST]) == expected


def test_elements_go_to_the_tiles_that_they_reach(local: LocalStore) -> None:
    store = put(local, extract(), extract())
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
    store = put(local, extract([*ELEMENTS, ring]), extract())
    run_task(elements_task(SNAPSHOT), store)
    tile = parse_tile("SU14NW")
    found = observe(store, SNAPSHOT, [tile])
    assert (tile, "touches", "osm:way/900#landuse") in found


def test_an_area_without_all_of_its_ways_is_told_of(local: LocalStore) -> None:
    gone = line(799, {1: (-1.80, 51.17), 2: (-1.79, 51.17)})
    wood = area(700, {"outer": [SOUTH, NORTH, gone]}, natural="wood")
    store = put(local, extract([SOUTH, NORTH, wood]), extract())
    details = run_task(elements_task(SNAPSHOT), store).record["details"]
    assert details["incomplete_relations"] == [700]
    assert list(details["notes"].values()) == [1]


def test_extracts_of_different_moments_are_refused(local: LocalStore) -> None:
    store = put(local, extract(), extract(moment="2026-12-31T20:00:00Z"))
    with pytest.raises(ExtractError, match=r"different moments: wiltshire .*, hampshire"):
        run_task(elements_task(SNAPSHOT), store)


def test_a_tile_that_the_extracts_do_not_cover_is_not_mirrored(
    local: LocalStore, tmp_path: Path
) -> None:
    """The boundaries of neighbouring regions need not meet."""
    west, south, east, north = AROUND
    edges = boundary((west, south, -1.80, north)), boundary((-1.79, south, east, north))
    store = put(local, extract(), extract(), edges)
    synthetic.put(local, synthetic.dtm_key(WEST), b"never read")
    missing = set(area_tiles()) - set(mirrored(store, SNAPSHOT, area_tiles()))
    assert WEST in missing and EAST not in missing
    authored = synthetic.authored(tmp_path / "authored")
    (authored.root / "sources.json").write_text(json.dumps({"snapshots": {"osm": SNAPSHOT}}))
    world = World(store, authored, "present", Log())
    with pytest.raises(WorldError, match="wiltshire and hampshire do not cover all of SU14SW"):
        world.observe_osm()
    local.path(geofabrik.boundary_keys(SNAPSHOT)["hampshire"]).unlink()
    with pytest.raises(WorldError, match=r"there is no source/osm/.*/hampshire\.poly"):
        World(store, authored, "present", Log()).observe_osm()


def test_holes_in_a_boundary(tmp_path: Path) -> None:
    path = tmp_path / "region.poly"
    path.write_bytes(boundary(hole=(-2.0, 51.1, -1.9, 51.2)))
    whole = tmp_path / "whole.poly"
    whole.write_bytes(boundary())
    shape = geofabrik.read_boundary(path)
    assert len(shape.interiors) == 1
    assert shape.area < geofabrik.read_boundary(whole).area


def test_a_world_from_extracts(local: LocalStore, tmp_path: Path) -> None:
    """The same features, and nothing for the identity ledger to settle."""
    synthetic.mirror(local)
    responses = synthetic.responses()
    west, east = (extract(responses[tile]["elements"]) for tile in (WEST, EAST))
    store = put(local, west, east)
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
