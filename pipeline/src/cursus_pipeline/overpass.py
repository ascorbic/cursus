"""Mirror OpenStreetMap features, one snapshot per tile, through the Overpass API.

This is for a look at a tile as it is today. The service is shared and meant for small queries, so
the whole area comes from extracts instead: see `geofabrik.py`.

OpenStreetMap has no releases, so a snapshot is named by the day it was taken. A tile that already
has one keeps it until a new one is asked for.
"""

import math
import re
from collections import Counter
from collections.abc import Iterator
from datetime import UTC, datetime
from functools import cache, partial
from pathlib import Path
from typing import Any

from cursus_pipeline.fetching import Fetcher, ServiceError, TransientError, read_json
from cursus_pipeline.osgb import to_degrees
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest
from cursus_pipeline.tiles import Tile

TASK_NAME = "overpass"
# The name that records have always had.
RECORD_NAME = "openstreetmap"
SERVICE = "https://overpass-api.de/api/interpreter"
STATUS = "https://overpass-api.de/api/status"
LICENCE = "ODbL-1.0"
ATTRIBUTION = "© OpenStreetMap contributors"

# The physical features of the land, and what bounds them. Routes, addresses, shops and
# administrative areas are left out. Nothing is filtered by value: a proposed road is mirrored
# like any other, for a later stage to drop.
KEYS = (
    "aeroway",
    "barrier",
    "building",
    "building:part",
    "highway",
    "historic",
    "landuse",
    "leisure",
    "man_made",
    "military",
    "natural",
    "power",
    "railway",
    "waterway",
)
# What goes on at a place. Only extracts are read for these: Overpass is not asked, as that would
# make every mirrored response out of date, so from there only what has one of KEYS too is seen.
PLACE_KEYS = ("amenity", "craft", "healthcare", "office", "shop", "tourism")
# Part of every key and identity. Raise it with any change to the query.
QUERY_VERSION = "features-v1"

# The service asks clients to back off when it is busy. Requests are only ever made one at a time,
# and each waits this long first, so that even separate runs in a loop are spread out.
PAUSE = 15.0
ATTEMPTS = 6
FIRST_DELAY = 30.0
LONGEST_DELAY = 600.0
SERVER_SECONDS = 180
# Every feature of the first tile, including bus routes, is 17 MB.
MAX_BYTES = 100_000_000
MAX_STATUS_BYTES = 100_000
BUSY = re.compile(r"timed out|too busy|rate_limited|Dispatcher_Client", re.IGNORECASE)


@cache
def tile_box(tile: Tile, margin: int = 0) -> tuple[float, float, float, float]:
    """South, west, north and east in degrees of the smallest box that holds a tile, and a margin
    of some metres around it.

    Grid lines are not quite parallels and meridians, so the box reaches slightly outside the
    tile. Points along the edges are included because the edges curve, and the result is rounded
    outwards to about a metre.
    """
    west, south, east, north = tile.bounds
    west, south, east, north = west - margin, south - margin, east + margin, north + margin
    steps = (*range(0, east - west, 250), east - west)
    edge = [
        *((west + step, south) for step in steps),
        *((west + step, north) for step in steps),
        *((west, south + step) for step in steps),
        *((east, south + step) for step in steps),
    ]
    longitudes, latitudes = to_degrees(
        eastings=[point[0] for point in edge], northings=[point[1] for point in edge]
    )
    return (
        math.floor(min(latitudes) * 1e5) / 1e5,
        math.floor(min(longitudes) * 1e5) / 1e5,
        math.ceil(max(latitudes) * 1e5) / 1e5,
        math.ceil(max(longitudes) * 1e5) / 1e5,
    )


def query(tile: Tile) -> str:
    box = ",".join(f"{edge:.5f}" for edge in tile_box(tile))
    selection = "".join(f'nwr["{key}"];' for key in KEYS)
    return f"[out:json][timeout:{SERVER_SECONDS}][bbox:{box}];({selection});out meta geom;"


def choose_date(tile: Tile, store: LayeredStore, *, refresh: bool = False) -> str:
    """The day of the latest snapshot of a tile, or today if there is none or one is wanted."""
    today = datetime.now(UTC).date().isoformat()
    if refresh:
        return today
    pattern = rf"source/osm/overpass/{QUERY_VERSION}/(\d{{4}}-\d\d-\d\d)/{tile.os_name}\.json"
    matches = (
        re.fullmatch(pattern, info.key)
        for info in store.list(f"source/osm/overpass/{QUERY_VERSION}")
    )
    return max((match[1] for match in matches if match), default=today)


def ingest(
    tile: Tile, date: str, fetcher: Fetcher, store: LayeredStore, *, verify: bool = False
) -> Result:
    task = Ingest(
        name=RECORD_NAME,
        identity={
            "source": "osm",
            "service": "overpass",
            "query": QUERY_VERSION,
            "retrieval_date": date,
            "tile": tile.os_name,
        },
        destination="source/{source}/{service}/{query}/{retrieval_date}/{tile}.json",
        fetch=partial(_fetch, tile, fetcher),
        validate=partial(validate, tile),
    )
    return run_ingest(task, store, verify=verify)


def _fetch(tile: Tile, fetcher: Fetcher, path: Path) -> dict[str, Json]:
    text = query(tile)

    def request(deadline: float) -> dict[str, Json]:
        _wait_for_a_turn(fetcher, path, deadline)
        retrieval = fetcher.download(
            SERVICE, path, limit=MAX_BYTES, deadline=deadline, form={"data": text}
        )
        try:
            _read(path)
        except TransientError:
            raise
        except ServiceError as error:
            if BUSY.search(str(error)):
                raise TransientError(str(error)) from error
            raise
        return {**retrieval, "query": text}

    return fetcher.retry(
        request,
        f"fetch OpenStreetMap for {tile.os_name}",
        attempts=ATTEMPTS,
        first_delay=FIRST_DELAY,
        longest_delay=LONGEST_DELAY,
    )


def _wait_for_a_turn(fetcher: Fetcher, path: Path, deadline: float) -> None:
    """Pause, and then go on only if the service has a slot free for this address."""
    fetcher.pause(PAUSE)
    fetcher.download(STATUS, path, limit=MAX_STATUS_BYTES, deadline=deadline)
    text = path.read_text("utf-8", "replace")
    if re.search(r"^Rate limit: 0$|^[1-9]\d* slots? available now", text, re.MULTILINE):
        return
    if waits := re.findall(r"^Slot available after: .*, in (-?\d+) seconds", text, re.MULTILINE):
        # The service counts in whole seconds.
        raise TransientError("the service has no free slot", max(1.0, min(map(float, waits)) + 1))
    raise TransientError(f"the service does not say that it has a free slot: {text[:200]!r}")


def _read(path: Path) -> dict[str, Any]:
    body = read_json(path)
    # If a query fails part of the way, what was found so far is sent with a status of 200.
    if remark := body.get("remark"):
        raise ServiceError(f"the service did not finish: {remark}")
    return body


def validate(tile: Tile, path: Path) -> dict[str, Json]:
    body = _read(path)
    box = tile_box(tile)
    counts: Counter[str] = Counter()
    keys: Counter[str] = Counter()
    seen = set()
    try:
        data_time = datetime.fromisoformat(body["osm3s"]["timestamp_osm_base"])
        if data_time.tzinfo is None:
            raise ValueError("the data timestamp has no time zone")
        for element in body["elements"]:
            kind, name = element["type"], f"{element['type']}/{element['id']}"
            if kind not in {"node", "way", "relation"}:
                raise ValueError(f"unexpected element {name}")
            if name in seen:
                raise ValueError(f"{name} is there twice")
            seen.add(name)
            if missing := {"version", "timestamp", "changeset"} - element.keys():
                raise ValueError(f"{name} has no {', '.join(sorted(missing))}")
            tags = element["tags"]
            if not (found := [key for key in KEYS if key in tags]):
                raise ValueError(f"{name} has none of the tags asked for")
            _check_geometry(element, name)
            if not _overlap(_bounds(element), box):
                raise ServiceError(f"{name} is outside {tile.os_name}")
            counts[kind] += 1
            keys.update(found)
    except (KeyError, TypeError, ValueError) as error:
        raise ServiceError(
            f"the response has changed shape ({type(error).__name__}: {error})"
        ) from error
    if not seen:
        raise ServiceError(f"there is nothing in {tile.os_name}, which is not believable")
    return {
        "data_timestamp": body["osm3s"]["timestamp_osm_base"],
        "epsg": 4326,
        "returned": len(seen),
        "elements": dict(sorted(counts.items())),
        "classes": dict(sorted(keys.items())),
        "edition_basis": "the retrieval date, because the service has no releases",
        "licence": LICENCE,
        "attribution": ATTRIBUTION,
    }


def _check_geometry(element: dict[str, Any], name: str) -> None:
    if element["type"] == "way" and len(element["geometry"]) != len(element["nodes"]):
        raise ValueError(f"{name} does not have a position for every node")
    if element["type"] == "relation":
        for member in element["members"]:
            if member["type"] == "way" and not member["geometry"]:
                raise ValueError(f"{name} has a member without a geometry")
    if not all(
        math.isfinite(point["lat"]) and math.isfinite(point["lon"]) for point in _points(element)
    ):
        raise ValueError(f"{name} has a coordinate that is not a finite number")


def _points(element: dict[str, Any]) -> Iterator[dict[str, float]]:
    if element["type"] == "node":
        yield element
    elif element["type"] == "way":
        yield from element["geometry"]


def _bounds(element: dict[str, Any]) -> tuple[float, float, float, float]:
    if element["type"] == "node":
        return element["lat"], element["lon"], element["lat"], element["lon"]
    edges = element["bounds"]
    return edges["minlat"], edges["minlon"], edges["maxlat"], edges["maxlon"]


def _overlap(
    one: tuple[float, float, float, float], other: tuple[float, float, float, float]
) -> bool:
    return one[0] <= other[2] and one[2] >= other[0] and one[1] <= other[3] and one[3] >= other[1]
