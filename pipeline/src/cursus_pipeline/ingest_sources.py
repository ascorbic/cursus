"""The `cursus ingest` commands for everything but lidar, and `cursus ingest all`."""

import argparse
import sys
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from datetime import date
from functools import partial
from typing import Any

from cursus_pipeline import (
    ea_lidar,
    fetching,
    forest_inventory,
    geofabrik,
    historic_england,
    os_openmap,
    os_terrain50,
    overpass,
    sentinel2,
    species_map,
    wfs,
)
from cursus_pipeline.bareness import MARGIN
from cursus_pipeline.config import open_store
from cursus_pipeline.errors import IngestError, ObjectError
from cursus_pipeline.fetching import Fetcher
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Result
from cursus_pipeline.tiles import Tile, area_tiles

LIDAR = "ea-lidar"


@dataclass(frozen=True)
class Session:
    fetcher: Fetcher
    store: LayeredStore
    verify: bool
    refresh: bool
    # The day of the OpenStreetMap extract to mirror, if a certain one is wanted.
    day: str | None = None


@dataclass(frozen=True)
class Job:
    """One thing that can fail without stopping the rest."""

    label: str
    run: Callable[[Session], Sequence[Result]]


@dataclass(frozen=True)
class Source:
    summary: str
    jobs: Callable[[Tile], Iterable[Job]]
    # Whether `cursus ingest all` takes it.
    bulk: bool = True


def _wfs_jobs(dataset: wfs.Dataset, tile: Tile) -> Iterable[Job]:
    def run(layer: str, session: Session) -> list[Result]:
        return wfs.ingest(
            dataset, layer, tile, session.fetcher, session.store, verify=session.verify
        )

    for layer in dataset.layers:
        yield Job(f"{tile.os_name} {layer}", partial(run, layer))


def _forest_jobs(tile: Tile) -> Iterable[Job]:
    def run(session: Session) -> list[Result]:
        return forest_inventory.ingest(tile, session.fetcher, session.store, verify=session.verify)

    yield Job(f"{tile.os_name} {forest_inventory.TASK_NAME}", run)


def _openmap_jobs(tile: Tile) -> Iterable[Job]:
    def run(session: Session) -> list[Result]:
        return [os_openmap.ingest(tile, session.fetcher, session.store, verify=session.verify)]

    # Tiles in the same square share a label, and so a download.
    yield Job(f"{os_openmap.square_of(tile)} {os_openmap.TASK_NAME}", run)


def _terrain50_jobs(_: Tile) -> Iterable[Job]:
    def run(session: Session) -> list[Result]:
        return [os_terrain50.ingest(session.fetcher, session.store, verify=session.verify)]

    # The same for every tile.
    yield Job(os_terrain50.TASK_NAME, run)


def _sentinel2_jobs(tile: Tile) -> Iterable[Job]:
    def run(session: Session) -> list[Result]:
        return sentinel2.ingest(tile, MARGIN, session.fetcher, session.store, verify=session.verify)

    yield Job(f"{tile.os_name} {sentinel2.TASK_NAME}", run)


def _species_jobs(_: Tile) -> Iterable[Job]:
    def run(session: Session) -> list[Result]:
        return species_map.ingest(session.fetcher, session.store, verify=session.verify)

    # The same for every tile.
    yield Job(species_map.TASK_NAME, run)


def _heritage_jobs(_: Tile) -> Iterable[Job]:
    def run(layer: historic_england.Layer, session: Session) -> list[Result]:
        date = historic_england.choose_date(session.store, refresh=session.refresh)
        return historic_england.ingest(
            layer, date, session.fetcher, session.store, verify=session.verify
        )

    # The same for every tile.
    for layer in historic_england.LAYERS:
        yield Job(f"{historic_england.TASK_NAME} {layer.product}", partial(run, layer))


def _openstreetmap_jobs(_: Tile) -> Iterable[Job]:
    def run(session: Session) -> list[Result]:
        fetcher, store = session.fetcher, session.store
        day = session.day or geofabrik.choose_date(fetcher, store, refresh=session.refresh)
        return [
            ingest(day, fetcher, store, verify=session.verify)
            for ingest in (geofabrik.ingest, geofabrik.ingest_boundary)
        ]

    # The same for every tile.
    yield Job(geofabrik.TASK_NAME, run)


def _overpass_jobs(tile: Tile) -> Iterable[Job]:
    def run(session: Session) -> list[Result]:
        date = overpass.choose_date(tile, session.store, refresh=session.refresh)
        return [overpass.ingest(tile, date, session.fetcher, session.store, verify=session.verify)]

    yield Job(f"{tile.os_name} {overpass.TASK_NAME}", run)


SOURCES = {
    wfs.PRIORITY_HABITATS.name: Source(
        "Natural England Priority Habitats Inventory, September 2026",
        partial(_wfs_jobs, wfs.PRIORITY_HABITATS),
    ),
    wfs.LIVING_ENGLAND.name: Source(
        "Natural England Living England 2022-23, from every zone that covers the tile",
        partial(_wfs_jobs, wfs.LIVING_ENGLAND),
    ),
    wfs.CROP_MAP.name: Source(
        "Rural Payments Agency Crop Map of England 2025",
        partial(_wfs_jobs, wfs.CROP_MAP),
    ),
    wfs.TREES_OUTSIDE_WOODLAND.name: Source(
        "Forest Research Trees Outside Woodland, version 2",
        partial(_wfs_jobs, wfs.TREES_OUTSIDE_WOODLAND),
    ),
    forest_inventory.TASK_NAME: Source(
        "Forestry Commission National Forest Inventory England 2025", _forest_jobs
    ),
    os_openmap.TASK_NAME: Source(
        "Ordnance Survey OS OpenMap Local, October 2026: about 140 MB for the whole 100 km "
        "square that holds the tile",
        _openmap_jobs,
    ),
    os_terrain50.TASK_NAME: Source(
        "Ordnance Survey OS Terrain 50, July 2026: 162 MB for the whole of Great Britain, whatever "
        "the tiles",
        _terrain50_jobs,
    ),
    sentinel2.TASK_NAME: Source(
        "Copernicus Sentinel-2 quarterly mosaics, red and near-infrared, for the winters, springs "
        "and summers of 2023 to 2025: up to 105 MB for a tile, much of it shared with neighbours",
        _sentinel2_jobs,
    ),
    species_map.TASK_NAME: Source(
        "Forest Research Tree Species Map England: about 27 MB for the whole area, whatever the "
        "tiles",
        _species_jobs,
    ),
    historic_england.TASK_NAME: Source(
        "Historic England's scheduled monuments, listed buildings, parks, battlefields, World "
        "Heritage Sites and aerial archaeology mapping: about 50 MB for the whole area, "
        "whatever the tiles",
        _heritage_jobs,
    ),
    geofabrik.TASK_NAME: Source(
        "OpenStreetMap for the whole area, from the extract of England of one day: about 1.7 GB, "
        "whatever the tiles (Open Database Licence)",
        _openstreetmap_jobs,
    ),
    overpass.TASK_NAME: Source(
        "OpenStreetMap features of a single tile as they are today, from a service for small "
        "queries: for a quick look, and not part of `ingest all`",
        _overpass_jobs,
        bulk=False,
    ),
}


# Fetched whole, so there is no need to say which tiles.
WHOLE = (
    geofabrik.TASK_NAME,
    historic_england.TASK_NAME,
    os_terrain50.TASK_NAME,
    species_map.TASK_NAME,
)


def register(
    sources: Any,  # noqa: ANN401 (argparse does not export the type)
    tile_type: Callable[[str], Tile],
    ingest_lidar: Callable[[argparse.Namespace], int],
) -> None:
    """Add a command for each source, and one for all of them."""

    def add(name: str, summary: str, description: str) -> argparse.ArgumentParser:
        parser: argparse.ArgumentParser = sources.add_parser(
            name,
            help=summary,
            description=f"{description} Anything already in the store is not fetched again.",
        )
        parser.add_argument(
            "--tile",
            nargs="+",
            required=name not in WHOLE,
            default=area_tiles(),
            type=tile_type,
            help="tile names, either Ordnance Survey (SU14SW) or Environment Agency (SU1040)",
        )
        parser.add_argument(
            "--verify",
            action="store_true",
            help="read every stored copy in full, including the remote one, and check its hash",
        )
        return parser

    for name, source in SOURCES.items():
        summary = source.summary.split(":")[0]
        parser = add(name, summary, f"Mirror {source.summary}.")
        parser.set_defaults(command=_ingest, sources=[name], refresh=False, date=None)
        if name in (overpass.TASK_NAME, historic_england.TASK_NAME):
            _add_refresh(parser, "take a new snapshot today, even if there is an older one")
        if name == geofabrik.TASK_NAME:
            _add_extract_options(parser)

    bulk = (LIDAR, *(name for name, source in SOURCES.items() if source.bulk))
    parser = add("all", "every source", "Mirror every source, lidar included, for each tile.")
    _add_extract_options(parser)
    parser.add_argument(
        "--except",
        dest="excluded",
        nargs="+",
        default=[],
        choices=bulk,
        metavar="SOURCE",
        help=f"sources to leave out: {', '.join(bulk)}",
    )
    parser.set_defaults(command=partial(_ingest_all, ingest_lidar))


def _add_refresh(parser: Any, summary: str) -> None:  # noqa: ANN401 (nor the type of a group)
    parser.add_argument("--refresh", action="store_true", help=summary)


def _add_extract_options(parser: argparse.ArgumentParser) -> None:
    which = parser.add_mutually_exclusive_group()
    _add_refresh(which, "take the latest OpenStreetMap extract, even if there is an older one")
    which.add_argument(
        "--date",
        type=_date,
        metavar="YYYY-MM-DD",
        help="take the OpenStreetMap extract of this day, such as the one that is pinned "
        "(default: the latest there is in the store, or else the latest published)",
    )


def _date(text: str) -> str:
    try:
        return date.fromisoformat(text).isoformat()
    except ValueError as error:
        raise argparse.ArgumentTypeError(f"{text!r} is not a date such as 2026-12-31") from error


def _ingest_all(
    ingest_lidar: Callable[[argparse.Namespace], int], options: argparse.Namespace
) -> int:
    status = 0
    if LIDAR not in options.excluded:
        lidar = {"product": list(ea_lidar.PRODUCTS), "year": None}
        status = ingest_lidar(argparse.Namespace(**{**vars(options), **lidar}))
    options.sources = [
        name for name, source in SOURCES.items() if source.bulk and name not in options.excluded
    ]
    return _ingest(options) or status


def _ingest(options: argparse.Namespace) -> int:
    store = open_store(options.data_dir)
    print(f"storing in {store.local.root}{' and the remote store' if store.remote else ' only'}")
    # A label names what is fetched, so repeated tiles and shared squares are done once.
    jobs = {
        job.label: job
        for tile in options.tile
        for name in options.sources
        for job in SOURCES[name].jobs(tile)
    }
    failures = 0
    with fetching.http_client() as client:
        session = Session(Fetcher(client), store, options.verify, options.refresh, options.date)
        for job in jobs.values():
            try:
                _report(job.label, job.run(session))
            except (IngestError, ObjectError) as error:
                # A problem with this source and tile only. Any other store error ends the command.
                print(f"{job.label}: FAILED: {error}", file=sys.stderr, flush=True)
                failures += 1
    if failures:
        print(f"cursus: {failures} failed", file=sys.stderr, flush=True)
    return 1 if failures else 0


def _report(label: str, results: Sequence[Result]) -> None:
    for result in results:
        action = "fetched" if result.status == "ran" else "already mirrored"
        ((key, output),) = result.record["outputs"].items()
        features = result.record["details"].get("returned")
        if features == 0:
            print(f"{label}: {action}: no features here", flush=True)
            continue
        parts = [f"{output['size']} bytes"]
        if features is not None:
            parts.insert(0, f"{features} features")
        if result.status == "ran":
            parts.append(f"{result.record['duration_seconds']} s")
        print(f"{label}: {action}: {key} ({', '.join(parts)})", flush=True)
