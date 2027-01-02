"""The survey command of `cursus`."""

import argparse
import json
import shutil
from pathlib import Path
from typing import TYPE_CHECKING

import shapely

from cursus_pipeline import signs_plates, signs_plates_survey, signs_review, signs_verge
from cursus_pipeline import signs_survey as survey
from cursus_pipeline.config import REPOSITORY_ROOT, data_directory
from cursus_pipeline.errors import CursusError
from cursus_pipeline.signs import Road
from cursus_pipeline.tiles import Tile, parse_tile

if TYPE_CHECKING:
    type Commands = argparse._SubParsersAction[argparse.ArgumentParser]

STAGES = ("candidates", "group", "crops", "read", "place")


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
        help=f"any of {', '.join(STAGES)} (default: all of them), or clean",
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
    plates = surveys.add_parser(
        "plates",
        help="street name plates at the mouths of named streets",
        description=(
            "Look for the name plate of every named street where it leaves another road, in "
            "photographs of any year, and check what it says against the map."
        ),
    )
    plates.add_argument("--work", type=Path, required=True, help="as for `signs`")
    plates.add_argument("--tile", nargs="+", type=_tile, required=True)
    plates.add_argument(
        "--box",
        nargs=4,
        type=float,
        metavar=("WEST", "SOUTH", "EAST", "NORTH"),
        help="only the mouths in this part of the tiles",
    )
    plates.add_argument("--out", type=Path, required=True, help="where to write them, as JSON")
    plates.set_defaults(command=run_plates)
    review = surveys.add_parser(
        "review", help="sheets of the doubtful signs of a survey, and a table to fill in"
    )
    review.add_argument("--work", type=Path, required=True)
    review.add_argument("signs", type=Path, help="what `signs place` wrote")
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


def run_plates(options: argparse.Namespace) -> int:
    data = Path(options.data_dir or data_directory())
    work = _outside(options.work, data)
    tiles = [tile.ea_name for tile in options.tile]
    west, south, east, north = options.box or (0.0, 0.0, 1e7, 1e7)
    places = [
        each
        for each in signs_plates.mouths(signs_plates_survey.load_ways(data, tiles))
        if west <= each.east <= east and south <= each.north <= north
    ]
    found = signs_plates_survey.find_plates(
        work, survey.Mapillary(), places, survey.load_roads(data, tiles)
    )
    records = found.pop("records")
    options.out.write_text(json.dumps(records, indent=1, ensure_ascii=False) + "\n")
    print(", ".join(f"{key}: {value}" for key, value in found.items()))
    for each in records:
        if each["match"] in ("spelling", "unknown"):
            print(f"not as the map has it: {each['says']!r} at the mouth of {each['mouth']}")
    return 0


def run_review(options: argparse.Namespace) -> int:
    features = signs_review.read_survey(options.signs)["features"]
    work = survey.Work(options.work.resolve())
    signs, sheets = signs_review.sheets(work, features)
    print(f"{signs} signs on {sheets} sheets, in {work.root / 'review'}")
    print("fill in verdicts.csv: " + "; ".join(f"{k} {v}" for k, v in _verdicts().items()))
    return 0


def _verdicts() -> dict[str, str]:
    return {key: meaning for key, meaning in signs_review.VERDICTS.items() if key}


def run_verdicts(options: argparse.Namespace) -> int:
    found = signs_review.read_survey(options.signs)
    found["features"], counts = signs_review.apply_verdicts(found["features"], options.table)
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
    if unknown := set(stages) - set(STAGES):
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
    if "place" in stages:
        area = shapely.union_all(lines).buffer(survey.BESIDE + 20)
        ground = signs_verge.load(Path(data), [tile.ea_name for tile in options.tile], roads, area)
        known = survey.names_of(Path(data), [tile.ea_name for tile in options.tile])
        signs = survey.place_signs(work, options.readings, ground, lines, known)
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
