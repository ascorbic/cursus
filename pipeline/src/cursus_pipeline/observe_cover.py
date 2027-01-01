"""Observe what covers the ground: habitats, land cover, crops and the types of woods.

Each is mirrored as pages of GeoJSON features, already in British National Grid, by `wfs.py` and
`forest_inventory.py`. This turns a page's features into the same rows as every other observation.
They all have the role `cover` or `crop`, neither of which has an identity.

A source value that is not known here gives `cover.other` or `crop.other`, and is counted in the
task's record. Its raw value is always in the attribute `value`.
"""

import re
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import shapely
from shapely.geometry import shape
from shapely.geometry.base import BaseGeometry

from cursus_pipeline import tables, wfs
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.errors import TaskError
from cursus_pipeline.fetching import read_json
from cursus_pipeline.observe_osm import table_key
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tables import Attributes, Notes, Observation, owner_of, polygons, touches
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import TILE_SIZE, Tile

HABITATS = {
    "Lowland calcareous grassland": "cover.grassland.chalk",
    "Upland calcareous grassland": "cover.grassland.chalk",
    "Good quality semi improved grassland": "cover.grassland.rough",
    "Lowland meadows": "cover.grassland.meadow",
    "Coastal and floodplain grazing marsh": "cover.grassland.wet",
    "Lowland fens": "cover.fen",
    "Lowland heathland": "cover.heath",
    "Deciduous woodland": "cover.wood.broadleaved",
    "Traditional orchard": "cover.orchard",
    "Ponds": "cover.water",
}
LAND_COVER = {
    "Arable and Horticultural": "cover.arable",
    "Unimproved Grassland": "cover.grassland.rough",
    "Improved and Semi-Improved Grassland": "cover.grassland.improved",
    "Built-up Areas and Gardens": "cover.built_up",
    "Broadleaved, Mixed and Yew Woodland": "cover.wood.broadleaved",
    "Coniferous Woodland": "cover.wood.conifer",
    "Scrub": "cover.scrub",
    "Bare Ground": "cover.bare_ground",
    "Fen, Marsh and Swamp": "cover.fen",
    "Dwarf Shrub Heath": "cover.heath",
    "Water": "cover.water",
}
WOODS = {
    "Broadleaved": "cover.wood.broadleaved",
    "Conifer": "cover.wood.conifer",
    "Mixed mainly broadleaved": "cover.wood.mixed",
    "Mixed mainly conifer": "cover.wood.mixed",
    "Assumed woodland": "cover.wood",
    "Low density": "cover.wood",
    "Young trees": "cover.wood.young",
    "Felled": "cover.wood.felled",
    "Ground prep": "cover.wood.felled",
    "Shrub": "cover.scrub",
}
CROPS = {
    "AC01": "crop.barley.spring",
    "AC17": "crop.maize",
    "AC19": "crop.oats.spring",
    "AC32": "crop.wheat.spring",
    "AC44": "crop.potato",
    "AC63": "crop.barley.winter",
    "AC65": "crop.oats.winter",
    "AC66": "crop.wheat.winter",
    "AC67": "crop.oilseed.winter",
    "CA02": "crop.cover",
    "FA01": "crop.fallow",
    "LG03": "crop.beans.spring",
    "LG07": "crop.peas.spring",
    "LG20": "crop.beans.winter",
    "PG01": "crop.grass.permanent",
    "TG01": "crop.grass.temporary",
    # Cells that are not farmed. They say less than the land cover map does.
    "NA01": "crop.none",
    "WA01": "crop.none",
    "WO12": "crop.none",
}


@dataclass(frozen=True)
class Period:
    """When a source saw something, as far as it says, and how that is known."""

    start: str | None
    end: str | None
    basis: str


UNKNOWN = Period(None, None, "unknown")


@dataclass(frozen=True)
class Reading:
    """What one feature of a source says."""

    identifier: str
    class_: str
    attrs: Attributes
    period: Period = UNKNOWN


@dataclass(frozen=True)
class CoverLayer:
    """An observation layer, and how to find and read its source."""

    name: str
    role: str
    # Where the pages for a tile are. A tile is mirrored if every one of these places has some.
    places: Callable[[str, Tile], Sequence[str]]
    # None for a feature that is not cover at all.
    read: Callable[[Mapping[str, Any]], Reading | None]


def _dataset_places(dataset: wfs.Dataset) -> Callable[[str, Tile], Sequence[str]]:
    def places(snapshot: str, tile: Tile) -> Sequence[str]:
        within = f"source/{dataset.source}/{dataset.product}/{snapshot}"
        return [f"{within}/{layer}/{tile.os_name}" for layer in dataset.layers]

    return places


def _inventory_places(snapshot: str, tile: Tile) -> Sequence[str]:
    return [f"source/fc/national_forest_inventory_england/{snapshot}/{tile.os_name}"]


def survey_period(survey: str) -> Period:
    """The years of a survey, where its name gives them, such as `... 1996-97 (LCGRA)`."""
    found = re.search(r"\b((?:19|20)\d\d)(?:-(\d{4}|\d\d))?(?: \([A-Z]+\))?$", survey)
    if not found:
        return UNKNOWN
    start, end = found[1], found[2] or found[1]
    return Period(start, start[: 4 - len(end)] + end, "the years in the name of the survey")


def _habitat(properties: Mapping[str, Any]) -> Reading:
    value = str(properties["mainhabs"])
    return Reading(
        str(properties["uid"]),
        HABITATS.get(value, "cover.other"),
        {"value": value},
        survey_period(str(properties["primsource"] or "")),
    )


def _land_cover(properties: Mapping[str, Any]) -> Reading:
    value = str(properties["prmry_h"])
    return Reading(
        str(properties["segid"]),
        LAND_COVER.get(value, "cover.other"),
        {"value": value, "reliability": str(properties["relblty"])},
        Period("2022", "2023", "the name of the release"),
    )


def _crop(properties: Mapping[str, Any]) -> Reading:
    value = str(properties["lucode"])
    attrs: Attributes = {"value": value}
    if properties["prob"] is not None:
        # The service sends single precision numbers with doubles' worth of digits.
        attrs["probability"] = round(float(properties["prob"]), 3)
    return Reading(
        str(properties["cromeid"]),
        CROPS.get(value, "crop.other"),
        attrs,
        Period("2025", "2025", "the year that the map is of"),
    )


def _wood(properties: Mapping[str, Any]) -> Reading | None:
    # The inventory also draws the clearings in woods.
    if properties["CATEGORY"] != "Woodland":
        return None
    value = str(properties["IFT_IOA"])
    return Reading(str(properties["FID"]), WOODS.get(value, "cover.other"), {"value": value})


COVER_LAYERS: Mapping[str, CoverLayer] = {
    layer.name: layer
    for layer in (
        CoverLayer("habitat", "cover", _dataset_places(wfs.PRIORITY_HABITATS), _habitat),
        CoverLayer("landcover", "cover", _dataset_places(wfs.LIVING_ENGLAND), _land_cover),
        CoverLayer("crops", "crop", _dataset_places(wfs.CROP_MAP), _crop),
        CoverLayer("woods_nfi", "cover", _inventory_places, _wood),
    )
}


def mirrored_pages(
    store: LayeredStore, layer: CoverLayer, snapshot: str, tiles: Collection[Tile]
) -> dict[Tile, list[str]]:
    """The pages of each tile, of some, that the pinned snapshot has."""
    found = {}
    for tile in sorted(tiles):
        places = [
            [each.key for each in store.list(place) if each.key.endswith(".json")]
            for place in layer.places(snapshot, tile)
        ]
        if all(places):
            found[tile] = [key for keys in places for key in keys]
    return found


def observe_task(
    layer: CoverLayer, snapshot: str, tile: Tile, pages: Mapping[Tile, Sequence[str]]
) -> Task:
    """The task for a tile, given the pages of every tile that the snapshot has."""
    # Where a page starts is part of its input's name, and so of the task's key.
    near = {
        f"{each.ea_name.lower()}_{places.index(key.rpartition('/')[0])}_{Path(key).stem}": key
        for each in sorted(pages)
        if max(abs(each.easting - tile.easting), abs(each.northing - tile.northing)) <= TILE_SIZE
        for places in [layer.places(snapshot, each)]
        for key in pages[each]
    }
    owned, touching = (
        table_key(layer.name, snapshot, tile, table) for table in ("observations", "touches")
    )

    def run(context: TaskContext) -> dict[str, Json]:
        notes = Notes()
        rows: dict[str, Observation] = {}
        ends: dict[str, int] = {}
        for name, key in near.items():
            body = read_json(context.input(name))
            _check_page(body, key, ends)
            for row in observations(layer, snapshot, body, notes, known=rows):
                rows[row.obs_id] = row
        if unfinished := [place for place, end in ends.items() if end >= 0]:
            raise TaskError(f"pages are missing at the end of {', '.join(unfinished)}")
        found = [row for row in rows.values() if touches(row.geometry, tile)]
        mine = [row for row in found if row.owner_tile == tile.ea_name]
        tables.write(context.output(owned), Observation, mine)
        tables.write(context.output(touching), Observation, found)
        return {"observations": len(mine), "touches": len(found), "notes": dict(notes.counts)}

    return Task(
        name="observe-cover",
        version="1",
        scope={"tile": tile.ea_name, "snapshot": snapshot},
        params={"observed": layer.name},
        inputs=near,
        outputs=[owned, touching],
        run=run,
        modules=[tables, tile_grid],
    )


def _check_page(body: Mapping[str, Any], key: str, ends: dict[str, int]) -> None:
    """Check that a page starts where the last one of its place ended.

    `ends` has where the next page of each place must start, or -1 after the last.
    """
    place, _, file = key.rpartition("/")
    start, count = int(file.removesuffix(".json")), len(body["features"])
    if start != ends.get(place, 0):
        raise TaskError(f"pages are missing before {key}")
    more = (
        start + count < body["numberMatched"]
        if "numberMatched" in body
        else (body.get("properties") or {}).get("exceededTransferLimit") is True
    )
    ends[place] = start + count if more else -1


def observations(
    layer: CoverLayer,
    snapshot: str,
    body: Mapping[str, Any],
    notes: Notes,
    known: Collection[str] = (),
) -> Iterator[Observation]:
    """A row for each feature of a page, apart from those that are `known` already."""
    # The Environment Agency's service says when it answered. ArcGIS does not.
    answered = body.get("timeStamp")
    for feature in body["features"]:
        reading = layer.read(feature["properties"])
        if reading is None:
            notes.add(f"{layer.name} features that are not cover")
            continue
        obs_id = f"{layer.name}:{reading.identifier}"
        # What is on an edge is in the responses of both tiles.
        if obs_id in known:
            continue
        geometry = _area(shape(feature["geometry"]))
        if geometry is None:
            notes.add(f"{layer.name} features without an area")
            continue
        if reading.class_.endswith(".other"):
            notes.add(f"{layer.name} value {reading.attrs['value']!r} has no class")
        yield Observation(
            obs_id=obs_id,
            role=layer.role,
            source=layer.name,
            source_version=snapshot,
            retrieved=answered[:10] if answered else None,
            observed_from=reading.period.start,
            observed_to=reading.period.end,
            observed_basis=reading.period.basis,
            class_=reading.class_,
            attrs=reading.attrs,
            tags=dict(feature["properties"]),
            nodes=(),
            geometry=geometry,
            owner_tile=owner_of(geometry).ea_name,
        )


def _area(geometry: BaseGeometry) -> BaseGeometry | None:
    """The polygons of a geometry, made valid. Some sources have rings that cross themselves."""
    found = polygons(geometry if geometry.is_valid else shapely.make_valid(geometry))
    if not found:
        return None
    return found[0] if len(found) == 1 else shapely.MultiPolygon(found)
