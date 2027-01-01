"""Mirror the Forestry Commission's National Forest Inventory from its ArcGIS feature service."""

from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import httpx

from cursus_pipeline.features import (
    MAX_PAGE_BYTES,
    OGL,
    Page,
    Schema,
    check_features,
    feature_ids,
    ingest_pages,
    read_collection,
)
from cursus_pipeline.fetching import Fetcher, ServiceError, TransientError, read_json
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
PAGE_SIZE = 1_000
MAX_ANSWER_BYTES = 1_000_000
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
        read=partial(_read, tile),
        store=store,
        verify=verify,
    )


def query_url(tile: Tile, **extra: str) -> str:
    parameters = {
        "where": "1=1",
        "geometry": ",".join(map(str, tile.bounds)),
        "geometryType": "esriGeometryEnvelope",
        "spatialRel": "esriSpatialRelIntersects",
        "inSR": "27700",
        "outSR": "27700",
        **extra,
    }
    return f"{LAYER}/query?{httpx.QueryParams(parameters)}"


def _fetch(tile: Tile, fetcher: Fetcher, start: int, path: Path) -> dict[str, Json]:
    def request(deadline: float) -> dict[str, Json]:
        layer = _ask(fetcher, f"{LAYER}?f=json", deadline)
        if layer.get("name") != LAYER_NAME:
            raise ServiceError(
                f"the layer is {layer.get('name')!r}, not {LAYER_NAME!r}: the service has a new "
                "release, which needs adding here"
            )
        count = _ask(fetcher, query_url(tile, returnCountOnly="true", f="json"), deadline)
        matched = count.get("count")
        if type(matched) is not int:
            raise ServiceError(f"the count has changed shape: {count}")
        url = query_url(
            tile,
            outFields="*",
            orderByFields="FID",
            resultOffset=str(start),
            resultRecordCount=str(PAGE_SIZE),
            f="geojson",
        )
        retrieval = fetcher.download(url, path, limit=MAX_PAGE_BYTES, deadline=deadline)
        _check_error(read_json(path))
        body = read_collection(path)
        # The page does not say how many there are in all, only whether there are more.
        end = start + len(body["features"])
        if end > matched or _has_more(body) != (end < matched):
            raise ServiceError(
                f"the service counts {matched} features, but the page that ends at {end} says "
                f"there are {'' if _has_more(body) else 'no '}more"
            )
        return {
            **retrieval,
            "matched": matched,
            "layer": LAYER_NAME,
            "editing_info": layer.get("editingInfo"),
        }

    return fetcher.retry(request, f"fetch the inventory for {tile.os_name} from feature {start}")


def _ask(fetcher: Fetcher, url: str, deadline: float) -> dict[str, Any]:
    with TemporaryDirectory(prefix="cursus-") as directory:
        path = Path(directory) / "answer.json"
        fetcher.download(url, path, limit=MAX_ANSWER_BYTES, deadline=deadline)
        body: dict[str, Any] = read_json(path)
    _check_error(body)
    return body


def _check_error(body: dict[str, Any]) -> None:
    """ArcGIS reports its errors in JSON, with an HTTP status of 200."""
    if "error" not in body:
        return
    error = body["error"]
    code = error.get("code") if isinstance(error, dict) else None
    message = f"the service reported an error: {error}"
    if type(code) is int and (code in {408, 429} or code >= 500):
        raise TransientError(message)
    raise ServiceError(message)


def _has_more(body: dict[str, Any]) -> bool:
    return (body.get("properties") or {}).get("exceededTransferLimit") is True


def _read(tile: Tile, start: int, path: Path) -> Page:
    body = read_collection(path)
    returned, more = len(body["features"]), _has_more(body)
    if more and not returned:
        raise ServiceError("the service sent an empty page and says there are more")
    return Page(
        ids=feature_ids(body),
        more=more,
        matched=None,
        details={
            "start": start,
            "returned": returned,
            "matched": None,
            "more": more,
            **check_features(body, tile, SCHEMA),
            "edition_basis": "the service's year and the date in the name of its layer",
            "licence": OGL,
        },
    )
