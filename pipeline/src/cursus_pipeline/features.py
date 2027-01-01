"""Mirroring GeoJSON feature services, which give their answers in pages.

Each page is a source object of its own, named by the position of its first feature. The next page
starts where the last one ended, however many features that was, so a service that sends fewer
than it was asked for is still read to the end.
"""

import math
from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any

from cursus_pipeline.errors import IngestError
from cursus_pipeline.fetching import ServiceError, read_json
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest

MAX_PAGE_BYTES = 50_000_000
MAX_PAGES = 200
# Metres. The services match boxes loosely: features 6 mm outside one have been seen.
BOX_TOLERANCE = 1.0
CRS_NAMES = frozenset({"urn:ogc:def:crs:EPSG::27700", "EPSG:27700"})

OGL = "OGL-UK-3.0"


@dataclass(frozen=True)
class Schema:
    """What features must look like. Extra properties are fine, missing ones are not."""

    properties: frozenset[str]
    # Counted for the record, by value.
    classes: str
    # A property that names the release, and its value for the release being mirrored.
    release: tuple[str, str] | None = None
    # What comes before the number in a feature's id.
    id_prefix: str = ""


@dataclass(frozen=True)
class Page:
    ids: frozenset[str]
    more: bool
    # Features in the whole result, if the service says.
    matched: int | None
    details: dict[str, Json]


def ingest_pages(
    *,
    name: str,
    identity: Mapping[str, Json],
    destination: str,
    fetch: Callable[[int, Path], Mapping[str, Json]],
    read: Callable[[int, Path], Page],
    store: LayeredStore,
    verify: bool = False,
) -> list[Result]:
    """Mirror every page of one query. Pages already in the store are not fetched again.

    `fetch` and `read` are given the position of the page's first feature. `destination` must have
    a placeholder for it, `start`.
    """
    results: list[Result] = []
    keys: list[str] = []
    start = 0

    def validate(path: Path) -> dict[str, Json]:
        page = read(start, path)
        if results:
            expected = results[0].record["details"]["matched"]
            if page.matched != expected:
                raise IngestError(
                    f"the result changed while it was being paged: it had {expected} features "
                    f"and now has {page.matched}"
                )
            position = 0
            for key, result in zip(keys, results, strict=True):
                if repeated := page.ids & read(position, store.local_path(key)).ids:
                    raise IngestError(
                        f"{len(repeated)} features are on two pages, so others may be missing"
                    )
                position += result.record["details"]["returned"]
        return page.details

    for _ in range(MAX_PAGES):
        task = Ingest(
            name=name,
            identity={**identity, "start": start},
            destination=destination,
            fetch=partial(fetch, start),
            validate=validate,
        )
        result = run_ingest(task, store, verify=verify)
        results.append(result)
        keys.append(task.output)
        details = result.record["details"]
        if not details["more"]:
            return results
        start += details["returned"]
    raise IngestError(f"there are more than {MAX_PAGES} pages")


def read_collection(path: Path) -> dict[str, Any]:
    body = read_json(path)
    if body.get("type") != "FeatureCollection" or not isinstance(body.get("features"), list):
        raise ServiceError(
            f"the response has changed shape: not a feature collection but {sorted(body)}"
        )
    return body


def check_features(
    body: Mapping[str, Any], place: str, edges: tuple[int, int, int, int], schema: Schema
) -> dict[str, Json]:
    """Check every feature of a collection, and describe them for the record.

    `place` is what the query was for, and `edges` are the west, south, east and north of it.
    """
    features = body["features"]
    try:
        # The Environment Agency's service gives no coordinate system when there are no features.
        if features or body["crs"] is not None:
            crs = body["crs"]["properties"]["name"]
            if crs not in CRS_NAMES:
                raise ServiceError(f"the coordinate system is {crs}, not EPSG:27700")
        ids = set()
        classes: Counter[str] = Counter()
        west, south, east, north = edges
        box = (
            west - BOX_TOLERANCE,
            south - BOX_TOLERANCE,
            east + BOX_TOLERANCE,
            north + BOX_TOLERANCE,
        )
        extent = (math.inf, math.inf, -math.inf, -math.inf)
        for feature in features:
            identifier, properties = str(feature["id"]), feature["properties"]
            if feature["type"] != "Feature" or not identifier.startswith(schema.id_prefix):
                raise ValueError(f"unexpected feature {identifier}")
            if identifier in ids:
                raise ValueError(f"feature {identifier} is there twice")
            ids.add(identifier)
            if missing := schema.properties - properties.keys():
                raise ValueError(f"{identifier} has no {', '.join(sorted(missing))}")
            if schema.release and properties[schema.release[0]] != schema.release[1]:
                raise ServiceError(
                    f"{identifier} is from release {properties[schema.release[0]]!r}, not "
                    f"{schema.release[1]!r}: the service has a new one, which needs adding here"
                )
            classes[str(properties[schema.classes])] += 1
            bounds = _bounds(feature["geometry"])
            if not _overlap(bounds, box):
                raise ServiceError(f"{identifier} is at {bounds}, outside {place}")
            extent = _union(extent, bounds)
    except (KeyError, TypeError, ValueError) as error:
        raise ServiceError(
            f"the response has changed shape ({type(error).__name__}: {error})"
        ) from error
    return {
        "epsg": 27700,
        "bounds": list(extent) if features else None,
        "classes": dict(sorted(classes.items())),
    }


def feature_ids(body: Mapping[str, Any]) -> frozenset[str]:
    return frozenset(str(feature["id"]) for feature in body["features"])


type Bounds = tuple[float, float, float, float]


def _bounds(geometry: Mapping[str, Any]) -> Bounds:
    kind, coordinates = geometry["type"], geometry["coordinates"]
    points: Iterable[list[float]]
    match kind:
        case "Polygon":
            points = (point for ring in coordinates for point in ring)
        case "MultiPolygon":
            points = (point for polygon in coordinates for ring in polygon for point in ring)
        case "MultiPoint":
            points = coordinates
        case _:
            raise ValueError(f"unexpected geometry {kind}")
    xs, ys = zip(*((point[0], point[1]) for point in points), strict=True)
    bounds = (min(xs), min(ys), max(xs), max(ys))
    if not all(math.isfinite(edge) for edge in bounds):
        raise ValueError("a coordinate is not a finite number")
    return bounds


def _overlap(one: Bounds, other: Bounds) -> bool:
    return one[0] <= other[2] and one[2] >= other[0] and one[1] <= other[3] and one[3] >= other[1]


def _union(one: Bounds, other: Bounds) -> Bounds:
    return (
        min(one[0], other[0]),
        min(one[1], other[1]),
        max(one[2], other[2]),
        max(one[3], other[3]),
    )
