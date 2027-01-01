"""Mirror Historic England's open data: the National Heritage List and its aerial mapping.

The list is corrected every day and has no releases, so a snapshot is named by the day that it was
fetched. Each layer is fetched for the whole area at once, about 50 MB in all, so that no two
tiles can have different states of it.
"""

import re
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any

from cursus_pipeline import arcgis
from cursus_pipeline.features import Schema, ingest_pages
from cursus_pipeline.fetching import Fetcher, ServiceError
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Json, Result
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH

TASK_NAME = "historic-england"
SERVICES = "https://services-eu1.arcgis.com/ZOdPfBS3aqqDYPUQ/arcgis/rest/services"
NHLE = "National_Heritage_List_for_England_NHLE_v02_VIEW"
AREA = (AREA_EAST[0], AREA_NORTH[0], AREA_EAST[1], AREA_NORTH[1])


@dataclass(frozen=True)
class Layer:
    """A layer of a service, and the product that it is mirrored as."""

    product: str
    service: str
    number: int
    # What the service calls it, as layers can be given other numbers.
    title: str
    schema: Schema
    fields: str = "*"

    def place(self, snapshot: str) -> str:
        """Where its pages are."""
        return f"source/he/{self.product}/{snapshot}"


def _listed(grade: str) -> Schema:
    return Schema(frozenset({"ListEntry", "Name", grade, "AmendDate"}), classes=grade)


MONUMENTS = Layer(
    "scheduled_monuments",
    NHLE,
    6,
    "Scheduled Monuments",
    Schema(frozenset({"ListEntry", "Name", "SchedDate", "AmendDate"}), classes="CaptureScale"),
)
LISTED = Layer("listed_buildings", NHLE, 0, "Listed Building points", _listed("Grade"))
# Most of its many fields are numbers of records kept by others.
AERIAL = Layer(
    "aerial_mapping",
    "HE_AIM_data",
    0,
    "Detailed_Mapping",
    Schema(
        frozenset({"LAYER", "PERIOD", "MONUMENT_TYPE", "EVIDENCE_1", "HE_UID"}), classes="LAYER"
    ),
    fields="OBJECTID,LAYER,project,PERIOD,MONUMENT_TYPE,EVIDENCE_1,SOURCE_1,EVIDENCE_2,SOURCE_2,"
    "HE_UID",
)
# Nothing is made from the last three yet.
LAYERS = (
    MONUMENTS,
    LISTED,
    AERIAL,
    Layer("parks_and_gardens", NHLE, 7, "Parks and Gardens", _listed("Grade")),
    Layer(
        "battlefields",
        NHLE,
        8,
        "Battlefields",
        Schema(frozenset({"ListEntry", "Name"}), classes="CaptureScale"),
    ),
    Layer(
        "world_heritage_sites",
        NHLE,
        10,
        "World Heritage Sites",
        Schema(frozenset({"ListEntry", "Name", "Notes"}), classes="Notes"),
    ),
)


def choose_date(store: LayeredStore, *, refresh: bool = False) -> str:
    """The day of the latest snapshot, or today if there is none or one is wanted."""
    today = datetime.now(UTC).date().isoformat()
    if refresh:
        return today
    within = f"source/he/{MONUMENTS.product}"
    matches = (
        re.fullmatch(rf"{within}/(\d{{4}}-\d\d-\d\d)/\d+\.json", info.key)
        for info in store.list(within)
    )
    return max((match[1] for match in matches if match), default=today)


def ingest(
    layer: Layer, date: str, fetcher: Fetcher, store: LayeredStore, *, verify: bool = False
) -> list[Result]:
    """Mirror a layer for the whole area."""
    where = f"{layer.title} for the whole area"
    url = f"{SERVICES}/{layer.service}/FeatureServer/{layer.number}"

    def check(described: Mapping[str, Any]) -> None:
        if described.get("name") != layer.title:
            raise ServiceError(f"{url} is now {described.get('name')!r}, not {layer.title!r}")

    def fetch(start: int, path: Path) -> dict[str, Json]:
        return arcgis.fetch_page(
            fetcher,
            url,
            where,
            AREA,
            start,
            path,
            key="OBJECTID",
            check=check,
            outFields=layer.fields,
            # To the millimetre, which makes the aerial mapping much smaller.
            geometryPrecision="3",
        )

    return ingest_pages(
        name=TASK_NAME,
        identity={"source": "he", "product": layer.product, "retrieval_date": date},
        destination="source/{source}/{product}/{retrieval_date}/{start:06}.json",
        fetch=fetch,
        read=partial(arcgis.read_page, where, AREA, layer.schema, "the day that it was fetched"),
        store=store,
        verify=verify,
    )
