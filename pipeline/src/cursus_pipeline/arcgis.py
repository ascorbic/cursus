"""Reading layers of ArcGIS feature services, a page of GeoJSON at a time.

Each page is checked against the service's own count, because one that is cut short need not say
so.
"""

from collections.abc import Callable, Mapping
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
    read_collection,
)
from cursus_pipeline.fetching import Fetcher, ServiceError, TransientError, read_json
from cursus_pipeline.tasks import Json

PAGE_SIZE = 1_000
MAX_ANSWER_BYTES = 1_000_000

type Edges = tuple[int, int, int, int]


def query_url(layer: str, edges: Edges, **extra: str) -> str:
    """The address of a query for what touches a box, in British National Grid."""
    parameters = {
        "where": "1=1",
        "geometry": ",".join(map(str, edges)),
        "geometryType": "esriGeometryEnvelope",
        "spatialRel": "esriSpatialRelIntersects",
        "inSR": "27700",
        "outSR": "27700",
        **extra,
    }
    return f"{layer}/query?{httpx.QueryParams(parameters)}"


def fetch_page(
    fetcher: Fetcher,
    layer: str,
    place: str,
    edges: Edges,
    start: int,
    path: Path,
    *,
    key: str,
    check: Callable[[Mapping[str, Any]], None],
    **options: str,
) -> dict[str, Json]:
    """Download the page that starts with a certain feature.

    `key` is the property that features are in order of. `check` is given the service's description
    of the layer, and raises if it is not the one expected. `options` go in the query.
    """

    def request(deadline: float) -> dict[str, Json]:
        described = _ask(fetcher, f"{layer}?f=json", deadline)
        check(described)
        count = _ask(fetcher, query_url(layer, edges, returnCountOnly="true", f="json"), deadline)
        matched = count.get("count")
        if type(matched) is not int:
            raise ServiceError(f"the count has changed shape: {count}")
        url = query_url(
            layer,
            edges,
            **{
                "outFields": "*",
                "orderByFields": key,
                "resultOffset": str(start),
                "resultRecordCount": str(PAGE_SIZE),
                "f": "geojson",
                **options,
            },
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
            "layer": described.get("name"),
            "editing_info": described.get("editingInfo"),
        }

    return fetcher.retry(request, f"fetch {place} from feature {start}")


def read_page(
    place: str, edges: Edges, schema: Schema, edition_basis: str, start: int, path: Path
) -> Page:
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
            **check_features(body, place, edges, schema),
            "edition_basis": edition_basis,
            "licence": OGL,
        },
    )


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
