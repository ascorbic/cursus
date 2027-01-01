"""Mirror the Forestry Commission's National Forest Inventory from its ArcGIS feature service."""

from collections.abc import Mapping
from functools import partial
from pathlib import Path
from typing import Any

from cursus_pipeline import arcgis
from cursus_pipeline.features import Schema, ingest_pages
from cursus_pipeline.fetching import Fetcher, ServiceError
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Json, Result
from cursus_pipeline.tiles import Tile

TASK_NAME = "forest-inventory"
LAYER = (
    "https://services2.arcgis.com/mHXjwgl3OARRqqD4/arcgis/rest/services/"
    "National_Forest_Inventory_England_2025/FeatureServer/0"
)
# The layer's name ends with the date of the release behind it. A new one needs adding here.
LAYER_NAME = "NFI_England_IFT_Data_20260909"
EDITION = "2025-20260909"
SCHEMA = Schema(frozenset({"FID", "CATEGORY", "IFT_IOA", "Area_Ha"}), classes="IFT_IOA")


def ingest(
    tile: Tile, fetcher: Fetcher, store: LayeredStore, *, verify: bool = False
) -> list[Result]:
    return ingest_pages(
        name=TASK_NAME,
        identity={
            "source": "fc",
            "product": "national_forest_inventory_england",
            "edition": EDITION,
            "tile": tile.os_name,
        },
        destination="source/{source}/{product}/{edition}/{tile}/{start:06}.json",
        fetch=partial(_fetch, tile, fetcher),
        read=partial(
            arcgis.read_page,
            tile.os_name,
            tile.bounds,
            SCHEMA,
            "the service's year and the date in the name of its layer",
        ),
        store=store,
        verify=verify,
    )


def _fetch(tile: Tile, fetcher: Fetcher, start: int, path: Path) -> dict[str, Json]:
    return arcgis.fetch_page(
        fetcher,
        LAYER,
        f"the inventory for {tile.os_name}",
        tile.bounds,
        start,
        path,
        key="FID",
        check=_check_release,
    )


def _check_release(layer: Mapping[str, Any]) -> None:
    if layer.get("name") != LAYER_NAME:
        raise ServiceError(
            f"the layer is {layer.get('name')!r}, not {LAYER_NAME!r}: the service has a new "
            "release, which needs adding here"
        )
