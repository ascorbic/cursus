import json
from collections.abc import Callable
from typing import Any

import httpx
import pytest
from fake_sources import FakeSources

from cursus_pipeline import cli, forest_inventory
from cursus_pipeline.store import LocalStore

STORED = "source/fc/national_forest_inventory_england/2025-20260909/SU14SW"


def ingest() -> int:
    return cli.main(["ingest", "forest-inventory", "--tile", "SU14SW"])


def stored(local: LocalStore) -> list[str]:
    return sorted(info.key for info in local.list(STORED))


def test_ingest_end_to_end(sources: FakeSources, local: LocalStore) -> None:
    assert ingest() == 0
    assert stored(local) == [f"{STORED}/000000.json"]
    (info,) = local.list("source/_records")
    record = json.loads(local.path(info.key).read_text())
    assert record["identity"]["edition"] == "2025-20260909"
    assert record["retrieval"]["matched"] == 3
    assert record["retrieval"]["layer"] == "NFI_England_IFT_Data_20260909"
    url = httpx.URL(record["retrieval"]["url"])
    assert (url.params["inSR"], url.params["outSR"]) == ("27700", "27700")
    assert url.params["geometry"] == "410000,140000,415000,145000"
    requests = len(sources.requests)
    assert ingest() == 0
    assert len(sources.requests) == requests


def test_pages_are_read_to_the_end(sources: FakeSources, local: LocalStore) -> None:
    sources.cap = 2
    assert ingest() == 0
    assert stored(local) == [f"{STORED}/000000.json", f"{STORED}/000002.json"]


def hide_truncation(body: dict[str, Any]) -> None:
    body.pop("properties", None)


def test_truncated_page_that_does_not_say_so_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.cap, sources.change = 2, hide_truncation
    assert ingest() == 1
    assert "counts 3 features, but the page that ends at 2 says there are no more" in (
        capsys.readouterr().err
    )
    assert stored(local) == []


def test_error_with_status_200(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    def answer(code: int, detail: str) -> httpx.Response:
        error = {"code": code, "message": "", "details": [detail]}
        return httpx.Response(200, json={"error": error})

    sources.failures = [answer(400, "'where' parameter is invalid")]
    assert ingest() == 1
    assert "'where' parameter is invalid" in capsys.readouterr().err
    assert stored(local) == []
    sources.failures = [answer(504, "Your request has timed out.")]
    assert ingest() == 0


def rename_property(body: dict[str, Any]) -> None:
    for feature in body.get("features", []):
        feature["properties"]["IFT"] = feature["properties"].pop("IFT_IOA")


def in_degrees(body: dict[str, Any]) -> None:
    if "crs" in body:
        body["crs"]["properties"]["name"] = "EPSG:4326"


def new_release(body: dict[str, Any]) -> None:
    if "name" in body:
        body["name"] = "NFI_England_IFT_Data_20270909"


def no_count(body: dict[str, Any]) -> None:
    body.pop("count", None)


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (rename_property, "has no IFT_IOA"),
        (in_degrees, "not EPSG:27700"),
        (new_release, "the service has a new release"),
        (no_count, "the count has changed shape"),
    ],
)
def test_unexpected_answer_is_refused(
    sources: FakeSources,
    local: LocalStore,
    capsys: pytest.CaptureFixture[str],
    change: Callable[[dict[str, Any]], None],
    message: str,
) -> None:
    sources.change = change
    assert ingest() == 1
    assert message in capsys.readouterr().err
    assert stored(local) == []


def test_page_size_is_what_the_service_allows(sources: FakeSources) -> None:
    layer = sources.bodies["forest-inventory-layer"]
    assert layer["maxRecordCount"] >= forest_inventory.PAGE_SIZE
