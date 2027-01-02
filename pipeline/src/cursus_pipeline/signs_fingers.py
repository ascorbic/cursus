"""Finger posts and give way signs, looked for where the map says that they could be.

A finger post stands where a footpath, a bridleway or a byway leaves a road, and detectors made for
traffic signs pass it over. A give way or stop sign stands where a road ends on another. So these
places are looked at in the way that the mouths of streets are for name plates (`signs_plates.py`).
The map gives a place to look and no more: nothing is recorded unless it was seen, and what it says
is only what was read on it.
"""

import math
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import shapely

from cursus_pipeline import osgb
from cursus_pipeline.signs_plates import Mouth
from cursus_pipeline.tables import Version
from cursus_pipeline.way_widths import width_of

# Public rights of way, by the word that the map has for each, and by that on their signs.
RIGHTS: Mapping[str, str] = {
    "public_footpath": "footpath",
    "public_bridleway": "bridleway",
    "byway_open_to_all_traffic": "byway",
    "restricted_byway": "restricted byway",
    "public_byway": "byway",
    "byway": "byway",
}
ROADS = ("way.road.major", "way.road.minor")


@dataclass(frozen=True)
class Right:
    """A right of way from the map: the ids of its nodes, and where they are."""

    id: str
    kind: str
    nodes: tuple[str, ...]
    points: tuple[tuple[float, float], ...]


def rights_of(elements: Iterable[Mapping[str, Any]]) -> list[Right]:
    """The public rights of way among OpenStreetMap's elements, each once."""
    found: dict[str, Right] = {}
    for each in elements:
        kind = RIGHTS.get(each.get("tags", {}).get("designation", ""))
        if kind is None or each["type"] != "way" or "geometry" not in each:
            continue
        east, north = osgb.to_national_grid(
            longitudes=[point["lon"] for point in each["geometry"]],
            latitudes=[point["lat"] for point in each["geometry"]],
        )
        name = f"osm:way/{each['id']}"
        found[name] = Right(
            name,
            kind,
            tuple(f"osm:node/{node}" for node in each["nodes"]),
            tuple(zip(east, north, strict=True)),
        )
    return list(found.values())


def _mouth(
    name: str,
    points: Sequence[tuple[float, float]],
    index: int,
    step: int,
    half: float,
    road: Any,  # noqa: ANN401
) -> Mouth | None:
    """Where a way leaves a road at one of its points, going one way along it."""
    along = points[index:] if step > 0 else points[index::-1]
    if len(along) < 2:
        return None
    line = shapely.LineString(along)
    if line.length < 3:
        return None
    east, north = points[index]
    inner = line.interpolate(min(12.0, line.length))
    into = math.atan2(inner.x - east, inner.y - north)
    other = str(road.attrs.get("name") or road.attrs.get("reference") or "")
    return Mouth(name, east, north, into, half, width_of(road) / 2, other)


def finger_places(rights: Sequence[Right], ways: Iterable[Version]) -> list[Mouth]:
    """Every place where a right of way, or any other track or path, leaves a public road.

    The map often has a byway as a plain track, and the finger is then all there is to tell. One
    that crosses a road leaves it twice. A right of way that is the road itself has no such place
    until it leaves it.
    """
    ways = list(ways)
    known = {right.id for right in rights}
    plain = [
        Right(
            way.evidence[0],
            "path" if way.class_ == "way.path" else "track",
            tuple(node.id for node in way.nodes),
            tuple((node.easting, node.northing) for node in way.nodes),
        )
        for way in ways
        if way.class_ in ("way.path", "way.track") and way.nodes and not known & set(way.evidence)
    ]
    at: dict[str, list[Version]] = {}
    public = set()
    for way in ways:
        if way.class_ in ROADS:
            public |= set(way.evidence)
            for node in way.nodes:
                at.setdefault(node.id, []).append(way)
    found: dict[tuple[int, int, int], Mouth] = {}
    for right in [*rights, *plain]:
        if right.id in public:
            continue
        for index, name in enumerate(right.nodes):
            for road in at.get(name, [])[:1]:
                for step in (1, -1):
                    mouth = _mouth(right.kind, right.points, index, step, 1.5, road)
                    if mouth is not None:
                        # Two ways of one path, or a path in two parts, give one place.
                        key = (
                            round(mouth.east / 6),
                            round(mouth.north / 6),
                            round(mouth.into / (math.pi / 4)) % 8,
                        )
                        found.setdefault(key, mouth)
    return sorted(found.values(), key=lambda each: (each.east, each.north, each.into))


def give_way_places(ways: Iterable[Version]) -> list[Mouth]:
    """Every end of a public road on another, where the one that ends should give way."""
    roads = [way for way in ways if way.class_ in ROADS and way.nodes]
    at: dict[str, list[tuple[Version, int]]] = {}
    for way in roads:
        for index, node in enumerate(way.nodes):
            at.setdefault(node.id, []).append((way, index))
    found = []
    for meeting in at.values():
        for way, index in meeting:
            last = len(way.nodes) - 1
            if index not in (0, last) or way.attrs.get("roundabout"):
                continue
            others = [(other, i) for other, i in meeting if other is not way]
            # One that goes on past, or two parts of one road that are of a higher class.
            through = [o for o, i in others if 0 < i < len(o.nodes) - 1]
            if not through and len(others) < 2:
                continue
            road = through[0] if through else others[0][0]
            if way.class_ == "way.road.major" and road.class_ != "way.road.major":
                continue
            points = [(node.easting, node.northing) for node in way.nodes]
            mouth = _mouth(
                "give way", points, index, 1 if index == 0 else -1, width_of(way) / 2, road
            )
            if mouth is not None:
                found.append(mouth)
    return sorted(found, key=lambda each: (each.east, each.north, each.into))


SHEET = """\
You are shown a sheet of up to six pictures, numbered 1 to 6 in their top left corners, of one \
place beside a road in Britain. """
GIVE = """\
For each one that you can see, give the number of the picture, and its left, right, top and bottom \
on the whole sheet, in pixels. Give none if you see none. Most sheets have none.
"""
FIND_FINGER = (
    SHEET
    + """\
Look for a finger post for walkers and riders: a post of wood or metal, usually taller than a \
person, with one or more narrow arms near its top, each like a plank with a pointed or square \
end, that says Public Footpath, Bridleway, Byway or Restricted Byway. Box only the arms. It is not \
a road direction sign with place names, a traffic sign, a notice board, a gate post, a telegraph \
pole or a small round waymark disc.
"""
    + GIVE
)
FIND_GIVE_WAY = (
    SHEET
    + """\
Look for a give way sign, which is a triangle with its point down, and for a stop sign, which is \
an octagon. Seen from behind they are plain grey, and count too. A triangle with its point up does \
not, nor does a triangle painted on the road.
"""
    + GIVE
)
READ_FINGER = """\
You are shown a small picture cut from a street-level photograph taken in Britain. If there is a \
finger post for walkers and riders near its middle, say what you can see of it.
finger: whether it is one: a narrow arm on a post, that points along a path. Not a road direction \
sign, a traffic sign or a notice.
kind: what its words say it is, or "unreadable" if you cannot read them. Never guess from the place.
text: the words on it, exactly as written, with "..." for what you cannot read, or "".
arms: how many arms you can see.
arrow: the way that its arm points in the picture.
material: what its arms look to be made of.
left, right: the columns of the picture where its arms begin and end, in pixels.
"""
READ_GIVE_WAY = """\
You are shown a small picture cut from a street-level photograph taken in Britain. Say what sign \
is near its middle.
sign: "give way" for a triangle with its point down, "stop" for an octagon, "other" for any other \
sign, or "none".
side: "front" if you see its face, "back" if it is plain grey.
text: the words on it that you can read, or "".
left, right: the columns of the picture where the sign begins and ends, in pixels.
"""


def _object(properties: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": dict(properties),
        "required": list(properties),
        "additionalProperties": False,
    }


def _one_of(*words: str) -> dict[str, Any]:
    return {"type": "string", "enum": list(words)}


FINGER = _object(
    {
        "finger": {"type": "boolean"},
        "kind": _one_of("footpath", "bridleway", "byway", "restricted byway", "unreadable"),
        "text": {"type": "string"},
        "arms": {"type": "integer"},
        "arrow": _one_of("left", "right", "both", "towards or away"),
        "material": _one_of("wood", "metal", "cannot tell"),
        "left": {"type": "integer"},
        "right": {"type": "integer"},
    }
)
GIVE_WAY = _object(
    {
        "sign": _one_of("give way", "stop", "other", "none"),
        "side": _one_of("front", "back"),
        "text": {"type": "string"},
        "left": {"type": "integer"},
        "right": {"type": "integer"},
    }
)


def kind_read(answer: Mapping[str, Any]) -> str:
    """What a finger says that the path is, if its words bear that out."""
    kind, text = str(answer["kind"]), str(answer["text"]).lower()
    return kind if kind != "unreadable" and kind.split()[-1][:5] in text else "unreadable"
