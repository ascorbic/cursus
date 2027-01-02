"""Names of places for a map or a signpost: villages and towns, farms, camps, downs and woods.

Roads, buildings and sites carry their own names in the vector chunks. What is here has no shape in
the world, or none that it is known by. Beyond the world's edge there are names too, as Amesbury is
on the map of anyone who stands by it: all of them near by, and those of villages and towns as far
as the land of the backdrop goes.

The outlines of the danger areas of the ranges go with them, as they are for a map too, and far too
large to be in any one chunk.
"""

import json
from collections.abc import Collection, Iterable, Iterator, Mapping
from itertools import pairwise
from pathlib import Path
from typing import NamedTuple

import brotli
import osmium
import shapely

from cursus_pipeline import backdrop, geofabrik, heights, osgb, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.backdrop import Frame
from cursus_pipeline.tables import Observation
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Build
from cursus_pipeline.tiles import Tile

type Bounds = tuple[int, int, int, int]

# What a node says that it is, by tag, and what it is here. The first that fits counts.
NODES: Mapping[str, str] = {
    "place=city": "city",
    "place=town": "town",
    "place=village": "village",
    "place=suburb": "suburb",
    "place=hamlet": "hamlet",
    "place=isolated_dwelling": "farm",
    "place=farm": "farm",
    "place=locality": "locality",
    "natural=peak": "hill",
}
# The same for what is mapped as an area, whose name is put in the middle of it.
AREAS: Mapping[str, str] = {
    "natural=wood": "wood",
    "landuse=forest": "wood",
    "military=barracks": "camp",
    "landuse=military": "camp",
}
# Ranges are not camps. They are kilometres across, and a name in the middle would say little.
RANGES = frozenset({"danger_area", "range", "training_area"})
# Those that are given however far from the world they are. The others are, to this many metres.
FAR = frozenset({"city", "town", "village"})
NEAR_REACH = 3_000
# In degrees.
ROOM = 0.02


class Place(NamedTuple):
    """In whole metres on the National Grid. What has a shape is at its middle."""

    kind: str
    name: str
    easting: int
    northing: int


def names_key(snapshot: str) -> str:
    return f"work/observe/osm-places/snapshot={snapshot}/places.json"


def names_task(snapshot: str, bounds: Bounds) -> Task:
    """`bounds` are the west, south, east and north to find places in, in metres."""
    key = names_key(snapshot)

    def run(context: TaskContext) -> dict[str, Json]:
        found = cut(context.input("extract"), bounds)
        context.output(key).write_bytes(heights.canonical_json([list(each) for each in found]))
        return {"places": len(found)}

    return Task(
        name="cut-osm-places",
        version="1",
        scope={"snapshot": snapshot},
        params={"bounds": list(bounds)},
        inputs={"extract": geofabrik.source_key(snapshot)},
        outputs=[key],
        run=run,
        modules=[osgb, heights],
    )


def cut(extract: Path, bounds: Bounds) -> list[Place]:
    """The named places of an extract, in order of position."""
    west, south, east, north = bounds
    # With room for the curve of the sides. What is in it is looked at again in metres.
    longitudes, latitudes = osgb.to_degrees(
        eastings=[west, west, east, east], northings=[south, north, south, north]
    )
    box = (min(longitudes) - ROOM, min(latitudes) - ROOM, max(longitudes) + ROOM,
           max(latitudes) + ROOM)  # fmt: skip
    found: list[tuple[str, str, float, float]] = []
    nodes = osmium.FileProcessor(extract, osmium.osm.NODE)
    for node in nodes.with_filter(osmium.filter.TagFilter(*(_split(tag) for tag in NODES))):
        if (
            isinstance(node, osmium.osm.Node)
            and (name := _name(node))
            and (kind := _kind(node, NODES))
        ):
            found.append((kind, name, node.lon, node.lat))
    found += _areas(extract)
    inside = [each for each in found if box[0] <= each[2] <= box[2] and box[1] <= each[3] <= box[3]]
    if not inside:
        return []
    eastings, northings = osgb.to_national_grid(
        longitudes=[each[2] for each in inside], latitudes=[each[3] for each in inside]
    )
    places = {
        Place(kind, name, round(x), round(y))
        for (kind, name, _, _), x, y in zip(inside, eastings, northings, strict=True)
        if west <= x <= east and south <= y <= north
    }
    return sorted(places, key=lambda each: (each.northing, each.easting, each.kind, each.name))


def _split(tag: str) -> tuple[str, str]:
    key, _, value = tag.partition("=")
    return key, value


def _kind(
    element: osmium.osm.Node | osmium.osm.Way | osmium.osm.Relation, known: Mapping[str, str]
) -> str | None:
    if element.tags.get("military") in RANGES:
        return None
    for tag, kind in known.items():
        key, value = _split(tag)
        if element.tags.get(key) == value:
            return kind
    return None


def _name(element: osmium.osm.Node | osmium.osm.Way | osmium.osm.Relation) -> str:
    return (element.tags.get("name") or "").strip()


def _areas(extract: Path) -> Iterator[tuple[str, str, float, float]]:
    """The kind and name of each wood or camp that has one, and the degrees of a place in the middle
    of it. One of several parts is named in its largest."""
    wanted = osmium.filter.TagFilter(*(_split(tag) for tag in AREAS))
    parts: dict[int, tuple[str, str, list[int]]] = {}
    for relation in osmium.FileProcessor(extract, osmium.osm.RELATION).with_filter(wanted):
        if (
            isinstance(relation, osmium.osm.Relation)
            and (name := _name(relation))
            and (kind := _kind(relation, AREAS))
        ):
            outer = [each.ref for each in relation.members
                     if each.type == "w" and each.role != "inner"]  # fmt: skip
            parts[relation.id] = kind, name, outer
    members = {way for _, _, outer in parts.values() for way in outer}
    lines: dict[int, list[int]] = {}
    named: dict[int, tuple[str, str]] = {}
    for way in osmium.FileProcessor(extract, osmium.osm.WAY).with_filter(wanted):
        if (
            isinstance(way, osmium.osm.Way)
            and way.is_closed()
            and (name := _name(way))
            and (kind := _kind(way, AREAS))
        ):
            named[way.id] = kind, name
            lines[way.id] = [node.ref for node in way.nodes]
    if members:
        reader = osmium.FileProcessor(extract, osmium.osm.WAY)
        for way in reader.with_filter(osmium.filter.IdFilter(sorted(members))):
            if isinstance(way, osmium.osm.Way):
                lines[way.id] = [node.ref for node in way.nodes]
    needed = sorted({node for line in lines.values() for node in line})
    if not needed:
        return
    at: dict[int, tuple[float, float]] = {}
    reader = osmium.FileProcessor(extract, osmium.osm.NODE)
    for node in reader.with_filter(osmium.filter.IdFilter(needed)):
        if isinstance(node, osmium.osm.Node):
            at[node.id] = node.lon, node.lat

    def line(way: int) -> list[tuple[float, float]]:
        return [at[node] for node in lines.get(way, ()) if node in at]

    shapes = [(*each, [line(way)]) for way, each in sorted(named.items())]
    shapes += [
        (kind, name, [line(way) for way in outer])
        for _, (kind, name, outer) in sorted(parts.items())
    ]
    for kind, name, each in shapes:
        usable = [shapely.LineString(points) for points in each if len(points) > 1]
        if not usable:
            continue
        merged = shapely.get_parts(shapely.line_merge(shapely.MultiLineString(usable)))
        rings = [
            shapely.make_valid(shapely.Polygon(ring))
            for ring in merged
            if shapely.get_num_coordinates(ring) > 3
        ]
        if not rings:
            continue
        largest = max(rings, key=lambda ring: ring.area)
        middle = largest.centroid
        if not largest.contains(middle):
            middle = largest.representative_point()
        yield kind, name, middle.x, middle.y


def read(path: Path) -> list[Place]:
    return [Place(*each) for each in json.loads(path.read_bytes())]


def places_key(build: Build) -> str:
    return f"{build.prefix}/places.json.br"


def chosen(places: Collection[Place], frame: Frame) -> list[Place]:
    """Those of some places that a world of this frame is published with."""
    west, south, east, north = frame.bounds
    return [
        each
        for each in places
        if each.kind in FAR
        or max(west - each.easting, each.easting - east, south - each.northing,
               each.northing - north) <= NEAR_REACH
    ]  # fmt: skip


def outlines(rows: Iterable[Observation]) -> list[dict[str, Json]]:
    """The danger areas among what the map has, each once, by their rings in whole metres."""
    areas = {
        each.obs_id: each
        for each in rows
        if each.role == "landuse" and each.tags.get("military") == "danger_area"
    }

    def ring(line: shapely.LinearRing) -> list[list[int]]:
        """Clockwise from its most westerly point, as where a ring starts and which way it goes can
        differ from one geometry library to another."""
        points = [[round(x), round(y)] for x, y, *_ in line.coords]
        points = [each for before, each in pairwise(points) if each != before]
        twice = sum(a[0] * b[1] - b[0] * a[1] for a, b in pairwise([*points, points[0]]))
        if twice > 0:
            points.reverse()
        first = points.index(min(points))
        return [*points[first:], *points[:first], points[first]]

    return [
        {
            "kind": "danger_area",
            "name": area.attrs.get("name"),
            "rings": sorted(
                ring(line)
                for part in tables.polygons(area.geometry)
                for line in (part.exterior, *part.interiors)
            ),
        }
        for _, area in sorted(areas.items())
    ]


def bake_task(
    build: Build, tiles: Collection[Tile], snapshot: str, mapped: Mapping[Tile, str]
) -> Task:
    """Given the source tiles that the build has, and for each the table of what touches it."""
    key, frame = places_key(build), Frame.around(tiles)
    tables_of = {f"osm_{tile.ea_name.lower()}": each for tile, each in sorted(mapped.items())}

    def run(context: TaskContext) -> dict[str, Json]:
        places = chosen(read(context.input("places")), frame)
        areas = outlines(tables.read_all((context.input(each) for each in tables_of), Observation))
        content = heights.canonical_json(
            {
                "places": [
                    {"kind": each.kind, "name": each.name, "point": [each.easting, each.northing]}
                    for each in places
                ],
                **({"areas": areas} if areas else {}),
            }
        )
        context.output(key).write_bytes(brotli.compress(content, **heights.BROTLI))
        return {"places": len(places), "areas": len(areas)}

    return Task(
        name="bake-places",
        version="2",
        scope=build.scope,
        params={"frame": [frame.west, frame.south, frame.width, frame.height]},
        inputs={"places": names_key(snapshot), **tables_of},
        outputs=[key],
        run=run,
        modules=[backdrop, heights, tables, tile_grid],
    )


def describe(digest: str) -> dict[str, object]:
    """The manifest's entry, given the SHA-256 of the file."""
    return {"blobSuffix": ".json.br", "hash": heights.published_name(digest)}
