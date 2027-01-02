"""Street name plates: looked for at the mouths of named streets, whether or not anything was
detected there.

Name plates are low, and often on a wall, so detectors made for traffic signs pass them over. But
it is known where they stand: at the corners where a street leaves another road. So photographs of
every such mouth are taken, a small sheet of them is shown to the model, which says where there is a
plate if it sees one, and only what it points at is cut out and read. A junction is a place to look,
and never a reason to say that there is a plate.

What is read is checked against the names of the streets that meet there, here and not by a larger
model. A plate that says something else is not thrown away: it may be the map that is wrong.
"""

import math
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from difflib import SequenceMatcher
from typing import Any

import shapely

from cursus_pipeline import signs
from cursus_pipeline.signs import Camera, turned
from cursus_pipeline.tables import Version
from cursus_pipeline.way_widths import width_of

# What a street name can end in, and how a plate or a map may shorten it.
SHORT: Mapping[str, str] = {
    "rd": "road",
    "st": "street",
    "cl": "close",
    "ln": "lane",
    "ave": "avenue",
    "av": "avenue",
    "cres": "crescent",
    "gdns": "gardens",
    "gdn": "gardens",
    "dr": "drive",
    "pl": "place",
    "sq": "square",
    "ct": "court",
    "gr": "grove",
    "tce": "terrace",
    "ter": "terrace",
}


@dataclass(frozen=True)
class Mouth:
    """Where a named street leaves another road."""

    name: str
    east: float
    north: float
    # The bearing of the street, going into it.
    into: float
    # Half the widths of the street and of the road that it leaves.
    half: float
    half_other: float
    other: str
    # Every street name that the map has near by.
    near: tuple[str, ...] = ()

    def corners(self) -> tuple[tuple[float, float], tuple[float, float]]:
        """The two places that a plate is most likely to be: beside the street, just off the road
        that it leaves."""
        back = self.half_other + 2.0
        side = self.half + 1.5
        ux, uy = math.sin(self.into), math.cos(self.into)
        x, y = self.east + ux * back, self.north + uy * back
        return (x - uy * side, y + ux * side), (x + uy * side, y - ux * side)


def mouths(ways: Iterable[Version], reach: float = 80.0) -> list[Mouth]:
    """Every end of a named street that is on a public road of another name. A name that is the
    map's for two ends at one place is one mouth."""
    roads = [
        way
        for way in ways
        if way.class_ in ("way.road.major", "way.road.minor", "way.road.service") and way.nodes
    ]
    at: dict[str, list[tuple[Version, int]]] = {}
    for way in roads:
        for index, node in enumerate(way.nodes):
            at.setdefault(node.id, []).append((way, index))
    named = [way for way in roads if way.attrs.get("name")]
    lines = [
        shapely.LineString([(node.easting, node.northing) for node in way.nodes]) for way in named
    ]
    tree = shapely.STRtree(lines)
    found: dict[tuple[str, int, int], Mouth] = {}
    for meeting in at.values():
        for way, index in meeting:
            name = way.attrs.get("name")
            if not name or index not in (0, len(way.nodes) - 1):
                continue
            # A street that goes on under its own name has no mouth here.
            if sum(other.attrs.get("name") == name for other, _ in meeting) > 1:
                continue
            others = [
                other
                for other, _ in meeting
                if other is not way and other.class_ in ("way.road.major", "way.road.minor")
            ]
            if not others:
                continue
            here = way.nodes[index]
            line = shapely.LineString([(n.easting, n.northing) for n in way.nodes])
            inner = line.interpolate(12.0 if index == 0 else max(line.length - 12.0, 0.0))
            into = math.atan2(inner.x - here.easting, inner.y - here.northing)
            point = shapely.Point(here.easting, here.northing)
            near = {
                str(named[int(each)].attrs["name"])
                for each in tree.query(point.buffer(reach), predicate="intersects")
            }
            key = (str(name), round(here.easting / 4), round(here.northing / 4))
            other = others[0].attrs
            found.setdefault(
                key,
                Mouth(
                    str(name),
                    here.easting,
                    here.northing,
                    into,
                    width_of(way) / 2,
                    max(width_of(each) for each in others) / 2,
                    str(other.get("name") or other.get("reference") or ""),
                    tuple(sorted(near)),
                ),
            )
    return sorted(found.values(), key=lambda each: (each.east, each.north, each.name))


@dataclass(frozen=True)
class Region:
    """A part of a photograph that has both corners of a mouth in it, in shares of its size."""

    photo: str
    left: float
    top: float
    right: float
    bottom: float
    # Whether the camera was upside down, as a phone in a holder can be.
    inverted: bool = False


def look_at(camera: Camera, mouth: Mouth) -> Region | None:
    """The part of a photograph where a plate would be, if it shows the mouth."""
    shares = [step / 100 for step in range(2, 99, 2)]
    bearings = [camera.ray(share, 0.5)[0] for share in shares]
    edges = []
    for east, north in mouth.corners():
        toward = math.atan2(east - camera.east, north - camera.north)
        off = [abs(float(turned(each - toward))) for each in bearings]
        least = min(range(len(off)), key=lambda each: off[each])
        edges.append(shares[least] if off[least] < math.radians(2.5) else None)
    seen = [edge for edge in edges if edge is not None]
    if not seen:
        return None
    # A corner can be some metres from where the map has it, and the camera from where it was.
    room = 0.09
    left, right = max(min(seen) - room, 0.0), min(max(seen) + room, 1.0)
    across = (right - left) * camera.width
    middle = min(
        (step / 100 for step in range(20, 90, 2)),
        key=lambda share: abs(camera.ray((left + right) / 2, share)[1]),
    )
    tall = min(0.56 * across, 0.5 * camera.height) / camera.height
    top = min(max(middle - 0.45 * tall, 0.0), 1.0 - tall)
    inverted = camera.ray(0.5, 0.3)[1] < camera.ray(0.5, 0.7)[1]
    return Region(camera.id, left, top, right, top + tall, inverted)


def views_of(mouth: Mouth, cameras: Sequence[Camera], most: int = 10) -> list[Region]:
    """The photographs that show a mouth best: both corners of it, from near, with a large picture,
    and from different ways and dates. Some will be dark or blurred, which only the picture shows,
    so there are more than are wanted."""
    ranked = []
    x = sum(corner[0] for corner in mouth.corners()) / 2
    y = sum(corner[1] for corner in mouth.corners()) / 2
    for camera in cameras:
        away = math.hypot(camera.east - x, camera.north - y)
        if not 9 < away < 34:
            continue
        region = look_at(camera, mouth)
        if region is None:
            continue
        # How many pixels wide a plate of 0.8 m would be.
        scale = camera.width if camera.lens is None else max(camera.width, camera.height)
        focal = 1 / (2 * math.pi) if camera.lens is None else camera.lens[0]
        both = region.right - region.left > 0.22
        ranked.append(
            (min(0.8 / away * focal * scale, 80.0) * (1.0 if both else 0.5), camera, region)
        )
    ranked.sort(key=lambda each: (-each[0], each[1].id))
    chosen: list[tuple[Camera, Region]] = []
    for apart in (math.radians(50), math.radians(20), 0.0):
        for _, camera, region in ranked:
            if len(chosen) == most:
                break
            way = math.atan2(camera.east - x, camera.north - y)
            if any(
                other.id == camera.id
                or (
                    other.sequence == camera.sequence
                    and math.dist((other.east, other.north), (camera.east, camera.north)) < 4
                )
                or abs(float(turned(way - math.atan2(other.east - x, other.north - y)))) < apart
                for other, _ in chosen
            ):
                continue
            chosen.append((camera, region))
    return [region for _, region in chosen]


def clearest(pictures: Sequence[Any], most: int = 6) -> list[int]:
    """Which of some pictures to show: not those that are dark, and of the rest the sharpest, going
    by how much neighbouring pixels differ for how bright the picture is."""
    import numpy as np

    scores = []
    for index, picture in enumerate(pictures):
        grey = np.asarray(picture.convert("L").resize((320, 180)), dtype=np.float64)
        bright = float(grey.mean())
        if bright < 40:
            continue
        sharp = float(np.abs(np.diff(grey, axis=1)).mean() + np.abs(np.diff(grey, axis=0)).mean())
        if sharp / bright > 0.04:
            # Earlier ones were ranked higher for what they show.
            scores.append((min(sharp / bright, 0.2) * 0.93**index, index))
    return sorted(index for _, index in sorted(scores, reverse=True)[:most])


# Names


def plain(name: str) -> str:
    """A street name as it is compared: without case, points or apostrophes, and in full."""
    found = re.findall(r"[a-z0-9]+", name.lower().replace("'", "").replace("\u2019", ""))
    if found and found[-1] in SHORT:
        found[-1] = SHORT[found[-1]]
    return " ".join("saint" if word == "st" else word for word in found)


@dataclass(frozen=True)
class Match:
    """What a plate says against what the map has."""

    kind: str  # "match", "part", "spelling" or "unknown"
    name: str


def match(read: str, near: Iterable[str]) -> Match:
    """The street of those near a junction that a plate names.

    `spelling` is for one that is nearly the same, `part` for one of which only some could be read,
    if that fits one street and no other, and `unknown` for one that is like none of them.
    """
    said = plain(read)
    if "..." in read:
        pieces = [plain(each) for each in read.split("...")]
        pieces = [each for each in pieces if len(each) >= 3]
        if all(each in SHORT.values() for each in pieces):
            # "Lane" is no name.
            return Match("unknown", "")
        fits = sorted({n for n in near if all(each in plain(n) for each in pieces)})
        return Match("part", fits[0]) if len(fits) == 1 else Match("unknown", "")
    best, like = "", 0.0
    for name in sorted(near):
        share = SequenceMatcher(None, said, plain(name)).ratio()
        if share > like:
            best, like = name, share
    if like == 1.0:
        return Match("match", best)
    return Match("spelling", best) if like >= 0.8 else Match("unknown", "")


# What the model is asked

FIND = """\
You are shown a sheet of up to six pictures, numbered 1 to 6 in their top left corners, of the \
mouth of one street in Britain. Look for a street name plate: a low, wide, short plate with the \
name of a street in capitals, usually black on white, on two short posts, a wall, a fence or a \
house. It is not a direction sign, a house name, a shop sign, a number plate or a traffic sign.
For each plate that you can see, give the number of the picture, and its left, right, top and \
bottom on the whole sheet, in pixels. Give none if you see none. Most sheets have none.
"""
FOUND: dict[str, Any] = {
    "type": "object",
    "properties": {
        "plates": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    key: {"type": "integer"}
                    for key in ("picture", "left", "right", "top", "bottom")
                },
                "required": ["picture", "left", "right", "top", "bottom"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["plates"],
    "additionalProperties": False,
}
READ = """\
You are shown a small picture cut from a street-level photograph taken in Britain. If there is a \
street name plate near its middle, read it. Write only the letters that you can see, with "..." \
for any that you cannot, and never complete a name from what it is likely to be.
plate: whether it is a street name plate, which is a wide, short plate with the name of a street.
name: the name of the street on it.
below: any other words on it, such as "leading to" or "no through road", or "".
lines: how many lines the name itself takes.
mount: what it is on.
style: "black on white", or "other".
left, right: the columns of the picture where the plate begins and ends, in pixels.
"""
READING: dict[str, Any] = {
    "type": "object",
    "properties": {
        "plate": {"type": "boolean"},
        "name": {"type": "string"},
        "below": {"type": "string"},
        "lines": {"type": "integer"},
        "mount": {"type": "string", "enum": ["posts", "wall", "fence", "building", "other"]},
        "style": {"type": "string", "enum": ["black on white", "other"]},
        "left": {"type": "integer"},
        "right": {"type": "integer"},
    },
    "required": ["plate", "name", "below", "lines", "mount", "style", "left", "right"],
    "additionalProperties": False,
}
TILE = (504, 280)
SHEET = 6


@dataclass(frozen=True)
class Seen:
    """A plate that was read in one photograph, and the direction that it is in."""

    photo: str
    bearing: float
    east: float
    north: float
    answer: Mapping[str, Any]


def where(mouth: Mouth, seen: Sequence[Seen]) -> tuple[float, float, float]:
    """Where a plate is, and how far out that can be: where the directions to it cross, if they do
    near the mouth, and otherwise the corner that they are nearest to."""
    import numpy as np

    if len(seen) > 1:
        x, y, _, spread = signs.cross(
            np.array([each.east for each in seen]),
            np.array([each.north for each in seen]),
            np.array([each.bearing for each in seen]),
            misplaced=2.0,
        )
        if spread < 8 and math.hypot(x - mouth.east, y - mouth.north) < 25:
            return x, y, max(signs.LEAST_ERROR, 1.5 * spread)

    def miss(corner: tuple[float, float]) -> float:
        return sum(
            abs(float(turned(math.atan2(corner[0] - s.east, corner[1] - s.north) - s.bearing)))
            for s in seen
        )

    x, y = min(mouth.corners(), key=miss)
    return x, y, 8.0


def once(records: Sequence[dict[str, Any]], within: float = 15.0) -> list[dict[str, Any]]:
    """Plates, without those that were seen from two mouths, or read in two ways at one: of one
    street, and nearly in one place. The one that was read whole, or in most photographs, stays."""
    order = {"match": 0, "part": 1, "spelling": 2, "unknown": 3}
    kept: list[dict[str, Any]] = []
    for each in sorted(records, key=lambda r: (order[r["match"]], -r["views"], r["at"])):
        twin = next(
            (
                other
                for other in kept
                if each["street"]
                and other["street"] == each["street"]
                and math.dist(other["at"], each["at"]) < within
            ),
            None,
        )
        if twin is None:
            kept.append(dict(each))
            continue
        have = {photo["id"] for photo in twin["photographs"]}
        twin["photographs"] = twin["photographs"] + [
            photo for photo in each["photographs"] if photo["id"] not in have
        ]
        twin["views"] = len({photo["id"] for photo in twin["photographs"]})
    return kept
