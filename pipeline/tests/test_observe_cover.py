"""Reading the layers of cover out of their mirrored pages."""

import json
from typing import Any

import pytest
import shapely
import synthetic

from cursus_pipeline import tables
from cursus_pipeline.errors import TaskError
from cursus_pipeline.observe_cover import (
    COVER_LAYERS,
    CROPS,
    HABITATS,
    LAND_COVER,
    WOODS,
    Period,
    mirrored_pages,
    observations,
    observe_task,
    survey_period,
)
from cursus_pipeline.observe_osm import table_key
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tables import Notes, Observation
from cursus_pipeline.tasks import Json, run_task
from cursus_pipeline.tiles import Tile

EAST, WEST = synthetic.EAST, synthetic.WEST
PINS = {
    "habitat": "2026-09",
    "landcover": "2022-23",
    "crops": "2025",
    "woods_nfi": "2025-20260909",
}


@pytest.fixture
def store(local: LocalStore) -> LayeredStore:
    for tile in (WEST, EAST):
        for key, body in synthetic.cover_pages(tile).items():
            synthetic.put(local, key, json.dumps(body).encode())
    return LayeredStore(local)


def observe(
    store: LayeredStore, name: str, tile: Tile, table: str = "observations"
) -> tuple[dict[str, Observation], dict[str, Json]]:
    layer, pin = COVER_LAYERS[name], PINS[name]
    pages = mirrored_pages(store, layer, pin, [WEST, EAST])
    result = run_task(observe_task(layer, pin, tile, pages), store)
    rows = tables.read(store.local_path(table_key(name, pin, tile, table)), Observation)
    return {row.obs_id: row for row in rows}, result.record["details"]


def test_every_class_is_in_the_vocabulary() -> None:
    for role, classes in (
        ("cover", {*HABITATS.values(), *LAND_COVER.values(), *WOODS.values(), "cover.other"}),
        ("crop", {*CROPS.values(), "crop.other"}),
    ):
        for class_ in classes:
            tables.check_class(role, class_, "test")
    assert COVER_LAYERS.keys() == PINS.keys()


def test_each_layer_is_read_into_the_same_rows(store: LayeredStore) -> None:
    habitat = observe(store, "habitat", EAST)[0]["habitat:INVENTED_1"]
    assert (habitat.role, habitat.class_) == ("cover", "cover.grassland.chalk")
    assert (habitat.observed_from, habitat.observed_to) == ("1996", "1997")
    assert (habitat.source_version, habitat.retrieved) == ("2026-09", synthetic.SNAPSHOT)
    assert habitat.tags["primsource"] == "An Invented Survey 1996-97 (LCGRA)"

    land = observe(store, "landcover", WEST)[0]["landcover:INVENTED_1"]
    assert (land.class_, land.attrs["reliability"]) == ("cover.built_up", "High")

    crop = observe(store, "crops", WEST)[0]["crops:INVENTED_0_0"]
    assert (crop.role, crop.class_) == ("crop", "crop.wheat.winter")
    assert crop.attrs == {"value": "AC66", "probability": 0.5}

    woods, details = observe(store, "woods_nfi", WEST)
    assert [row.class_ for row in woods.values()] == ["cover.wood.broadleaved"]
    assert woods["woods_nfi:1"].retrieved is None
    # The clearing is not a wood.
    assert details["notes"] == {"woods_nfi features that are not cover": 1}
    for row in (habitat, land, crop, *woods.values()):
        tables.check_class(row.role, row.class_, row.obs_id)
        tables.check_attributes(row.attrs, row.obs_id)


def test_what_crosses_an_edge_is_owned_once_and_touches_both(store: LayeredStore) -> None:
    west, east = (observe(store, "crops", tile)[0] for tile in (WEST, EAST))
    assert not west.keys() & east.keys()
    near = [observe(store, "crops", tile, "touches")[0] for tile in (WEST, EAST)]
    shared = near[0].keys() & near[1].keys()
    assert shared and all(near[0][name] == near[1][name] for name in shared)


def test_a_layer_is_mirrored_only_if_every_place_was_asked(store: LayeredStore) -> None:
    """The land cover map is in zones, and a tile could be in any of them."""
    layer = COVER_LAYERS["landcover"]
    assert mirrored_pages(store, layer, "2022-23", [WEST, EAST]).keys() == {WEST, EAST}
    assert mirrored_pages(store, layer, "2021", [WEST, EAST]) == {}
    place = layer.places("2022-23", EAST)[3]
    store.local.path(f"{place}/000000.json").unlink()
    assert mirrored_pages(store, layer, "2022-23", [WEST, EAST]).keys() == {WEST}


def split(store: LayeredStore, count: int) -> tuple[str, str]:
    """Put the crop map of the west tile in two pages."""
    (place,) = COVER_LAYERS["crops"].places("2025", WEST)
    first, second = f"{place}/000000.json", f"{place}/{count:06}.json"
    path = store.local.path(first)
    body = json.loads(path.read_text())
    features = body["features"]
    for key, part in ((first, features[:count]), (second, features[count:])):
        page = {**body, "features": part, "numberReturned": len(part)}
        synthetic.put(store.local, key, json.dumps(page).encode())
    return first, second


def test_pages_are_read_to_the_end(store: LayeredStore) -> None:
    whole, _ = observe(store, "crops", WEST)
    _, second = split(store, 10)
    assert observe(store, "crops", WEST)[0] == whole
    path = store.local.path(second)
    path.rename(path.with_name("000011.json"))
    with pytest.raises(TaskError, match="pages are missing before"):
        observe(store, "crops", WEST)
    path.with_name("000011.json").unlink()
    with pytest.raises(TaskError, match="pages are missing at the end"):
        observe(store, "crops", WEST)


def test_new_values_and_bad_shapes_are_counted() -> None:
    def feature(points: list[tuple[float, float]], kind: str, number: int) -> dict[str, Any]:
        return {
            "geometry": shapely.Polygon(points).__geo_interface__,
            "properties": {"uid": number, "mainhabs": kind, "primsource": None},
        }

    notes = Notes()
    bow_tie = [(0.0, 0.0), (10.0, 10.0), (10.0, 0.0), (0.0, 10.0)]
    flat = [(0.0, 0.0), (10.0, 0.0), (5.0, 0.0)]
    body = {
        "features": [
            feature([(x + 410_000, y + 140_000) for x, y in points], kind, number)
            for number, (points, kind) in enumerate([(bow_tie, "Ponds"), (bow_tie, "New"),
                                                     (flat, "Ponds")])
        ]
    }  # fmt: skip
    rows = list(observations(COVER_LAYERS["habitat"], "1", body, notes))
    assert [row.class_ for row in rows] == ["cover.water", "cover.other"]
    assert all(row.geometry.is_valid and row.geometry.area == 50 for row in rows)
    assert notes.counts == {
        "habitat value 'New' has no class": 1,
        "habitat features without an area": 1,
    }


@pytest.mark.parametrize(
    ("survey", "start", "end"),
    [
        ("NVC Vegetation Survey of Salisbury Plain Training Area 1996-97 (LCGRA)", "1996", "1997"),
        ("Botanical survey outside the MOD areas 1989-1990 (LCGRA)", "1989", "1990"),
        ("Higher Level Stewardship 2014 (LCGRA)", "2014", "2014"),
        ("Higher Level Stewardship (GQSIG)", None, None),
        # Nothing says when this one ended.
        ("Phase 2 Surveys 1979 - Present Day (LCGRA)", None, None),
        ("", None, None),
    ],
)
def test_survey_years(survey: str, start: str | None, end: str | None) -> None:
    found = survey_period(survey)
    assert found == Period(start, end, found.basis)
    assert (found.basis == "unknown") == (start is None)
