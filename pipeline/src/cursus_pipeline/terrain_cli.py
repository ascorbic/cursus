"""The terrain commands of `cursus`."""

import argparse
import re
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING

from cursus_pipeline import backdrop
from cursus_pipeline.config import BUCKET_VARIABLE, open_store
from cursus_pipeline.errors import CursusError
from cursus_pipeline.heights import TileId
from cursus_pipeline.public_bucket import PREFIX, Findings, PublicBucket, check
from cursus_pipeline.publish import Directory, Published, plan_release, publish
from cursus_pipeline.store import MAX_CONNECTIONS, LayeredStore, S3Store, Store
from cursus_pipeline.tasks import Result
from cursus_pipeline.terrain import (
    BLOCK_LEVEL,
    RECONSTRUCTIONS,
    Build,
    Stages,
    reconstructed_tiles,
)
from cursus_pipeline.tiles import Tile, parse_tile

WORKERS = 16
# How many paths of each kind `check` prints.
SHOWN = 20

if TYPE_CHECKING:
    type Commands = argparse._SubParsersAction[argparse.ArgumentParser]


def tile_options() -> argparse.ArgumentParser:
    tiles = _options()
    tiles.add_argument(
        "--tile",
        nargs="+",
        type=_tile,
        help="tile names, either Ordnance Survey (SU14SW) or Environment Agency (SU1040) "
        "(default: every tile whose terrain is mirrored)",
    )
    return tiles


def runner_options() -> argparse.ArgumentParser:
    runner = _options()
    runner.add_argument("--force", action="store_true", help="run again even if up to date")
    runner.add_argument(
        "--verify", action="store_true", help="read stored outputs in full to check them"
    )
    return runner


def build_options(game: str) -> argparse.ArgumentParser:
    build = _options()
    build.add_argument("--game", default=game, help=f"default: {game}")
    build.add_argument("--style", default="plain", help="default: plain")
    return build


def transfer_options() -> argparse.ArgumentParser:
    transfer = _options()
    transfer.add_argument(
        "--prefix", help=f"where in the bucket the published files are (default: {PREFIX})"
    )
    transfer.add_argument(
        "--workers",
        type=_workers,
        default=WORKERS,
        metavar="N",
        help=f"files to handle at once, up to {MAX_CONNECTIONS} (default: {WORKERS})",
    )
    return transfer


def destination_options() -> argparse.ArgumentParser:
    destination = _options()
    place = destination.add_mutually_exclusive_group()
    place.add_argument(
        "--to", type=Path, help="directory to publish into (default: public/ in the data directory)"
    )
    place.add_argument(
        "--to-bucket",
        action="store_true",
        help=f"publish into the bucket that {BUCKET_VARIABLE} names, for serving to browsers",
    )
    destination.add_argument(
        "--local",
        action="store_true",
        help="use only the local store for everything but publishing; without this, a configured "
        "remote store shares the work layer. Baked files are kept locally either way",
    )
    return destination


def add_commands(commands: "Commands") -> "dict[str, Commands]":
    """Add the commands, and give back the one for each stage, for other layers to join."""
    tiles, runner = tile_options(), runner_options()
    reconstruction = _options()
    reconstruction.add_argument(
        "--reconstruction", default="present", choices=tuple(RECONSTRUCTIONS)
    )
    build = build_options("viewer")
    transfer, destination = transfer_options(), destination_options()
    groups: dict[str, Commands] = {}

    def stage(name: str, summary: str) -> "Commands":
        parser = commands.add_parser(name, help=summary)
        groups[name] = parser.add_subparsers(title="layers", required=True, metavar="LAYER")
        return groups[name]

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
            "coarse levels. Baked files stay in the local store: between machines, copy them with "
            "`cursus store push runtime` and `cursus store pull runtime`."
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
        "--coarse",
        action="store_true",
        help=f"bake only the levels above {BLOCK_LEVEL}, and the backdrop",
    )
    bake.set_defaults(command=_bake)

    publishing = stage("publish", "write the files that clients read").add_parser(
        "terrain",
        parents=[reconstruction, build, destination, transfer],
        help="height tiles, their manifest and the pointer to it",
        description=(
            "Publish a finished bake into a directory or the bucket, and make it the current "
            "release. Files already there are kept, so a run that failed can be repeated."
        ),
        epilog="example: cursus publish terrain --to-bucket",
    )
    publishing.set_defaults(command=_publish)

    checking = stage("check", "compare what is published with the local bake").add_parser(
        "terrain",
        parents=[reconstruction, build, transfer],
        help="height tiles, their manifest and the pointer to it, in the bucket",
        description=(
            "Compare the files published in the bucket with the local bake, by their sizes, "
            "recorded hashes and headers. Downloads no files and changes nothing. Exits with "
            "status 1 if anything is missing or wrong."
        ),
    )
    checking.set_defaults(command=_check)

    terrain = commands.add_parser(
        "terrain",
        parents=[tiles, reconstruction, build, destination, transfer, runner],
        help="run the whole terrain path: observe, reconstruct, bake and publish",
        description=(
            "Take mirrored terrain all the way to published height tiles. Terrain that other "
            "tiles already have is included in the release."
        ),
        epilog="example: cursus terrain --tile SU14SW",
    )
    terrain.set_defaults(command=_terrain)
    return groups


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


def _workers(text: str) -> int:
    if not (text.isascii() and text.isdigit() and 1 <= int(text) <= MAX_CONNECTIONS):
        raise argparse.ArgumentTypeError(f"{text!r} is not a number from 1 to {MAX_CONNECTIONS}")
    return int(text)


def storing(store: LayeredStore) -> str:
    """Where the files of a build go, for a command to say."""
    shared = ", and all but baked files in the remote store" if store.remote else " only"
    return f"storing in {store.local.root}{shared}"


def _start(
    options: argparse.Namespace, store: LayeredStore | None = None
) -> tuple[LayeredStore, Stages]:
    store = store or open_store(options.data_dir)
    print(storing(store))
    return store, Stages(store, report, force=options.force, verify=options.verify)


def _build(options: argparse.Namespace) -> Build:
    return Build(RECONSTRUCTIONS[options.reconstruction], options.game, options.style)


def report(label: str, result: Result) -> None:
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
    store, stages = _start(options)
    stages.bake(build, blocks=blocks, coarse=options.block is None)
    if options.block is None:
        _bake_backdrop(build, store, options)
    return 0


def _bake_backdrop(build: Build, store: LayeredStore, options: argparse.Namespace) -> None:
    tiles = reconstructed_tiles(store, build.reconstruction)
    backdrop.bake(build, tiles, store, report, force=options.force, verify=options.verify)
    if not backdrop.mirrored(store):
        print("no backdrop: see `cursus ingest os-terrain-50`")


def _publish(options: argparse.Namespace) -> int:
    store, destination = open_destination(options)
    _write_release(store, Stages(store, report), destination, options)
    return 0


def _terrain(options: argparse.Namespace) -> int:
    build = _build(options)
    # First, so that a bucket that is not configured is noticed before the work is done.
    store, destination = open_destination(options)
    store, stages = _start(options, store)
    stages.observe(options.tile)
    stages.reconstruct(build.reconstruction, options.tile)
    stages.bake(build)
    _bake_backdrop(build, store, options)
    _write_release(store, stages, destination, options)
    return 0


def open_destination(
    options: argparse.Namespace,
) -> tuple[LayeredStore, Directory | PublicBucket]:
    """The store to take a bake from, and where to publish it."""
    store = open_store(options.data_dir)
    destination: Directory | PublicBucket
    if options.to_bucket:
        destination = public_bucket(store.remote, options)
    elif options.prefix is not None:
        raise CursusError("--prefix is a place in the bucket, so it needs --to-bucket")
    else:
        destination = Directory(options.to or store.local.root / "public")
    return LayeredStore(store.local) if options.local else store, destination


def public_bucket(remote: Store | None, options: argparse.Namespace) -> PublicBucket:
    if not isinstance(remote, S3Store):
        raise CursusError(f"no bucket is configured: set {BUCKET_VARIABLE} and its credentials")
    return PublicBucket(remote, PREFIX if options.prefix is None else options.prefix)


def _write_release(
    store: LayeredStore,
    stages: Stages,
    destination: Directory | PublicBucket,
    options: argparse.Namespace,
) -> None:
    build = _build(options)
    tiles, land = stages.baked(build), _baked_backdrop(build, store)
    print_published(
        publish(build, tiles, store, destination, land=land, workers=options.workers),
        destination,
        "files",
    )


def _baked_backdrop(build: Build, store: LayeredStore) -> dict[str, str] | None:
    return backdrop.baked(build, reconstructed_tiles(store, build.reconstruction), store)


def print_published(
    published: Published, destination: Directory | PublicBucket, files: str
) -> None:
    uploaded = isinstance(destination, PublicBucket)
    print(f"published {published.tiles} {files} as {published.blobs} blobs to {destination}")
    print(
        f"  {'uploaded' if uploaded else 'written':<10}{published.written} files, "
        f"{published.bytes:,} bytes"
    )
    print(f"  kept      {published.kept} files that were already there")
    print(f"  manifest  {published.manifest}")
    print(f"  pointer   {published.pointer}")


def _check(options: argparse.Namespace) -> int:
    opened = open_store(options.data_dir)
    bucket = public_bucket(opened.remote, options)
    # With the remote store, looking up a bake can upload the work that it was made from.
    store = LayeredStore(opened.local)
    build = _build(options)
    stages = Stages(store, report)
    release = plan_release(build, stages.baked(build), _baked_backdrop(build, store))
    found = print_findings(check(release, store, bucket, workers=options.workers), bucket)
    return max(found, print_holes(stages.holes(build)))


def print_holes(holes: Sequence[str]) -> int:
    """Say where the ground has gaps in it. Gives the exit status."""
    print(f"  {'holes':<10}{len(holes)} in the ground")
    for each in holes[:SHOWN]:
        print(f"    {each}")
    return 1 if holes else 0


def print_findings(findings: Findings, bucket: PublicBucket) -> int:
    """Say how a bucket differs from a release. Gives the exit status."""
    print(f"checked {findings.checked} files in {bucket}")
    wrong = [f"{path}: {problem}" for path, problem in findings.wrong.items()]
    for name, paths, note in (
        ("missing", findings.missing, ""),
        ("wrong", wrong, ""),
        ("extra", findings.extra, ", which may belong to earlier releases or other builds"),
    ):
        print(f"  {name:<10}{len(paths)} files{note if paths else ''}")
        for path in paths[:SHOWN]:
            print(f"    {path}")
        if len(paths) > SHOWN:
            print(f"    and {len(paths) - SHOWN} more")
    return 0 if findings.good else 1
