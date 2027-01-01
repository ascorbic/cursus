"""Cut the OpenStreetMap extracts of a snapshot into one file of elements for each tile.

The extracts are read once for the whole area, and each tile then has only its own file to read.
A tile's file has every element with a tag that the pipeline reads and a bounding box that reaches
the tile or the margin around it. Elements are whole, and in the form that Overpass gives them, one
to a line of JSON.

Memory is bounded by what the regions hold, not by what is written: a position for every node, and
the members of relations. Everything else goes straight to the files.
"""

import gzip
import json
from array import array
from collections import Counter
from collections.abc import Iterator, Mapping
from contextlib import ExitStack
from dataclasses import dataclass, field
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


class ExtractError(CursusError):
    """The extracts of a snapshot do not belong together."""


def elements_key(snapshot: str, tile: Tile) -> str:
    return f"work/observe/osm-elements/snapshot={snapshot}/tile={tile.ea_name}/elements.jsonl.gz"


def elements_task(snapshot: str) -> Task:
    """The task for the whole area."""
    outputs = {tile: elements_key(snapshot, tile) for tile in area_tiles()}

    def run(context: TaskContext) -> dict[str, Json]:
        paths = {region: context.input(region) for region in geofabrik.REGIONS}
        moments = {region: geofabrik.check_header(path) for region, path in paths.items()}
        if len(set(moments.values())) != 1:
            found = ", ".join(f"{region} {moment}" for region, moment in moments.items())
            raise ExtractError(f"the extracts are from different moments: {found}")
        with ExitStack() as stack:
            files = {}
            for tile, key in outputs.items():
                # Without a name or a time, so that the same elements give the same bytes.
                raw = stack.enter_context(context.output(key).open("wb"))
                files[tile] = stack.enter_context(
                    gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0)
                )
            return cut(list(paths.values()), files)

    return Task(
        name="cut-osm-extracts",
        version="1",
        scope={"snapshot": snapshot},
        params={"keys": list(overpass.KEYS), "margin": MARGIN},
        inputs=geofabrik.source_keys(snapshot),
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


def cut(paths: list[Path], targets: Mapping[Tile, gzip.GzipFile]) -> dict[str, Json]:
    """Write the elements of some extracts to the files of the tiles that they reach."""
    files = _Files(targets)
    relations: dict[int, dict[str, Any]] = {}
    # An element on the boundary between two regions is in both of their extracts.
    seen: set[tuple[str, int]] = set()
    for path in paths:
        for element in osmium.FileProcessor(path).with_locations().with_filter(geofabrik.wanted()):
            if isinstance(element, osmium.osm.Relation):
                relations.setdefault(element.id, _relation(element))
                continue
            if isinstance(element, osmium.osm.Node):
                longitude, latitude = element.location.lon, element.location.lat
                box = (longitude, latitude, longitude, latitude)
                place: dict[str, Any] = {"lat": latitude, "lon": longitude}
            elif isinstance(element, osmium.osm.Way):
                line = _Line.of(element)
                box = line.box()
                place = {}
            else:
                continue
            if not (near := files.near(box)):
                continue
            described = _describe(element)
            if (name := (described["type"], element.id)) in seen:
                continue
            seen.add(name)
            if described["type"] == "way":
                place = {"nodes": line.nodes.tolist(), "geometry": line.geometry()}
            files.write(near, described | place)
    incomplete = _write_relations(paths, relations, files)
    # The extracts keep areas whole. Long routes are often cut, and only their ways matter here.
    areas = [name for name in incomplete if relations[name]["tags"].get("type") in AREAS]
    return {
        "elements": dict(sorted(files.counts.items())),
        "incomplete_relations": incomplete,
        "notes": {"areas without some of their ways, which no extract has": len(areas)},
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
    paths: list[Path], relations: Mapping[int, dict[str, Any]], files: _Files
) -> list[int]:
    """Give relations the lines of the ways in them, and write those that reach a tile.

    Gives those that were written without some of their ways, because no extract has them.
    """
    ways = {
        relation: [each for each in body["members"] if each["type"] == "way"]
        for relation, body in relations.items()
    }
    needed = sorted({member["ref"] for members in ways.values() for member in members})
    lines: dict[int, _Line] = {}
    for path in paths:
        reader = osmium.FileProcessor(path).with_locations()
        reader.with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
        for way in reader.with_filter(osmium.filter.IdFilter(needed)):
            if isinstance(way, osmium.osm.Way) and way.id not in lines:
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
