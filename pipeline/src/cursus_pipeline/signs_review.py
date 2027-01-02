"""Sheets of the signs that someone should look at, and what they say of them.

`review` writes numbered pictures of the doubtful signs of a survey, with what was read beside each,
and a table with a row for each to fill in. `verdicts` puts what was filled in into the survey. The
sheets hold pieces of photographs, so they stay in the working directory, and go with it.
"""

import csv
import json
import textwrap
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from cursus_pipeline.signs_survey import SurveyError, Work

COLUMNS = ("number", "id", "read", "doubts", "verdict", "note")
ACROSS, DOWN = 3, 5
PICTURE, WORDS = 200, 230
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


def best_crops(work: Work, record: Mapping[str, Any], most: int = 2) -> list[Path]:
    """The crops to show of a sign: those cut from most pixels, and from each side if it has two."""
    crops, photographs = work.read("crops"), work.read("photographs")["cameras"]
    widths = {each["id"]: each["width"] for each in photographs}
    names = sorted(
        record["crops"],
        key=lambda name: (
            -(crops[name]["right"] - crops[name]["left"]) * widths[crops[name]["photo"]]
        ),
    )
    return [work.root / "crops" / f"{name}.jpg" for name in names[:most]]


def sheets(
    work: Work, features: Sequence[Mapping[str, Any]], statuses: Sequence[str] = ("check",)
) -> tuple[int, int]:
    """Write the sheets and the table, and give how many signs and sheets there are."""
    from PIL import Image, ImageDraw

    folder = work.root / "review"
    folder.mkdir(exist_ok=True)
    chosen = [each["properties"] for each in features if each["properties"]["status"] in statuses]
    wide, tall = 2 * PICTURE + WORDS, PICTURE + 6
    count = 0
    for start in range(0, len(chosen), ACROSS * DOWN):
        sheet = Image.new("RGB", (ACROSS * wide, DOWN * tall), "white")
        draw = ImageDraw.Draw(sheet)
        for at, record in enumerate(chosen[start : start + ACROSS * DOWN]):
            x, y = at % ACROSS * wide, at // ACROSS * tall
            for place, path in enumerate(best_crops(work, record)):
                with Image.open(path) as picture:
                    sheet.paste(picture.resize((PICTURE, PICTURE)), (x + place * PICTURE, y))
            words = [f"{start + at + 1}  {record['id']}"]
            for line in describe(record).split("\n"):
                words += textwrap.wrap(line, 36)
            draw.multiline_text((x + 2 * PICTURE + 6, y + 2), "\n".join(words[:15]), fill="black")
        sheet.save(folder / f"sheet-{count + 1:02d}.jpg", quality=85)
        count += 1
    with (folder / "verdicts.csv").open("w", newline="") as out:
        table = csv.writer(out)
        table.writerow(COLUMNS)
        for number, record in enumerate(chosen, 1):
            table.writerow(
                [number, record["id"], describe(record), "; ".join(record["doubts"]), "", ""]
            )
    return len(chosen), count


def apply_verdicts(
    features: Sequence[Mapping[str, Any]], table: Path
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
        row = rows.get(record["id"])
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
