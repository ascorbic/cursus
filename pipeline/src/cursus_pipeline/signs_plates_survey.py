"""The survey of street name plates: `cursus survey plates`. See `signs_plates.py`."""

import base64
import json
import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from typing import Any

from cursus_pipeline import osgb, signs, tables
from cursus_pipeline import signs_plates as plates
from cursus_pipeline import signs_survey as survey
from cursus_pipeline.signs import Camera, Road
from cursus_pipeline.signs_plates import Mouth, Seen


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


def find_plates(
    work: survey.Work, mapillary: survey.Mapillary, places: Sequence[Mouth], roads: Sequence[Road]
) -> dict[str, Any]:
    """Look for the plate of every mouth, and read those that there are."""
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
    answers = ask(work, "find", sheets, plates.FIND, plates.FOUND)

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
            side = max(2.0 * abs(box["right"] - box["left"]) * scale, 90.0)
            left, top = x * scale - side / 2, y * scale - side / 2
            crop = piece.crop((round(left), round(top), round(left + side), round(top + side)))
            kept = BytesIO()
            crop.resize((336, 336), Image.Resampling.LANCZOS).save(kept, "JPEG", quality=90)
            key = f"{name}-{at}-{count}"
            crops[key], boxes[key] = kept.getvalue(), (int(name[1:]), at, left, side)
            (work.root / "sheets" / f"{key}.jpg").write_bytes(kept.getvalue())
    read = ask(work, "read plates", crops, plates.READ, plates.READING)

    seen: dict[int, list[Seen]] = defaultdict(list)
    for key, answer in read.items():
        if not answer["plate"] or not plates.plain(answer["name"]):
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
        for record in records_of(mouth, seen.get(number, []), near[number], len(views[number]))
    ]
    records = plates.once(records)
    work.write("plates", records)
    return {
        "mouths": len(places),
        "with photographs": sum(bool(each) for each in views),
        "sheets with something": sum(bool(each["plates"]) for each in answers.values()),
        "crops read": len(crops),
        "photographs": mapillary.photographs,
        "requests": mapillary.requests,
        "records": records,
    }


def records_of(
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
        facing = math.atan2(
            sum(each.east - east for each in some), sum(each.north - north for each in some)
        )
        best = max(some, key=lambda each: each.answer["right"] - each.answer["left"])
        records.append(
            {
                "street": name if kind != "unknown" else None,
                "says": best.answer["name"],
                "below": best.answer["below"],
                "match": kind,
                "mouth": mouth.name,
                "joins": mouth.other,
                "at": [round(east, 1), round(north, 1)],
                "error": round(error, 1),
                "facing": round(math.degrees(facing)) % 360,
                "mount": best.answer["mount"],
                "style": best.answer["style"],
                "lines": best.answer["lines"],
                "views": len({each.photo for each in some}),
                "views_looked_at": views,
                "photographs": [
                    {
                        "id": each.photo,
                        "date": datetime.fromtimestamp(cameras[each.photo].captured / 1000, UTC)
                        .date()
                        .isoformat(),
                    }
                    for each in some
                ],
            }
        )
    return records
