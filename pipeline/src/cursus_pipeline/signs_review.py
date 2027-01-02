"""Sheets of the signs that someone should look at, and what they say of them.

`review` writes numbered pictures of the doubtful signs of a survey, with what was read beside each,
and a table with a row for each to fill in. `verdicts` puts what was filled in into the survey. The
sheets hold pieces of photographs, so they stay in the working directory, and go with it. Surveys of
several stretches can be reviewed together: each sign's name then begins with that of its survey.
"""

import csv
import json
import textwrap
import unicodedata
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cursus_pipeline.signs_survey import PHOTOGRAPH, SurveyError, Work

COLUMNS = (
    "number", "sheet", "id", "status", "easting", "northing", "read", "doubts", "photographs",
    "verdict", "note",
)  # fmt: skip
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
    """The crops to show of a sign: the largest of each of its faces, and then the next largest."""
    by_face = [face["crops"] for face in record["faces"]]
    names = [crops[place] for place in range(most) for crops in by_face if place < len(crops)]
    return [work.root / "crops" / f"{name}.jpg" for name in names[:most]]


@dataclass(frozen=True)
class Part:
    """One survey of those that are reviewed together."""

    name: str
    work: Work
    features: Sequence[Mapping[str, Any]]


def sheets(
    folder: Path, parts: Sequence[Part], statuses: Sequence[str] = ("check",)
) -> tuple[int, list[int]]:
    """Write the sheets and the table, and give how many signs there are, and on each sheet.

    Signs come in the order that they have along the map, so that repeats are near each other. Those
    that were set aside come after all the others, on sheets of their own.
    """
    from PIL import Image, ImageDraw

    folder.mkdir(parents=True, exist_ok=True)
    lots = [
        [each for each in statuses if each != "aside"],
        ["aside"] if "aside" in statuses else [],
    ]
    wide, tall = 2 * PICTURE + WORDS, PICTURE + 6
    number, counts = 0, []
    with (folder / "verdicts.csv").open("w", newline="") as out:
        table = csv.writer(out)
        table.writerow(COLUMNS)
        for lot in lots:
            chosen = [
                (part, feature)
                for part in parts
                for feature in part.features
                if feature["properties"]["status"] in lot
            ]
            for start in range(0, len(chosen), ACROSS * DOWN):
                here = chosen[start : start + ACROSS * DOWN]
                counts.append(len(here))
                sheet = Image.new("RGB", (ACROSS * wide, DOWN * tall), "white")
                draw = ImageDraw.Draw(sheet)
                for at, (part, feature) in enumerate(here):
                    number += 1
                    record = feature["properties"]
                    place = (feature["geometry"] or {}).get("coordinates", ["", ""])
                    x, y = at % ACROSS * wide, at // ACROSS * tall
                    for side, path in enumerate(best_crops(part.work, record)):
                        with Image.open(path) as picture:
                            shown = picture.resize((PICTURE, PICTURE))
                        sheet.paste(shown, (x + side * PICTURE, y))
                    words = [
                        f"{number}  {part.name}/{record['id']}",
                        f"{record['status']}  {place[0]}, {place[1]}",
                    ]
                    # The font has no fractions, so ½ is written 1/2.
                    spelt = unicodedata.normalize("NFKC", describe(record)).replace("\u2044", "/")
                    for line in spelt.split("\n"):
                        words += textwrap.wrap(line, 36)
                    draw.multiline_text(
                        (x + 2 * PICTURE + 6, y + 2), "\n".join(words[:15]), fill="black"
                    )
                    links = [PHOTOGRAPH.format(each["id"]) for each in record["photographs"][:3]]
                    table.writerow(
                        [
                            number,
                            len(counts),
                            f"{part.name}/{record['id']}",
                            record["status"],
                            *place,
                            describe(record),
                            "; ".join(record["doubts"]),
                            " ".join(links),
                            "",
                            "",
                        ]
                    )
                sheet.save(folder / f"sheet-{len(counts):02d}.jpg", quality=85)
    return number, counts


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
