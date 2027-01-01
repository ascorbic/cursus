"""The terrain commands of `cursus`."""

import argparse
import re
from pathlib import Path
from typing import TYPE_CHECKING

from cursus_pipeline.config import open_store
from cursus_pipeline.heights import TileId
from cursus_pipeline.publish import Directory, publish
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Result
from cursus_pipeline.terrain import BLOCK_LEVEL, RECONSTRUCTIONS, Build, Stages
from cursus_pipeline.tiles import Tile, parse_tile

if TYPE_CHECKING:
    type Commands = argparse._SubParsersAction[argparse.ArgumentParser]


def add_commands(commands: "Commands") -> None:
    tiles = _options()
    tiles.add_argument(
        "--tile",
        nargs="+",
        type=_tile,
        help="tile names, either Ordnance Survey (SU14SW) or Environment Agency (SU1040) "
        "(default: every tile whose terrain is mirrored)",
    )
    runner = _options()
    runner.add_argument("--force", action="store_true", help="run again even if up to date")
    runner.add_argument(
        "--verify", action="store_true", help="read stored outputs in full to check them"
    )
    reconstruction = _options()
    reconstruction.add_argument(
        "--reconstruction", default="present", choices=tuple(RECONSTRUCTIONS)
    )
    build = _options()
    build.add_argument("--game", default="viewer", help="default: viewer")
    build.add_argument("--style", default="plain", help="default: plain")
    destination = _options()
    destination.add_argument(
        "--to", type=Path, help="directory to publish into (default: public/ in the data directory)"
    )

    def stage(name: str, summary: str) -> "Commands":
        parser = commands.add_parser(name, help=summary)
        return parser.add_subparsers(title="layers", required=True, metavar="LAYER")

    observe = stage("observe", "measure mirrored data, into the work layer").add_parser(
        "terrain",
        parents=[tiles, runner],
        help="measured terrain as cloud-optimised GeoTIFFs",
        description="Write the mirrored terrain of each tile as a cloud-optimised GeoTIFF.",
    )
    observe.set_defaults(command=_observe)

    reconstruct = stage("reconstruct", "derive one version of the world").add_parser(
        "terrain",
        parents=[tiles, reconstruction, runner],
        help="terrain of a reconstruction",
        description="Make a reconstruction's terrain from the measured terrain and its edits.",
    )
    reconstruct.set_defaults(command=_reconstruct)

    bake = stage("bake", "make runtime files for a game and style").add_parser(
        "terrain",
        parents=[reconstruction, build, runner],
        help="height tiles",
        description=(
            "Bake the terrain there is into height tiles, skipping what is up to date. To split "
            "the work, reconstruct every tile, then run one job per block, then one for the "
            "coarse levels."
        ),
    )
    part = bake.add_mutually_exclusive_group()
    part.add_argument(
        "--block",
        nargs="+",
        type=_block,
        metavar="X,Y",
        help=f"bake only these level {BLOCK_LEVEL} tiles and what is below them; x is 0 to 10 and "
        "y is 0 to 6, and a block with no terrain does nothing",
    )
    part.add_argument(
        "--coarse", action="store_true", help=f"bake only the levels above {BLOCK_LEVEL}"
    )
    bake.set_defaults(command=_bake)

    publishing = stage("publish", "write the files that clients read").add_parser(
        "terrain",
        parents=[reconstruction, build, destination],
        help="height tiles, their manifest and the pointer to it",
        description="Publish a finished bake into a directory, and make it the current release.",
    )
    publishing.set_defaults(command=_publish)

    terrain = commands.add_parser(
        "terrain",
        parents=[tiles, reconstruction, build, destination, runner],
        help="run the whole terrain path: observe, reconstruct, bake and publish",
        description=(
            "Take mirrored terrain all the way to published height tiles. Terrain that other "
            "tiles already have is included in the release."
        ),
        epilog="example: cursus terrain --tile SU14SW",
    )
    terrain.set_defaults(command=_terrain)


def _options() -> argparse.ArgumentParser:
    return argparse.ArgumentParser(add_help=False)


def _tile(name: str) -> Tile:
    try:
        return parse_tile(name)
    except ValueError as error:
        raise argparse.ArgumentTypeError(str(error)) from error


def _block(text: str) -> TileId:
    if not (match := re.fullmatch(r"(\d+),(\d+)", text)):
        raise argparse.ArgumentTypeError(f"{text!r} is not a block such as 6,1")
    return TileId(BLOCK_LEVEL, int(match[1]), int(match[2]))


def _start(options: argparse.Namespace) -> tuple[LayeredStore, Stages]:
    store = open_store(options.data_dir)
    print(f"storing in {store.local.root}{' and the remote store' if store.remote else ' only'}")
    return store, Stages(store, _report, force=options.force, verify=options.verify)


def _build(options: argparse.Namespace) -> Build:
    return Build(RECONSTRUCTIONS[options.reconstruction], options.game, options.style)


def _report(label: str, result: Result) -> None:
    outputs = result.record["outputs"].values()
    size = sum(output["size"] for output in outputs) / 1_000_000
    took = f" in {result.record['duration_seconds']} s" if result.status == "ran" else ""
    action = "made" if result.status == "ran" else "already made"
    print(f"{label}: {action}: {len(outputs)} files, {size:,.1f} MB{took}", flush=True)


def _observe(options: argparse.Namespace) -> int:
    _start(options)[1].observe(options.tile)
    return 0


def _reconstruct(options: argparse.Namespace) -> int:
    _start(options)[1].reconstruct(RECONSTRUCTIONS[options.reconstruction], options.tile)
    return 0


def _bake(options: argparse.Namespace) -> int:
    build = _build(options)
    blocks = [] if options.coarse else options.block
    _start(options)[1].bake(build, blocks=blocks, coarse=options.block is None)
    return 0


def _publish(options: argparse.Namespace) -> int:
    store = open_store(options.data_dir)
    _write_release(store, Stages(store, _report), options)
    return 0


def _terrain(options: argparse.Namespace) -> int:
    build = _build(options)
    store, stages = _start(options)
    stages.observe(options.tile)
    stages.reconstruct(build.reconstruction, options.tile)
    stages.bake(build)
    _write_release(store, stages, options)
    return 0


def _write_release(store: LayeredStore, stages: Stages, options: argparse.Namespace) -> None:
    build = _build(options)
    root = options.to or store.local.root / "public"
    published = publish(build, stages.baked(build), store, Directory(root))
    print(f"published {published.tiles} tiles as {published.blobs} blobs to {root}")
    print(f"  written   {published.written} files, the rest were already there")
    print(f"  manifest  {published.manifest}")
    print(f"  pointer   {published.pointer}")
