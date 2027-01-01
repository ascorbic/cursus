import json
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any
from urllib.parse import parse_qs

import httpx
import pytest
from fake_sources import OVERPASS_ERROR, FakeSources

from cursus_pipeline import cli, fetching, overpass
from cursus_pipeline.osgb import to_degrees
from cursus_pipeline.store import LocalStore
from cursus_pipeline.tiles import area_tiles, parse_tile

TILE = parse_tile("SU14SW")
PREFIX = "source/osm/overpass/features-v1"
# The wait before every request.
PAUSE = 15.0


def today() -> str:
    return datetime.now(UTC).date().isoformat()


def ingest(*extra: str) -> int:
    return cli.main(["ingest", "overpass", "--tile", "SU14SW", *extra])


def stored(local: LocalStore) -> list[str]:
    return sorted(info.key for info in local.list(PREFIX))


@pytest.fixture
def waits(sources: FakeSources, monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Waits asked for, without waiting."""
    waits: list[float] = []
    original = fetching.Fetcher.__init__

    def patched(self: fetching.Fetcher, client: httpx.Client) -> None:
        original(self, client, sleep=waits.append)

    monkeypatch.setattr(fetching.Fetcher, "__init__", patched)
    monkeypatch.setattr(overpass, "PAUSE", PAUSE)
    return waits


def test_query_is_the_one_its_version_names() -> None:
    """Snapshots are keyed by this version: raise it when the query changes."""
    assert overpass.QUERY_VERSION == "features-v1"
    assert overpass.query(TILE) == (
        "[out:json][timeout:180][bbox:51.15905,-1.85838,51.20413,-1.78666];"
        '(nwr["aeroway"];nwr["barrier"];nwr["building"];nwr["building:part"];nwr["highway"];'
        'nwr["historic"];nwr["landuse"];nwr["leisure"];nwr["man_made"];nwr["military"];'
        'nwr["natural"];nwr["power"];nwr["railway"];nwr["waterway"];);out meta geom;'
    )


def test_box_holds_the_whole_tile() -> None:
    for tile in area_tiles():
        south, west, north, east = overpass.tile_box(tile)
        left, bottom, right, top = tile.bounds
        longitudes, latitudes = to_degrees(
            eastings=[left, right, left, right, (left + right) / 2, (left + right) / 2],
            northings=[bottom, bottom, top, top, bottom, top],
        )
        assert west <= min(longitudes) and max(longitudes) <= east
        assert south <= min(latitudes) and max(latitudes) <= north
        assert east - west < 0.08 and north - south < 0.05


def test_ingest_end_to_end(sources: FakeSources, local: LocalStore) -> None:
    assert ingest() == 0
    assert stored(local) == [f"{PREFIX}/{today()}/SU14SW.json"]
    assert json.loads(local.path(stored(local)[0]).read_bytes()) == sources.openstreetmap
    (info,) = local.list("source/_records")
    record = json.loads(local.path(info.key).read_text())
    assert record["identity"] == {
        "source": "osm",
        "service": "overpass",
        "query": "features-v1",
        "retrieval_date": today(),
        "tile": "SU14SW",
    }
    details = record["details"]
    assert details["data_timestamp"] == "2027-01-01T11:18:06Z"
    assert details["licence"] == "ODbL-1.0"
    assert details["elements"] == {"node": 1, "relation": 1, "way": 2}
    assert "retrieval date" in details["edition_basis"]
    (request,) = sources.requests
    assert record["retrieval"]["query"] == parse_qs(request.content.decode())["data"][0]
    assert request.headers["user-agent"] == "cursus-pipeline"


def test_a_tile_is_fetched_once(sources: FakeSources) -> None:
    assert ingest("--tile", "SU14SW", "SU1040", "SU14SW") == 0
    assert ingest() == 0
    assert ingest("--refresh") == 0, "there is already one from today"
    assert len(sources.requests) == 1


def test_a_snapshot_is_kept_until_a_new_one_is_asked_for(
    sources: FakeSources, local: LocalStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    class Earlier(datetime):
        @classmethod
        def now(cls, tz: Any = None) -> "Earlier":  # noqa: ANN401
            return cls(2026, 12, 25, tzinfo=tz)

    with monkeypatch.context() as patch:
        patch.setattr(overpass, "datetime", Earlier)
        assert ingest() == 0
    assert stored(local) == [f"{PREFIX}/2026-12-25/SU14SW.json"]
    assert ingest() == 0
    assert len(sources.requests) == 1
    assert ingest("--refresh") == 0
    assert stored(local) == [
        f"{PREFIX}/2026-12-25/SU14SW.json",
        f"{PREFIX}/{today()}/SU14SW.json",
    ]


def test_busy_service_is_given_time(sources: FakeSources, waits: list[float]) -> None:
    busy = "runtime error: open64: 0 Success /osm3s_osm_base Dispatcher_Client::request_read_and_idx::timeout. The server is probably too busy to handle your request."  # noqa: E501
    sources.failures = [
        httpx.Response(429),
        httpx.Response(429, headers={"retry-after": "90"}),
        httpx.Response(504, text=OVERPASS_ERROR.format(busy)),
        httpx.Response(200, text=OVERPASS_ERROR.format(busy)),
    ]
    assert ingest() == 0
    assert waits == [PAUSE, 30.0, PAUSE, 90.0, PAUSE, 120.0, PAUSE, 240.0, PAUSE]


def test_service_that_stays_busy_is_left_alone(
    sources: FakeSources, waits: list[float], capsys: pytest.CaptureFixture[str]
) -> None:
    sources.failures = [httpx.Response(429) for _ in range(10)]
    assert ingest() == 1
    assert "HTTP 429 (6 attempts)" in capsys.readouterr().err
    assert len(sources.requests) == 6


def test_partial_result_with_a_remark_is_refused(
    sources: FakeSources,
    local: LocalStore,
    waits: list[float],
    capsys: pytest.CaptureFixture[str],
) -> None:
    """A query that fails part of the way still has a status of 200 and some elements."""
    remark = "runtime error: Query run out of memory using about 1 MB of RAM."
    sources.change = lambda body: body.update(remark=remark)
    assert ingest() == 1
    assert "run out of memory" in capsys.readouterr().err
    assert (stored(local), waits) == ([], [PAUSE])


def test_query_that_timed_out_is_tried_again(sources: FakeSources, waits: list[float]) -> None:
    remark = 'runtime error: Query timed out in "query" at line 1 after 181 seconds.'
    sources.failures = [httpx.Response(200, json={**sources.openstreetmap, "remark": remark})]
    assert ingest() == 0
    assert waits == [PAUSE, 30.0, PAUSE]


def test_requests_are_spread_out(sources: FakeSources, waits: list[float]) -> None:
    """The pause comes first, so running the command again and again is no way around it."""
    sources.change = lambda body: body.update(elements=body["elements"][:1])
    for _ in range(2):
        ingest("--refresh", "--tile", "SU14SW", "SU04SW", "SU04SE")
    assert len(sources.requests) == sources.slot_requests == waits.count(PAUSE) == 5
    assert set(waits) == {PAUSE}


def test_nothing_is_asked_without_a_free_slot(
    sources: FakeSources, waits: list[float], capsys: pytest.CaptureFixture[str]
) -> None:
    sources.slots = (
        "Connected as: 1\nRate limit: 2\n"
        "Slot available after: 2027-01-01T12:01:30Z, in 90 seconds.\n"
        "Slot available after: 2027-01-01T12:00:45Z, in 45 seconds.\n"
    )
    assert ingest() == 1
    assert "no free slot (6 attempts)" in capsys.readouterr().err
    assert not sources.requests
    assert waits == [*[PAUSE, 46.0] * 5, PAUSE]


@pytest.mark.parametrize("slots", ["Rate limit: 0\n", "Rate limit: 2\n1 slot available now.\n"])
def test_a_free_slot(sources: FakeSources, slots: str) -> None:
    sources.slots = slots
    assert ingest() == 0


@pytest.mark.parametrize("slots", ["0 slots available now.\n", "<html>down for repairs</html>"])
def test_a_service_that_does_not_say_is_left_alone(
    sources: FakeSources, waits: list[float], slots: str
) -> None:
    sources.slots = slots
    assert ingest() == 1
    assert not sources.requests


def test_error_document_with_status_200(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    text = OVERPASS_ERROR.format("line 1: parse error: Unknown query clause")
    sources.failures = [httpx.Response(200, text=text)]
    assert ingest() == 1
    assert "Error : line 1: parse error: Unknown query clause" in capsys.readouterr().err
    assert stored(local) == []


CHANGES: dict[str, tuple[Callable[[dict[str, Any]], object], str]] = {
    "no timestamp": (lambda body: body["osm3s"].pop("timestamp_osm_base"), "changed shape"),
    "no elements": (lambda body: body.pop("elements"), "changed shape"),
    "nothing": (lambda body: body.update(elements=[]), "not believable"),
    "no metadata": (lambda body: body["elements"][1].pop("version"), "has no version"),
    "no geometry": (lambda body: body["elements"][1].pop("geometry"), "changed shape"),
    "missing position": (lambda body: body["elements"][1]["geometry"].pop(), "for every node"),
    "null position": (
        lambda body: body["elements"][1]["geometry"].__setitem__(0, None),
        "changed shape",
    ),
    "member without geometry": (
        lambda body: body["elements"][3]["members"][0].pop("geometry"),
        "changed shape",
    ),
    "unasked for": (lambda body: body["elements"][0].update(tags={"shop": "x"}), "none of the"),
    "twice": (lambda body: body["elements"].append(body["elements"][0]), "is there twice"),
    "elsewhere": (lambda body: body["elements"][0].update(lat=52.0), "outside SU14SW"),
}


@pytest.mark.parametrize("name", list(CHANGES))
def test_unexpected_answer_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    sources.change, message = CHANGES[name]
    assert ingest() == 1
    assert message in capsys.readouterr().err
    assert stored(local) == []
