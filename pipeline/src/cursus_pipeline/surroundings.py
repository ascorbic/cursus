"""What is on the land around the area: a cut of OpenStreetMap that reaches as far as the backdrop.

`osm_elements` cuts the extract for the tiles of the area, with every element whole and with all its
tags. This is for a view of land that nobody goes to, so it has only what can be seen from far away:
what covers the ground, and the lines of main roads, railways and rivers. Shapes are in British
National Grid, and lose what is beyond the land of the backdrop.
"""

import gzip
import json
from array import array
from collections.abc import Iterable, Iterator, Mapping
from itertools import pairwise
from pathlib import Path
from typing import Any, NamedTuple

import numpy as np
import osmium
import shapely
from numpy.typing import NDArray

from cursus_pipeline import geofabrik, osgb
from cursus_pipeline.fetching import ServiceError
from cursus_pipeline.tasks import Json, Task, TaskContext

type Bounds = tuple[int, int, int, int]
type Points = NDArray[np.float64]

# What covers the ground, by tag: the name of a ground class in `classes.TABLE`.
COVER: Mapping[str, str] = {
    "landuse=forest": "woodland",
    "natural=wood": "woodland",
    "natural=scrub": "scrub",
    "natural=heath": "scrub",
    "natural=grassland": "rough_grassland",
    "natural=wetland": "rough_grassland",
    "natural=water": "water",
    "waterway=riverbank": "water",
    "landuse=reservoir": "water",
    "landuse=basin": "water",
    "landuse=meadow": "grassland",
    "landuse=grass": "grassland",
    "landuse=recreation_ground": "grassland",
    "landuse=village_green": "grassland",
    "landuse=orchard": "grassland",
    "landuse=farmland": "arable",
    "landuse=residential": "built_up",
    "landuse=industrial": "built_up",
    "landuse=commercial": "built_up",
    "landuse=retail": "built_up",
    "landuse=farmyard": "built_up",
    "landuse=quarry": "bare_ground",
    "landuse=military": "chalk_grassland",
    "military=danger_area": "chalk_grassland",
    "military=training_area": "chalk_grassland",
    "military=range": "chalk_grassland",
}
# Lines, by tag: what each is, which is how wide and of what colour it is drawn.
LINES: Mapping[str, str] = {
    "highway=motorway": "trunk",
    "highway=trunk": "trunk",
    "highway=primary": "major",
    "highway=secondary": "major",
    "highway=tertiary": "minor",
    "highway=unclassified": "minor",
    "railway=rail": "railway",
    "waterway=river": "river",
    "waterway=canal": "river",
}
WATER_IN_TUNNELS = frozenset({"yes", "culvert"})

# The coarsest that shapes are kept, in metres.
TOLERANCE = 3.0


class Cover(NamedTuple):
    """A stretch of ground of one class."""

    ground: str
    shape: shapely.Geometry


class Line(NamedTuple):
    """A road, a railway or a river."""

    kind: str
    # How many carriageways are drawn as one line.
    one_way: bool
    shape: shapely.Geometry


def surroundings_key(snapshot: str) -> str:
    return f"work/observe/osm-surroundings/snapshot={snapshot}/surroundings.jsonl.gz"


def surroundings_task(snapshot: str, bounds: Bounds) -> Task:
    """`bounds` are the west, south, east and north of the land to cover, in metres."""
    key = surroundings_key(snapshot)

    def run(context: TaskContext) -> dict[str, Json]:
        counts = {"cover": 0, "lines": 0}
        # Without a name or a time, so that the same elements give the same bytes.
        with (
            context.output(key).open("wb") as raw,
            gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as file,
        ):
            for record in cut(context.input("extract"), bounds):
                counts["cover" if "ground" in record else "lines"] += 1
                file.write(json.dumps(record, separators=(",", ":")).encode() + b"\n")
        return dict(counts)

    return Task(
        name="cut-osm-surroundings",
        version="1",
        scope={"snapshot": snapshot},
        params={"bounds": list(bounds)},
        inputs={"extract": geofabrik.source_key(snapshot)},
        outputs=[key],
        run=run,
        modules=[osgb],
    )


def read(path: Path) -> tuple[list[Cover], list[Line]]:
    covers, lines = [], []
    with gzip.open(path, "rt", encoding="utf-8") as rows:
        for row in rows:
            record = json.loads(row)
            shape = shapely.from_wkt(record["shape"])
            if "ground" in record:
                covers.append(Cover(record["ground"], shape))
            else:
                lines.append(Line(record["line"], record["one_way"], shape))
    return covers, lines


def _tag_of(tags: Mapping[str, str], known: Mapping[str, str]) -> str | None:
    """What the first tag that is known says. The order of `known` counts."""
    return next(
        (name for tag, name in known.items() if tags.get(tag.split("=")[0]) == tag.split("=")[1]),
        None,
    )


def _filter(*tables: Mapping[str, str]) -> osmium.filter.TagFilter:
    pairs = []
    for table in tables:
        for tag in table:
            key, _, value = tag.partition("=")
            pairs.append((key, value))
    return osmium.filter.TagFilter(*pairs)


class _Places:
    """Positions of nodes, in metres, by number."""

    def __init__(self, numbers: "array[int]", longitudes: "array[float]",
                 latitudes: "array[float]") -> None:  # fmt: skip
        self.numbers = np.frombuffer(numbers, np.int64)
        if (np.diff(self.numbers) <= 0).any():
            raise ServiceError("the nodes of the extract are not in order")
        self.longitudes = np.frombuffer(longitudes, np.float64)
        self.latitudes = np.frombuffer(latitudes, np.float64)

    def knows(self, number: int) -> bool:
        at = int(self.numbers.searchsorted(number))
        return at < len(self.numbers) and int(self.numbers[at]) == number

    def near(self, way: osmium.osm.Way) -> list[int]:
        """The nodes of a way, or none if it is somewhere else, as most are. Only its ends and its
        middle are looked at, so a way that just dips in from far outside can be missed."""
        nodes = way.nodes
        count = len(nodes)
        if not count or not any(self.knows(nodes[at].ref) for at in {0, count // 2, count - 1}):
            return []
        return [node.ref for node in nodes]

    def runs(self, wanted: list[int]) -> list[Points]:
        """The stretches of a way whose nodes are known."""
        if not wanted:
            return []
        names = np.array(wanted, dtype=np.int64)
        at = np.minimum(np.searchsorted(self.numbers, names), len(self.numbers) - 1)
        known = self.numbers[at] == names
        found = []
        for part in np.split(np.arange(len(names)), np.flatnonzero(np.diff(known)) + 1):
            if len(part) > 1 and known[part[0]]:
                rows = at[part]
                east, north = osgb.to_national_grid(
                    longitudes=self.longitudes[rows].tolist(),
                    latitudes=self.latitudes[rows].tolist(),
                )
                found.append(np.stack([east, north], axis=1))
        return found


def cut(extract: Path, bounds: Bounds) -> Iterator[dict[str, Any]]:
    """The records of an extract. Reads it five times, and holds the position of every node in the
    bounds, which for all of the land is a few hundred megabytes."""
    frame = shapely.box(*bounds)
    west, south, east, north = _degrees(bounds)
    numbers, longitudes, latitudes = array("q"), array("d"), array("d")
    for node in osmium.FileProcessor(extract, osmium.osm.NODE):
        # Every node in England comes through here, so this is most of the time that a cut takes.
        if (
            isinstance(node, osmium.osm.Node)
            and west <= node.lon <= east
            and south <= node.lat <= north
        ):
            numbers.append(node.id)
            longitudes.append(node.lon)
            latitudes.append(node.lat)
    places = _Places(numbers, longitudes, latitudes)
    wanted = _filter(COVER, LINES)

    # Shapes that are made of several ways.
    groups: dict[int, tuple[str, list[int], list[int]]] = {}
    for relation in osmium.FileProcessor(extract, osmium.osm.RELATION).with_filter(_filter(COVER)):
        if not isinstance(relation, osmium.osm.Relation):
            continue
        ground = _tag_of(dict(relation.tags), COVER)
        if ground is None or relation.tags.get("type") != "multipolygon":
            continue
        outer, inner = (
            [each.ref for each in relation.members if each.type == "w" and (each.role == "inner")
             is hole] for hole in (False, True)
        )  # fmt: skip
        groups[relation.id] = ground, outer, inner
    members = sorted({way for _, outer, inner in groups.values() for way in (*outer, *inner)})
    edges: dict[int, list[Points]] = {}
    reader = osmium.FileProcessor(extract, osmium.osm.WAY)
    for way in reader.with_filter(osmium.filter.IdFilter(members)):
        if isinstance(way, osmium.osm.Way) and (runs := places.runs(places.near(way))):
            edges[way.id] = runs

    for way in osmium.FileProcessor(extract, osmium.osm.WAY).with_filter(wanted):
        if not isinstance(way, osmium.osm.Way):
            continue
        runs = places.runs(places.near(way))
        if not runs:
            continue
        tags = dict(way.tags)
        if (kind := _tag_of(tags, LINES)) and tags.get("area") != "yes":
            if tags.get("tunnel", "no") in WATER_IN_TUNNELS:
                continue
            for run in runs:
                shape = shapely.LineString(run).simplify(TOLERANCE).intersection(frame)
                yield from _records(shape, "LineString",
                                    line=kind, one_way=tags.get("oneway") == "yes")  # fmt: skip
        elif (ground := _tag_of(tags, COVER)) and way.is_closed():
            yield from _areas([np.concatenate(runs)], frame, ground)
    for _, (ground, outer, inner) in sorted(groups.items()):
        sides = [[run for way in ways for run in edges.get(way, ())] for ways in (outer, inner)]
        yield from _areas(_rings(sides[0]), frame, ground, _rings(sides[1]))


def _rings(lines: Iterable[Points]) -> list[Points]:
    """Closed rings, out of lines that meet end to end. One that is left open is closed straight."""
    found = [shapely.LineString(line) for line in lines]
    if not found:
        return []
    merged = shapely.get_parts(shapely.line_merge(shapely.MultiLineString(found)))
    return [shapely.get_coordinates(each) for each in merged]


def _areas(
    outer: Iterable[Points], frame: shapely.Polygon, ground: str, inner: Iterable[Points] = ()
) -> Iterator[dict[str, Any]]:
    whole, holes = (
        shapely.union_all([shapely.make_valid(shapely.Polygon(ring))
                           for ring in rings if len(ring) > 2])
        for rings in (outer, inner)
    )  # fmt: skip
    shape = whole.difference(holes).simplify(TOLERANCE).intersection(frame)
    yield from _records(shape, "Polygon", ground=ground)


def _records(shape: shapely.Geometry, kind: str, **record: object) -> Iterator[dict[str, Any]]:
    for part in shapely.get_parts(shapely.get_parts(shape)):
        if part.geom_type == kind and not part.is_empty:
            yield {**record, "shape": shapely.to_wkt(part, rounding_precision=1)}


def _degrees(bounds: Bounds) -> tuple[float, float, float, float]:
    """The box in degrees around some bounds in metres, with room for the curve of its sides."""
    west, south, east, north = bounds
    sides = [(west, south), (east, south), (east, north), (west, north), (west, south)]
    places = [
        (x0 + (x1 - x0) * share / 8, y0 + (y1 - y0) * share / 8)
        for (x0, y0), (x1, y1) in pairwise(sides)
        for share in range(8)
    ]
    longitudes, latitudes = osgb.to_degrees(
        eastings=[each[0] for each in places], northings=[each[1] for each in places]
    )
    return min(longitudes), min(latitudes), max(longitudes), max(latitudes)
