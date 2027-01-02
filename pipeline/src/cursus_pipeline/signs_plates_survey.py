"""The survey of street name plates: `cursus survey plates`. See `signs_plates.py`."""

import base64
import json
import math
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from typing import Any

from cursus_pipeline import osgb, osm_elements, signs, signs_fingers, tables
from cursus_pipeline import signs_plates as plates
from cursus_pipeline import signs_survey as survey
from cursus_pipeline.signs import Camera, Road
from cursus_pipeline.signs_plates import Mouth, Seen

# What one sheet costs, with the crops that are read of it, in dollars.
A_SHEET = 0.0005


def load_ways(data: Path, tiles: Sequence[str]) -> list[tables.Version]:
    found = {}
    for tile in tiles:
        path = (
            data
            / f"work/reconstruct/reconstruction=present/features/way/tile={tile}/features.parquet"
        )
        for way in tables.read(path, tables.Version):
            found[way.feature] = way
    return list(found.values())


def cameras_near(
    mapillary: survey.Mapillary, mouth: Mouth, roads: Sequence[Road]
) -> dict[str, Camera]:
    """Photographs of any year around a mouth: whether anything was detected does not matter."""
    reach = 40.0
    lon, lat = osgb.to_degrees(
        eastings=[mouth.east - reach, mouth.east + reach],
        northings=[mouth.north - reach, mouth.north + reach],
    )
    answer = mapillary.get(
        "images",
        bbox=",".join(f"{each:.6f}" for each in (lon[0], lat[0], lon[1], lat[1])),
        limit=400,
        fields="id,captured_at,sequence,is_pano,width,height,camera_parameters,"
        "computed_rotation,computed_geometry",
    )
    found = [camera for each in answer["data"] if (camera := survey.camera_of(each)) is not None]
    return {each.id: each for each in signs.in_lane(found, roads)}


def ask(
    work: survey.Work,
    kind: str,
    pictures: Mapping[str, bytes],
    words: str,
    schema: Any,  # noqa: ANN401
) -> dict[str, Any]:
    """Each picture's answer. What it cost is added to the run's ledger."""
    import anthropic

    client = anthropic.Anthropic()

    def one(name: str) -> Any:  # noqa: ANN401
        return client.messages.create(
            model=survey.SMALL,
            max_tokens=3000,
            system=[{"type": "text", "text": words}],
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": schema}},
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/jpeg",
                                "data": base64.b64encode(pictures[name]).decode(),
                            },
                        },
                        {"type": "text", "text": "Look at the picture."},
                    ],
                }
            ],
        )

    used = dict.fromkeys(("input", "cache_write", "cache_read", "output"), 0)
    found = {}
    with ThreadPoolExecutor(survey.AT_ONCE) as pool:
        for name, message in zip(pictures, pool.map(one, pictures), strict=True):
            used["input"] += message.usage.input_tokens
            used["output"] += message.usage.output_tokens
            if message.stop_reason == "end_turn":
                text = next(each.text for each in reversed(message.content) if each.type == "text")
                found[name] = json.loads(text)
    spent = survey.dollars(used, survey.SMALL, False)
    with (work.root / "spending.jsonl").open("a") as out:
        out.write(
            json.dumps({"store": kind, "requests": len(pictures), "dollars": spent, **used}) + "\n"
        )
    return found


type Records = Callable[[Mouth, Sequence[Seen], Mapping[str, Camera], int], list[dict[str, Any]]]


@dataclass(frozen=True)
class Question:
    """What is looked for at some places: how the model is asked to find it on a sheet and then to
    read it, which answers count, and how those about one place become records."""

    name: str
    find: str
    read: str
    reading: Mapping[str, Any]
    counts: Callable[[Mapping[str, Any]], bool]
    records: Records


def find_things(
    work: survey.Work,
    mapillary: survey.Mapillary,
    places: Sequence[Mouth],
    roads: Sequence[Road],
    question: Question,
    limit: float,
) -> dict[str, Any]:
    """Look for something at every place, and read what there is."""
    from PIL import Image, ImageDraw

    work.root.mkdir(parents=True, exist_ok=True)
    (work.root / "sheets").mkdir(exist_ok=True)
    with ThreadPoolExecutor(3) as pool:
        near = list(pool.map(lambda each: cameras_near(mapillary, each, roads), places))
    views = [
        plates.views_of(mouth, list(cameras.values()))
        for mouth, cameras in zip(places, near, strict=True)
    ]
    wanted = sorted({region.photo for each in views for region in each})
    links: dict[str, str] = {}
    for some in survey.chunks(wanted, 50):
        answer = mapillary.get("", ids=",".join(some), fields="id,thumb_original_url")
        links |= {key: each["thumb_original_url"] for key, each in answer.items()}

    def pieces(number: int) -> list[Any]:
        found = []
        for region in views[number]:
            with Image.open(BytesIO(mapillary.photograph(links[region.photo]))) as picture:
                image = picture.convert("RGB")
            piece = image.crop(
                (
                    round(region.left * image.width),
                    round(region.top * image.height),
                    round(region.right * image.width),
                    round(region.bottom * image.height),
                )
            )
            found.append(piece.rotate(180) if region.inverted else piece)
        kept = plates.clearest(found, plates.SHEET)
        views[number] = [views[number][each] for each in kept]
        return [found[each] for each in kept]

    wide, tall = plates.TILE
    parts: dict[str, list[Any]] = {}
    sheets: dict[str, bytes] = {}
    with ThreadPoolExecutor(3) as pool:
        for number, cut in enumerate(pool.map(pieces, range(len(places)))):
            if not cut:
                continue
            name = f"m{number:03d}"
            sheet = Image.new("RGB", (2 * wide, 3 * tall))
            draw = ImageDraw.Draw(sheet)
            for at, piece in enumerate(cut):
                x, y = at % 2 * wide, at // 2 * tall
                sheet.paste(piece.resize(plates.TILE, Image.Resampling.LANCZOS), (x, y))
                draw.text((x + 5, y + 4), str(at + 1), fill="yellow", font_size=22)
            kept = BytesIO()
            sheet.save(kept, "JPEG", quality=88)
            sheets[name], parts[name] = kept.getvalue(), cut
            (work.root / "sheets" / f"{name}.jpg").write_bytes(kept.getvalue())
    likely = len(sheets) * A_SHEET
    if likely > limit:
        raise survey.SurveyError(f"{len(sheets)} sheets would cost about ${likely:.2f}")
    answers = ask(work, f"find {question.name}", sheets, question.find, plates.FOUND)

    crops: dict[str, bytes] = {}
    boxes: dict[str, tuple[int, int, float, float]] = {}
    for name, answer in answers.items():
        for count, box in enumerate(answer["plates"][:8]):
            at = box["picture"] - 1
            if not 0 <= at < len(parts[name]):
                continue
            piece = parts[name][at]
            x = (box["left"] + box["right"]) / 2 - at % 2 * wide
            y = (box["top"] + box["bottom"]) / 2 - at // 2 * tall
            scale = piece.width / wide
            longest = max(abs(box["right"] - box["left"]), abs(box["bottom"] - box["top"]))
            side = max(2.0 * longest * scale, 90.0)
            left, top = x * scale - side / 2, y * scale - side / 2
            crop = piece.crop((round(left), round(top), round(left + side), round(top + side)))
            kept = BytesIO()
            crop.resize((336, 336), Image.Resampling.LANCZOS).save(kept, "JPEG", quality=90)
            key = f"{name}-{at}-{count}"
            crops[key], boxes[key] = kept.getvalue(), (int(name[1:]), at, left, side)
            (work.root / "sheets" / f"{key}.jpg").write_bytes(kept.getvalue())
    read = ask(work, f"read {question.name}", crops, question.read, question.reading)

    seen: dict[int, list[Seen]] = defaultdict(list)
    for key, answer in read.items():
        if not question.counts(answer):
            continue
        number, at, left, side = boxes[key]
        region, camera = views[number][at], near[number][views[number][at].photo]
        middle = left + side * (answer["left"] + answer["right"]) / 2 / 336
        share = (
            region.left + (region.right - region.left) * middle / parts[f"m{number:03d}"][at].width
        )
        bearing = camera.ray(share, (region.top + region.bottom) / 2)[0]
        seen[number].append(Seen(camera.id, bearing, camera.east, camera.north, answer))
    records = [
        record
        for number, mouth in enumerate(places)
        for record in question.records(
            mouth, seen.get(number, []), near[number], len(views[number])
        )
    ]
    work.write("found", records)
    return {
        "places": len(places),
        "with photographs": sum(bool(each) for each in views),
        "sheets with something": sum(bool(each["plates"]) for each in answers.values()),
        "crops read": len(crops),
        "photographs": mapillary.photographs,
        "requests": mapillary.requests,
        "records": records,
    }


def photographs_of(seen: Sequence[Seen], cameras: Mapping[str, Camera]) -> list[dict[str, str]]:
    taken = {
        each.photo: datetime.fromtimestamp(cameras[each.photo].captured / 1000, UTC)
        for each in seen
    }
    return [{"id": photo, "date": when.date().isoformat()} for photo, when in sorted(taken.items())]


def looked(seen: Sequence[Seen], east: float, north: float) -> int:
    """The bearing from a place to the cameras that saw something there, on average, in degrees."""
    x, y = sum(each.east - east for each in seen), sum(each.north - north for each in seen)
    return round(math.degrees(math.atan2(x, y))) % 360


def widest(seen: Sequence[Seen]) -> Mapping[str, Any]:
    """The answer about the picture in which something was largest."""
    return max(seen, key=lambda each: each.answer["right"] - each.answer["left"]).answer


def plate_records(
    mouth: Mouth, seen: Sequence[Seen], cameras: Mapping[str, Camera], views: int
) -> list[dict[str, Any]]:
    """What was read at a mouth, as one record for each name on each side of it."""
    groups: dict[tuple[str, str], list[Seen]] = defaultdict(list)
    for each in seen:
        found = plates.match(each.answer["name"], mouth.near)
        groups[found.kind, found.name or plates.plain(each.answer["name"])].append(each)
    records = []
    for (kind, name), some in sorted(groups.items()):
        east, north, error = plates.where(mouth, some)
        best = widest(some)
        records.append(
            {
                "street": name if kind != "unknown" else None,
                "says": best["name"],
                "below": best["below"],
                "match": kind,
                "mouth": mouth.name,
                "joins": mouth.other,
                "at": [round(east, 1), round(north, 1)],
                "error": round(error, 1),
                "facing": looked(some, east, north),
                "mount": best["mount"],
                "style": best["style"],
                "lines": best["lines"],
                "views": len({each.photo for each in some}),
                "views_looked_at": views,
                "photographs": photographs_of(some, cameras),
            }
        )
    return records


def thing_records(
    kind: Callable[[Mapping[str, Any]], str], keep: Sequence[str], least: int = 1
) -> Records:
    """Records of things of which a place has one: what most views say that it is, if at least so
    many do, and otherwise only that there is one."""

    def records(
        mouth: Mouth, seen: Sequence[Seen], cameras: Mapping[str, Camera], views: int
    ) -> list[dict[str, Any]]:
        if not seen:
            return []
        said = Counter(kind(each.answer) for each in seen)
        named = {name: count for name, count in said.items() if name != "unreadable"}
        most = max(named, key=lambda name: named[name], default="unreadable")
        if named.get(most, 0) < least:
            most = "unreadable"
        east, north, error = plates.where(mouth, seen)
        best = dict(widest([each for each in seen if kind(each.answer) == most] or seen))
        if most == "unreadable":
            best["text"] = ""
        return [
            {
                "kind": most,
                "disputed": len(named) > 1,
                "place": mouth.name,
                "joins": mouth.other,
                "at": [round(east, 1), round(north, 1)],
                "error": round(error, 1),
                "seen_from": looked(seen, east, north),
                **{key: best[key] for key in keep},
                "views": len({each.photo for each in seen}),
                "views_looked_at": views,
                "photographs": photographs_of(seen, cameras),
            }
        ]

    return records


PLATES = Question(
    "plates",
    plates.FIND,
    plates.READ,
    plates.READING,
    lambda answer: bool(answer["plate"] and plates.plain(answer["name"])),
    plate_records,
)
FINGERS = Question(
    "fingers",
    signs_fingers.FIND_FINGER,
    signs_fingers.READ_FINGER,
    signs_fingers.FINGER,
    lambda answer: bool(answer["finger"]),
    # A word on a finger is a few pixels high, so one view of it is not enough.
    thing_records(signs_fingers.kind_read, ("text", "arms", "material"), least=2),
)
GIVE_WAYS = Question(
    "give-ways",
    signs_fingers.FIND_GIVE_WAY,
    signs_fingers.READ_GIVE_WAY,
    signs_fingers.GIVE_WAY,
    lambda answer: answer["sign"] in ("give way", "stop"),
    thing_records(lambda answer: str(answer["sign"]), ("side", "text")),
)


def load_rights(data: Path, tiles: Sequence[str]) -> list[signs_fingers.Right]:
    """The public rights of way in some tiles, from the newest copy of the map that is there."""
    snapshots = sorted((data / "work/observe/osm-elements").glob("snapshot=*"))
    if not snapshots:
        raise survey.SurveyError("there are no map elements: run the build that cuts them")
    found = {}
    for tile in tiles:
        path = snapshots[-1] / f"tile={tile}" / "elements.jsonl.gz"
        for right in signs_fingers.rights_of(osm_elements.read_elements(path)):
            found[right.id] = right
    return list(found.values())
