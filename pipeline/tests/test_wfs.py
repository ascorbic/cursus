import copy
import json
from collections.abc import Callable
from typing import Any

import httpx
import pytest
from fake_sources import WFS_EXCEPTION, FakeSources

from cursus_pipeline import cli, wfs
from cursus_pipeline.store import LocalStore
from cursus_pipeline.tiles import parse_tile

DATASETS = {
    each.name: each
    for each in (
        wfs.PRIORITY_HABITATS,
        wfs.LIVING_ENGLAND,
        wfs.CROP_MAP,
        wfs.TREES_OUTSIDE_WOODLAND,
    )
}
STORED = {
    "priority-habitats": "source/ne/priority_habitats_inventory/2026-09/"
    "Priority_Habitat_Inventory_England/SU14SW/000000.json",
    "living-england": "source/ne/living_england/2022-23/"
    "Living_England_2022_2023_Zone_12/SU14SW/000000.json",
    "crop-map": "source/rpa/crop_map_of_england/2025/Prediction/SU14SW/000000.json",
    "trees-outside-woodland": "source/fr/trees_outside_woodland/v2/"
    "FR_TOW_V2_South_West/SU14SW/000000.json",
}
CROPS = "source/rpa/crop_map_of_england/2025/Prediction/SU14SW"


def ingest(name: str, *extra: str) -> int:
    return cli.main(["ingest", name, "--tile", "SU14SW", *extra])


def objects(local: LocalStore, prefix: str) -> list[str]:
    return sorted(info.key for info in local.list(prefix))


def records(local: LocalStore) -> dict[str, dict[str, Any]]:
    """Ingest records, by the key of the object they are about."""
    found = (json.loads(local.path(key).read_text()) for key in objects(local, "source/_records"))
    return {key: record for record in found for key in record["outputs"]}


@pytest.mark.parametrize("name", list(DATASETS))
def test_ingest_end_to_end(sources: FakeSources, local: LocalStore, name: str) -> None:
    dataset = DATASETS[name]
    assert ingest(name) == 0
    assert len(sources.requests) == len(dataset.layers)
    assert {request.headers["user-agent"] for request in sources.requests} == {"cursus-pipeline"}

    body = json.loads(local.path(STORED[name]).read_bytes())
    fixture = sources.bodies[name]["features"]
    assert sorted(map(json.dumps, body["features"])) == sorted(map(json.dumps, fixture))
    record = records(local)[STORED[name]]
    assert record["identity"] == {
        "source": dataset.source,
        "product": dataset.product,
        "edition": dataset.edition,
        "layer": STORED[name].split("/")[4],
        "tile": "SU14SW",
        "start": 0,
    }
    details = record["details"]
    assert (details["returned"], details["matched"], details["more"]) == (
        len(fixture),
        len(fixture),
        False,
    )
    assert sum(details["classes"].values()) == len(fixture)
    assert details["licence"] == "OGL-UK-3.0"
    url = httpx.URL(record["retrieval"]["url"])
    assert url.params["bbox"] == "410000,140000,415000,145000,urn:ogc:def:crs:EPSG::27700"
    assert url.params["srsName"] == "EPSG:27700"
    assert url.params["sortBy"] == dataset.sort_by
    assert "set-cookie" not in record["retrieval"]["headers"]

    sources.down.add("environment.data.gov.uk")
    assert ingest(name, "--verify") == 0
    assert len(sources.requests) == len(dataset.layers), "nothing is fetched twice"


def test_every_zone_is_asked_and_absence_is_recorded(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    assert ingest("living-england") == 0
    assert capsys.readouterr().out.count("no features here") == 12
    zones = [url.params["typeNames"].rsplit("_", 1)[1] for url in sources.urls]
    assert zones == [str(zone) for zone in range(1, 14)]
    counts = {
        key.split("/")[4]: record["details"]["matched"] for key, record in records(local).items()
    }
    assert [layer for layer, count in counts.items() if count] == [
        "Living_England_2022_2023_Zone_12"
    ]
    assert len(counts) == 13


# Paging. The crop map fixture has five cells.


@pytest.mark.parametrize("cap", [2, 300_000], ids=["server limit", "page size"])
def test_pages_are_read_to_the_end(
    sources: FakeSources, local: LocalStore, monkeypatch: pytest.MonkeyPatch, cap: int
) -> None:
    """Whether the pages are short because we asked for that or because the service cut them."""
    sources.cap = cap
    if cap != 2:
        monkeypatch.setattr(wfs, "PAGE_SIZE", 2)
    assert ingest("crop-map") == 0
    keys = [f"{CROPS}/{start:06}.json" for start in (0, 2, 4)]
    assert objects(local, CROPS) == keys
    pages = [json.loads(local.path(key).read_bytes())["features"] for key in keys]
    assert [len(page) for page in pages] == [2, 2, 1]
    assert len({feature["id"] for page in pages for feature in page}) == 5
    assert ingest("crop-map") == 0
    assert len(sources.requests) == 3


def test_paging_resumes_where_it_stopped(
    sources: FakeSources, local: LocalStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(wfs, "PAGE_SIZE", 2)
    url = wfs.CROP_MAP.url("Prediction", parse_tile("SU14SW"), 0)
    sources.failures = [
        httpx.Response(200, json=sources.wfs(httpx.URL(url))),
        httpx.Response(403),
    ]
    assert ingest("crop-map") == 1
    assert objects(local, CROPS) == [f"{CROPS}/000000.json"]
    assert ingest("crop-map") == 0
    assert [url.params["startIndex"] for url in sources.urls] == ["0", "2", "2", "4"]


def test_result_that_changes_between_pages_is_refused(
    sources: FakeSources,
    local: LocalStore,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(wfs, "PAGE_SIZE", 2)

    def grow(body: dict[str, Any]) -> None:
        if len(sources.requests) > 1:
            body["numberMatched"] += 1

    sources.change = grow
    assert ingest("crop-map") == 1
    assert "had 5 features and now has 6" in capsys.readouterr().err
    assert objects(local, CROPS) == [f"{CROPS}/000000.json"]


def test_pages_that_overlap_are_refused(
    sources: FakeSources,
    local: LocalStore,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(wfs, "PAGE_SIZE", 2)
    first: list[Any] = []

    def repeat(body: dict[str, Any]) -> None:
        if first:
            body["features"][0] = first[0]
        first.append(body["features"][0])

    sources.change = repeat
    assert ingest("crop-map") == 1
    assert "1 features are on two pages" in capsys.readouterr().err
    assert objects(local, CROPS) == [f"{CROPS}/000000.json"]


def test_empty_page_before_the_end_is_refused(
    sources: FakeSources, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.cap = 0
    assert ingest("crop-map") == 1
    assert "got 0 features from 0, out of 5" in capsys.readouterr().err
    assert len(sources.requests) == 1


# Answers that are not what was asked for.


def refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str], message: str
) -> None:
    assert ingest("priority-habitats") == 1
    assert message in capsys.readouterr().err
    assert objects(local, "source") == []


def test_error_document_with_status_200(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.failures = [httpx.Response(200, text=WFS_EXCEPTION)]
    refused(sources, local, capsys, "an error document, not JSON: Feature type :x unknown")
    assert len(sources.requests) == 1


def test_cut_off_answer_is_fetched_again(sources: FakeSources, local: LocalStore) -> None:
    content = json.dumps(sources.bodies["priority-habitats"]).encode()
    sources.failures = [
        httpx.Response(200, content=content[: len(content) // 2]),
        httpx.Response(503),
        httpx.ReadTimeout("slow"),
    ]
    assert ingest("priority-habitats") == 0
    assert len(sources.requests) == 4


def test_lasting_failure_is_given_up(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.failures = [httpx.Response(503) for _ in range(4)]
    refused(sources, local, capsys, "HTTP 503 (4 attempts)")


def test_oversized_answer_is_cut_off(
    sources: FakeSources,
    local: LocalStore,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(wfs, "MAX_PAGE_BYTES", 100)
    refused(sources, local, capsys, "larger than the limit of 100 bytes")


def first(body: dict[str, Any]) -> dict[str, Any]:
    feature: dict[str, Any] = body["features"][0]
    return feature


CHANGES: dict[str, tuple[Callable[[dict[str, Any]], object], str]] = {
    "no features": (lambda body: body.pop("features"), "not a feature collection"),
    "no count": (lambda body: body.pop("numberMatched"), "has 3 of None features"),
    "unknown count": (
        lambda body: body.update(numberMatched="unknown"),
        "has 3 of unknown features",
    ),
    "wrong count": (lambda body: body.update(numberReturned=2), "has 2 of 3 features, and has 3"),
    "renamed property": (
        lambda body: first(body)["properties"].pop("mainhabs"),
        "has no mainhabs",
    ),
    "other layer": (lambda body: first(body).update(id="Other.1"), "unexpected feature Other.1"),
    "twice": (
        lambda body: body["features"].__setitem__(1, copy.deepcopy(first(body))),
        "is there twice",
    ),
    "points": (
        lambda body: first(body).update(geometry={"type": "Point", "coordinates": [0, 0]}),
        "unexpected geometry Point",
    ),
    "no geometry": (lambda body: first(body).update(geometry=None), "has changed shape"),
    "degrees": (
        lambda body: body["crs"]["properties"].update(name="urn:ogc:def:crs:EPSG::4326"),
        "not EPSG:27700",
    ),
    "swapped axes": (
        lambda body: first(body).update(
            geometry={"type": "Polygon", "coordinates": [[[141000, 411000], [141001, 411001]]]}
        ),
        "outside SU14SW",
    ),
    "new release": (
        lambda body: first(body)["properties"].update(version="Mar_27"),
        "from release 'Mar_27', not 'Sept_26'",
    ),
}


@pytest.mark.parametrize("name", list(CHANGES))
def test_unexpected_answer_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str], name: str
) -> None:
    sources.change, message = CHANGES[name]
    refused(sources, local, capsys, message)
    assert len(sources.requests) == 1, "asking again would not help"


def test_feature_just_outside_the_tile_is_accepted(sources: FakeSources, local: LocalStore) -> None:
    """As the services send them: their boxes have a tolerance of a few millimetres."""
    edge = [[415000.0064, 139809.9905], [415085.8791, 140000.0], [415000.0064, 139809.9905]]
    sources.change = lambda body: first(body).update(
        geometry={"type": "Polygon", "coordinates": [edge]}
    )
    assert ingest("priority-habitats") == 0
