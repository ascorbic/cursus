"""Mirror OpenStreetMap for the whole area, from the regional extracts that Geofabrik publishes.

The area lies in two counties, and each has a file for every day. A dated file never changes, so
its date names the snapshot. User names, user numbers and changeset numbers are left out of public
extracts. Nothing here uses them.

The counties are cut along simplified boundaries, which need not meet. Each extract is therefore
mirrored with its boundary, and a tile that they do not cover between them is not in the snapshot.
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
from cursus_pipeline.osgb import to_national_grid
from cursus_pipeline.overpass import ATTRIBUTION, KEYS, LICENCE, tile_box
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tables import MARGIN
from cursus_pipeline.tasks import Ingest, Json, Result, run_ingest
from cursus_pipeline.tiles import Tile, area_tiles

TASK_NAME = "openstreetmap"
SERVICE = "https://download.geofabrik.de/europe/united-kingdom/england"
# Every one of these is needed for a snapshot of the area.
REGIONS = ("wiltshire", "hampshire")
# Starts the name of a snapshot that is made of extracts. One from Overpass is only a date.
PREFIX = "geofabrik-"

# The extracts of December 2026 are 35 and 63 MB.
MAX_BYTES = 400_000_000
MAX_CHECKSUM_BYTES = 1_000
MAX_BOUNDARY_BYTES = 1_000_000


def is_extract(snapshot: str) -> bool:
    return snapshot.startswith(PREFIX)


def source_keys(snapshot: str) -> dict[str, str]:
    """Where each region's file is, for a snapshot."""
    day = snapshot.removeprefix(PREFIX)
    return {region: f"source/osm/geofabrik/{day}/{region}.osm.pbf" for region in REGIONS}


def boundary_keys(snapshot: str) -> dict[str, str]:
    """Where the boundary that each region is cut along is, for a snapshot."""
    keys = source_keys(snapshot)
    return {region: key.replace(".osm.pbf", ".poly") for region, key in keys.items()}


def covered(snapshot: str, store: LayeredStore, tiles: Collection[Tile]) -> list[Tile]:
    """The tiles, of some, that a snapshot has whole, with the margin around them."""
    boundaries = boundary_keys(snapshot).values()
    if not all(store.exists(key) for key in (*source_keys(snapshot).values(), *boundaries)):
        return []
    inside = shapely.union_all([read_boundary(store.local_path(key)) for key in boundaries])
    return [
        tile
        for tile in tiles
        if inside.covers(shapely.box(*tile.bounds).buffer(MARGIN, join_style="mitre"))
    ]


def read_boundary(path: Path) -> BaseGeometry:
    """A boundary in British National Grid, from a file in the form that Osmosis defined: a name,
    and then rings of longitudes and latitudes, each with a name of its own and an END. A name
    that starts with an exclamation mark is that of a hole."""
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
            eastings, northings = to_national_grid(
                longitudes=[point[0] for point in points], latitudes=[point[1] for point in points]
            )
            ring = shapely.Polygon(zip(eastings, northings, strict=True))
            (holes if name.startswith("!") else outer).append(shapely.make_valid(ring))
    except (StopIteration, ValueError, shapely.errors.ShapelyError) as error:
        raise ServiceError(
            f"the boundary is not in the expected form ({type(error).__name__}: {error})"
        ) from error
    return shapely.union_all(outer).difference(shapely.union_all(holes))


def choose_date(fetcher: Fetcher, store: LayeredStore, *, refresh: bool = False) -> str:
    """The day of the latest extracts in the store, or the latest published if there are none or
    they are wanted. It is the same day for every region."""
    if not refresh:
        matches = (
            re.fullmatch(r"source/osm/geofabrik/(\d{4}-\d\d-\d\d)/[a-z]+\.osm\.pbf", info.key)
            for info in store.list("source/osm/geofabrik")
        )
        if days := [match[1] for match in matches if match]:
            return max(days)
    # While new files are being put up, one region can be a day ahead of another.
    return min(_latest(region, fetcher) for region in REGIONS)


def _latest(region: str, fetcher: Fetcher) -> str:
    """The date in the name of the file that a region's "latest" redirects to."""

    def request(_: float) -> str:
        address = f"{SERVICE}/{region}-latest.osm.pbf"
        response = fetcher.client.head(address, follow_redirects=True)
        check_status(response)
        name = PurePosixPath(response.url.path).name
        if not (match := re.fullmatch(rf"{region}-(\d\d)(\d\d)(\d\d)\.osm\.pbf", name)):
            raise ServiceError(f"{address} leads to {name!r}, which has no date")
        return date(2000 + int(match[1]), int(match[2]), int(match[3])).isoformat()

    return fetcher.retry(request, f"find the latest extract of {region}")


def ingest(
    region: str, day: str, fetcher: Fetcher, store: LayeredStore, *, verify: bool = False
) -> Result:
    task = Ingest(
        name=TASK_NAME,
        identity={
            "source": "osm",
            "service": "geofabrik",
            "extract_date": day,
            "region": region,
        },
        destination="source/{source}/{service}/{extract_date}/{region}.osm.pbf",
        fetch=partial(_fetch, region, day, fetcher),
        validate=partial(validate, day),
    )
    return run_ingest(task, store, verify=verify)


def ingest_boundary(
    region: str, day: str, fetcher: Fetcher, store: LayeredStore, *, verify: bool = False
) -> Result:
    """Mirror the boundary of a region. Only the current one is published, so this belongs with
    the download of the extract."""

    def fetch(path: Path) -> dict[str, Json]:
        def request(deadline: float) -> dict[str, Json]:
            url = f"{SERVICE}/{region}/{region}.poly"
            return fetcher.download(url, path, limit=MAX_BOUNDARY_BYTES, deadline=deadline)

        return fetcher.retry(request, f"fetch the boundary of {region}")

    def check(path: Path) -> dict[str, Json]:
        boundary = read_boundary(path)
        if not boundary.area:
            raise ServiceError("the boundary has nothing in it")
        return {"hectares": round(boundary.area / 10_000), "licence": LICENCE}

    task = Ingest(
        name=TASK_NAME,
        identity={
            "source": "osm",
            "service": "geofabrik",
            "extract_date": day,
            "region": region,
            "part": "boundary",
        },
        destination="source/{source}/{service}/{extract_date}/{region}.poly",
        fetch=fetch,
        validate=check,
    )
    return run_ingest(task, store, verify=verify)


def _fetch(region: str, day: str, fetcher: Fetcher, path: Path) -> dict[str, Json]:
    name = f"{region}-{date.fromisoformat(day):%y%m%d}.osm.pbf"
    url = f"{SERVICE}/{region}/{name}"

    def request(deadline: float) -> dict[str, Json]:
        md5 = _published_md5(fetcher, url, name, deadline)
        retrieval = fetcher.download(url, path, limit=MAX_BYTES, deadline=deadline)
        if (digest := md5_of(path)) != md5:
            raise TransientError(f"the download is damaged: its MD5 is {digest}, not {md5}")
        return {**retrieval, "published_md5": md5}

    try:
        return fetcher.retry(request, f"fetch the OpenStreetMap extract {name}")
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
    """Read a whole extract, and check that it is of its day and has what the pipeline reads."""
    counts: Counter[str] = Counter()
    keys: Counter[str] = Counter()
    try:
        timestamp = check_header(path)
        for element in osmium.FileProcessor(path).with_locations().with_filter(wanted()):
            if isinstance(element, osmium.osm.Changeset):
                raise ServiceError("the extract has changesets in it")
            kind = type(element).__name__.lower()
            if not element.version or element.timestamp.year < 2004:
                raise ServiceError(f"{kind}/{element.id} has no version or no timestamp")
            if isinstance(element, osmium.osm.Way) and not all(
                node.location.valid() for node in element.nodes
            ):
                raise ServiceError(f"way/{element.id} does not have a position for every node")
            counts[kind] += 1
            keys.update(key for key in KEYS if key in element.tags)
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
        "classes": dict(sorted(keys.items())),
        "edition_basis": "the date in the name of the file",
        "licence": LICENCE,
        "attribution": ATTRIBUTION,
    }


def wanted() -> osmium.filter.KeyFilter:
    """Lets through the elements that have any of the tags that the pipeline reads."""
    return osmium.filter.KeyFilter(*KEYS)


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
