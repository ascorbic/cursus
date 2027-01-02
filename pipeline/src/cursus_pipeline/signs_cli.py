"""The survey command of `cursus`."""

import argparse
import json
import shutil
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

import shapely

from cursus_pipeline import (
    signs_fingers,
    signs_plates,
    signs_plates_survey,
    signs_review,
    signs_verge,
)
from cursus_pipeline import signs_survey as survey
from cursus_pipeline.config import REPOSITORY_ROOT, data_directory
from cursus_pipeline.errors import CursusError
from cursus_pipeline.signs import Road
from cursus_pipeline.signs_plates import Mouth
from cursus_pipeline.signs_plates_survey import Question
from cursus_pipeline.tiles import Tile, parse_tile

if TYPE_CHECKING:
    type Commands = argparse._SubParsersAction[argparse.ArgumentParser]

STAGES = ("candidates", "group", "crops", "read", "again", "place")


def add_commands(commands: "Commands") -> None:
    surveys = commands.add_parser(
        "survey", help="read facts from street-level photographs"
    ).add_subparsers(title="surveys", required=True, metavar="SURVEY")
    signs = surveys.add_parser(
        "signs",
        help="road signs along public roads",
        description=(
            "Find road signs in Mapillary's photographs, have a model read them, and place them "
            "from the bearings. Needs `uv run --group survey`, a Mapillary token in "
            f"{survey.TOKEN}, and Claude API credentials from the environment or `ant auth login`."
        ),
        epilog=(
            "example: cursus survey signs --work /tmp/signs --tile SU0045 "
            "--from 403624 147327 --to 401500 149600 --out signs.geojson"
        ),
    )
    signs.add_argument(
        "stage",
        nargs="*",
        metavar="STAGE",
        help=f"any of {', '.join(STAGES)} (default: all of them), look, which goes before group "
        "and has the model find signs in drives that have no detections, or clean",
    )
    signs.add_argument(
        "--work",
        type=Path,
        required=True,
        help="a directory for the run, outside the repository and the data directory. It holds "
        "pieces of photographs: remove it with `clean` when the survey is done",
    )
    signs.add_argument(
        "--tile", nargs="+", type=_tile, default=[], help="the tiles whose roads to use"
    )
    signs.add_argument("--from", dest="start", nargs=2, type=float, metavar=("EASTING", "NORTHING"))
    signs.add_argument(
        "--to",
        dest="end",
        nargs=2,
        type=float,
        metavar=("EASTING", "NORTHING"),
        help="survey only the way by public road between two places (default: all public roads "
        "of the tiles)",
    )
    signs.add_argument(
        "--sides",
        type=float,
        default=100.0,
        help="metres of each side road to include with --from and --to (default: 100)",
    )
    signs.add_argument("--since", help="ignore photographs before this date, such as 2024-01-01")
    signs.add_argument(
        "--views", type=int, default=4, help="crops that each drive gives of a thing (default: 4)"
    )
    signs.add_argument("--pixels", type=int, default=336, help="size of a crop (default: 336)")
    signs.add_argument(
        "--room", type=float, default=2.2, help="size of a crop for a sign's (default: 2.2)"
    )
    signs.add_argument("--model", default=survey.SMALL, help=f"default: {survey.SMALL}")
    signs.add_argument("--effort", default="low", help="how much the models think (default: low)")
    signs.add_argument("--batch", action="store_true", help="half the price, and up to a day")
    signs.add_argument(
        "--limit", type=float, default=5.0, help="dollars that one stage may spend (default: 5)"
    )
    signs.add_argument("--readings", default="readings", help="name of the file of readings")
    signs.add_argument("--out", type=Path, help="where `place` writes the signs")
    signs.set_defaults(command=run)
    add_reviews(surveys)


def add_reviews(surveys: "Commands") -> None:
    for name, what, run in (
        ("plates", "street name plates, at the mouths of named streets", run_plates),
        ("fingers", "finger posts, where rights of way leave public roads", run_fingers),
        ("give-ways", "give way and stop signs, where roads end on others", run_give_ways),
    ):
        places = surveys.add_parser(
            name,
            help=what,
            description=f"Look for {what}, in photographs of any year and with no detections.",
        )
        places.add_argument("--work", type=Path, required=True, help="as for `signs`")
        places.add_argument("--tile", nargs="+", type=_tile, required=True)
        places.add_argument(
            "--box",
            nargs=4,
            type=float,
            metavar=("WEST", "SOUTH", "EAST", "NORTH"),
            help="only the places in this part of the tiles",
        )
        places.add_argument(
            "--limit", type=float, default=1.0, help="dollars that it may cost (default: 1)"
        )
        places.add_argument("--out", type=Path, required=True, help="where to write them, as JSON")
        places.set_defaults(command=run)
    review = surveys.add_parser(
        "review", help="sheets of the doubtful signs of a survey, and a table to fill in"
    )
    review.add_argument(
        "--work",
        type=Path,
        required=True,
        help="the working directory of the survey, or the one above those of several, each with "
        "the name of its file of signs",
    )
    review.add_argument("signs", type=Path, nargs="+", help="what `signs place` wrote")
    review.add_argument(
        "--all", action="store_true", help="every sign, and not only those marked `check`"
    )
    review.add_argument(
        "--tile", nargs="+", type=_tile, default=[], help="the tiles whose roads the maps show"
    )
    review.set_defaults(command=run_review)
    verdicts = surveys.add_parser("verdicts", help="put a filled in table into a survey")
    verdicts.add_argument("signs", type=Path)
    verdicts.add_argument("table", type=Path, help="the verdicts.csv of a review, filled in")
    verdicts.add_argument("--out", type=Path, required=True)
    verdicts.set_defaults(command=run_verdicts)


def _outside(work: Path, data: Path) -> survey.Work:
    root = work.resolve()
    for kept in (REPOSITORY_ROOT, data.resolve()):
        if root.is_relative_to(kept):
            raise CursusError(f"--work must be outside {kept}, as no photograph is kept")
    return survey.Work(root)


def _look(
    options: argparse.Namespace, find: Callable[[Path, list[str]], list[Mouth]], question: Question
) -> list[dict[str, Any]]:
    """Look for something at the places that `find` gives, and write what there is."""
    data = Path(options.data_dir or data_directory())
    work = _outside(options.work, data)
    tiles = [tile.ea_name for tile in options.tile]
    west, south, east, north = options.box or (0.0, 0.0, 1e7, 1e7)
    places = [
        each
        for each in find(data, tiles)
        if west <= each.east <= east and south <= each.north <= north
    ]
    found = signs_plates_survey.find_things(
        work, survey.Mapillary(), places, survey.load_roads(data, tiles), question, options.limit
    )
    records: list[dict[str, Any]] = found.pop("records")
    if question is signs_plates_survey.PLATES:
        records = signs_plates.once(records)
    options.out.write_text(json.dumps(records, indent=1, ensure_ascii=False) + "\n")
    print(", ".join(f"{key}: {value}" for key, value in found.items()))
    print(f"{len(records)} {question.name}, in {options.out}")
    return records


def run_plates(options: argparse.Namespace) -> int:
    def find(data: Path, tiles: list[str]) -> list[Mouth]:
        return signs_plates.mouths(signs_plates_survey.load_ways(data, tiles))

    for each in _look(options, find, signs_plates_survey.PLATES):
        if each["match"] in ("spelling", "unknown"):
            print(f"not as the map has it: {each['says']!r} at the mouth of {each['mouth']}")
    return 0


def run_fingers(options: argparse.Namespace) -> int:
    def find(data: Path, tiles: list[str]) -> list[Mouth]:
        return signs_fingers.finger_places(
            signs_plates_survey.load_rights(data, tiles), signs_plates_survey.load_ways(data, tiles)
        )

    _look(options, find, signs_plates_survey.FINGERS)
    return 0


def run_give_ways(options: argparse.Namespace) -> int:
    def find(data: Path, tiles: list[str]) -> list[Mouth]:
        return signs_fingers.give_way_places(signs_plates_survey.load_ways(data, tiles))

    _look(options, find, signs_plates_survey.GIVE_WAYS)
    return 0


def run_review(options: argparse.Namespace) -> int:
    root = options.work.resolve()
    data = Path(options.data_dir or data_directory())
    roads = survey.load_roads(data, [tile.ea_name for tile in options.tile])
    statuses = ("accepted", "check", "aside") if options.all else ("check",)
    parts = []
    for path in options.signs:
        own = root / path.stem if (root / path.stem).is_dir() else root
        part = signs_review.Part(
            path.stem, survey.Work(own), signs_review.read_survey(path)["features"], roads
        )
        shown = [
            name
            for each in part.features
            if each["properties"]["status"] in statuses
            for name in signs_review.best_crops(part.work, each["properties"])
        ]
        signs_review.widen(part.work, survey.Mapillary(), shown)
        parts.append(part)
    signs, counts = signs_review.sheets(root / "review", parts, statuses)
    print(f"{signs} signs on {len(counts)} sheets, in {root / 'review'}")
    print("fill in verdicts.csv: " + "; ".join(f"{k} {v}" for k, v in _verdicts().items()))
    return 0


def _verdicts() -> dict[str, str]:
    return {key: meaning for key, meaning in signs_review.VERDICTS.items() if key}


def run_verdicts(options: argparse.Namespace) -> int:
    found = signs_review.read_survey(options.signs)
    found["features"], counts = signs_review.apply_verdicts(
        found["features"], options.table, options.signs.stem
    )
    options.out.write_text(json.dumps(found, indent=1, ensure_ascii=False) + "\n")
    print(", ".join(f"{count} {name}" for name, count in counts.items() if count))
    return 0


def _tile(name: str) -> Tile:
    try:
        return parse_tile(name)
    except ValueError as error:
        raise argparse.ArgumentTypeError(str(error)) from error


def run(options: argparse.Namespace) -> int:
    data = options.data_dir or data_directory()
    root = options.work.resolve()
    for kept in (REPOSITORY_ROOT, Path(data).resolve()):
        if root.is_relative_to(kept):
            raise CursusError(f"--work must be outside {kept}, as no photograph is kept")
    work = survey.Work(root)
    stages = options.stage or list(STAGES)
    if stages == ["clean"]:
        return _clean(root)
    if unknown := set(stages) - {*STAGES, "look"}:
        raise CursusError(f"no such stage: {', '.join(sorted(unknown))}")
    if not options.tile:
        raise CursusError("name the tiles with --tile")
    if (options.start is None) != (options.end is None):
        raise CursusError("--from and --to go together")
    if "place" in stages and not options.out:
        raise CursusError("`place` needs --out")

    roads = survey.load_roads(Path(data), [tile.ea_name for tile in options.tile])
    lines = _lines(options, roads)
    print(f"{sum(line.length for line in lines) / 1000:.2f} km of road", flush=True)
    if "candidates" in stages:
        survey.find_candidates(work, survey.Mapillary(), lines, roads, options.since)
    if "look" in stages:
        survey.look_through(work, survey.Mapillary(), lines, options.limit)
    if "group" in stages:
        survey.group_candidates(work, lines, options.views)
    if "crops" in stages:
        survey.cut_crops(work, survey.Mapillary(), options.pixels, options.room)
    if "read" in stages:
        names = sorted(work.read("crops"))
        survey.read_crops(
            work,
            names,
            options.model,
            options.effort,
            options.readings,
            options.batch,
            options.limit,
        )
    if {"again", "place"} & set(stages):
        area = shapely.union_all(lines).buffer(survey.BESIDE + 20)
        ground = signs_verge.load(Path(data), [tile.ea_name for tile in options.tile], roads, area)
        known = survey.names_of(Path(data), [tile.ea_name for tile in options.tile])

        def place() -> dict[str, Any]:
            again = work.read("again") if (work.root / "again.json").is_file() else {}
            return survey.place_signs(work, options.readings, ground, lines, known, again)

    if "again" in stages:
        # What is asked about is what was read of each sign, so they have to be told apart first.
        survey.second_look(work, place()["features"], options.model, options.effort, options.limit)
    if "place" in stages:
        signs = place()
        options.out.parent.mkdir(parents=True, exist_ok=True)
        options.out.write_text(json.dumps(signs, indent=1, ensure_ascii=False) + "\n")
        placed = sum(each["geometry"] is not None for each in signs["features"])
        print(f"{placed} placed and {len(signs['features']) - placed} not, in {options.out}")
    return 0


def _lines(options: argparse.Namespace, roads: list[Road]) -> list[shapely.LineString]:
    if options.start is None:
        return [road.line for road in roads]
    try:
        return survey.stretch(roads, tuple(options.start), tuple(options.end), options.sides)
    except ValueError as error:
        raise CursusError(str(error)) from error


def _clean(root: Path) -> int:
    """Remove a run's directory, if that is what it is."""
    if not root.is_dir():
        raise CursusError(f"{root} is not there")
    if not any((root / name).exists() for name in ("photographs.json", "sheets")):
        raise CursusError(f"{root} does not look like a survey's directory")
    shutil.rmtree(root)
    print(f"removed {root}")
    return 0
