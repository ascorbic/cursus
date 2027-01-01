"""Mirroring Historic England's layers, and the rows that are made of them."""

import json
from typing import Any

import httpx
import pytest
import shapely
from fake_sources import FakeSources

from cursus_pipeline import cli, historic_england
from cursus_pipeline.observe_heritage import (
    AERIAL,
    LAYERS,
    LISTED,
    MONUMENTS,
    in_words,
    is_barrow,
    is_one_thing,
    observations,
    observe_task,
)
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tables import Notes, Observation
from cursus_pipeline.tasks import run_task
from cursus_pipeline.tiles import parse_tile


def ingest(*extra: str) -> int:
    return cli.main(["ingest", "historic-england", *extra])


def test_every_layer_is_mirrored_for_the_whole_area(
    sources: FakeSources, local: LocalStore
) -> None:
    sources.cap = 2
    assert ingest() == 0
    keys = {info.key for info in local.list("source/he")}
    (date,) = {key.split("/")[3] for key in keys}
    assert {key.split("/")[2] for key in keys} == {
        layer.product for layer in historic_england.LAYERS
    }
    monuments = f"source/he/scheduled_monuments/{date}"
    assert {f"{monuments}/000000.json", f"{monuments}/000002.json"} <= keys
    queries = [httpx.URL(url) for url in sources.urls if "resultOffset" in str(url)]
    assert {url.params["geometry"] for url in queries} == {"385000,135000,430000,160000"}
    # What is there is used again.
    asked = len(sources.requests)
    assert ingest() == 0 and len(sources.requests) == asked


def test_a_layer_that_was_given_another_number_is_refused(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    def rename(body: dict[str, Any]) -> None:
        if body.get("name") == "Scheduled Monuments":
            body["name"] = "Certificates of Immunity"

    sources.change = rename
    assert ingest() == 1
    assert "is now 'Certificates of Immunity'" in capsys.readouterr().err
    assert not list(local.list("source/he/scheduled_monuments"))


@pytest.mark.parametrize(
    ("name", "one", "barrow"),
    [
        ("Bowl barrow 475m north of The Avenue and west of Old King Barrows", True, True),
        ("Bowl barrow 150m NNE of Seven Barrow Cottages", True, True),
        ("White Barrow, a long barrow", True, True),
        ("Bell barrow known as the Monarch of the Plain and south of The Cursus", True, True),
        ("Yarnbury camp (Yarnbury Castle)", True, False),
        ("Two bowl barrows 300m north of The Packway", False, False),
        ("Bowl barrow known as `Bush Barrow' and two disc barrows", False, False),
        ("King Barrow and another bowl barrow on Coneybury Hill", False, False),
        ("Winterbourne Stoke East round barrow cemetery", False, False),
        ("Bowl barrow and section of linear boundary earthwork", False, False),
    ],
)
def test_what_the_name_of_a_monument_covers(name: str, one: bool, barrow: bool) -> None:
    assert (is_one_thing(name), is_barrow(name)) == (one, barrow)


def test_names_lose_their_capitals() -> None:
    assert in_words("CHURCH OF ST MARY THE VIRGIN") == "Church of St Mary the Virgin"
    assert in_words("THE OLD FORGE, 114-116 HIGH STREET") == "The Old Forge, 114-116 High Street"
    assert in_words("GAY'S CAVE  AND DIAMOND") == "Gay's Cave and Diamond"
    assert in_words("Airmen's Cross near Stonehenge") == "Airmen's Cross near Stonehenge"


def rows(layer: str, geometry: shapely.Geometry, **properties: object) -> list[Observation]:
    feature = {"geometry": shapely.geometry.mapping(geometry), "properties": properties}
    return list(observations(LAYERS[layer], "2027-01-01", {"features": [feature]}, Notes()))


def test_rows() -> None:
    square = shapely.box(412_000, 142_000, 412_030, 142_030)
    (row,) = rows(MONUMENTS, square, ListEntry=1000001, Name="Long barrow in a wood")
    assert (row.founding, row.class_) == ("monuments:1000001#site", "site.barrow")
    assert row.attrs == {"name": "Long barrow in a wood", "list_entry": "1000001"}
    point = shapely.MultiPoint([(412_010, 142_010)])
    (row,) = rows(LISTED, point, ListEntry=1000002, Name="THE INN", Grade="II*")
    assert row.geometry.geom_type == "Point"
    assert row.attrs == {
        "list_entry": "1000002",
        "listed_name": "The Inn",
        "listed_grade": "II*",
    }
    (row,) = rows(
        AERIAL,
        square,
        OBJECTID=7,
        LAYER="DITCH",
        PERIOD="NEOLITHIC\\BRONZE AGE",
        MONUMENT_TYPE="BOWL BARROW",
        EVIDENCE_1=None,
        HE_UID="999",
    )
    assert row.class_ == "trace.ditch"
    assert row.attrs == {
        "reference": "999",
        "site_type": "bowl barrow",
        "period": "neolithic; bronze age",
    }


def test_a_missing_page_is_an_error(local: LocalStore) -> None:
    layer, key = LAYERS[MONUMENTS], "source/he/scheduled_monuments/2027-01-01/000000.json"
    path = local.path(key)
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"features": [], "properties": {"exceededTransferLimit": True}}))
    task = observe_task(layer, "2027-01-01", parse_tile("SU14SW"), [key])
    with pytest.raises(Exception, match="pages are missing at the end"):
        run_task(task, LayeredStore(local))
