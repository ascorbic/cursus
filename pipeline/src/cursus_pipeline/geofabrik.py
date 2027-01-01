"""Mirror OpenStreetMap for the whole area, from the extract of England that Geofabrik publishes.

There is a file for every day. A dated file never changes, so its date names the snapshot. User
names, user numbers and changeset numbers are left out of public extracts. Nothing here uses them.

England is far more than the area, but no smaller set of extracts has all of it: the counties are
cut along simplified boundaries, which do not meet. The extract is mirrored with its boundary, and
a tile that the boundary does not cover is not in the snapshot.
"""

import re
from collections import Counter
from collections.abc import Collection
from datetime import date, datetime, timedelta
from functools import cache, partial
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

import osmium
import shapely
from shapely.geometry.base import BaseGeometry

from cursus_pipeline.fetching import Fetcher, ServiceError, TransientError, check_status, md5_of
from cursus_pipeline.overpass import ATTRIBUTION, KEYS, LICENCE, PLACE_KEYS, tile_box
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tables import MARGIN
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest
from cursus_pipeline.tiles import Tile, area_tiles

TASK_NAME = "openstreetmap"
REGION = "england"
SERVICE = f"https://download.geofabrik.de/europe/united-kingdom/{REGION}"
# Starts the name of a snapshot that is made of an extract. One from Overpass is only a date. The
# region is in it because there were once snapshots of two counties, named `geofabrik-<date>`.
PREFIX = f"geofabrik-{REGION}-"

# The extract of 31 December 2026 is 1.7 GB.
MAX_BYTES = 4_000_000_000
MAX_CHECKSUM_BYTES = 1_000
MAX_BOUNDARY_BYTES = 1_000_000
# Long enough for 1.7 GB at 200 kB a second.
MAX_SECONDS = 3 * 3600.0


def is_extract(snapshot: str) -> bool:
    return snapshot.startswith(PREFIX)


def source_key(snapshot: str) -> str:
    """Where the extract of a snapshot is."""
    return f"source/osm/geofabrik/{snapshot.removeprefix(PREFIX)}/{REGION}.osm.pbf"


def boundary_key(snapshot: str) -> str:
    """Where the boundary that the extract of a snapshot is cut along is."""
    return source_key(snapshot).replace(".osm.pbf", ".poly")


def covered(snapshot: str, store: LayeredStore, tiles: Collection[Tile]) -> list[Tile]:
    """The tiles, of some, that a snapshot has whole, with the margin around them."""
    if not all(store.exists(key) for key in (source_key(snapshot), boundary_key(snapshot))):
        return []
    inside = read_boundary(store.local_path(boundary_key(snapshot)))
    shapely.prepare(inside)
    found = []
    for tile in tiles:
        south, west, north, east = tile_box(tile, MARGIN)
        if inside.covers(shapely.box(west, south, east, north)):
            found.append(tile)
    return found


def read_boundary(path: Path) -> BaseGeometry:
    """A boundary, from a file in the form that Osmosis defined: a name, and then rings of
    longitudes and latitudes, each with a name of its own and an END. A name that starts with an
    exclamation mark is that of a hole.

    It stays in degrees, because that of England goes further out to sea than the correction grid
    for British National Grid does."""
    lines = iter(path.read_text("utf-8").split("\n"))
    outer: list[BaseGeometry] = []
    holes: list[BaseGeometry] = []
    try:
        next(lines)
        while (name := next(lines).strip()) != "END":
            points = []
            while (line := next(lines).strip()) != "END":
                longitude, latitude = map(float, line.split())
                points.append((longitude, latitude))
            ring = shapely.Polygon(points)
            (holes if name.startswith("!") else outer).append(shapely.make_valid(ring))
    except (StopIteration, ValueError, shapely.errors.ShapelyError) as error:
        raise ServiceError(
            f"the boundary is not in the expected form ({type(error).__name__}: {error})"
        ) from error
    return shapely.union_all(outer).difference(shapely.union_all(holes))


def choose_date(fetcher: Fetcher, store: LayeredStore, *, refresh: bool = False) -> str:
    """The day of the latest extract in the store, or the latest published if there is none or
    it is wanted."""
    if not refresh:
        matches = (
            re.fullmatch(rf"source/osm/geofabrik/(\d{{4}}-\d\d-\d\d)/{REGION}\.osm\.pbf", info.key)
            for info in store.list("source/osm/geofabrik")
        )
        if days := [match[1] for match in matches if match]:
            return max(days)
    return _latest(fetcher)


def _latest(fetcher: Fetcher) -> str:
    """The date in the name of the file that "latest" redirects to."""

    def request(_: float) -> str:
        address = f"{SERVICE}/{REGION}-latest.osm.pbf"
        response = fetcher.client.head(address, follow_redirects=True)
        check_status(response)
        name = PurePosixPath(response.url.path).name
        if not (match := re.fullmatch(rf"{REGION}-(\d\d)(\d\d)(\d\d)\.osm\.pbf", name)):
            raise ServiceError(f"{address} leads to {name!r}, which has no date")
        return date(2000 + int(match[1]), int(match[2]), int(match[3])).isoformat()

    return fetcher.retry(request, f"find the latest extract of {REGION}")


def ingest(day: str, fetcher: Fetcher, store: LayeredStore, *, verify: bool = False) -> Result:
    task = Ingest(
        name=TASK_NAME,
        identity={
            "source": "osm",
            "service": "geofabrik",
            "extract_date": day,
            "region": REGION,
        },
        destination="source/{source}/{service}/{extract_date}/{region}.osm.pbf",
        fetch=partial(_fetch, day, fetcher),
        validate=partial(validate, day),
    )
    return run_ingest(task, store, verify=verify)


def ingest_boundary(
    day: str, fetcher: Fetcher, store: LayeredStore, *, verify: bool = False
) -> Result:
    """Mirror the boundary of the extract. Only the current one is published, so this belongs with
    the download of the extract."""

    def fetch(path: Path) -> dict[str, Json]:
        def request(deadline: float) -> dict[str, Json]:
            url = f"{SERVICE}/{REGION}.poly"
            return fetcher.download(url, path, limit=MAX_BOUNDARY_BYTES, deadline=deadline)

        return fetcher.retry(request, f"fetch the boundary of {REGION}")

    def check(path: Path) -> dict[str, Json]:
        boundary = read_boundary(path)
        if not boundary.area:
            raise ServiceError("the boundary has nothing in it")
        return {"epsg": 4326, "bounds": boundary.bounds, "licence": LICENCE}

    task = Ingest(
        name=TASK_NAME,
        identity={
            "source": "osm",
            "service": "geofabrik",
            "extract_date": day,
            "region": REGION,
            "part": "boundary",
        },
        destination="source/{source}/{service}/{extract_date}/{region}.poly",
        fetch=fetch,
        validate=check,
    )
    return run_ingest(task, store, verify=verify)


def _fetch(day: str, fetcher: Fetcher, path: Path) -> dict[str, Json]:
    name = f"{REGION}-{date.fromisoformat(day):%y%m%d}.osm.pbf"
    url = f"{SERVICE}/{name}"

    def request(deadline: float) -> dict[str, Json]:
        md5 = _published_md5(fetcher, url, name, deadline)
        retrieval = fetcher.download(url, path, limit=MAX_BYTES, deadline=deadline)
        if (digest := md5_of(path)) != md5:
            raise TransientError(f"the download is damaged: its MD5 is {digest}, not {md5}")
        return {**retrieval, "published_md5": md5}

    try:
        return fetcher.retry(
            request, f"fetch the OpenStreetMap extract {name}", max_seconds=MAX_SECONDS
        )
    except ServiceError as error:
        if isinstance(error.__cause__, ServiceError) and "HTTP 404" in str(error):
            raise ServiceError(
                f"{error}: Geofabrik keeps the files of the last week or so, of the first day of "
                "recent months and of each 1 January"
            ) from error
        raise


def _published_md5(fetcher: Fetcher, url: str, name: str, deadline: float) -> str:
    with TemporaryDirectory(prefix="cursus-") as directory:
        path = Path(directory) / "md5"
        fetcher.download(f"{url}.md5", path, limit=MAX_CHECKSUM_BYTES, deadline=deadline)
        text = path.read_text("utf-8", "replace")
    if not (match := re.fullmatch(rf"([0-9a-f]{{32}})  {re.escape(name)}\n?", text)):
        raise ServiceError(f"the checksum of {name} has changed shape: {text[:100]!r}")
    return match[1]


def validate(day: str, path: Path) -> dict[str, Json]:
    """Read a whole extract, and check that it is of its day and has what the pipeline reads.

    Whether ways have a position for every node is left to the task that cuts the extract, which
    only needs it in the area. To look at all of England would take a position for every node.
    """
    counts: Counter[str] = Counter()
    try:
        timestamp = check_header(path)
        for element in osmium.FileProcessor(path).with_filter(wanted()):
            if isinstance(element, osmium.osm.Changeset):
                raise ServiceError("the extract has changesets in it")
            kind = type(element).__name__.lower()
            if not element.version or element.timestamp.year < 2004:
                raise ServiceError(f"{kind}/{element.id} has no version or no timestamp")
            counts[kind] += 1
    except RuntimeError as error:
        raise ServiceError(f"the extract is not readable: {error}") from error
    # The files of a day are cut in the evening before it is over, or soon after.
    if abs(timestamp.date() - date.fromisoformat(day)) > timedelta(days=1):
        raise ServiceError(f"the extract is named for {day}, but its data is from {timestamp}")
    if counts.keys() != {"node", "way", "relation"}:
        raise ServiceError(f"the extract only has {dict(counts)}, which is not believable")
    return {
        "data_timestamp": timestamp.isoformat().replace("+00:00", "Z"),
        "epsg": 4326,
        "elements": dict(sorted(counts.items())),
        "edition_basis": "the date in the name of the file",
        "licence": LICENCE,
        "attribution": ATTRIBUTION,
    }


def wanted() -> osmium.filter.KeyFilter:
    """Lets through the elements that have any of the tags that the pipeline reads."""
    return osmium.filter.KeyFilter(*KEYS, *PLACE_KEYS)


def check_header(path: Path) -> datetime:
    """The moment that an extract's data is from, having checked that it is a snapshot of a place
    in the area, with its elements in order."""
    with osmium.io.Reader(path, osmium.osm.NOTHING) as reader:
        header = reader.header()
    if header.has_multiple_object_versions:
        raise ServiceError("the extract is a history, not a snapshot")
    if header.get("sorting") != "Type_then_ID":
        raise ServiceError("the extract does not say that it is sorted")
    try:
        timestamp = datetime.fromisoformat(header.get("osmosis_replication_timestamp"))
        if timestamp.tzinfo is None:
            raise ValueError("it has no time zone")
    except ValueError as error:
        raise ServiceError(f"the extract does not say when its data is from: {error}") from error
    box = header.box()
    south, west, north, east = _area_box()
    if not box.valid() or not (
        box.bottom_left.lon <= east
        and box.top_right.lon >= west
        and box.bottom_left.lat <= north
        and box.top_right.lat >= south
    ):
        raise ServiceError(f"the extract covers {box}, which is not in the area")
    return timestamp


@cache
def _area_box() -> tuple[float, float, float, float]:
    boxes = [tile_box(tile) for tile in area_tiles()]
    return (
        min(box[0] for box in boxes),
        min(box[1] for box in boxes),
        max(box[2] for box in boxes),
        max(box[3] for box in boxes),
    )
