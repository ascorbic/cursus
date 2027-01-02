"""The `cursus` command."""

import argparse
import sys
from collections import defaultdict
from collections.abc import Sequence
from pathlib import Path

from cursus_pipeline import ea_lidar, fetching, ingest_sources, signs_cli, terrain_cli, world_cli
from cursus_pipeline.config import (
    ACCOUNT_VARIABLE,
    BUCKET_VARIABLE,
    DATA_DIR_VARIABLE,
    ENDPOINT_VARIABLE,
    KEY_ID_VARIABLE,
    SECRET_VARIABLE,
    TOKEN_VARIABLE,
    open_store,
)
from cursus_pipeline.errors import CursusError, IngestError, ObjectError
from cursus_pipeline.store import LAYERS, Store
from cursus_pipeline.tasks import Result
from cursus_pipeline.tiles import Tile, area_tiles, parse_tile

ENVIRONMENT_HELP = f"""\
environment:
  {DATA_DIR_VARIABLE:<28} local data directory (default: data/ in the repository)
  {BUCKET_VARIABLE:<28} bucket of the remote store; without it everything is local

  The remote store also needs credentials, either:
  {TOKEN_VARIABLE:<28} Cloudflare API token that can read and write the bucket
  {ACCOUNT_VARIABLE:<28} Cloudflare account id
  or, which win if both are set:
  {KEY_ID_VARIABLE:<28} S3 access key id
  {SECRET_VARIABLE:<28} S3 secret access key
  {ENDPOINT_VARIABLE:<28} S3 endpoint (default: the account's R2 endpoint)
"""


def main(arguments: Sequence[str] | None = None) -> int:
    options = _parser().parse_args(arguments)
    try:
        status: int = options.command(options)
    except (CursusError, OSError) as error:
        print(f"cursus: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("cursus: interrupted", file=sys.stderr)
        return 130
    return status


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="cursus",
        description="Build the Cursus world data from open sources.",
        epilog=ENVIRONMENT_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--data-dir", type=Path, help=f"overrides {DATA_DIR_VARIABLE}")
    commands = parser.add_subparsers(title="commands", required=True, metavar="COMMAND")

    tiles = commands.add_parser(
        "tiles",
        help="list the tiles of the area of interest",
        description="List the 5 km tiles of the area of interest, with both of their names.",
    )
    tiles.set_defaults(command=_tiles)

    ingest = commands.add_parser("ingest", help="mirror source data into the source layer")
    sources = ingest.add_subparsers(title="sources", required=True, metavar="SOURCE")
    lidar = sources.add_parser(
        "ea-lidar",
        help="Environment Agency National LIDAR Programme rasters",
        description=(
            "Mirror National LIDAR Programme rasters, unmodified, one ZIP per product and tile. "
            "Anything already in the store is not fetched again. A terrain or surface tile is "
            "about 72 MB."
        ),
        epilog="example: cursus ingest ea-lidar --product dtm dsm --tile SU14SW",
    )
    lidar.add_argument(
        "--product",
        nargs="+",
        required=True,
        choices=tuple(ea_lidar.PRODUCTS),
        help="dtm: bare earth. dsm: first-return surface. intensity: strength of the laser "
        "return. vom: Vegetation Object Model, canopy height.",
    )
    lidar.add_argument(
        "--tile",
        nargs="+",
        required=True,
        type=_tile,
        help="tile names, either Ordnance Survey (SU14SW) or Environment Agency (SU1040)",
    )
    lidar.add_argument(
        "--year", type=int, help="survey year (default: the most recent for each tile)"
    )
    lidar.add_argument(
        "--verify",
        action="store_true",
        help="read every stored copy in full, including the remote one, and check its hash",
    )
    lidar.set_defaults(command=_ingest_ea_lidar)
    ingest_sources.register(sources, _tile, _ingest_ea_lidar)

    world_cli.add_commands(commands, terrain_cli.add_commands(commands))
    signs_cli.add_commands(commands)

    status = commands.add_parser(
        "status",
        help="show what is in each layer, local and remote",
        description="Count the objects in each layer, in the local store and in the remote one.",
    )
    status.set_defaults(command=_status)

    store = commands.add_parser("store", help="copy objects between the local and remote stores")
    directions = store.add_subparsers(title="commands", required=True, metavar="COMMAND")
    for name, summary in (
        ("push", "copy local objects to the remote store"),
        ("pull", "copy remote objects to the local store"),
    ):
        direction = directions.add_parser(
            name,
            help=summary,
            description=f"{summary.capitalize()}, skipping any whose content already matches.",
        )
        direction.add_argument("prefix", help="a layer or a path inside one, for example source/ea")
        direction.set_defaults(command=_transfer, direction=name)
    return parser


def _tile(name: str) -> Tile:
    try:
        return parse_tile(name)
    except ValueError as error:
        raise argparse.ArgumentTypeError(str(error)) from error


def _tiles(options: argparse.Namespace) -> int:
    print(f"{'OS':<8}{'EA':<8}{'WEST':>8}{'SOUTH':>8}{'EAST':>8}{'NORTH':>8}")
    for tile in area_tiles():
        edges = "".join(f"{edge:>8}" for edge in tile.bounds)
        print(f"{tile.os_name:<8}{tile.ea_name:<8}{edges}")
    return 0


def _ingest_ea_lidar(options: argparse.Namespace) -> int:
    store = open_store(options.data_dir)
    print(f"storing in {store.local.root}{' and the remote store' if store.remote else ' only'}")
    failures = 0
    with fetching.http_client() as client:
        service = ea_lidar.Service(client)
        catalogue = ea_lidar.Catalogue(service, store, warn=_warn)
        for tile in dict.fromkeys(options.tile):
            for product in dict.fromkeys(options.product):
                name = f"{tile.os_name} {product}"
                try:
                    survey = catalogue.choose(ea_lidar.PRODUCTS[product], tile, options.year)
                    print(f"{name}: chose {survey.product.id}, {survey.year}", flush=True)
                    result = ea_lidar.ingest(survey, service, store, verify=options.verify)
                except (IngestError, ObjectError) as error:
                    # A problem with this object only. Any other store error ends the command.
                    _warn(f"{name}: FAILED: {error}")
                    failures += 1
                else:
                    _report_ingest(name, result)
    if failures:
        _warn(f"cursus: {failures} failed")
    return 1 if failures else 0


def _warn(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def _report_ingest(name: str, result: Result) -> None:
    record = result.record
    action = "fetched" if result.status == "ran" else "already mirrored"
    for key, output in record["outputs"].items():
        print(f"{name}: {action}: {key}")
        print(f"  size      {output['size']} bytes")
        print(f"  sha256    {output['sha256']}")
    for raster in record["details"]["rasters"]:
        print(f"  raster    {raster['name']}, {raster['width']} x {raster['height']}")
        print(f"    no data {raster['nodata_share']:.4%} of pixels")
        print(f"    range   {raster['min']} to {raster['max']}")
    if result.status == "ran":
        print(f"  took      {record['duration_seconds']} s")


def _status(options: argparse.Namespace) -> int:
    store = open_store(options.data_dir)
    print(f"local:  {store.local.root}")
    print(f"remote: {'configured' if store.remote else 'not configured'}")
    print()
    local = _totals(store.local)
    remote = _totals(store.remote) if store.remote else {}
    print(f"{'':<30}{'LOCAL':>22}{'REMOTE':>22}")
    for layer in LAYERS:
        groups = sorted({group for group in local | remote if group.split("/")[0] == layer})
        if not groups:
            print(f"{layer:<30}{'empty':>22}{'empty' if store.remote else '-':>22}")
        for group in groups:
            there = _describe(remote.get(group)) if store.remote else "-"
            print(f"{group:<30}{_describe(local.get(group)):>22}{there:>22}")
    return 0


def _totals(store: Store) -> dict[str, tuple[int, int]]:
    """Objects and bytes below each second-level prefix, such as `source/ea`."""
    totals: dict[str, tuple[int, int]] = defaultdict(lambda: (0, 0))
    for layer in LAYERS:
        for info in store.list(layer):
            group = "/".join(info.key.split("/")[:2])
            count, size = totals[group]
            totals[group] = (count + 1, size + info.size)
    return dict(totals)


def _describe(total: tuple[int, int] | None) -> str:
    return "-" if total is None else f"{total[0]} ({_megabytes(total[1])})"


def _megabytes(size: int) -> str:
    return f"{size / 1_000_000:,.1f} MB"


def _transfer(options: argparse.Namespace) -> int:
    store = open_store(options.data_dir)
    report = (
        store.push(options.prefix) if options.direction == "push" else store.pull(options.prefix)
    )
    print(
        f"{options.direction}: {report.copied} copied ({_megabytes(report.bytes)}), "
        f"{report.skipped} already matched"
    )
    return 0
