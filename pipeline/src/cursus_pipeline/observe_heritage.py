"""Observe Historic England's layers: scheduled monuments, listed buildings and aerial mapping.

- A scheduled monument is a `site`, which can found a feature or stand for one that another source
  has: see `heritage.py`. Its outline is that of the law, and wraps the earthworks with a margin.
- A listed building is a `listing`: a point that lies on the building, with its name and grade.
  Walls, tombs and milestones are on the list too.
- A `trace` is a bank or a ditch, or another mark of the past, drawn from aerial photographs and
  lidar, with the period and the type that the archaeologists gave it.

Only the first has an identity. Each tile's table also lists what touches the tile, like every
other observation.
"""

import re
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import shapely
from shapely.geometry import shape
from shapely.geometry.base import BaseGeometry

from cursus_pipeline import historic_england, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.errors import TaskError
from cursus_pipeline.fetching import read_json
from cursus_pipeline.observe_osm import table_key
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tables import Attributes, Notes, Observation, owner_of, polygons, touches
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import Tile

MONUMENTS, LISTED, AERIAL = "monuments", "listed", "aerial"

TRACES = {
    "BANK": "trace.bank",
    "DITCH": "trace.ditch",
    "EXTENT_OF_FEATURE": "trace.extent",
    "RIDGE_AND_FURROW_ALIGNMENT": "trace.ridge_and_furrow",
    "RIDGE_AND_FURROW_AREA": "trace.ridge_and_furrow",
    "SCARP_SLOPE_EDGE": "trace.slope",
    "STRUCTURE": "trace.structure",
}

_NUMBERS = (
    "two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|"
    "seventeen|eighteen|nineteen|twenty"
)
# Where the name of a monument stops saying what it is, and starts to say where. With a capital a
# direction is part of a name, such as Winterbourne Stoke East.
_WHERE = re.compile(
    r"\b(\d+ ?k?m|north|south|east|west|immediately|on|in|of|at|near|forming|situated|located|"
    r"known|[NS]?[NSEW]{1,2})\b"
)
_SEVERAL = re.compile(r"\b(and|group|cemetery|barrows|monuments|pair)\b", re.IGNORECASE)


@dataclass(frozen=True)
class Reading:
    """What one feature of a source says."""

    identifier: str
    class_: str
    attrs: Attributes


@dataclass(frozen=True)
class HeritageLayer:
    """An observation layer, and how to read its source."""

    name: str
    role: str
    source: historic_england.Layer
    read: Callable[[Mapping[str, Any]], Reading]


_STRUCTURE = re.compile(
    r"\b(monuments?|memorial|tombs?|headstones?|cross|milestone|walls?|railings|gates?|piers|"
    r"steps|bridge|hatches|kiosk|pump|post)\b"
)
_BUILDING = re.compile(r"\b(house|cottages?|church|lodge|barns?|stables?|farm|inn|office)\b")


def is_building(name: str) -> bool:
    """Whether the name of a listing is of a building, and not of a wall, a tomb or the like.

    Those stand against buildings, so their points can lie on one that is not listed itself.
    """
    what = re.split(r",| (?:at|in|near|of|on|opposite|over|to|west|with) ", name.lower())[0]
    return not _STRUCTURE.search(what) or bool(_BUILDING.search(what))


def name_of_kind(name: str) -> str:
    """What comes in the name of a monument before it says where the thing is."""
    return _WHERE.split(name, maxsplit=1)[0]


def is_one_thing(name: str) -> bool:
    """Whether the name of a monument is that of a single thing, and not of a group."""
    what = name_of_kind(name)
    # Seven Barrow Cottages is a place.
    number = re.match(rf"({_NUMBERS})\b", name.lower()) or re.search(rf"\b({_NUMBERS})\b", name)
    return not (number or _SEVERAL.search(what))


def is_barrow(name: str) -> bool:
    """Whether the name of a monument is that of one barrow."""
    return is_one_thing(name) and bool(re.search(r"\bbarrow\b", name, re.IGNORECASE))


def in_words(name: str) -> str:
    """A name without capitals throughout, which most names on the list have."""
    if name != name.upper():
        return " ".join(name.split())
    small = {"a", "and", "at", "by", "in", "near", "of", "on", "the", "to", "with"}
    words = [
        word if index and word in small else re.sub(r"(^|[-(/])([a-z])", _raised, word)
        for index, word in enumerate(name.lower().split())
    ]
    return " ".join(words)


def _raised(match: re.Match[str]) -> str:
    return match[1] + match[2].upper()


def _monument(properties: Mapping[str, Any]) -> Reading:
    name, entry = in_words(properties["Name"]), str(properties["ListEntry"])
    return Reading(
        entry,
        "site.barrow" if is_barrow(name) else "site.monument",
        {"name": name, "list_entry": entry},
    )


def _listing(properties: Mapping[str, Any]) -> Reading:
    name, entry = in_words(properties["Name"]), str(properties["ListEntry"])
    return Reading(
        entry,
        "listing.building" if is_building(name) else "listing.structure",
        {
            "list_entry": entry,
            "listed_name": name,
            "listed_grade": str(properties["Grade"]),
        },
    )


def _trace(properties: Mapping[str, Any]) -> Reading:
    return Reading(
        # Of the piece. It lasts only as long as the snapshot, so nothing may keep it.
        str(properties["OBJECTID"]),
        TRACES.get(str(properties["LAYER"]), "trace.other"),
        {
            # Of the record that the piece is a part of.
            "reference": str(properties["HE_UID"]),
            "site_type": terms(properties["MONUMENT_TYPE"]),
            "period": terms(properties["PERIOD"]),
            "value": terms(properties["EVIDENCE_1"]),
        },
    )


def terms(text: str | None) -> str | None:
    """Terms that the source has between backslashes, as a list in one string."""
    found = (each.replace("<Null>", "").strip().lower() for each in (text or "").split("\\"))
    # A few have a number stuck to their end, such as "village69001".
    return "; ".join(re.sub(r"\d+$", "", each) for each in found if each) or None


LAYERS: Mapping[str, HeritageLayer] = {
    layer.name: layer
    for layer in (
        HeritageLayer(MONUMENTS, "site", historic_england.MONUMENTS, _monument),
        HeritageLayer(LISTED, "listing", historic_england.LISTED, _listing),
        HeritageLayer(AERIAL, "trace", historic_england.AERIAL, _trace),
    )
}


def mirrored(store: LayeredStore, layer: HeritageLayer, snapshot: str) -> list[str]:
    """The pages of a snapshot, in order. They cover the whole area. Empty if there is none."""
    within = layer.source.place(snapshot)
    return [each.key for each in store.list(within) if each.key.endswith(".json")]


def observe_task(layer: HeritageLayer, snapshot: str, tile: Tile, pages: Sequence[str]) -> Task:
    """The task for a tile, given the pages of the layer."""
    inputs = {f"page_{Path(key).stem}": key for key in pages}
    owned, touching = (
        table_key(layer.name, snapshot, tile, table) for table in ("observations", "touches")
    )

    def run(context: TaskContext) -> dict[str, Json]:
        notes, found, end = Notes(), [], 0
        more = True
        for name, key in inputs.items():
            body = read_json(context.input(name))
            if int(Path(key).stem) != end:
                raise TaskError(f"pages are missing before {key}")
            end += len(body["features"])
            more = (body.get("properties") or {}).get("exceededTransferLimit") is True
            found += [
                row
                for row in observations(layer, snapshot, body, notes)
                if touches(row.geometry, tile)
            ]
        if more:
            raise TaskError(f"pages are missing at the end of {layer.source.place(snapshot)}")
        mine = [row for row in found if row.owner_tile == tile.ea_name]
        tables.write(context.output(owned), Observation, mine)
        tables.write(context.output(touching), Observation, found)
        return {"observations": len(mine), "touches": len(found), "notes": dict(notes.counts)}

    return Task(
        name="observe-heritage",
        version="1",
        scope={"tile": tile.ea_name, "snapshot": snapshot},
        params={"observed": layer.name},
        inputs=inputs,
        outputs=[owned, touching],
        run=run,
        modules=[tables, tile_grid],
    )


def observations(
    layer: HeritageLayer, snapshot: str, body: Mapping[str, Any], notes: Notes
) -> Iterator[Observation]:
    """A row for each feature of a page."""
    for feature in body["features"]:
        geometry = _usable(layer.role, shape(feature["geometry"]))
        if geometry is None:
            notes.add(f"{layer.name} features without a usable shape")
            continue
        reading = layer.read(feature["properties"])
        yield Observation(
            obs_id=f"{layer.name}:{reading.identifier}",
            role=layer.role,
            source=layer.name,
            source_version=snapshot,
            retrieved=snapshot,
            # The dates on the list are those of decisions, not of when anyone saw the place.
            observed_from=None,
            observed_to=None,
            observed_basis="unknown",
            class_=reading.class_,
            attrs={name: value for name, value in reading.attrs.items() if value is not None},
            tags=dict(feature["properties"]),
            nodes=(),
            geometry=geometry,
            owner_tile=owner_of(geometry).ea_name,
        )


def _usable(role: str, geometry: BaseGeometry) -> BaseGeometry | None:
    """A point for a listing, and polygons for anything else."""
    if role == "listing":
        points = shapely.get_parts(geometry)
        return points[0] if len(points) == 1 and points[0].geom_type == "Point" else None
    found = polygons(geometry if geometry.is_valid else shapely.make_valid(geometry))
    if not found:
        return None
    return found[0] if len(found) == 1 else shapely.MultiPolygon(found)
