"""Mirror habitat, crop and tree polygons from the Environment Agency's Web Feature Services.

Each dataset is pinned to one release. When a publisher moves on, add the new release here: it
gets keys of its own, and what is already mirrored stays as it is.
"""

from dataclasses import dataclass
from functools import partial
from pathlib import Path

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
from cursus_pipeline.fetching import Fetcher, ServiceError
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Json, Result
from cursus_pipeline.tiles import Tile

SERVICE = "https://environment.data.gov.uk/spatialdata"
# The services allow 300,000, but smaller pages keep memory use low and a retry cheap.
PAGE_SIZE = 5_000


@dataclass(frozen=True)
class Dataset:
    """One release of a dataset.

    `source` and `product` are segments of its keys. `edition` is the release, and
    `edition_basis` is how we know. Every layer is asked about every tile, and an answer of
    nothing is stored too, so the store shows which layers were asked.
    """

    name: str
    source: str
    product: str
    edition: str
    edition_basis: str
    service: str
    namespace: str
    layers: tuple[str, ...]
    # A property unique to each feature. Without an order, pages could overlap or leave gaps.
    sort_by: str
    properties: frozenset[str]
    classes: str
    release: tuple[str, str] | None = None

    def url(self, layer: str, tile: Tile, start: int) -> str:
        parameters = {
            "service": "WFS",
            "version": "2.0.0",
            "request": "GetFeature",
            "typeNames": f"{self.namespace}:{layer}",
            "srsName": "EPSG:27700",
            "bbox": ",".join(map(str, tile.bounds)) + ",urn:ogc:def:crs:EPSG::27700",
            "outputFormat": "application/json",
            "sortBy": self.sort_by,
            "count": str(PAGE_SIZE),
            "startIndex": str(start),
        }
        return f"{SERVICE}/{self.service}/wfs?{httpx.QueryParams(parameters)}"


PRIORITY_HABITATS = Dataset(
    name="priority-habitats",
    source="ne",
    product="priority_habitats_inventory",
    edition="2026-09",
    edition_basis="the version property of every feature, which is Sept_26",
    service="priority-habitat-inventory-england",
    namespace="dataset-92b43165-0dd0-4e69-a712-1e49bb5aa0d0",
    layers=("Priority_Habitat_Inventory_England",),
    sort_by="uid",
    properties=frozenset({"uid", "mainhabs", "habcodes", "primsource", "areaha", "version"}),
    classes="mainhabs",
    release=("version", "Sept_26"),
)
LIVING_ENGLAND = Dataset(
    name="living-england",
    source="ne",
    product="living_england",
    edition="2022-23",
    edition_basis="the names of the service and its layers",
    service="living-england-2022-23",
    namespace="dataset-042f14b2-3076-420d-b604-9657c0398fae",
    layers=tuple(f"Living_England_2022_2023_Zone_{zone}" for zone in range(1, 14)),
    sort_by="globalid",
    properties=frozenset({"segid", "prmry_h", "relblty", "mdl_hbs", "mdl_prb", "globalid"}),
    classes="prmry_h",
)
CROP_MAP = Dataset(
    name="crop-map",
    source="rpa",
    product="crop_map_of_england",
    edition="2025",
    edition_basis="the name of the service",
    service="crop-map-of-england-2025",
    namespace="dataset-04dc895b-e25d-485d-9b0c-d912a0259da8",
    layers=("Prediction",),
    sort_by="cromeid",
    properties=frozenset({"cromeid", "lucode", "prob", "county"}),
    classes="lucode",
)
TREES_OUTSIDE_WOODLAND = Dataset(
    name="trees-outside-woodland",
    source="fr",
    product="trees_outside_woodland",
    edition="v2",
    edition_basis="the names of the service and its layers",
    service="national-trees-outside-woodland-map-v2",
    namespace="dataset-bcf02d42-7467-44f2-aa23-43819c9a3526",
    layers=("FR_TOW_V2_South_West", "FR_TOW_V2_South_East"),
    sort_by="tow_id",
    properties=frozenset({"tow_id", "woodland_type", "area_sq_m", "mean_height", "lidar_year"}),
    classes="woodland_type",
)


def ingest(
    dataset: Dataset,
    layer: str,
    tile: Tile,
    fetcher: Fetcher,
    store: LayeredStore,
    *,
    verify: bool = False,
) -> list[Result]:
    """Mirror every page of one layer for one tile."""
    return ingest_pages(
        name=dataset.name,
        identity={
            "source": dataset.source,
            "product": dataset.product,
            "edition": dataset.edition,
            "layer": layer,
            "tile": tile.os_name,
        },
        destination="source/{source}/{product}/{edition}/{layer}/{tile}/{start:06}.json",
        fetch=partial(_fetch, dataset, layer, tile, fetcher),
        read=partial(_read, dataset, layer, tile),
        store=store,
        verify=verify,
    )


def _fetch(
    dataset: Dataset, layer: str, tile: Tile, fetcher: Fetcher, start: int, path: Path
) -> dict[str, Json]:
    def request(deadline: float) -> dict[str, Json]:
        url = dataset.url(layer, tile, start)
        retrieval = fetcher.download(url, path, limit=MAX_PAGE_BYTES, deadline=deadline)
        read_collection(path)
        return retrieval

    return fetcher.retry(request, f"fetch {layer} for {tile.os_name} from feature {start}")


def _read(dataset: Dataset, layer: str, tile: Tile, start: int, path: Path) -> Page:
    body = read_collection(path)
    matched, returned = body.get("numberMatched"), len(body["features"])
    if type(matched) is not int or body.get("numberReturned") != returned:
        raise ServiceError(
            f"the response has changed shape: it says it has {body.get('numberReturned')} of "
            f"{matched} features, and has {returned}"
        )
    end = start + returned
    if end > matched or (end < matched and not returned):
        raise ServiceError(f"got {returned} features from {start}, out of {matched}")
    schema = Schema(dataset.properties, dataset.classes, dataset.release, f"{layer}.")
    return Page(
        ids=feature_ids(body),
        more=end < matched,
        matched=matched,
        details={
            "start": start,
            "returned": returned,
            "matched": matched,
            "more": end < matched,
            **check_features(body, tile.os_name, tile.bounds, schema),
            "edition_basis": dataset.edition_basis,
            "licence": OGL,
        },
    )
