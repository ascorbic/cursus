"""Cut the OpenStreetMap extract of a snapshot into one file of elements for each tile.

The extract is read once for the whole area, and each tile then has only its own file to read.
A tile's file has every element with a tag that the pipeline reads and a bounding box that reaches
the tile or the margin around it. Elements are whole, and in the form that Overpass gives them, one
to a line of JSON.

The extract is of all of England, so it is first narrowed to what has a node near the area. That
never holds a position for what is further away. What is left is small enough for everything else
to be done in memory.
"""

import gzip
import json
from array import array
from collections import Counter
from collections.abc import Iterable, Iterator, Mapping
from contextlib import ExitStack
from dataclasses import dataclass, field
from itertools import groupby
from pathlib import Path
from typing import Any

import osmium

from cursus_pipeline import geofabrik, osgb, overpass
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.errors import CursusError
from cursus_pipeline.tables import MARGIN
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import Tile, area_tiles

# The types of relation whose ways are the edges of an area.
AREAS = frozenset({"multipolygon", "boundary"})

# West, south, east and north, in degrees.
type Box = tuple[float, float, float, float]


# How far around the tiles, in metres, an element must have a node to be looked at. What has nodes
# only beyond this, but passes through the area in one stride or encloses all of it, is not found.
REACH = 5_000


class ExtractError(CursusError):
    """An extract lacks something that should be in it."""


def elements_key(snapshot: str, tile: Tile) -> str:
    return f"work/observe/osm-elements/snapshot={snapshot}/tile={tile.ea_name}/elements.jsonl.gz"


def elements_task(snapshot: str) -> Task:
    """The task for the whole area."""
    outputs = {tile: elements_key(snapshot, tile) for tile in area_tiles()}

    def run(context: TaskContext) -> dict[str, Json]:
        near = context.workspace / "near.osm.pbf"
        narrow(context.input("extract"), near)
        with ExitStack() as stack:
            files = {}
            for tile, key in outputs.items():
                # Without a name or a time, so that the same elements give the same bytes.
                raw = stack.enter_context(context.output(key).open("wb"))
                files[tile] = stack.enter_context(
                    gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0)
                )
            return cut(near, files)

    return Task(
        name="cut-osm-extracts",
        version="2",
        scope={"snapshot": snapshot},
        params={"keys": [*overpass.KEYS, *overpass.PLACE_KEYS], "margin": MARGIN, "reach": REACH},
        inputs={"extract": geofabrik.source_key(snapshot)},
        outputs=list(outputs.values()),
        run=run,
        modules=[geofabrik, osgb, overpass, tile_grid],
    )


def read_elements(path: Path) -> Iterator[dict[str, Any]]:
    with gzip.open(path, "rt", encoding="utf-8") as lines:
        for line in lines:
            yield json.loads(line)


@dataclass
class _Line:
    """The nodes of a way, packed."""

    nodes: array[int] = field(default_factory=lambda: array("q"))
    longitudes: array[float] = field(default_factory=lambda: array("d"))
    latitudes: array[float] = field(default_factory=lambda: array("d"))

    @classmethod
    def of(cls, way: osmium.osm.Way) -> "_Line":
        line = cls()
        for node in way.nodes:
            if not node.location.valid():
                raise ExtractError(f"way/{way.id} does not have a position for every node")
            line.nodes.append(node.ref)
            line.longitudes.append(node.location.lon)
            line.latitudes.append(node.location.lat)
        return line

    def box(self) -> Box:
        return (
            min(self.longitudes),
            min(self.latitudes),
            max(self.longitudes),
            max(self.latitudes),
        )

    def geometry(self) -> list[dict[str, float]]:
        pairs = zip(self.latitudes, self.longitudes, strict=True)
        return [{"lat": latitude, "lon": longitude} for latitude, longitude in pairs]


class _Files:
    """The files of the tiles, and which of them an element belongs in."""

    def __init__(self, files: Mapping[Tile, gzip.GzipFile]) -> None:
        self._boxes = []
        for tile, file in files.items():
            south, west, north, east = overpass.tile_box(tile, MARGIN)
            self._boxes.append(((west, south, east, north), file))
        boxes = [box for box, _ in self._boxes]
        self._around = _around(boxes)
        self.counts: Counter[str] = Counter()

    def near(self, box: Box) -> list[gzip.GzipFile]:
        if not _overlap(box, self._around):
            return []
        return [file for each, file in self._boxes if _overlap(box, each)]

    def write(self, files: list[gzip.GzipFile], element: dict[str, Any]) -> None:
        line = json.dumps(element, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        for file in files:
            file.write(line)
        self.counts[element["type"]] += 1


def _overlap(one: Box, other: Box) -> bool:
    return one[0] <= other[2] and one[2] >= other[0] and one[1] <= other[3] and one[3] >= other[1]


def _around(boxes: list[Box]) -> Box:
    wests, souths, easts, norths = zip(*boxes, strict=True)
    return min(wests), min(souths), max(easts), max(norths)


def narrow(extract: Path, target: Path) -> None:
    """Copy what is near the area out of an extract: nodes with tags, ways with any of their nodes
    there, and relations with any of those ways as a member.

    Ways keep all of their nodes and relations all of their ways, however far away they are.
    """
    boxes = [overpass.tile_box(tile, MARGIN + REACH) for tile in area_tiles()]
    west, south, east, north = _around([(box[1], box[0], box[3], box[2]) for box in boxes])
    nodes, tagged = array("q"), array("q")
    for node in osmium.FileProcessor(extract, osmium.osm.NODE):
        # Every node in England comes through here, so this is most of the time that a cut takes.
        if (
            isinstance(node, osmium.osm.Node)
            and west <= node.lon <= east
            and south <= node.lat <= north
        ):
            nodes.append(node.id)
            if node.tags:
                tagged.append(node.id)

    ways: set[int] = set()
    for part in _parts(nodes):
        reader = osmium.FileProcessor(extract, osmium.osm.WAY)
        ways.update(way.id for way in reader.with_filter(_tracker(part).contains_filter()))

    kept = _tracker(ways=ways)
    relations: list[int] = []
    members: set[int] = set()
    reader = osmium.FileProcessor(extract, osmium.osm.RELATION)
    for relation in reader.with_filter(kept.contains_filter()).with_filter(geofabrik.wanted()):
        if isinstance(relation, osmium.osm.Relation):
            relations.append(relation.id)
            members.update(member.ref for member in relation.members if member.type == "w")
    # Only now, or a relation would also be kept for a way that is far away and in another one.
    for number in relations:
        kept.add_relation(number)
    for number in members:
        kept.add_way(number)

    needed = set(tagged)
    reader = osmium.FileProcessor(extract, osmium.osm.WAY)
    for way in reader.with_filter(kept.id_filter()):
        if isinstance(way, osmium.osm.Way):
            needed.update(node.ref for node in way.nodes)

    with osmium.SimpleWriter(target) as writer:
        for part in _parts(sorted(needed)):
            reader = osmium.FileProcessor(extract, osmium.osm.NODE)
            for node in reader.with_filter(_tracker(part).id_filter()):
                writer.add(node)
        reader = osmium.FileProcessor(extract, osmium.osm.WAY | osmium.osm.RELATION)
        for element in reader.with_filter(kept.id_filter()):
            writer.add(element)


def _parts(nodes: Iterable[int]) -> Iterator[list[int]]:
    """Node numbers, which are in order, in parts that each need no more than 0.5 GB to track."""
    for _, part in groupby(nodes, lambda number: number >> 32):
        yield list(part)


def _tracker(nodes: Iterable[int] = (), ways: Iterable[int] = ()) -> osmium.IdTracker:
    """A tracker has a bit for every number in each block that it is given any of, so its size goes
    by how widely the numbers are spread, not by how many there are."""
    tracker = osmium.IdTracker()
    for number in nodes:
        tracker.add_node(number)
    for number in ways:
        tracker.add_way(number)
    return tracker


def cut(extract: Path, targets: Mapping[Tile, gzip.GzipFile]) -> dict[str, Json]:
    """Write the elements of an extract to the files of the tiles that they reach.

    This holds the position of every node in the extract, so it should be a narrowed one.
    """
    files = _Files(targets)
    relations: dict[int, dict[str, Any]] = {}
    for element in osmium.FileProcessor(extract).with_locations().with_filter(geofabrik.wanted()):
        if isinstance(element, osmium.osm.Relation):
            relations[element.id] = _relation(element)
        elif isinstance(element, osmium.osm.Node):
            longitude, latitude = element.location.lon, element.location.lat
            if near := files.near((longitude, latitude, longitude, latitude)):
                files.write(near, _describe(element) | {"lat": latitude, "lon": longitude})
        elif isinstance(element, osmium.osm.Way):
            line = _Line.of(element)
            if near := files.near(line.box()):
                place = {"nodes": line.nodes.tolist(), "geometry": line.geometry()}
                files.write(near, _describe(element) | place)
    incomplete = _write_relations(extract, relations, files)
    # Long routes may leave England, and only their ways matter here.
    areas = [name for name in incomplete if relations[name]["tags"].get("type") in AREAS]
    return {
        "elements": dict(sorted(files.counts.items())),
        "incomplete_relations": incomplete,
        "notes": {"areas without some of their ways, which the extract does not have": len(areas)},
    }


def _describe(element: osmium.osm.Node | osmium.osm.Way | osmium.osm.Relation) -> dict[str, Any]:
    return {
        "type": type(element).__name__.lower(),
        "id": element.id,
        "version": element.version,
        "tags": {tag.k: tag.v for tag in element.tags},
    }


def _relation(relation: osmium.osm.Relation) -> dict[str, Any]:
    kinds = {"n": "node", "w": "way", "r": "relation"}
    members = [
        {"type": kinds[member.type], "ref": member.ref, "role": member.role}
        for member in relation.members
    ]
    return _describe(relation) | {"members": members}


def _write_relations(
    extract: Path, relations: Mapping[int, dict[str, Any]], files: _Files
) -> list[int]:
    """Give relations the lines of the ways in them, and write those that reach a tile.

    Gives those that were written without some of their ways, which the extract lacks.
    """
    ways = {
        relation: [each for each in body["members"] if each["type"] == "way"]
        for relation, body in relations.items()
    }
    needed = sorted({member["ref"] for members in ways.values() for member in members})
    lines: dict[int, _Line] = {}
    reader = osmium.FileProcessor(extract).with_locations()
    reader.with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
    for way in reader.with_filter(osmium.filter.IdFilter(needed)):
        if isinstance(way, osmium.osm.Way):
            lines[way.id] = _Line.of(way)
    incomplete = []
    for relation, members in sorted(ways.items()):
        found = [lines[member["ref"]] for member in members if member["ref"] in lines]
        if not found or not (near := files.near(_around([line.box() for line in found]))):
            continue
        body = relations[relation]
        for member in members:
            if member["ref"] in lines:
                member["geometry"] = lines[member["ref"]].geometry()
        if len(found) < len(members):
            incomplete.append(relation)
        # A way without a line could not be used. What is left may still make polygons.
        kept = [each for each in body["members"] if each["type"] != "way" or "geometry" in each]
        files.write(near, body | {"members": kept})
        for member in members:
            member.pop("geometry", None)
    return incomplete
