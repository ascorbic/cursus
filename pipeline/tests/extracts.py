"""Tiny regional extracts, made from elements in the form that Overpass gives them."""

import hashlib
from collections.abc import Iterable
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import osmium
from osmium.osm.mutable import Node, Relation, Way

DAY = "2026-12-31"
MOMENT = f"{DAY}T21:24:20Z"
# West, south, east and north, in degrees. More than the whole area.
AROUND = (-2.6, 50.9, -1.4, 51.6)

type Element = dict[str, Any]


def line(number: int, nodes: dict[int, tuple[float, float]], **tags: str) -> Element:
    """A way, given the longitude and latitude of each of its nodes, which a ring repeats."""
    return {
        "type": "way",
        "id": number,
        "version": 2,
        "tags": tags,
        "nodes": list(nodes),
        "geometry": [{"lat": lat, "lon": lon} for lon, lat in nodes.values()],
    }


def place(number: int, lon: float, lat: float, **tags: str) -> Element:
    return {"type": "node", "id": number, "version": 2, "tags": tags, "lat": lat, "lon": lon}


def area(number: int, ways: dict[str, list[Element]], **tags: str) -> Element:
    """A multipolygon, given the ways of each role."""
    members = [
        {"type": "way", "ref": way["id"], "role": role, "geometry": way["geometry"]}
        for role, each in ways.items()
        for way in each
    ]
    tags = {"type": "multipolygon", **tags}
    return {"type": "relation", "id": number, "version": 2, "tags": tags, "members": members}


# In the east of SU14SW: a wood whose edge is two ways that have no tags of their own, and a stone.
SOUTH = line(701, {7001: (-1.80, 51.17), 7002: (-1.79, 51.17), 7003: (-1.79, 51.175)})
NORTH = line(702, {7003: (-1.79, 51.175), 7004: (-1.80, 51.175), 7001: (-1.80, 51.17)})
WOOD = area(700, {"outer": [SOUTH, NORTH]}, natural="wood")
STONE = place(7100, -1.795, 51.18, natural="stone")
PATH = line(703, {7101: (-1.80, 51.18), 7102: (-1.79, 51.181)}, highway="path")
ELEMENTS = (STONE, PATH, SOUTH, NORTH, WOOD)


def extract(
    elements: Iterable[Element] = ELEMENTS,
    *,
    moment: str | None = MOMENT,
    box: tuple[float, float, float, float] = AROUND,
    sorting: str = "Type_then_ID",
    without: Iterable[int] = (),
) -> bytes:
    """A file as Geofabrik makes them: in order, and with nobody's name. `without` leaves out the
    positions of some nodes."""
    found = list(elements)
    nodes: dict[int, tuple[float, float, dict[str, str]]] = {}
    for each in found:
        if each["type"] == "way":
            for number, point in zip(each["nodes"], each["geometry"], strict=True):
                nodes.setdefault(number, (point["lon"], point["lat"], {}))
    for each in found:
        if each["type"] == "node":
            nodes[each["id"]] = (each["lon"], each["lat"], each["tags"])
    header = osmium.io.Header()
    header.set("sorting", sorting)
    if moment:
        header.set("osmosis_replication_timestamp", moment)
    header.add_box(osmium.osm.Box(*box))
    about: dict[str, Any] = {"version": 2, "timestamp": "2026-11-01T12:00:00Z"}
    with TemporaryDirectory() as directory:
        path = Path(directory) / "extract.osm.pbf"
        with osmium.SimpleWriter(path, header=header) as writer:
            for number, (lon, lat, tags) in sorted(nodes.items()):
                if number not in without:
                    writer.add_node(Node(id=number, location=(lon, lat), tags=tags, **about))
            for each in sorted(found, key=lambda each: int(each["id"])):
                if each["type"] == "way":
                    writer.add_way(
                        Way(id=each["id"], nodes=each["nodes"], tags=each["tags"], **about)
                    )
            for each in sorted(found, key=lambda each: int(each["id"])):
                if each["type"] == "relation":
                    members = [(m["type"][0], m["ref"], m["role"]) for m in each["members"]]
                    writer.add_relation(
                        Relation(id=each["id"], members=members, tags=each["tags"], **about)
                    )
        return path.read_bytes()


def boundary(
    box: tuple[float, float, float, float] = AROUND,
    hole: tuple[float, float, float, float] | None = None,
) -> bytes:
    lines = ["none"]
    for name, ring in (("1", box), ("!2", hole)):
        if ring:
            west, south, east, north = ring
            corners = [(west, south), (east, south), (east, north), (west, north), (west, south)]
            lines += [name, *(f"   {x:E}   {y:E}" for x, y in corners), "END"]
    return "\n".join([*lines, "END", ""]).encode()


@cache
def plain() -> bytes:
    return extract()


@dataclass
class Region:
    """What the service has for a region. `latest` is the day of its newest file."""

    content: bytes
    boundary: bytes
    latest: str = DAY

    @property
    def md5(self) -> str:
        return hashlib.md5(self.content).hexdigest()
