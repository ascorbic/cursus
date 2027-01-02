"""Sheets of the signs that someone should look at, and what they say of them.

Each sign has a row: what was read and why it is doubted, a map of the road with the signs around
it, and the pictures that it rests on, each with a wider one below it that shows where it stands.

`review` writes numbered pictures of the doubtful signs of a survey, with what was read beside each,
and a table with a row for each to fill in. `verdicts` puts what was filled in into the survey. The
sheets hold pieces of photographs, so they stay in the working directory, and go with it. Surveys of
several stretches can be reviewed together: each sign's name then begins with that of its survey.
"""

import csv
import json
import math
import re
import textwrap
import unicodedata
from collections import defaultdict
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from typing import Any

import shapely

from cursus_pipeline.signs import Camera, Crop, Road
from cursus_pipeline.signs_again import pictures_of
from cursus_pipeline.signs_survey import (
    PHOTOGRAPH,
    Mapillary,
    SurveyError,
    Work,
    camera_from,
    chunks,
)

COLUMNS = (
    "number", "sheet", "id", "status", "easting", "northing", "read", "doubts", "photographs",
    "verdict", "note",
)  # fmt: skip
# The rows of a sheet, the size of a picture, how many a sign has at most, and the widths of the
# words and of the map.
ROWS = 4
PICTURE, MOST, WORDS, MAP = 200, 6, 300, 300
LABEL = 42
# How far the map reaches from its sign, in metres, and how much wider the wider picture is.
AROUND = 45.0
WIDER = 3.0
# A picture darker than this on average, of 255, has its contrast stretched.
DARK = 70
COMPASS = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")
VERDICTS = {
    "": "not looked at",
    "y": "right",
    "n": "no sign, or not this one",
    "r": "a repeat of another",
    "w": "a sign, read wrongly: say in the note what it is",
}


def describe(record: Mapping[str, Any]) -> str:
    """What was read of a sign, in one line for each face."""
    lines = []
    for face in record["faces"]:
        plates = [
            " ".join(
                part
                for part in (
                    plate["sign"],
                    plate["value"],
                    plate["arrow"] if plate["arrow"] != "none" else "",
                    f'"{plate["text"]}"' if plate["text"] else "",
                )
                if part
            )
            for plate in face["plates"]
        ]
        lines.append(f"{face['seen']} {face['facing']}: " + ("; ".join(plates) or "nothing read"))
    return "\n".join(lines)


@lru_cache
def pictures_in(work: Work) -> tuple[dict[str, Crop], dict[str, Camera]]:
    """The crops of a survey, and the camera that each of them is from."""
    crops = {name: Crop(**crop) for name, crop in work.read("crops").items()}
    cameras = {each["id"]: each for each in work.read("photographs")["cameras"]}
    return crops, {name: camera_from(cameras[crop.photo]) for name, crop in crops.items()}


def best_crops(work: Work, record: Mapping[str, Any], most: int = MOST) -> list[str]:
    """The crops to show of a sign: those that the second look was given, of each face in turn."""
    drive_of = {name: camera.sequence for name, camera in pictures_in(work)[1].items()}
    by_face = [pictures_of(face, drive_of) for face in record["faces"]]
    places = range(max(map(len, by_face), default=0))
    return [names[place] for place in places for names in by_face if place < len(names)][:most]


def way(bearing: float) -> str:
    """A bearing in radians as a point of the compass."""
    return COMPASS[round(math.degrees(bearing) / 45) % 8]


def label_for(camera: Camera, crop: Crop, drive: str) -> str:
    """What is to be known about a picture: whose it is, when, and which way it looks."""
    when = datetime.fromtimestamp(camera.captured / 1000, UTC).date().isoformat()
    looks = camera.ray((crop.left + crop.right) / 2, (crop.top + crop.bottom) / 2)[0]
    lines = [f"drive {drive}, {when}", f"looks {way(looks)}"]
    if camera.travel is not None:
        side = "left" if math.sin(looks - camera.travel) < 0 else "right"
        lines[1] += f", car goes {way(camera.travel)}"
        lines.append(f"sign on the car's {side}")
    return "\n".join(lines)


def widen(work: Work, mapillary: Mapillary, names: Sequence[str]) -> int:
    """Cut a wider square around each crop, which shows where its sign stands."""
    from PIL import Image

    folder = work.root / "wide"
    folder.mkdir(exist_ok=True)
    crops, _ = pictures_in(work)
    wanted: dict[str, list[str]] = defaultdict(list)
    for name in names:
        if not (folder / f"{name}.jpg").is_file():
            wanted[crops[name].photo].append(name)
    links: dict[str, str] = {}
    for some in chunks(sorted(wanted), 50):
        answer = mapillary.get("", ids=",".join(some), fields="id,thumb_original_url")
        links |= {each["id"]: each["thumb_original_url"] for each in answer.values()}

    def cut(photo: str) -> None:
        with Image.open(BytesIO(mapillary.photograph(links[photo]))) as picture:
            image = picture.convert("RGB")
        for name in wanted[photo]:
            image.crop(wider(crops[name], image.width, image.height)).resize(
                (2 * PICTURE, 2 * PICTURE)
            ).save(folder / f"{name}.jpg", quality=85)

    with ThreadPoolExecutor(6) as pool:
        list(pool.map(cut, links))
    return len(links)


def wider(crop: Crop, width: int, height: int) -> tuple[int, int, int, int]:
    """The edges of a square `WIDER` times as large as a crop, as near to around it as fits."""
    side = min(WIDER * (crop.right - crop.left) * width, width, height)
    left = min(max((crop.left + crop.right) / 2 * width - side / 2, 0), width - side)
    top = min(max((crop.top + crop.bottom) / 2 * height - side / 2, 0), height - side)
    return round(left), round(top), round(left + side), round(top + side)


@dataclass(frozen=True)
class Part:
    """One survey of those that are reviewed together."""

    name: str
    work: Work
    features: Sequence[Mapping[str, Any]]
    roads: Sequence[Road] = ()


def draw_map(
    draw: Any,  # noqa: ANN401
    corner: tuple[int, int],
    place: tuple[float, float],
    roads: Sequence[Road],
    others: Sequence[tuple[str, float, float, bool]],
) -> None:
    """The road around a sign, north up, with the sign in red and the others near it by number. A
    sign that was set aside is grey."""
    scale = MAP / (2 * AROUND)
    left, top = corner

    def at(east: float, north: float) -> tuple[float, float]:
        return (
            left + (east - place[0] + AROUND) * scale,
            top + (place[1] + AROUND - north) * scale,
        )

    window = shapely.box(place[0] - AROUND, place[1] - AROUND, place[0] + AROUND, place[1] + AROUND)
    draw.rectangle((left, top, left + MAP, top + MAP), outline="grey", fill="#f4f4ee")
    for road in roads:
        if road.line.distance(window) > road.width:
            continue
        inside = road.line.buffer(road.width / 2, cap_style="flat").intersection(window)
        for each in getattr(inside, "geoms", [inside]):
            if isinstance(each, shapely.Polygon) and not each.is_empty:
                draw.polygon([at(x, y) for x, y in each.exterior.coords], fill="#c9c9c9")
    for name, east, north, aside in others:
        x, y = at(east, north)
        if max(abs(east - place[0]), abs(north - place[1])) < AROUND:
            colour = "#999999" if aside else "#1f4e9c"
            draw.ellipse((x - 4, y - 4, x + 4, y + 4), fill=colour)
            draw.text((x + 6, y - 6), name, fill=colour)
    x, y = at(*place)
    draw.ellipse((x - 6, y - 6, x + 6, y + 6), fill="red")
    draw.line((left + 8, top + MAP - 8, left + 8 + 20 * scale, top + MAP - 8), fill="black")
    draw.text((left + 8, top + MAP - 22), "20 m, north is up", fill="black")


def sheets(
    folder: Path, parts: Sequence[Part], statuses: Sequence[str] = ("check",)
) -> tuple[int, list[int]]:
    """Write the sheets and the table, and give how many signs there are, and on each sheet.

    Signs come in the order that they have along the map, so that repeats are near each other. Those
    that were set aside come after all the others, on sheets of their own.
    """
    from PIL import Image, ImageDraw, ImageOps

    folder.mkdir(parents=True, exist_ok=True)
    old = folder / "verdicts.csv"
    if old.is_file():
        with old.open(newline="") as lines:
            if any(row["verdict"] or row["note"] for row in csv.DictReader(lines)):
                raise SurveyError(f"{old} has verdicts in it: move it away first")
    lots = [
        [(part, each) for part in parts for each in part.features if status_of(each) in lot]
        for lot in ({*statuses} - {"aside"}, {*statuses} & {"aside"})
    ]
    numbers = {
        (part.name, each["properties"]["id"]): str(number)
        for number, (part, each) in enumerate([pair for lot in lots for pair in lot], 1)
    }
    around = {
        part.name: [
            (
                numbers.get((part.name, each["properties"]["id"]), each["properties"]["id"]),
                float(each["geometry"]["coordinates"][0]),
                float(each["geometry"]["coordinates"][1]),
                status_of(each) == "aside",
            )
            for each in part.features
            if each["geometry"]
        ]
        for part in parts
    }
    tall, number, counts = 2 * PICTURE + LABEL + 8, 0, []
    size = (WORDS + MAP + 10 + MOST * (PICTURE + 4), ROWS * tall)

    def picture(path: Path) -> Any:  # noqa: ANN401
        with Image.open(path) as opened:
            shown = opened.convert("RGB").resize((PICTURE, PICTURE))
        dark = sum(ImageOps.grayscale(shown).resize((1, 1)).tobytes()) < DARK
        return ImageOps.autocontrast(shown, cutoff=1) if dark else shown

    with (folder / "verdicts.csv").open("w", newline="") as out:
        table = csv.writer(out)
        table.writerow(COLUMNS)
        for lot in lots:
            for here in chunks(lot, ROWS):
                counts.append(len(here))
                sheet = Image.new("RGB", size, "white")
                draw = ImageDraw.Draw(sheet)
                for row, (part, feature) in enumerate(here):
                    number += 1
                    record = feature["properties"]
                    place = (feature["geometry"] or {}).get("coordinates", ["", ""])
                    y = row * tall
                    doubts = [by_number(each, part.name, numbers) for each in record["doubts"]]
                    title = f"{number}  {part.name}/{record['id']}"
                    words_for(draw, (4, y + 2), title, feature, doubts)
                    if feature["geometry"]:
                        others = [each for each in around[part.name] if each[0] != str(number)]
                        draw_map(draw, (WORDS, y + 2), (place[0], place[1]), part.roads, others)
                    names = best_crops(part.work, record)
                    for at, (name, label) in enumerate(labels(part.work, names)):
                        x = WORDS + MAP + 10 + at * (PICTURE + 4)
                        sheet.paste(picture(part.work.root / "crops" / f"{name}.jpg"), (x, y))
                        if (wide := part.work.root / "wide" / f"{name}.jpg").is_file():
                            sheet.paste(picture(wide), (x, y + PICTURE + 2))
                        draw.multiline_text((x, y + 2 * PICTURE + 3), label, fill="black")
                    draw.line((0, y + tall - 2, size[0], y + tall - 2), fill="black")
                    crops, _ = pictures_in(part.work)
                    photos = dict.fromkeys(crops[name].photo for name in names)
                    table.writerow(
                        [
                            number,
                            len(counts),
                            f"{part.name}/{record['id']}",
                            record["status"],
                            *place,
                            describe(record),
                            "; ".join(doubts),
                            " ".join(map(PHOTOGRAPH.format, photos)),
                            "",
                            "",
                        ]
                    )
                sheet.save(folder / f"sheet-{len(counts):02d}.jpg", quality=85)
    return number, counts


def by_number(doubt: str, part: str, numbers: Mapping[tuple[str, str], str]) -> str:
    """A doubt that names another sign, with its number on the sheets if it is on one."""
    return re.sub(r"R\d+", lambda found: numbers.get((part, found[0]), found[0]), doubt)


def status_of(feature: Mapping[str, Any]) -> str:
    found: str = feature["properties"]["status"]
    return found


def labels(work: Work, names: Sequence[str]) -> list[tuple[str, str]]:
    """Each picture's label, with the drives by letter."""
    crops, seen = pictures_in(work)
    drives = list(dict.fromkeys(seen[name].sequence for name in names))
    return [
        (name, label_for(seen[name], crops[name], "ABCDEF"[drives.index(seen[name].sequence)]))
        for name in names
    ]


def words_for(
    draw: Any,  # noqa: ANN401
    corner: tuple[int, int],
    title: str,
    feature: Mapping[str, Any],
    doubts: Sequence[str],
) -> None:
    """What was read of a sign, and what is doubted, beside its map."""
    record = feature["properties"]
    place = (feature["geometry"] or {}).get("coordinates", ["no place", ""])
    lines = [title, f"{record['status']}  {place[0]}, {place[1]}", f"drives: {record['drives']}"]
    told = [describe(record), *(f"? {each}" for each in doubts)]
    for text in told:
        # The font has no fractions, so ½ is written 1/2.
        for line in unicodedata.normalize("NFKC", text).replace("\u2044", "/").split("\n"):
            lines += textwrap.wrap(line, 46)
    draw.multiline_text(corner, "\n".join(lines[:28]), fill="black")


def apply_verdicts(
    features: Sequence[Mapping[str, Any]], table: Path, part: str
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """The signs with what was said of them: right ones accepted, the others left out, and those
    that were read wrongly kept to be written by hand, with the note."""
    with table.open(newline="") as lines:
        rows = {row["id"]: row for row in csv.DictReader(lines)}
    unknown = {row["verdict"] for row in rows.values()} - set(VERDICTS)
    if unknown:
        raise SurveyError(f"no such verdict: {', '.join(sorted(unknown))}")
    kept, counts = [], dict.fromkeys(VERDICTS.values(), 0)
    for feature in features:
        record = dict(feature["properties"])
        row = rows.get(f"{part}/{record['id']}")
        if row is not None:
            counts[VERDICTS[row["verdict"]]] += 1
            if row["verdict"] in ("n", "r"):
                continue
            if row["verdict"] == "y":
                record |= {"status": "accepted", "checked": True}
            if row["verdict"] == "w":
                record |= {"status": "check", "checked": True, "note": row["note"]}
        kept.append({**feature, "properties": record})
    return kept, counts


def read_survey(path: Path) -> dict[str, Any]:
    found: dict[str, Any] = json.loads(path.read_text())
    return found
