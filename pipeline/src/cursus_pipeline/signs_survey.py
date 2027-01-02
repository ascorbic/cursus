"""A survey of road signs from street-level photographs: `cursus survey signs`.

Six stages, each of which leaves a file in a working directory and can be run again alone:

- `candidates` asks Mapillary for the photographs along some roads, and for where its detector saw
  something like a sign in each. `group` works out which boxes are one thing (`signs.py`).
- `crops` cuts a small square around each candidate from its best few photographs.
- `read` has a model say what is in each crop. `escalate` has a larger one read again those that
  the smaller was unsure of.
- `place` crosses the bearings of what was read, and writes the signs as GeoJSON.

Mapillary's detections are an index of where to look and nothing else: its terms do not allow them
to be published. No kind and no position in the output comes from them. The output rests on what
the model read in a crop and where in the crop it found it. Delete the working directory when the
survey is done: it holds pieces of photographs, and those are not kept either.

`anthropic`, `pillow` and `mapbox-vector-tile` are needed, which only the `survey` dependency group
has: `uv run --group survey cursus survey signs ...`.
"""

import base64
import json
import math
import os
import time
from collections import Counter, defaultdict
from collections.abc import Collection, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import shapely
from shapely.geometry import shape
from shapely.ops import substring

from cursus_pipeline import osgb, signs, tables
from cursus_pipeline.errors import CursusError
from cursus_pipeline.signs import Camera, Crop, Plate, Reading, Road, Sighting

TOKEN = "MAPILLARY_ACCESS_TOKEN"
MAPILLARY = "https://graph.mapillary.com/"
PHOTOGRAPH = "https://www.mapillary.com/app/?pKey={}&focus=photo"
PUBLIC_ROADS = ("way.road.major", "way.road.minor")
# Dollars for a million tokens, in and out, and for reading the cache. A batch is half of each.
PRICES: Mapping[str, tuple[float, float, float]] = {
    "claude-haiku-5-5": (0.10, 0.50, 0.01),
    "claude-sonnet-5-6": (2.00, 10.00, 0.10),
    "claude-opus-5-6": (4.00, 20.00, 0.20),
}
SMALL, LARGE = "claude-haiku-5-5", "claude-opus-5-6"
# How far from the surveyed roads something may be and still be taken for one of their signs.
BESIDE = 30.0
# How far apart two places of one sign can be, when drives disagree.
SAME = 12.0
# Requests to the model at the same time.
AT_ONCE = 16
IN_BATCH = 500
# Candidates closer than this are looked at as one. Their readings can still show two signs.
MERGED = 2.5
# The least part of the photographs that should show a candidate that do.
LEAST_SHARE = 0.04
# A sign that only one photograph shows is looked at if it is at least this many pixels high.
ALONE = 45.0

DIAGRAMS: Mapping[str, str] = {
    "504.1": "crossroads",
    "505.1": "T-junction",
    "506.1": "side road",
    "507.1": "staggered junction",
    "510": "roundabout",
    "512": "bend",
    "512.1": "junction on a bend",
    "512.2": "crossroads on a bend",
    "513": "double bend",
    "515": "sharp deviation (a board of black and white chevrons)",
    "516": "road narrows on both sides",
    "517": "road narrows on one side",
    "520": "end of dual carriageway",
    "521": "two-way traffic",
    "523.1": "steep hill downwards",
    "524.1": "steep hill upwards",
    "528": "hump bridge",
    "530": "low bridge ahead (height in a triangle)",
    "543": "traffic signals ahead",
    "544": "zebra crossing ahead",
    "544.1": "pedestrians in road",
    "545": "children",
    "548": "cattle",
    "549": "sheep",
    "550": "wild horses or ponies",
    "550.1": "accompanied horses or ponies",
    "551": "wild animals (deer)",
    "552": "cattle grid",
    "554": "worded warning in a triangle (such as Ford)",
    "556": "uneven road",
    "557": "slippery road",
    "557.1": "road humps",
    "559": "falling rocks",
    "562": "other danger (exclamation mark)",
    "582": "slow-moving military vehicles (tank)",
    "583": "slow-moving vehicles (tractor)",
    "950": "cyclists",
    "601.1": "stop",
    "602": "give way",
    "606": "turn left or right (arrow, blue circle)",
    "609": "turn ahead (bent arrow, blue circle)",
    "610": "keep left or right (diagonal arrow, blue circle)",
    "611.1": "mini-roundabout",
    "612": "no right turn",
    "613": "no left turn",
    "614": "no U-turn",
    "615": "give way to oncoming vehicles",
    "616": "no entry",
    "617": "no vehicles",
    "619": "no motor vehicles",
    "622.1A": "goods vehicle weight limit (lorry)",
    "626.2A": "weak bridge weight limit",
    "629A": "width limit",
    "629.2A": "height limit",
    "632": "no overtaking",
    "636": "no waiting",
    "642": "clearway",
    "670": "speed limit in mph",
    "671": "national speed limit (white circle with a black diagonal bar)",
    "674": "20 mph zone",
    "675": "end of 20 mph zone",
    "801": "parking",
    "811": "priority over oncoming vehicles",
    "816": "no through road",
    "820": "route unsuitable",
    "878": "speed camera",
    "956": "shared cycle and foot path",
}

INSTRUCTIONS = f"""\
You are shown one small square cut from a street-level photograph taken in Britain. Say what the \
sign nearest to its middle is. Take everything on the same post or frame together, and ignore \
signs on other posts.

what:
- "road sign": a sign put up for people using the road: warnings, orders, speed limits, \
chevrons, direction signs, brown tourist signs, village name boards, and byway or footpath fingers.
- "notice": a board with words or symbols about the land, such as a military, danger, access or \
parish notice, or a street name plate.
- "private sign": a sign of a business, farm or house, an advertisement, or an estate agent's \
board.
- "not a sign": anything else, such as a post, tree, fence, gate, bin, marker post, vehicle, \
lamp, window, road marking or temporary roadworks.
side: "front" if you can see the face, "back" if you see it from behind (usually plain grey), \
"edge" if it is too side-on to tell.
plates: one entry for each plate that you can see, from the top, including the plates with words \
below a sign. Empty if it is not a sign. For each:
- diagram: its number in the list below if it is there, otherwise "". Direction signs, name \
boards, fingers and notices have none. From behind, only a stop sign (an octagon) and a give way \
sign (a triangle pointing down) can be known by their shape: give their number, or "" for others.
- name: what it is, in a few plain words, with which way it points if it points.
- text: the words and numbers on it, exactly as written, with " / " between lines. Write only what \
you can read, and put "..." for what you cannot. Never guess at a word from what such signs \
usually say.
left, right: the columns of the picture, in pixels from its left, where the sign begins and ends.
confidence: "high" if nobody could doubt what it is, "medium" if it is likely, "low" if it is a \
guess.

Diagram numbers:
{"\n".join(f"{number} {name}" for number, name in DIAGRAMS.items())}
"""

SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "what": {"type": "string", "enum": list(signs.WHATS)},
        "side": {"type": "string", "enum": ["front", "back", "edge"]},
        "plates": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "diagram": {"type": "string"},
                    "name": {"type": "string"},
                    "text": {"type": "string"},
                },
                "required": ["diagram", "name", "text"],
                "additionalProperties": False,
            },
        },
        "left": {"type": "integer"},
        "right": {"type": "integer"},
        "confidence": {"type": "string", "enum": ["high", "medium", "low"]},
    },
    "required": ["what", "side", "plates", "left", "right", "confidence"],
    "additionalProperties": False,
}


class SurveyError(CursusError):
    """The survey cannot go on."""


# The working directory


@dataclass(frozen=True)
class Work:
    """Where the stages leave their files."""

    root: Path

    def read(self, name: str) -> Any:  # noqa: ANN401
        path = self.root / f"{name}.json"
        if not path.is_file():
            raise SurveyError(f"{path} is missing: run the stage that makes it first")
        return json.loads(path.read_text())

    def write(self, name: str, content: object) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / f"{name}.json").write_text(json.dumps(content))

    def count(self, stage: str, **numbers: float) -> None:
        """Keep what a stage cost, over its earlier run if it had one."""
        path = self.root / "costs.json"
        costs = json.loads(path.read_text()) if path.is_file() else {}
        costs[stage] = numbers
        self.write("costs", costs)


# Roads


def load_roads(data: Path, tiles: Sequence[str], reconstruction: str = "present") -> list[Road]:
    """The public roads of some tiles, from the centrelines of a build."""
    found = []
    for tile in tiles:
        path = (
            data
            / f"work/reconstruct/reconstruction={reconstruction}/centrelines/tile={tile}"
            / "centrelines.parquet"
        )
        if not path.is_file():
            raise SurveyError(f"no centrelines for {tile}: run `cursus build` for it first")
        found += [
            Road(f"{each.way}:{each.part}", each.geometry, each.width)
            for each in tables.read(path, tables.Centreline)
            if each.class_ in PUBLIC_ROADS
        ]
    return found


def stretch(
    roads: Sequence[Road], start: tuple[float, float], end: tuple[float, float], sides: float
) -> list[shapely.LineString]:
    """The way between two places by public road, and the first part of each road that joins it."""
    main = signs.route([road.line for road in roads], start, end)
    found = [main]
    for road in roads:
        line = road.line
        if shapely.hausdorff_distance(line, main) < 1 or line.within(main.buffer(1)):
            continue
        for each in (line, shapely.reverse(line)):
            if main.distance(shapely.Point(each.coords[0])) < 0.5:
                found.append(substring(each, 0, sides))
    return found


# Mapillary


class Mapillary:
    """Its API, a request at a time. The token is only ever in a header."""

    def __init__(self, environment: Mapping[str, str] = os.environ) -> None:
        token = environment.get(TOKEN, "").strip()
        if not token:
            raise SurveyError(f"set {TOKEN}")
        self._client = httpx.Client(timeout=90, headers={"Authorization": f"OAuth {token}"})
        self._plain = httpx.Client(timeout=90)
        self.requests = 0
        self.photographs = 0
        self.bytes = 0

    def get(self, path: str, **parameters: str | int) -> Any:  # noqa: ANN401
        problem = ""
        for attempt in range(5):
            self.requests += 1
            try:
                answer = self._client.get(MAPILLARY + path, params=parameters)
            except httpx.TransportError as error:
                problem = type(error).__name__
            else:
                if answer.status_code == 200:
                    return answer.json()
                problem = f"status {answer.status_code}"
                if answer.status_code in (400, 401, 403):
                    break
            time.sleep(2 + 3 * attempt)
        raise SurveyError(f"Mapillary refused {path or 'a list of photographs'}: {problem}")

    def photograph(self, url: str) -> bytes:
        answer = self._plain.get(url)
        answer.raise_for_status()
        self.photographs += 1
        self.bytes += len(answer.content)
        return answer.content


def chunks[T](items: Sequence[T], size: int) -> Iterator[Sequence[T]]:
    for start in range(0, len(items), size):
        yield items[start : start + size]


def sign_like(value: str) -> bool:
    """Whether a detection is worth a look. The detector's own word for it goes no further."""
    return "traffic-sign" in value or value.startswith("object--sign")


def box_of(geometry: str) -> signs.Box:
    """The box around a detection's outline, which is a vector tile in base64."""
    import mapbox_vector_tile

    layer = next(iter(mapbox_vector_tile.decode(base64.b64decode(geometry)).values()))
    extent = layer["extent"]
    points = [
        point
        for each in layer["features"]
        for point in shapely.get_coordinates(shape(each["geometry"]))
    ]
    across, up = [p[0] / extent for p in points], [p[1] / extent for p in points]
    return min(across), 1 - max(up), max(across), 1 - min(up)


# The stages


def find_candidates(
    work: Work,
    mapillary: Mapillary,
    lines: Sequence[shapely.LineString],
    roads: Sequence[Road],
    since: str | None,
) -> None:
    began = time.monotonic()
    area = shapely.union_all(list(lines))
    wanted: dict[str, str] = {}
    searched = area.buffer(25)
    west, south, east, north = searched.bounds
    step = 200.0
    for column in range(math.ceil((east - west) / step)):
        for row in range(math.ceil((north - south) / step)):
            box = shapely.box(
                west + column * step,
                south + row * step,
                west + (column + 1) * step,
                south + (row + 1) * step,
            )
            if not box.intersects(searched):
                continue
            x0, y0, x1, y1 = box.bounds
            lon, lat = osgb.to_degrees(eastings=[x0, x1], northings=[y0, y1])
            limits = {"start_captured_at": since} if since else {}
            found = mapillary.get(
                "images",
                bbox=",".join(f"{each:.6f}" for each in (lon[0], lat[0], lon[1], lat[1])),
                fields="id",
                limit=2000,
                **limits,
            )["data"]
            if len(found) >= 2000:
                raise SurveyError("a search was cut off at 2,000 photographs: use --since")
            wanted.update({each["id"]: "" for each in found})

    fields = (
        "id,captured_at,sequence,is_pano,width,height,camera_parameters,"
        "computed_rotation,computed_geometry,detections.limit(1000){value,geometry}"
    )
    cameras, boxes = [], {}
    unplaced = 0
    with ThreadPoolExecutor(3) as pool:
        answers = pool.map(
            lambda some: mapillary.get("", ids=",".join(some), fields=fields),
            chunks(sorted(wanted), 50),
        )
        for answer in answers:
            for photo in answer.values():
                place = (photo.get("computed_geometry") or {}).get("coordinates")
                lens = photo.get("camera_parameters") or []
                pano = bool(photo.get("is_pano"))
                if not place or not photo.get("computed_rotation") or (len(lens) < 3 and not pano):
                    unplaced += 1
                    continue
                lon, lat = place
                [e], [n] = osgb.to_national_grid(longitudes=[lon], latitudes=[lat])
                if not searched.contains(shapely.Point(e, n)):
                    continue
                cameras.append(
                    Camera(
                        id=photo["id"],
                        sequence=photo["sequence"],
                        captured=photo["captured_at"],
                        east=e,
                        north=n,
                        width=photo["width"],
                        height=photo["height"],
                        lens=None if pano else (lens[0], lens[1], lens[2]),
                        rotation=tuple(photo["computed_rotation"]),
                        convergence=math.radians((lon + 2) * math.sin(math.radians(lat))),
                    )
                )
                boxes[photo["id"]] = [
                    box_of(each["geometry"])
                    for each in (photo.get("detections") or {}).get("data", [])
                    if sign_like(each["value"])
                ]
    work.write(
        "photographs",
        {
            "cameras": [asdict(each) for each in signs.in_lane(cameras, roads)],
            "boxes": boxes,
        },
    )
    work.count(
        "candidates",
        requests=mapillary.requests,
        seconds=time.monotonic() - began,
        photographs=len(cameras),
        without_a_pose=unplaced,
        boxes=sum(map(len, boxes.values())),
        metres=sum(each.length for each in lines),
    )


def resolution(camera: Camera) -> float:
    """Pixels to the radian, at the middle of a photograph."""
    if camera.lens is None:
        return camera.width / (2 * math.pi)
    return camera.lens[0] * max(camera.width, camera.height)


def sightings(
    cameras: Sequence[Camera], boxes: Mapping[str, Sequence[signs.Box]]
) -> list[Sighting]:
    found = []
    for camera in cameras:
        for box in signs.assemblies([(a, b, c, d) for a, b, c, d in boxes[camera.id]]):
            middle = (box[0] + box[2]) / 2
            bearing, elevation = camera.ray(middle, (box[1] + box[3]) / 2)
            size = camera.ray(middle, box[1])[1] - camera.ray(middle, box[3])[1]
            if size * resolution(camera) < 8:
                continue
            found.append(
                Sighting(
                    camera.id,
                    camera.sequence,
                    camera.east,
                    camera.north,
                    bearing,
                    elevation,
                    size,
                    box,
                )
            )
    return found


def group_candidates(work: Work, lines: Sequence[shapely.LineString], views: int) -> None:
    """Which boxes are one thing, and which photographs of each to look at."""
    began = time.monotonic()
    stored = work.read("photographs")
    cameras = {each["id"]: camera_from(each) for each in stored["cameras"]}
    pixels = {key: resolution(camera) for key, camera in cameras.items()}
    seen = sightings(list(cameras.values()), stored["boxes"])
    groups, alone = signs.group(seen)
    expected = signs.facing(list(cameras.values()))
    off = signs.disagreement(groups)
    area = shapely.union_all(list(lines))
    candidates: list[dict[str, Any]] = []
    for found in signs.merged(groups, MERGED):
        shown = len({each.photo for each in found.sightings})
        should = expected(found.east, found.north)
        if shown < max(2, LEAST_SHARE * should):
            continue
        if area.distance(shapely.Point(found.east, found.north)) > BESIDE:
            continue
        chosen = signs.choose_views(found, pixels, views, off)
        candidates.append(
            {
                "seen_in": shown,
                "expected": should,
                "near": [found.east, found.north],
                "views": [{"photo": each.photo, "box": each.box} for each in chosen],
            }
        )
    for view in alone:
        # Where there are many photographs, others would have shown it too.
        ahead = (
            view.east + 15 * math.sin(view.bearing),
            view.north + 15 * math.cos(view.bearing),
        )
        if view.size * pixels[view.photo] >= ALONE and expected(*ahead) <= 1 / LEAST_SHARE:
            candidates.append(
                {"seen_in": 1, "near": None, "views": [{"photo": view.photo, "box": view.box}]}
            )
    work.write("candidates", candidates)
    work.write("drives", [[*part, metres] for part, metres in sorted(off.items())])
    work.count(
        "groups",
        seconds=time.monotonic() - began,
        sightings=len(seen),
        groups=len(groups),
        alone=len(alone),
        candidates=len(candidates),
        views=sum(len(each["views"]) for each in candidates),
    )


def camera_from(stored: Mapping[str, Any]) -> Camera:
    return Camera(
        **{
            **stored,
            "lens": tuple(stored["lens"]) if stored["lens"] else None,
            "rotation": tuple(stored["rotation"]),
        }
    )


def cut_crops(work: Work, mapillary: Mapillary, size: int, room: float) -> None:
    """Cut a square for each view. Whole photographs are only ever in memory."""
    from PIL import Image

    began = time.monotonic()
    cameras = {each["id"]: each for each in work.read("photographs")["cameras"]}
    wanted: dict[str, list[tuple[str, Any]]] = defaultdict(list)
    for index, candidate in enumerate(work.read("candidates")):
        for number, view in enumerate(candidate["views"]):
            wanted[view["photo"]].append((f"c{index:04d}-{number}", view))
    folder = work.root / "crops"
    folder.mkdir(parents=True, exist_ok=True)
    for old in folder.glob("*.jpg"):
        old.unlink()
    crops = {}

    def cut(photo: str, url: str) -> dict[str, Any]:
        camera = cameras[photo]
        made = {}
        with Image.open(BytesIO(mapillary.photograph(url))) as picture:
            image = picture.convert("RGB")
        for name, view in wanted[photo]:
            crop = signs.crop_for(
                photo, tuple(view["box"]), camera["width"], camera["height"], size, room
            )
            edges = (
                round(crop.left * image.width),
                round(crop.top * image.height),
                round(crop.right * image.width),
                round(crop.bottom * image.height),
            )
            piece = image.crop(edges).resize((size, size), Image.Resampling.LANCZOS)
            piece.save(folder / f"{name}.jpg", quality=88)
            made[name] = asdict(crop)
        return made

    for some in chunks(sorted(wanted), 50):
        answer = mapillary.get("", ids=",".join(some), fields="id,thumb_original_url")
        with ThreadPoolExecutor(4) as pool:
            for made in pool.map(
                lambda each: cut(each["id"], each["thumb_original_url"]), answer.values()
            ):
                crops.update(made)
    work.write("crops", crops)
    work.count(
        "crops",
        requests=mapillary.requests,
        photographs=mapillary.photographs,
        megabytes=mapillary.bytes / 1e6,
        crops=len(crops),
        seconds=time.monotonic() - began,
    )


# The model


def request_for(image: bytes, size: int, model: str, effort: str, hold: str) -> dict[str, Any]:
    """One crop's request. It holds the picture and the instructions, and nothing about where the
    picture is from. The instructions are most of it, so they are cached, for as long as `hold`."""
    return {
        "model": model,
        "max_tokens": 4000,
        "system": [
            {
                "type": "text",
                "text": INSTRUCTIONS,
                "cache_control": {"type": "ephemeral", "ttl": hold},
            }
        ],
        "output_config": {
            "effort": effort,
            "format": {"type": "json_schema", "schema": SCHEMA},
        },
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/jpeg",
                            "data": base64.b64encode(image).decode(),
                        },
                    },
                    {"type": "text", "text": f"The picture is {size} pixels square."},
                ],
            }
        ],
    }


def reading_from(answer: Mapping[str, Any], model: str, size: int) -> Reading:
    left, right = sorted((float(answer["left"]), float(answer["right"])))
    return Reading(
        what=answer["what"],
        side=answer["side"],
        plates=tuple(
            Plate(each["diagram"].strip(), each["name"].strip(), each["text"].strip())
            for each in answer["plates"]
        ),
        left=min(max(left, 0), size),
        right=min(max(right, 0), size),
        confidence=answer["confidence"],
        model=model,
        own=answer.get("own", True),
    )


def dollars(usage: Mapping[str, float], model: str, batch: bool) -> float:
    """What some requests cost. Writing to the cache costs more the longer it is to be held, and a
    batch has it held for an hour."""
    into, out, cached = PRICES[model]
    spent = (
        usage["input"] * into
        + usage["cache_write"] * into * (2 if batch else 1.25)
        + usage["cache_read"] * cached
        + usage["output"] * out
    ) / 1e6
    return spent / 2 if batch else spent


def combine(work: Work, small: str, larger: str) -> dict[str, Any]:
    """Both models' readings as one: the larger's where it read a crop, and elsewhere the smaller's,
    corrected by what the larger said of the same side."""
    one, other, crops = work.read(small), work.read(larger), work.read("crops")
    cameras = {each["id"]: camera_from(each) for each in work.read("photographs")["cameras"]}

    def direction(name: str) -> float:
        crop = crops[name]
        return cameras[crop["photo"]].ray((crop["left"] + crop["right"]) / 2, 0.5)[0]

    again: dict[str, list[str]] = defaultdict(list)
    for name in sorted(other):
        again[name.split("-")[0]].append(name)
    both = {}
    for name, stored in one.items():
        if name in other:
            both[name] = other[name]
            continue
        size = crops[name]["pixels"]
        reading = reading_from(stored, stored["model"], size)
        if reading.what != "not a sign":
            same_side = [
                reading_from(other[each], other[each]["model"], size)
                for each in again[name.split("-")[0]]
                if abs(signs.turned(direction(each) - direction(name))) < math.pi / 2
            ]
            mended = signs.corrected(reading, same_side)
            if mended is None:
                continue
            stored = asdict(mended)
        both[name] = stored
    return both


def read_crops(
    work: Work,
    names: Sequence[str],
    model: str,
    effort: str,
    store: str,
    batch: bool,
    limit: float,
) -> None:
    """Have a model read crops, and add to a file of readings what it says."""
    import anthropic

    if model not in PRICES:
        raise SurveyError(f"no price is known for {model}")
    began = time.monotonic()
    crops = work.read("crops")
    path = work.root / f"{store}.json"
    stored: dict[str, Any] = json.loads(path.read_text()) if path.is_file() else {}
    todo = [name for name in names if name not in stored]
    client = anthropic.Anthropic()
    usage: Counter[str] = Counter()
    failed: Counter[str] = Counter()

    def request(name: str) -> dict[str, Any]:
        image = (work.root / "crops" / f"{name}.jpg").read_bytes()
        hold = "1h" if batch else "5m"
        return request_for(image, crops[name]["pixels"], model, effort, hold)

    def keep(name: str, message: Any) -> None:  # noqa: ANN401
        used = message.usage
        usage["requests"] += 1
        usage["input"] += used.input_tokens
        usage["cache_write"] += used.cache_creation_input_tokens or 0
        usage["cache_read"] += used.cache_read_input_tokens or 0
        usage["output"] += used.output_tokens
        if message.stop_reason != "end_turn":
            failed[str(message.stop_reason)] += 1
            return
        text = next(each.text for each in reversed(message.content) if each.type == "text")
        stored[name] = json.loads(text) | {"model": model}

    # A batch that was sent and not collected, because the command was stopped, is picked up.
    waiting = work.root / f"{store}-batch.txt"
    try:
        if batch and (todo or waiting.is_file()):
            if not waiting.is_file():
                # In parts, as a request with thousands of pictures takes too long to send.
                for some in chunks(todo, IN_BATCH):
                    sent = client.messages.batches.create(
                        requests=[{"custom_id": name, "params": request(name)} for name in some]  # type: ignore[typeddict-item, unused-ignore]
                    )
                    with waiting.open("a") as out:
                        out.write(sent.id + "\n")
            for number in waiting.read_text().split():
                print(f"waiting for batch {number}", flush=True)
                while client.messages.batches.retrieve(number).processing_status != "ended":
                    time.sleep(15)
                for result in client.messages.batches.results(number):
                    if result.result.type == "succeeded":
                        keep(result.custom_id, result.result.message)
                    else:
                        failed[result.result.type] += 1
            waiting.unlink()
        else:
            # The first alone, to fill the cache for the others, and then in small lots, so that the
            # limit is looked at between them.
            for some in (todo[:1], *chunks(todo[1:], 96)):
                if dollars(usage, model, False) > limit:
                    raise SurveyError(f"stopped at the limit of ${limit:.2f}")
                with ThreadPoolExecutor(AT_ONCE) as pool:
                    messages = pool.map(
                        lambda name: client.messages.create(**request(name)),
                        some,
                    )
                    for name, message in zip(some, messages, strict=True):
                        keep(name, message)
                work.write(store, stored)
    finally:
        # What was paid for is kept and counted, however this ends.
        work.write(store, stored)
        spent = dollars(usage, model, batch)
        if usage:
            ledger = work.root / "spending.jsonl"
            row = {
                "store": store,
                "model": model,
                "effort": effort,
                "batch": batch,
                "dollars": spent,
                "seconds": time.monotonic() - began,
                **usage,
                "failed": dict(failed),
            }
            with ledger.open("a") as out:
                out.write(json.dumps(row) + "\n")
        print(
            f"{model}: {usage['requests']} crops, ${spent:.4f}, failed {dict(failed)}", flush=True
        )


def by_candidate(readings: Mapping[str, Any], crops: Mapping[str, Any]) -> dict[str, list[str]]:
    """The names of the crops of each candidate that have a reading."""
    found: dict[str, list[str]] = defaultdict(list)
    for name in sorted(crops):
        if name in readings:
            found[name.split("-")[0]].append(name)
    return found


def largest_views(work: Work, candidates: Collection[str], most: int) -> list[str]:
    """The crops of some candidates that a larger model should read: of each, those that were cut
    from most pixels."""
    crops = work.read("crops")
    cameras = {each["id"]: each for each in work.read("photographs")["cameras"]}
    of: dict[str, list[str]] = defaultdict(list)
    for name in crops:
        of[name.split("-")[0]].append(name)
    found = []
    for candidate in sorted(candidates):
        names = sorted(of[candidate])
        # The first two are the best from each side.
        found += names[:2]
        found += sorted(
            names[2:],
            key=lambda name: (
                (crops[name]["left"] - crops[name]["right"])
                * cameras[crops[name]["photo"]]["width"]
            ),
        )[: max(0, most - 2)]
    return found


def to_escalate(work: Work, store: str) -> dict[str, str]:
    """The candidates that a larger model should read, and why."""
    stored, crops = work.read(store), work.read("crops")
    found = {}
    for candidate, names in by_candidate(stored, crops).items():
        readings = [
            reading_from(stored[name], stored[name]["model"], crops[name]["pixels"])
            for name in names
        ]
        why = signs.uncertain(readings, lambda number: number in DIAGRAMS)
        if why:
            found[candidate] = why
    return found


# The output


@dataclass
class Found:
    """A sign, with every reading of it."""

    first: str  # the name of a crop, to find it again during a run
    readings: list[tuple[str, Reading]]  # crop, reading
    place: tuple[float, float, float, int] | None = None


WEIGHT = {"high": 3.0, "medium": 2.0, "low": 1.0}


def best_face(readings: Sequence[tuple[str, Reading]], sizes: Mapping[str, float]) -> Reading:
    """The reading to believe of several of one face: of the kind that most agree on, the one that
    saw it largest and read most."""
    votes: Counter[tuple[str, ...]] = Counter()
    for name, each in readings:
        better = 1.0 if each.model == SMALL else 3.0
        votes[signs.key_of(each)] += (  # type: ignore[assignment]
            better * WEIGHT[each.confidence] * (1 + min(sizes[name], 200) / 200)
        )
    top = votes.most_common(1)[0][0]
    alike = [(name, each) for name, each in readings if signs.key_of(each) == top]
    return max(
        alike,
        key=lambda pair: (
            WEIGHT[pair[1].confidence],
            pair[1].own and pair[1].model != SMALL,
            sum(len(plate.text.replace("...", "")) for plate in pair[1].plates) > 0,
            sizes[pair[0]],
        ),
    )[1]


def bearing_of(name: str, reading: Reading, crops: Mapping[str, Any], camera: Camera) -> float:
    """The direction of what was read, from where in the crop the model found it."""
    crop = Crop(**crops[name])
    across = crop.across((reading.left + reading.right) / 2)
    return camera.ray(across, (crop.top + crop.bottom) / 2)[0]


def apart_if_same(
    one: Found,
    other: Found,
    bearings: Mapping[str, tuple[Camera, float]],
    roads: Sequence[Road],
) -> float | None:
    """How far apart two places are, if they could be of one sign, and otherwise None.

    A drive can be further out along the road than the others allow for, and then what it saw has a
    place of its own. Across the road it is never far out. So two places some way apart are one sign
    if they read alike, are on the same side of the road, and were not seen side by side.
    """
    if one.place is None or other.place is None:
        return None
    away = math.dist(one.place[:2], other.place[:2])
    if away > SAME:
        return None
    alike = 0.0
    for name, reading in one.readings:
        camera, bearing = bearings[name]
        for name2, reading2 in other.readings:
            camera2, bearing2 = bearings[name2]
            turn = abs(float(signs.turned(bearing - bearing2)))
            if camera.id == camera2.id and turn > math.radians(1.5):
                return None
            if turn < math.pi / 2:
                alike = max(alike, signs.likeness(reading, reading2, True))
    if away < 2.0:
        return away
    if alike < 1.0 and not (alike >= 0.5 and away < 5.0):
        return None
    if away > 6.0:
        drives = [
            {bearings[name][0].sequence for name, _ in each.readings} for each in (one, other)
        ]
        if drives[0] & drives[1] and away > 10.0:
            return None
        middle = ((one.place[0] + other.place[0]) / 2, (one.place[1] + other.place[1]) / 2)
        road = signs.nearest_road(roads, *middle)
        if road is not None:
            sides = [signs.offset(road[0].line, *each.place[:2])[1] for each in (one, other)]  # type: ignore[index]
            if min(sides) < 0 < max(sides):
                return None
    return away


def explains(
    each: Found, view: Sighting, reading: Reading, bearings: Mapping[str, tuple[Camera, float]]
) -> bool:
    """Whether a sign that has a place is what a lone sighting saw."""
    if each.place is None:
        return False
    east, north = each.place[0] - view.east, each.place[1] - view.north
    away = math.hypot(east, north)
    off = abs(signs.turned(math.atan2(east, north) - view.bearing))
    return off < math.hypot(math.radians(3), 5 / max(away, 5)) and any(
        signs.likeness(reading, other, abs(signs.turned(bearings[name][1] - view.bearing)) < 1.5)
        >= 0.5
        for name, other in each.readings
    )


def settle_all(
    found: Sequence[Found],
    bearings: Mapping[str, tuple[Camera, float]],
    off: Mapping[tuple[str, int, int], float],
    misplaced: float = 1.0,
) -> signs.Settled:
    """Give every sign its place."""
    rows = [(i, *bearings[name]) for i, each in enumerate(found) for name, _ in each.readings]
    settled = signs.settle(rows, misplaced=misplaced, off=off)
    for index, each in enumerate(found):
        each.place = settled.places.get(index)
    return settled


def place_signs(
    work: Work, store: str, roads: Sequence[Road], lines: Sequence[shapely.LineString]
) -> dict[str, Any]:
    """Everything that was read, put in its place, as GeoJSON."""
    stored, crops = work.read(store), work.read("crops")
    cameras = {each["id"]: camera_from(each) for each in work.read("photographs")["cameras"]}
    off = {(name, x, y): metres for name, x, y, metres in work.read("drives")}
    sizes: dict[str, float] = {}
    bearings: dict[str, tuple[Camera, float]] = {}
    readings: dict[str, Reading] = {}
    seen: list[Sighting] = []
    by_photo: dict[str, list[str]] = defaultdict(list)
    order = {"high": 0, "medium": 1, "low": 2}
    for name in sorted(stored, key=lambda each: (order[stored[each]["confidence"]], each)):
        crop = Crop(**crops[name])
        reading = reading_from(stored[name], stored[name]["model"], crop.pixels)
        if reading.what == "not a sign":
            continue
        camera = cameras[crop.photo]
        bearing = bearing_of(name, reading, crops, camera)
        # Two candidates can share a crop's sign: one reading of it in one photograph is enough.
        if any(
            abs(signs.turned(bearing - bearings[each][1])) < 0.012 for each in by_photo[crop.photo]
        ):
            continue
        by_photo[crop.photo].append(name)
        readings[name], bearings[name] = reading, (camera, bearing)
        share = (reading.right - reading.left) / crop.pixels * (crop.right - crop.left)
        sizes[name] = share * camera.width
        middle, tall = (crop.top + crop.bottom) / 2, (crop.bottom - crop.top) * camera.height
        seen.append(
            Sighting(
                crop.photo,
                camera.sequence,
                camera.east,
                camera.north,
                bearing,
                camera.ray((crop.left + crop.right) / 2, middle)[1],
                tall / resolution(camera),
                (crop.left, crop.top, crop.right, crop.bottom),
                name,
            )
        )

    def alike(one: int, others: Any) -> Any:  # noqa: ANN401
        here = seen[one]
        return np.array(
            [
                signs.likeness(
                    readings[here.name],
                    readings[seen[each].name],
                    abs(signs.turned(here.bearing - seen[each].bearing)) < math.pi / 2,
                )
                for each in others
            ]
        )

    # Drives disagree by several metres at first. Each time round they are brought together by the
    # signs that they share, and then less misplacement is allowed for.
    found: list[Found] = []
    alone: list[Sighting] = []
    for misplaced in (6.0, 4.0, 2.5, 1.5):
        groups, alone = signs.group(seen, alike, misplaced)
        found = [
            Found(
                each.sightings[0].name,
                [(view.name, readings[view.name]) for view in each.sightings],
            )
            for each in groups
        ]
        settled = settle_all(found, bearings, off, misplaced)
        for name, (camera, bearing) in bearings.items():
            bearings[name] = settled.mended(camera), bearing
        seen = [
            replace(view, east=bearings[view.name][0].east, north=bearings[view.name][0].north)
            for view in seen
        ]
    settle_all(found, bearings, off)
    while True:
        pairs = [
            (away, i, j)
            for i in range(len(found))
            for j in range(i + 1, len(found))
            if (away := apart_if_same(found[i], found[j], bearings, roads)) is not None
        ]
        if not pairs:
            break
        # The nearest first, and no sign twice before the places are found again.
        used: set[int] = set()
        for _, i, j in sorted(pairs):
            if not {i, j} & used:
                used |= {i, j}
                found[i].readings += found[j].readings
                found[j].readings = []
        found = [each for each in found if each.readings]
        settle_all(found, bearings, off)
    settle_all(found, bearings, off)
    # What only one photograph shows has no place. It is kept if it was read without doubt, and if
    # no sign that has a place is that way.
    for view in alone:
        reading = readings[view.name]
        if reading.confidence == "high" and not any(
            explains(each, view, reading, bearings) for each in found
        ):
            found.append(Found(view.name, [(view.name, reading)]))

    area = shapely.union_all(list(lines))
    features: list[dict[str, Any]] = []
    for each in found:
        photos = [crops[name]["photo"] for name, _ in each.readings]
        taken = [cameras[photo].captured for photo in photos]
        record: dict[str, Any] = {
            "faces": [],
            "photographs": [
                {"id": photo, "date": datetime.fromtimestamp(when / 1000, UTC).date().isoformat()}
                for when, photo in sorted(set(zip(taken, photos, strict=True)), reverse=True)
            ],
            "read_by": sorted({reading.model for _, reading in each.readings}),
        }
        at = each.place
        for side in split_faces(each, crops, cameras):
            fronts = [pair for pair in side if pair[1].side == "front"] or side
            chosen = best_face(fronts, sizes)
            facing = None
            if at is not None:
                sums = [0.0, 0.0]
                for name, _ in fronts:
                    camera = bearings[name][0]
                    turn = math.atan2(camera.east - at[0], camera.north - at[1])
                    sums[0] += math.sin(turn)
                    sums[1] += math.cos(turn)
                toward = math.atan2(*sums)
                facing = signs.faces(toward, roads, at[0], at[1])
            record["faces"].append(
                {
                    "what": chosen.what,
                    "seen": chosen.side,
                    "facing": facing,
                    "plates": [asdict(plate) for plate in chosen.plates],
                    "reading": chosen.confidence,
                    "views": len(side),
                }
            )
        record["faces"].sort(key=lambda face: face["seen"] != "front")
        if not any(face["seen"] == "front" for face in record["faces"]):
            record["faces"] = record["faces"][:1]
        geometry = None
        if at is not None and at[2] < 20:
            island = any(
                plate["diagram"] == "610" for face in record["faces"] for plate in face["plates"]
            )
            x, y, moved = signs.verge(roads, at[0], at[1], island)
            if area.distance(shapely.Point(x, y)) > BESIDE:
                continue
            geometry = {"type": "Point", "coordinates": [round(x, 1), round(y, 1)]}
            record["error"] = round(max(at[2], moved + 1.5), 1)
            record["moved_to_verge"] = round(moved, 1)
        record["confidence"] = confidence(record)
        record["crop"] = each.first
        features.append({"type": "Feature", "geometry": geometry, "properties": record})
    features.sort(key=lambda each: (each["geometry"] is None, str(each["geometry"])))
    for number, feature in enumerate(features, 1):
        feature["properties"] = {"id": f"R{number:03d}", **feature["properties"]}
    return {
        "type": "FeatureCollection",
        "crs": {"type": "name", "properties": {"name": "urn:ogc:def:crs:EPSG::27700"}},
        "features": features,
    }


def split_faces(
    each: Found, crops: Mapping[str, Any], cameras: Mapping[str, Camera]
) -> list[list[tuple[str, Reading]]]:
    """Its readings, by which of its two sides the photograph was taken from."""
    first = None
    sides: tuple[list[tuple[str, Reading]], list[tuple[str, Reading]]] = ([], [])
    for name, reading in each.readings:
        crop = Crop(**crops[name])
        bearing = cameras[crop.photo].ray((crop.left + crop.right) / 2, 0.5)[0]
        first = bearing if first is None else first
        sides[abs(float(signs.turned(bearing - first))) > math.pi / 2].append((name, reading))
    return [side for side in sides if side]


def confidence(record: Mapping[str, Any]) -> str:
    """In the project's terms. `mapped` is a sign whose face was read without doubt, in two
    photographs or more, and that is placed to within 6 m. Anything less is `inferred`."""
    front = [face for face in record["faces"] if face["seen"] == "front"]
    sure = any(face["reading"] == "high" for face in front)
    placed = record.get("error", math.inf) <= 6.0
    return "mapped" if sure and placed and len(record["photographs"]) > 1 else "inferred"
