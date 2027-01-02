"""A survey of road signs from street-level photographs: `cursus survey signs`.

Five stages, each of which leaves a file in a working directory and can be run again alone:

- `candidates` asks Mapillary for the photographs along some roads, and for where its detector saw
  something like a sign in each. `group` works out which boxes are one thing (`signs.py`).
- `crops` cuts a small square around each candidate from its best few photographs.
- `read` has a small model say what is in each crop, as answers to a closed question.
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
from types import MappingProxyType
from typing import Any

import httpx
import numpy as np
import shapely
from shapely.geometry import shape
from shapely.ops import substring

from cursus_pipeline import osgb, signs, signs_again, signs_reading, signs_same, signs_verge, tables
from cursus_pipeline.errors import CursusError
from cursus_pipeline.signs import Camera, Crop, Road, Sighting
from cursus_pipeline.signs_reading import INSTRUCTIONS, SCHEMA, Agreed, Reading, View
from cursus_pipeline.signs_same import Spot

TOKEN = "MAPILLARY_ACCESS_TOKEN"
MAPILLARY = "https://graph.mapillary.com/"
PHOTOGRAPH = "https://www.mapillary.com/app/?pKey={}&focus=photo"
PUBLIC_ROADS = ("way.road.major", "way.road.minor")
NAMED = ("name", "reference")
# Dollars for a million tokens, in and out, and for reading the cache. A batch is half of each.
PRICES: Mapping[str, tuple[float, float, float]] = {
    "claude-haiku-5-5": (0.10, 0.50, 0.01),
    "claude-sonnet-5-6": (2.00, 10.00, 0.10),
    "claude-opus-5-6": (4.00, 20.00, 0.20),
}
SMALL = "claude-haiku-5-5"
# How far from the surveyed roads something may be and still be taken for one of their signs.
BESIDE = 30.0
# Photographs from before this, in milliseconds since 1970, have next to no detections: 2022.
DETECTED = 1_640_995_200_000
# Those from before this are too old to go by: 2018.
OLDEST = 1_514_764_800_000
# How far apart the whole photographs of a drive are that a model looks through, and their size.
EVERY = 10.0
WHOLE = (1008, 756)
# How far out a camera is taken to be from the others of its own drive, in metres.
WITHIN_DRIVE = 1.0
# How far apart along the road drives are taken to put one sign, each time round.
REACHES = (15.0, 12.0, 10.0, 8.0)
# How far apart along the road two lots of drives can put one sign.
FAR = 16.0
# A place with an error of more metres than this is none, and up to the other one it can be used.
LOST = 15.0
SURE = 8.0
# How far out a camera is taken to be from those of other drives, once its own drive is mended.
BETWEEN_DRIVES = 3.0
# The tokens that one crop takes, as measured.
USUAL: Mapping[str, float] = {"input": 170, "cache_write": 0, "cache_read": 2400, "output": 290}
# Requests to the model at the same time.
AT_ONCE = 16
IN_BATCH = 500
# A sign that only one photograph shows is looked at if it is at least this many pixels high.
ALONE = 45.0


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


def names_of(data: Path, tiles: Sequence[str], reconstruction: str = "present") -> set[str]:
    """The names and numbers of roads and places around some tiles, which signs here would have."""
    found: set[str] = set()
    for tile in tiles:
        base = data / f"work/reconstruct/reconstruction={reconstruction}/features"
        for kind in ("way", "site"):
            path = base / f"{kind}/tile={tile}/features.parquet"
            if path.is_file():
                for each in tables.read(path, tables.Version):
                    found |= {str(each.attrs[key]) for key in NAMED if each.attrs.get(key)}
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


def camera_of(photo: Mapping[str, Any]) -> Camera | None:
    """A photograph's camera, from Mapillary's answer, or None if it was never worked out."""
    place = (photo.get("computed_geometry") or {}).get("coordinates")
    lens = photo.get("camera_parameters") or []
    everywhere = bool(photo.get("is_pano"))
    if not place or not photo.get("computed_rotation") or (len(lens) < 3 and not everywhere):
        return None
    lon, lat = place
    [east], [north] = osgb.to_national_grid(longitudes=[lon], latitudes=[lat])
    turn = photo["computed_rotation"]
    return Camera(
        id=photo["id"],
        sequence=photo["sequence"],
        captured=photo["captured_at"],
        east=east,
        north=north,
        width=photo["width"],
        height=photo["height"],
        lens=None if everywhere else (lens[0], lens[1], lens[2]),
        rotation=(turn[0], turn[1], turn[2]),
        convergence=math.radians((lon + 2) * math.sin(math.radians(lat))),
    )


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
            limits = {"start_captured_at": f"{since}T00:00:00Z"} if since else {}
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
                camera = camera_of(photo)
                if camera is None:
                    unplaced += 1
                    continue
                if not searched.contains(shapely.Point(camera.east, camera.north)):
                    continue
                cameras.append(camera)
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


LOOK = """\
You are shown a whole photograph taken from a road in Britain. Find every sign and board that \
stands beside the road: traffic signs, direction signs, finger posts, village names, street names, \
and notices on posts. Count those that are small or far off too, and those seen from behind, which \
are plain grey. Leave out number plates, writing on vehicles, marks on the road, lamps and bare \
posts.
For each one give its left, top, right and bottom in pixels. Put everything on one post in one \
box. Give none if you see none. Most photographs of open road have none.
"""
LOOKED: dict[str, Any] = {
    "type": "object",
    "properties": {
        "signs": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    key: {"type": "integer"} for key in ("left", "top", "right", "bottom")
                },
                "required": ["left", "top", "right", "bottom"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["signs"],
    "additionalProperties": False,
}


def thinned(cameras: Sequence[Camera], apart: float) -> list[Camera]:
    """The photographs of one drive, without those that are nearer than this to the last."""
    kept: list[Camera] = []
    for each in sorted(cameras, key=lambda camera: camera.captured):
        if not kept or math.dist((each.east, each.north), (kept[-1].east, kept[-1].north)) >= apart:
            kept.append(each)
    return kept


def look_through(
    work: Work, mapillary: Mapillary, lines: Sequence[shapely.LineString], limit: float
) -> None:
    """Find what looks like a sign in drives that the detector was never run on, with the model.

    It takes the place of the detector's boxes and is used in the same way: each box is cut out and
    read by itself, in several photographs, before anything is said of it.
    """
    import anthropic
    from PIL import Image

    began = time.monotonic()
    stored = work.read("photographs")
    of: dict[str, list[Camera]] = defaultdict(list)
    for each in map(camera_from, stored["cameras"]):
        of[each.sequence].append(each)
    bare = [
        camera
        for drive in of.values()
        if not any(stored["boxes"][each.id] for each in drive)
        for camera in drive
        if camera.captured >= OLDEST
    ]
    drives = signs.choose_drives(bare, lines)
    chosen = [camera for name in drives for camera in thinned(of[name], EVERY)]
    links: dict[str, str] = {}
    for some in chunks([each.id for each in chosen], 50):
        answer = mapillary.get("", ids=",".join(some), fields="id,thumb_1024_url")
        links |= {key: each["thumb_1024_url"] for key, each in answer.items()}
    client = anthropic.Anthropic()
    usage: Counter[str] = Counter()

    def look(camera: Camera) -> tuple[Any, tuple[int, int], bool]:
        with Image.open(BytesIO(mapillary.photograph(links[camera.id]))) as picture:
            image = picture.convert("RGB")
        image.thumbnail(WHOLE)
        inverted = camera.ray(0.5, 0.3)[1] < camera.ray(0.5, 0.7)[1]
        if inverted:
            image = image.rotate(180)
        kept = BytesIO()
        image.save(kept, "JPEG", quality=88)
        message = client.messages.create(
            model=SMALL,
            max_tokens=3000,
            system=LOOK,
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": LOOKED}},
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/jpeg",
                                "data": base64.b64encode(kept.getvalue()).decode(),
                            },
                        },
                        {"type": "text", "text": f"It is {image.width} by {image.height} pixels."},
                    ],
                }
            ],
        )
        return message, image.size, inverted

    looked = []
    for lot in chunks(chosen, 60):
        if dollars(usage, SMALL, False) > limit:
            raise SurveyError(f"stopped at the limit of ${limit:.2f}")
        with ThreadPoolExecutor(6) as pool:
            for camera, (message, (wide, tall), inverted) in zip(
                lot, pool.map(look, lot), strict=True
            ):
                usage["requests"] += 1
                usage["input"] += message.usage.input_tokens
                usage["output"] += message.usage.output_tokens
                if message.stop_reason != "end_turn":
                    continue
                text = next(each.text for each in reversed(message.content) if each.type == "text")
                boxes = []
                for box in json.loads(text)["signs"]:
                    left, right = sorted((box["left"] / wide, box["right"] / wide))
                    top, bottom = sorted((box["top"] / tall, box["bottom"] / tall))
                    if inverted:
                        left, right, top, bottom = 1 - right, 1 - left, 1 - bottom, 1 - top
                    if 0 <= left < right <= 1 and 0 <= top < bottom <= 1:
                        boxes.append((left, top, right, bottom))
                stored["boxes"][camera.id] = boxes
                looked.append(camera.id)
    stored["looked"] = sorted(drives)
    work.write("photographs", stored)
    spent = dollars(usage, SMALL, False)
    with (work.root / "spending.jsonl").open("a") as out:
        out.write(json.dumps({"store": "look", "dollars": spent, "batch": False, **usage}) + "\n")
    work.count(
        "look",
        drives=len(drives),
        photographs=len(looked),
        boxes=sum(len(stored["boxes"][each]) for each in looked),
        dollars=spent,
        seconds=time.monotonic() - began,
    )
    print(f"looked through {len(looked)} photographs of {len(drives)} drives, ${spent:.4f}")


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
    """Which drives to use, what each of them saw, and which photographs of that to look at."""
    began = time.monotonic()
    stored = work.read("photographs")
    cameras = {each["id"]: camera_from(each) for each in stored["cameras"]}
    pixels = {key: resolution(camera) for key, camera in cameras.items()}
    looked = set(stored.get("looked", ()))
    drives = signs.choose_drives(
        # The detector has not been run on most old photographs, and there is nothing to go on.
        [each for each in cameras.values() if each.captured >= DETECTED or each.sequence in looked],
        lines,
    )
    area = shapely.union_all(list(lines))
    candidates: list[dict[str, Any]] = []
    for drive in sorted(drives):
        own = [each for each in cameras.values() if each.sequence == drive]
        groups, alone = signs.group(sightings(own, stored["boxes"]), misplaced=WITHIN_DRIVE)
        for found in groups:
            if area.distance(shapely.Point(found.east, found.north)) <= BESIDE:
                chosen = signs.choose_views(found, pixels, views)
                candidates.append(
                    {"drive": drive, "views": [{"photo": v.photo, "box": v.box} for v in chosen]}
                )
        candidates += [
            {"drive": drive, "views": [{"photo": view.photo, "box": view.box}]}
            for view in alone
            if view.size * pixels[view.photo] >= ALONE
        ]
    work.write("candidates", candidates)
    work.write("drives", drives)
    work.count(
        "groups",
        seconds=time.monotonic() - began,
        drives=len(drives),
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
        stored[name] = json.loads(text)

    # A batch that was sent and not collected, because the command was stopped, is picked up.
    waiting = work.root / f"{store}-batch.txt"
    try:
        if batch and todo and not waiting.is_file():
            # A batch cannot be stopped at a limit, so what it will cost is worked out first.
            likely = dollars({key: each * len(todo) for key, each in USUAL.items()}, model, True)
            if likely > limit:
                raise SurveyError(
                    f"{len(todo)} crops would cost about ${likely:.2f}, over ${limit:.2f}"
                )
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


def second_look(
    work: Work, features: Sequence[Mapping[str, Any]], model: str, effort: str, limit: float
) -> None:
    """Have a model look again at every sign that was not set aside, at its best pictures together,
    and keep what it says. What was asked before is not asked again."""
    import anthropic

    began = time.monotonic()
    drives = {each["id"]: each["sequence"] for each in work.read("photographs")["cameras"]}
    drive_of = {name: drives[crop["photo"]] for name, crop in work.read("crops").items()}
    path = work.root / "again.json"
    stored: dict[str, Any] = json.loads(path.read_text()) if path.is_file() else {}
    asked = {signs_again.key_of(n): n for n in signs_again.faces_to_ask(features, drive_of)}
    todo = [names for key, names in asked.items() if key not in stored]
    client = anthropic.Anthropic()
    usage: Counter[str] = Counter()

    def ask(names: Sequence[str]) -> Any:  # noqa: ANN401
        images = [(work.root / "crops" / f"{name}.jpg").read_bytes() for name in names]
        return client.messages.create(**signs_again.request_for(images, model, effort))

    for some in chunks(todo, 96):
        if dollars(usage, model, False) > limit:
            raise SurveyError(f"stopped at the limit of ${limit:.2f}")
        with ThreadPoolExecutor(AT_ONCE) as pool:
            for names, message in zip(some, pool.map(ask, some), strict=True):
                used = message.usage
                usage["requests"] += 1
                usage["input"] += used.input_tokens
                usage["cache_write"] += used.cache_creation_input_tokens or 0
                usage["cache_read"] += used.cache_read_input_tokens or 0
                usage["output"] += used.output_tokens
                if message.stop_reason == "end_turn":
                    text = next(b.text for b in reversed(message.content) if b.type == "text")
                    stored[signs_again.key_of(names)] = json.loads(text)
        work.write("again", stored)
    spent = dollars(usage, model, False)
    if usage:
        with (work.root / "spending.jsonl").open("a") as out:
            row = {"store": "again", "model": model, "dollars": spent, **usage}
            out.write(json.dumps({**row, "seconds": time.monotonic() - began}) + "\n")
    print(f"looked again at {usage['requests']} faces, ${spent:.4f}", flush=True)


# The output


class Survey:
    """Everything that was read of some roads, and what it was read from."""

    def __init__(self, work: Work, readings: Mapping[str, Any]) -> None:
        self.crops = {name: Crop(**each) for name, each in work.read("crops").items()}
        self.cameras = {
            each["id"]: camera_from(each) for each in work.read("photographs")["cameras"]
        }
        self.drives: Mapping[str, float] = work.read("drives")
        self.readings: dict[str, Reading] = {}
        self.bearings: dict[str, tuple[Camera, float]] = {}
        # How many pixels wide each sign was in its photograph.
        self.sizes: dict[str, float] = {}
        self.seen: dict[str, Sighting] = {}
        by_photo: dict[str, list[str]] = defaultdict(list)
        order = {"yes": 0, "partly": 1, "no": 2}
        read = {
            name: signs_reading.reading_from(answer, self.crops[name].pixels)
            for name, answer in readings.items()
        }
        for name in sorted(read, key=lambda each: (order[read[each].clear], each)):
            crop, reading = self.crops[name], read[name]
            if not reading.is_sign:
                continue
            camera = self.cameras[crop.photo]
            across = crop.across((reading.left + reading.right) / 2)
            bearing, _ = camera.ray(across, (crop.top + crop.bottom) / 2)
            # Two candidates can share a sign: one reading of it in one photograph is enough.
            if any(
                abs(signs.turned(bearing - self.bearings[each][1])) < 0.012
                for each in by_photo[crop.photo]
            ):
                continue
            by_photo[crop.photo].append(name)
            self.readings[name], self.bearings[name] = reading, (camera, bearing)
            share = (reading.right - reading.left) / crop.pixels * (crop.right - crop.left)
            self.sizes[name] = share * camera.width
            self.seen[name] = Sighting(
                crop.photo,
                camera.sequence,
                camera.east,
                camera.north,
                bearing,
                camera.ray((crop.left + crop.right) / 2, (crop.top + crop.bottom) / 2)[1],
                (crop.bottom - crop.top) * camera.height / resolution(camera),
                (crop.left, crop.top, crop.right, crop.bottom),
                name,
            )

    @property
    def drive_of(self) -> dict[str, str]:
        """The drive that each crop is from."""
        return {name: each.sequence for name, each in self.seen.items()}

    def tracks(self, drive: str) -> tuple[list[list[str]], list[str]]:
        """What one drive saw, as the crops that were cut of each thing and turned out to be signs,
        and those of which only one did."""
        of: dict[str, list[str]] = defaultdict(list)
        for name, seen in self.seen.items():
            if seen.sequence == drive:
                of[name.split("-")[0]].append(name)
        found = [sorted(names) for _, names in sorted(of.items())]
        return [each for each in found if len(each) > 1], [n[0] for n in found if len(n) == 1]

    def likeness(self, one: Sequence[str], other: Sequence[str]) -> float:
        """How well two lots of readings of one side go together."""
        fits = [
            signs_reading.likeness(self.readings[a], self.readings[b], True)
            for a in one
            for b in other
        ]
        # One stray reading does not part two that go together, nor join two that do not.
        ranked = sorted(fits, reverse=True)
        return (
            ranked[min(len(ranked) - 1, len(ranked) // 4)] if sum(fits) / len(fits) >= 0.25 else 0.0
        )

    def beside(self, one: Sequence[str], other: Sequence[str]) -> bool:
        """Whether two things were seen side by side in one photograph, so that they are two."""
        return any(
            self.crops[a].photo == self.crops[b].photo
            and abs(signs.turned(self.bearings[a][1] - self.bearings[b][1])) > 0.026
            for a in one
            for b in other
        )

    def apart(self, one: signs.Track, other: signs.Track) -> bool:
        """Whether two tracks of one drive are of two signs."""
        length, width = signs.gap(one, other)
        near = width < 2.5 and length < 4 + min(signs.LOOSE, one.error + other.error)
        return (
            not near
            or self.likeness(one.names, other.names) < 1
            or self.beside(one.names, other.names)
        )

    def view(self, name: str) -> View:
        camera, _ = self.bearings[name]
        return View(name, self.readings[name], camera.sequence, self.sizes[name])


@dataclass
class Face:
    """One side of one sign, as every drive that saw it read it."""

    names: list[str]
    drives: list[str]
    place: tuple[float, float, float, int] = (0.0, 0.0, math.inf, 0)


def track_of(
    survey: Survey, drive: str, names: Sequence[str], roads: Sequence[Road], settled: signs.Settled
) -> signs.Track | None:
    """Where one drive alone puts something, with the drive moved by what it is known to be out."""
    at = [settled.mended(survey.bearings[name][0]) for name in names]
    bearing = np.array([survey.bearings[name][1] for name in names])
    east, north = np.array([each.east for each in at]), np.array([each.north for each in at])
    x, y, _, spread = signs.cross(east, north, bearing, misplaced=WITHIN_DRIVE)
    looked = math.atan2(np.sin(bearing).mean(), np.cos(bearing).mean())
    if min(np.hypot(x - east, y - north)) > signs.REACH:
        return None
    found = signs.nearest_road(roads, x, y, looked)
    way = looked
    if found is not None:
        line = found[0].line
        _, _, ux, uy = signs.along(line, line.project(shapely.Point(x, y)))
        way = math.atan2(ux, uy)
    return signs.Track(drive, x, y, looked, way, tuple(names), min(spread, 50.0))


def track_at(survey: Survey, face: Face, roads: Sequence[Road]) -> signs.Track:
    """A face as a track, where it was found to be."""
    x, y = face.place[:2]
    bearing = np.array([survey.bearings[name][1] for name in face.names])
    looked = math.atan2(np.sin(bearing).mean(), np.cos(bearing).mean())
    way = looked
    found = signs.nearest_road(roads, x, y, looked)
    if found is not None:
        line = found[0].line
        _, _, ux, uy = signs.along(line, line.project(shapely.Point(x, y)))
        way = math.atan2(ux, uy)
    return signs.Track("", x, y, looked, way, tuple(face.names))


def join_tracks(survey: Survey, same: Sequence[signs.Track]) -> list[signs.Track]:
    """Tracks of one drive, with those put together that are of one sign: in one place, or alike
    and almost in one, and never seen side by side."""
    left = list(same)
    joined = []
    while left:
        one = left.pop(0)
        for other in list(left):
            if not signs.same_way(one, other):
                continue
            length, width = signs.gap(one, other)
            room = 4 + min(signs.LOOSE, one.error + other.error)
            fit = survey.likeness(one.names, other.names)
            if width > 2.5 or length > (room if fit >= 1 else 0.5 * room):
                continue
            if not survey.beside(one.names, other.names):
                one = replace(
                    min(one, other, key=lambda each: each.error), names=one.names + other.names
                )
                left.remove(other)
        joined.append(one)
    return joined


def find_faces(
    survey: Survey, roads: Sequence[Road]
) -> tuple[list[Face], list[str], dict[str, tuple[Camera, float]]]:
    """Every side of every sign, by matching what the drives saw: with the readings that no sign
    explains, and the cameras where they turned out to be."""
    tracks, alone = {}, []
    for drive in survey.drives:
        tracks[drive], lone = survey.tracks(drive)
        alone += lone
    faces: list[Face] = []
    settled = signs.Settled({}, {})
    for reach in REACHES:
        placed: list[signs.Track] = []
        for drive, own in tracks.items():
            here = [track_of(survey, drive, names, roads, settled) for names in own]
            placed += join_tracks(survey, [each for each in here if each is not None])
        clusters = signs.link(
            placed, lambda a, b: survey.likeness(a.names, b.names), reach, survey.apart
        )
        faces = [
            Face(
                [name for each in cluster for name in placed[each].names],
                sorted({placed[each].drive for each in cluster}),
            )
            for cluster in clusters
        ]
        if not faces:
            return [], alone, survey.bearings
        settled = settle_posts(survey, faces, roads)
    faces = gather(survey, faces, roads)
    settled = settle_posts(survey, faces, roads)
    mended = {name: (settled.mended(c), bearing) for name, (c, bearing) in survey.bearings.items()}
    unexplained = [
        name
        for name in alone
        if not any(explains(face, survey.sizes, name, mended) for face in faces)
    ]
    found = confirmed(survey, faces, alone, mended) + crossed(survey, unexplained, mended)
    if not found:
        return faces, unexplained, mended
    faces += [face for face in found if face not in faces]
    settled = settle_posts(survey, faces, roads)
    mended = {name: (settled.mended(c), bearing) for name, (c, bearing) in survey.bearings.items()}
    used = {name for face in faces for name in face.names}
    return faces, [name for name in unexplained if name not in used], mended


def confirmed(
    survey: Survey,
    faces: Sequence[Face],
    alone: Sequence[str],
    bearings: Mapping[str, tuple[Camera, float]],
) -> list[Face]:
    """The faces that single photographs of other drives show too, which are added to them. A drive
    that took a photograph a second has often only one of a sign that is near enough to read."""
    changed = []
    for name in alone:
        drive = survey.seen[name].sequence
        alike = [
            face
            for face in faces
            if drive not in face.drives
            and survey.likeness(face.names, [name]) >= 1
            and explains(face, survey.sizes, name, bearings)
        ]
        # Where two signs alike stand in one direction, there is no telling which it is.
        if len(alike) == 1:
            alike[0].names = [*alike[0].names, name]
            alike[0].drives = sorted({*alike[0].drives, drive})
            changed.append(alike[0])
    return changed


def crossed(
    survey: Survey, alone: Sequence[str], bearings: Mapping[str, tuple[Camera, float]]
) -> list[Face]:
    """Signs that no drive has twice, but of which two or more have one photograph that reads the
    same: each is where those cross."""
    seen = [
        replace(survey.seen[name], east=bearings[name][0].east, north=bearings[name][0].north)
        for name in alone
    ]

    def alike(one: int, others: Any) -> Any:  # noqa: ANN401
        fits = [survey.likeness([alone[one]], [alone[int(each)]]) for each in others]
        return np.array([1.0 if fit >= 1 else 0.0 for fit in fits])

    groups, _ = signs.group(seen, alike, BETWEEN_DRIVES)
    found = []
    for each in groups:
        drives = sorted({sighting.sequence for sighting in each.sightings})
        if len(drives) > 1:
            found.append(Face([sighting.name for sighting in each.sightings], drives))
    return found


def main_sign(survey: Survey, face: Face) -> str:
    """What most of the readings of a face have first, if they say what it is."""
    found = Counter(
        plate.sign
        for name in face.names
        for plate in survey.readings[name].plates[:1]
        if plate.sign not in signs_reading.VAGUE
    )
    return found.most_common(1)[0][0] if found else ""


def posts_of(survey: Survey, faces: Sequence[Face], roads: Sequence[Road]) -> list[list[int]]:
    """Which faces are on one post."""
    mains = [main_sign(survey, face) for face in faces]
    backs = [
        2 * sum(survey.readings[name].side == "back" for name in face.names) > len(face.names)
        for face in faces
    ]
    tracks = [track_at(survey, face, roads) for face in faces]

    def twins(one: int, other: int) -> bool:
        # Where a speed limit ends another begins, and their signs are back to back.
        both = {mains[one], mains[other]}
        same = len(both) == 1 or both <= signs_reading.LIMITS
        return "" not in both and same and not (backs[one] or backs[other])

    return signs.posts(tracks, backs, twins)


def settle_posts(survey: Survey, faces: Sequence[Face], roads: Sequence[Road]) -> signs.Settled:
    """Give every face its place, with the two sides of a post in one. That is what ties the drives
    of one direction to those of the other."""
    found = signs.settle(
        [(i, *survey.bearings[n]) for i, each in enumerate(faces) for n in each.names]
    )
    for index, face in enumerate(faces):
        face.place = found.places.get(index, face.place)
    joined = posts_of(survey, faces, roads)
    found = signs.settle(
        [
            (number, *survey.bearings[name])
            for number, post in enumerate(joined)
            for each in post
            for name in faces[each].names
        ]
    )
    for number, post in enumerate(joined):
        for each in post:
            faces[each].place = found.places.get(number, faces[each].place)
    return found


def gather(survey: Survey, faces: Sequence[Face], roads: Sequence[Road]) -> list[Face]:
    """Faces with those joined that are of one sign, and that two lots of drives put in two places:
    of one kind, the same way round, on the same side of the road, and not seen apart."""
    left = sorted(faces, key=lambda each: -len(each.drives))
    at = {id(face): track_at(survey, face, roads) for face in left}
    kept: list[Face] = []
    for face in left:
        own = at[id(face)]
        best = None
        for other in kept:
            there = at[id(other)]
            length, width = signs.gap(there, own)
            if not signs.same_way(there, own) or length > FAR or width > signs.ACROSS:
                continue
            if survey.beside(other.names, face.names):
                continue
            both = set(face.drives) & set(other.drives)
            # A drive that has a track in each saw two signs, unless they are almost in one place.
            if both and length > 5:
                continue
            fit = survey.likeness(other.names, face.names)
            if fit < 1 and not (fit >= 0.35 and length < 5 and len(face.drives) == 1):
                continue
            if best is None or length < best[0]:
                best = (length, other)
        if best is None:
            kept.append(face)
            continue
        other = best[1]
        # Where more drives put it is where it stays.
        other.names = other.names + face.names
        other.drives = sorted({*other.drives, *face.drives})
    return kept


def explains(
    face: Face,
    sizes: Mapping[str, float],
    name: str,
    bearings: Mapping[str, tuple[Camera, float]],
) -> bool:
    """Whether a lone reading is a bad one of a sign that has a place: in its direction, and not
    much smaller or larger than that sign would be from there."""
    camera, bearing = bearings[name]
    east, north = face.place[0] - camera.east, face.place[1] - camera.north
    away = max(math.hypot(east, north), 1.0)
    if away > signs.REACH:
        return False
    off = abs(signs.turned(math.atan2(east, north) - bearing))
    if off > math.hypot(math.radians(3), 5 / max(away, 5)):
        return False
    wide = [
        sizes[each]
        / resolution(bearings[each][0])
        * math.hypot(
            face.place[0] - bearings[each][0].east, face.place[1] - bearings[each][0].north
        )
        for each in face.names
    ]
    return 0.3 < sizes[name] / resolution(camera) * away / max(float(np.median(wide)), 0.05) < 3


def passed(survey: Survey, face: Face) -> int:
    """How many of the drives that were used went by looking at a face, whether or not they saw it:
    with at least three photographs that have it ahead, within 40 m."""
    looked = [survey.bearings[name][1] for name in face.names]
    toward = math.atan2(
        sum(map(math.sin, looked)) / len(looked), sum(map(math.cos, looked)) / len(looked)
    )
    counts: Counter[str] = Counter()
    for camera in survey.cameras.values():
        if camera.sequence not in survey.drives:
            continue
        east, north = face.place[0] - camera.east, face.place[1] - camera.north
        if 5 < math.hypot(east, north) < 40:
            bearing = math.atan2(east, north)
            ahead = abs(signs.turned(bearing - camera.ray(0.5, 0.5)[0])) < math.radians(40)
            if ahead and abs(signs.turned(bearing - toward)) < math.pi / 2:
                counts[camera.sequence] += 1
    return sum(count >= 3 for count in counts.values())


def place_signs(
    work: Work,
    store: str,
    ground: signs_verge.Ground,
    lines: Sequence[shapely.LineString],
    known: Collection[str] = (),
    again: Mapping[str, Any] = MappingProxyType({}),
) -> dict[str, Any]:
    """Everything that was read, as one record for each post, in its place, as GeoJSON."""
    survey = Survey(work, work.read(store))
    roads = ground.roads
    faces, alone, bearings = find_faces(survey, roads)
    faces, agreed, posts = one_record_each(survey, faces, known, roads)
    area = shapely.union_all(list(lines))
    features: list[dict[str, Any]] = []
    spots: list[Spot] = []

    def side(names: Sequence[str], found: Agreed, at: tuple[float, float] | None) -> Any:  # noqa: ANN401
        facing = None
        if at is not None:
            toward = [
                math.atan2(bearings[n][0].east - at[0], bearings[n][0].north - at[1]) for n in names
            ]
            mean = math.atan2(sum(map(math.sin, toward)), sum(map(math.cos, toward)))
            facing = signs.faces(mean, roads, at[0], at[1])
        return {
            "what": Reading(found.side, tuple(found.plates), 0, 0).what,
            "seen": found.side,
            "facing": facing,
            "plates": [
                {"diagram": plate.diagram, **asdict(plate), "drives": drives, "views": views}
                for plate, (drives, views) in zip(found.plates, found.support, strict=True)
            ],
            "doubts": found.doubts,
            "views": len(names),
            "crops": sorted(names, key=lambda name: -survey.sizes[name]),
        }

    def evidence(names: Sequence[str]) -> dict[str, Any]:
        taken = {
            (self_camera.captured, self_camera.id)
            for self_camera in (bearings[name][0] for name in names)
        }
        return {
            "photographs": [
                {"id": photo, "date": datetime.fromtimestamp(when / 1000, UTC).date().isoformat()}
                for when, photo in sorted(taken, reverse=True)
            ],
            "crops": sorted(names),
        }

    for post in posts:
        places = [faces[i].place for i in post]
        weights = [1 / max(place[2], 0.1) ** 2 for place in places]
        east = sum(w * place[0] for w, place in zip(weights, places, strict=True)) / sum(weights)
        north = sum(w * place[1] for w, place in zip(weights, places, strict=True)) / sum(weights)
        names = [name for i in post for name in faces[i].names]
        island = any(plate.diagram == "610" for i in post for plate in agreed[i].plates)
        stand = ground.stand(east, north, island)
        if area.distance(shapely.Point(stand.east, stand.north)) > BESIDE:
            continue
        at = (stand.east, stand.north)
        drives = {drive for i in post for drive in faces[i].drives}
        went_by = max(passed(survey, faces[i]) for i in post)
        error = round(max(min(place[2] for place in places), stand.moved + 1.5), 1)
        record = {
            "faces": sorted(
                (side(faces[i].names, agreed[i], at) for i in post),
                key=lambda face: (face["seen"] != "front", face["facing"]),
            ),
            **evidence(names),
            "drives": len(drives),
            "drives_past": went_by,
            "error": error,
            "moved": round(stand.moved, 1),
            "moved_from": stand.was_in,
            "edge_measured": stand.measured,
        }
        record["notes"] = notes(record, stand.free)
        record["doubts"] = signs_again.doubts(record, again, survey.drive_of, known)
        record["status"] = status(record)
        geometry = None
        if error <= LOST:
            geometry = {"type": "Point", "coordinates": [round(at[0], 1), round(at[1], 1)]}
        features.append({"type": "Feature", "geometry": geometry, "properties": record})
        spots.append(spot_of(survey, faces, agreed, post, roads))
    repeats(features, spots)
    for name in alone:
        reading = survey.readings[name]
        if reading.clear != "yes" or reading.side != "front":
            continue
        record = {
            "faces": [side([name], signs_reading.agree([survey.view(name)], known), None)],
            **evidence([name]),
            "drives": 1,
            "notes": ["no place: seen in one photograph only"],
            "doubts": [],
            "status": "aside",
        }
        features.append({"type": "Feature", "geometry": None, "properties": record})
    features.sort(key=lambda each: (each["geometry"] is None, str(each["geometry"])))
    for number, feature in enumerate(features, 1):
        record = feature["properties"] = {"id": f"R{number:03d}", **feature["properties"]}
        sure = record["status"] == "accepted" and not record["notes"]
        record["confidence"] = "mapped" if sure else "inferred"
    for feature in features:
        if twin := feature["properties"].pop("twin", None):
            feature["properties"]["doubts"].append(f"may be {twin['properties']['id']} again")
    return {
        "type": "FeatureCollection",
        "crs": {"type": "name", "properties": {"name": "urn:ogc:def:crs:EPSG::27700"}},
        "features": features,
    }


def spot_of(
    survey: Survey,
    faces: Sequence[Face],
    agreed: Sequence[Agreed],
    post: Sequence[int],
    roads: Sequence[Road],
) -> Spot:
    """A post, as far as it matters for whether it is another one again."""
    weights = [1 / max(faces[i].place[2], 0.1) ** 2 for i in post]
    east = sum(w * faces[i].place[0] for w, i in zip(weights, post, strict=True)) / sum(weights)
    north = sum(w * faces[i].place[1] for w, i in zip(weights, post, strict=True)) / sum(weights)
    return Spot(
        east,
        north,
        track_at(survey, faces[post[0]], roads).road,
        tuple(tuple(agreed[i].plates) for i in post if agreed[i].side == "front"),
        names := tuple(name for i in post for name in faces[i].names),
        side_of(survey, names, track_at(survey, faces[post[0]], roads).road),
    )


def side_of(survey: Survey, names: Sequence[str], road: float) -> float:
    """Which side of the road something is on, looking along it, from -1 for left to 1 for right.

    Where a sign is put across the road can be metres out. But a car that goes by it has it on its
    left or on its right, and the nearer it is the further round it is seen.
    """
    left = right = 0.0
    for name in names:
        camera, bearing = survey.bearings[name]
        if camera.travel is None:
            continue
        round_to = math.sin(float(signs.turned(bearing - camera.travel)))
        if math.cos(camera.travel - road) < 0:
            round_to = -round_to
        weight = abs(round_to) * min(survey.sizes[name], 200.0)
        if round_to < 0:
            left += weight
        else:
            right += weight
    return (right - left) / (right + left) if right + left else 0.0


def seen_apart(survey: Survey, one: Spot, other: Spot, roads: Sequence[Road]) -> bool:
    """Whether something shows that two records are of two signs: a photograph with both in it, or
    a drive that by itself puts them well apart."""
    for a in one.names:
        for b in other.names:
            kind = any(
                signs_same.alike(p, q)
                for p in survey.readings[a].plates
                for q in survey.readings[b].plates
            )
            if kind and survey.beside([a], [b]):
                return True
    own: list[dict[str, list[str]]] = [defaultdict(list), defaultdict(list)]
    for names, spot in zip(own, (one, other), strict=True):
        for name in spot.names:
            names[survey.seen[name].sequence].append(name)
    nothing = signs.Settled({}, {})
    for drive in own[0].keys() & own[1].keys():
        pair = [track_of(survey, drive, names[drive], roads, nothing) for names in own]
        if any(track is None or track.error > SURE for track in pair):
            continue
        first, second = pair
        assert first is not None and second is not None
        far = max(signs_same.OWN, 2 * (first.error + second.error))
        if signs.same_way(first, second) and signs.gap(first, second)[0] > far:
            return True
    return False


def one_record_each(
    survey: Survey, faces: Sequence[Face], known: Collection[str], roads: Sequence[Road]
) -> tuple[list[Face], list[Agreed], list[list[int]]]:
    """The faces, what the views of each agree on, and which are on one post, with everything that
    was recorded twice put together."""
    faces = list(faces)
    agreed = [signs_reading.agree([survey.view(n) for n in f.names], known) for f in faces]
    posts: list[list[int]] = []
    for post in posts_of(survey, faces, roads):
        read = [agreed[i].plates for i in post if agreed[i].side == "front"]
        if len(read) > 1 and not signs_same.belong(*read):
            posts += [[i] for i in post]
        else:
            posts.append(post)
    spots = [spot_of(survey, faces, agreed, post, roads) for post in posts]

    def two(one: Spot, other: Spot) -> bool:
        return seen_apart(survey, one, other, roads)

    found: list[list[int]] = []
    for lot in signs_same.merged(spots, two, signs_same.one_sign):
        # What was seen the same way round is one face.
        kept: list[int] = []
        for i in (each for at in lot for each in posts[at]):
            track = track_at(survey, faces[i], roads)
            twin = next(
                (j for j in kept if signs.same_way(track, track_at(survey, faces[j], roads))), None
            )
            if twin is None:
                kept.append(i)
                continue
            better = min(faces[i].place, faces[twin].place, key=lambda place: place[2])
            faces[twin] = Face(
                [*faces[twin].names, *faces[i].names],
                sorted({*faces[twin].drives, *faces[i].drives}),
                better,
            )
            agreed[twin] = signs_reading.agree([survey.view(n) for n in faces[twin].names], known)
        found.append(kept)
    return faces, agreed, found


def repeats(features: Sequence[dict[str, Any]], spots: Sequence[Spot]) -> None:
    """Have each record that may be a sign of which there is a better one say so. Of two that were
    left apart, the better one is that which more drives saw."""
    order = sorted(
        (i for i, each in enumerate(features) if each["properties"]["status"] != "aside"),
        key=lambda i: (-features[i]["properties"]["drives"], features[i]["properties"]["error"]),
    )
    for at, i in enumerate(order):
        for j in order[:at]:
            if signs_same.maybe_one(spots[i], spots[j]):
                features[i]["properties"]["twin"] = features[j]
                features[i]["properties"]["status"] = "check"
                break


def notes(record: Mapping[str, Any], free: bool) -> list[str]:
    """What is to be known about how a sign was seen and placed."""
    found = [each for face in record["faces"] for each in face["doubts"]]
    if not any(face["seen"] == "front" for face in record["faces"]):
        found.append("its front was not seen")
    if record["drives"] == 1:
        found.append(
            "only one of the drives past it saw it"
            if record["drives_past"] > 2
            else "seen by one drive, so its place is not checked"
        )
    if record["error"] > 6:
        found.append("its place is uncertain")
    if record["moved"] > 3:
        found.append(f"moved out of {record['moved_from']}")
    if not free:
        found.append("there is nowhere near for it to stand")
    return found


def named(face: Mapping[str, Any]) -> bool:
    """Whether anything was read on the front of a face."""
    return face["seen"] == "front" and any(
        plate["sign"] not in signs_reading.VAGUE for plate in face["plates"]
    )


def status(record: Mapping[str, Any]) -> str:
    """What to do with a sign: `accepted` if it needs no one, `check` if someone should look,
    and `aside` if there is too little to ask anyone about.

    What one drive saw, when others went by it with their cameras that way, is usually a mistake
    or a poor view of a sign that has its own record.
    """
    alone = record["drives"] == 1 and record["drives_past"] > 2
    if record["error"] > LOST or alone or not any(map(named, record["faces"])):
        return "aside"
    return "check" if record["doubts"] else "accepted"
