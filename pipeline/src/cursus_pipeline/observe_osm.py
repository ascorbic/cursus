"""Observe OpenStreetMap: from its elements to rows for each of the roles that they play.

The task for a tile writes two tables: what the tile owns, and everything that touches it or the
margin around it. A snapshot is made of an extract, which has been cut into a file for each
tile with its margin, or else of Overpass responses. Those have only what touches the tile itself,
so the task reads the responses of the neighbours too.
"""

import math
import re
from collections.abc import Collection, Iterator, Mapping, Sequence
from itertools import pairwise
from typing import Any

import shapely
from shapely.geometry.base import BaseGeometry

from cursus_pipeline import (
    geofabrik,
    osgb,
    power,
    tables,
    thing_families,
    thing_registry,
    things_paths,
    uses,
)
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.fetching import read_json
from cursus_pipeline.osgb import to_national_grid
from cursus_pipeline.osm_elements import elements_key, read_elements
from cursus_pipeline.overpass import KEYS, QUERY_VERSION
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tables import Attributes, Node, Notes, Observation, owner_of, touches
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import TILE_SIZE, Tile

LAYER = "osm"

ROAD_CLASSES = {
    **dict.fromkeys(("motorway", "trunk", "primary", "secondary"), "way.road.major"),
    **dict.fromkeys(("tertiary", "unclassified", "residential", "road"), "way.road.minor"),
    **dict.fromkeys(("service", "living_street", "pedestrian"), "way.road.service"),
    "track": "way.track",
    "byway": "way.track",
    **dict.fromkeys(("path", "footway", "bridleway", "cycleway", "steps"), "way.path"),
}
BARRIERS = {
    "hedge": "barrier.hedge",
    "fence": "barrier.fence",
    "wall": "barrier.wall",
    # Openings, which are mapped as nodes, or as a line from post to post.
    **dict.fromkeys(
        (
            "gate",
            "lift_gate",
            "swing_gate",
            "sliding_gate",
            "kissing_gate",
            "stile",
            "cattle_grid",
            "entrance",
            "hampshire_gate",
            "wicket_gate",
            "squeeze",
        ),
        "barrier.gate",
    ),
}
# What the source's words for fences say of how they are made.
FENCE_FORMS = {
    **dict.fromkeys(("wire", "barbed_wire", "electric"), "wire"),
    **dict.fromkeys(("chain_link", "chain", "metal_mesh", "wire_mesh"), "mesh"),
    **dict.fromkeys(("split_rail", "post_and_rail", "pole", "rail"), "rails"),
    **dict.fromkeys(("bars", "metal_bars", "railing", "metal"), "bars"),
    **dict.fromkeys(("wood", "slatted", "panel", "slatted_screen", "corrugated_metal"), "boards"),
}
# And its words for what walls are made of, other than those that are the same here.
WALL_MATERIALS = {"dry_stone": "stone", "flint_wall": "flint", "sandstone": "stone"}
BARROWS = frozenset({"tumulus", "barrow", "round_barrow", "long_barrow"})
# Its words for what stands tall and thin, by key.
STRUCTURES = {
    ("highway", "street_lamp"): "structure.pole",
    ("man_made", "antenna"): "structure.mast",
    ("man_made", "chimney"): "structure.tower",
    ("man_made", "communications_tower"): "structure.tower",
    ("man_made", "flagpole"): "structure.pole",
    ("man_made", "mast"): "structure.mast",
    ("man_made", "tower"): "structure.tower",
    ("man_made", "utility_pole"): "structure.pole",
    ("man_made", "water_tower"): "structure.tower",
    ("power", "catenary_mast"): "structure.mast",
    ("power", "pole"): "structure.pole",
    ("power", "portal"): "structure.pylon",
    ("power", "tower"): "structure.pylon",
}
# Single things, which say nothing about the land around them.
NOT_LAND = frozenset({"wood", "water", "stone", "tree", "tree_row", "cliff", "peak", "spring"})
# Of places, those that are land of a kind of their own.
GROUNDS = frozenset({"parking", "grave_yard"})


def source_key(snapshot: str, tile: Tile) -> str:
    """Where a tile's response from Overpass is."""
    return f"source/osm/overpass/{QUERY_VERSION}/{snapshot}/{tile.os_name}.json"


def table_key(layer: str, snapshot: str, tile: Tile, table: str) -> str:
    """Where a layer's `observations` or `touches` are."""
    return f"work/observe/{layer}/snapshot={snapshot}/tile={tile.ea_name}/{table}.parquet"


def mirrored(store: LayeredStore, snapshot: str, tiles: Collection[Tile]) -> list[Tile]:
    """The tiles, of some, that a snapshot has."""
    if geofabrik.is_extract(snapshot):
        return geofabrik.covered(snapshot, store, tiles)
    return [tile for tile in tiles if store.exists(source_key(snapshot, tile))]


def absence(store: LayeredStore, snapshot: str, tile: Tile) -> str:
    """Why a snapshot does not have a tile."""
    keys = [source_key(snapshot, tile)]
    if geofabrik.is_extract(snapshot):
        keys = [geofabrik.source_key(snapshot), geofabrik.boundary_key(snapshot)]
    for key in keys:
        if not store.exists(key):
            return f"there is no {key}"
    return f"the extract of {geofabrik.REGION} does not cover all of {tile.os_name}"


def observe_task(snapshot: str, tile: Tile, available: Collection[Tile]) -> Task:
    """The task for a tile, given every tile that the snapshot has."""
    if extract := geofabrik.is_extract(snapshot):
        inputs = {"elements": elements_key(snapshot, tile)}
    else:
        inputs = {
            each.ea_name.lower(): source_key(snapshot, each)
            for each in sorted(available)
            if max(abs(each.easting - tile.easting), abs(each.northing - tile.northing))
            <= TILE_SIZE
        }
    owned, touching = (
        table_key(LAYER, snapshot, tile, table) for table in ("observations", "touches")
    )

    def run(context: TaskContext) -> dict[str, Json]:
        notes = Notes()
        # Responses for neighbours may be from different moments of the day, so the same element
        # can be there twice. The latest version of it counts.
        elements: dict[str, dict[str, Any]] = {}
        for each in inputs:
            path = context.input(each)
            for element in read_elements(path) if extract else read_json(path)["elements"]:
                name = f"{element['type']}/{element['id']}"
                if name not in elements or element["version"] > elements[name]["version"]:
                    elements[name] = element
        rows = [
            row for row in observations(elements, snapshot, notes) if touches(row.geometry, tile)
        ]
        mine = [row for row in rows if row.owner_tile == tile.ea_name]
        tables.write(context.output(owned), Observation, mine)
        tables.write(context.output(touching), Observation, rows)
        elsewhere: dict[str, list[Json]] = {}
        for row in rows:
            if row.owner_tile != tile.ea_name:
                elsewhere.setdefault(row.owner_tile, []).append(row.obs_id)
        return {
            "observations": len(mine),
            "touches": len(rows),
            "elsewhere": {name: sorted(set(map(str, ids))) for name, ids in elsewhere.items()},
            "notes": dict(notes.counts),
        }

    return Task(
        name="observe-osm",
        version="7",
        scope={"tile": tile.ea_name, "snapshot": snapshot},
        inputs=inputs,
        outputs=[owned, touching],
        run=run,
        modules=[
            tables,
            osgb,
            tile_grid,
            uses,
            thing_families,
            thing_registry,
            *thing_registry.MODULES,
            power,
        ],
    )


def observations(
    elements: Mapping[str, dict[str, Any]], snapshot: str, notes: Notes
) -> Iterator[Observation]:
    """A row for each role of each element, but none for what is only proposed."""
    kept = {name: each for name, each in elements.items() if not is_proposed(each["tags"])}
    notes.add("proposed", len(elements) - len(kept))
    places = _convert(kept)
    for name, element in kept.items():
        tags = element["tags"]
        geometry = _geometry(element, places)
        found = []
        for role, class_ in roles(tags):
            if class_ == "barrier.gate" and _is_twice(element, kept):
                notes.add("gates that are drawn as a line and a point, of which the point counts")
                continue
            if (shape := _shape_for(role, class_, geometry)) is None:
                notes.add(f"{class_} without a usable shape")
                continue
            found.append((role, class_, shape))
        for role, class_, shape in found:
            attrs = attributes(role, tags)
            if class_ == "barrier.gate":
                attrs |= drawn_across(geometry)
            elif role == "way":
                attrs |= painted_at(element, kept)
            nodes = (
                tuple(
                    Node(f"osm:node/{node}", *places[_place(point)])
                    for node, point in zip(element["nodes"], element["geometry"], strict=True)
                )
                if role in ("way", "line")
                else ()
            )
            yield Observation(
                obs_id=f"osm:{name}",
                role=role,
                source=LAYER,
                source_version=snapshot,
                # An extract has a date of its own, which is as good.
                retrieved=snapshot.removeprefix(geofabrik.PREFIX),
                # An edit's time says when the map changed, not when anyone saw the place.
                observed_from=None,
                observed_to=None,
                observed_basis="unknown",
                class_=class_,
                attrs=attrs,
                tags=tags,
                nodes=nodes,
                geometry=shape,
                owner_tile=owner_of(shape).ea_name,
            )


def is_proposed(tags: Mapping[str, str]) -> bool:
    return tags.get("proposed") == "yes" or any(tags.get(key) == "proposed" for key in KEYS)


def roles(tags: Mapping[str, str]) -> Iterator[tuple[str, str]]:
    """The roles that an element's tags give it, each with its class."""
    if (road := ROAD_CLASSES.get(tags.get("highway", ""))) and tags.get("area") != "yes":
        yield "way", road
    if tags.get("building", "no") != "no":
        yield "building", "building"
    if (barrier := BARRIERS.get(tags.get("barrier", ""))) and tags.get("area") != "yes":
        yield "barrier", barrier
    natural, historic = tags.get("natural"), tags.get("historic", "no")
    if natural == "wood" or tags.get("landuse") == "forest":
        yield "wood", "wood"
    if natural == "stone" or historic == "stone":
        yield "site", "site.stone"
    elif historic != "no":
        barrow = BARROWS & {tags.get("archaeological_site"), tags.get("site_type")}
        yield "site", "site.barrow" if barrow else "site.monument"
    if natural == "water" or tags.get("waterway") == "riverbank":
        yield "water", "water.area"
    elif "waterway" in tags:
        yield "water", "water.line"
    if _land(tags):
        yield "landuse", "landuse"
    # Not a building itself, whose own tags say it.
    if tags.get("building", "no") == "no" and uses.place_use(tags):
        yield "place", "place"
    if structure := _structure(tags):
        yield "structure", STRUCTURES[structure]
    if thing := thing_registry.thing_of(tags):
        yield "thing", f"thing.{thing[0]}"
    if power.line_of(tags):
        yield "line", "line.power"


def _land(tags: Mapping[str, str]) -> str | None:
    """What kind of land an element says that it is, such as `landuse=meadow`."""
    for key in ("landuse", "natural", "leisure", "military"):
        value = tags.get(key)
        if value and value != "forest" and not (key == "natural" and value in NOT_LAND):
            return f"{key}={value}"
    if (amenity := tags.get("amenity")) in GROUNDS:
        return f"amenity={amenity}"
    return None


def _structure(tags: Mapping[str, str]) -> tuple[str, str] | None:
    """What an element says that it is, if that is tall and thin."""
    return next((each for each in tags.items() if each in STRUCTURES), None)


def _building(tags: Mapping[str, str]) -> str:
    """What kind of building an element says that it is, such as `building=house`.

    A tank or a church that is drawn as no more than a building is better known by what it is.
    """
    if tags["building"] == "yes":
        if "man_made" in tags:
            return f"man_made={tags['man_made']}"
        if tags.get("amenity") == "place_of_worship":
            return "amenity=place_of_worship"
    return f"building={tags['building']}"


# OpenStreetMap's words for what a building is made of, as those of `tables.FABRIC`. Others
# have none there.
BUILDING_WALLS = {
    "brick": "brick",
    "bricks": "brick",
    "cob": "render",
    "flint": "banded",
    "metal": "metal",
    "metal_plates": "metal",
    "plaster": "render",
    "render": "render",
    "rendered": "render",
    "steel": "metal",
    "stucco": "render",
    **dict.fromkeys(("stone", "limestone", "sandstone"), "stone"),
    "timber": "weatherboard",
    "weatherboard": "weatherboard",
    "wood": "weatherboard",
}
ROOF_MATERIALS = {
    "asphalt": "felt",
    "bitumen": "felt",
    "corrugated_iron": "metal",
    "felt": "felt",
    "metal": "metal",
    "metal_sheet": "metal",
    "roof_tiles": "tile",
    "slate": "slate",
    "tar_paper": "felt",
    "thatch": "thatch",
    "tile": "tile",
    "tiles": "tile",
    "tin": "metal",
}


def _material(tags: Mapping[str, str], key: str, known: Mapping[str, str]) -> str | None:
    """What a tag says that something is made of. The first of several is the most of it."""
    return known.get(tags.get(key, "").partition(";")[0].strip())


def attributes(role: str, tags: Mapping[str, str]) -> Attributes:
    """The attributes that matter to a role, in the same form whatever the source."""
    found: Attributes = {"name": tags.get("name"), "reference": tags.get("ref")}
    if role == "way":
        grade = re.fullmatch(r"grade([1-5])", tags.get("tracktype", ""))
        found |= {
            "surface": tags.get("surface"),
            "grade": int(grade[1]) if grade else None,
            "smoothness": tags.get("smoothness"),
            "value": f"highway={tags['highway']}",
            "access": tags.get("access"),
            "designation": tags.get("designation"),
            "one_way": {"yes": "forward", "true": "forward", "1": "forward", "-1": "backward"}.get(
                tags.get("oneway", "")
            ),
            "bridge": True if tags.get("bridge", "no") != "no" else None,
            "tunnel": True if tags.get("tunnel", "no") != "no" else None,
            "layer": _whole(tags.get("layer")),
            "lanes": _whole(tags.get("lanes")),
            "width": _number(tags.get("width")),
            # Lines that nobody may cross are why nobody may overtake.
            "centre_line": "double" if tags.get("overtaking") == "no" else None,
            # That a road has markings goes without saying.
            "lane_markings": False if tags.get("lane_markings") == "no" else None,
            "sidewalk": _sidewalk(tags),
            "speed_limit": _miles_an_hour(tags.get("maxspeed")),
            "roundabout": True if tags.get("junction") in ("roundabout", "circular") else None,
        }
        # Few ways go through water, and the rest are as they were before this was asked.
        if tags.get("ford", "no") != "no":
            found["ford"] = True
    elif role == "building":
        found |= {
            "levels": _number(tags.get("building:levels")),
            "height": _number(tags.get("height")),
            "value": _building(tags),
            "wall_mapped": _material(tags, "building:material", BUILDING_WALLS),
            "cover_mapped": _material(tags, "roof:material", ROOF_MATERIALS),
        }
    elif role == "barrier":
        kind = tags["barrier"]
        material = tags.get("material") or (tags.get("wall") if kind == "wall" else None)
        material = WALL_MATERIALS.get(material or "", material)
        found |= {
            "value": f"barrier={kind}",
            "height": _number(tags.get("height")),
            "width": _number(tags.get("width")),
            "form": FENCE_FORMS.get(tags.get("fence_type", "")) if kind == "fence" else None,
            "material": material if material in tables.BARRIER_MATERIALS else None,
        }
        if BARRIERS[kind] == "barrier.gate":
            found |= things_paths.gate_attributes(tags)
    elif role == "landuse":
        found["value"] = _land(tags)
    elif role == "thing" and (thing := thing_registry.thing_of(tags)):
        found |= {"height": _number(tags.get("height"))} | thing[1]
    elif role == "line":
        found |= {"voltage": tags.get("voltage"), "cables": _whole(tags.get("cables"))}
    elif role == "structure" and (structure := _structure(tags)):
        found |= {"value": "=".join(structure), "height": _number(tags.get("height"))}
    return {name: value for name, value in found.items() if value is not None}


# How far from the end of a road the line for giving way there can be, in metres along it.
GIVES_WAY = 30.0


def giving_way(way: Mapping[str, Any], elements: Mapping[str, dict[str, Any]]) -> Attributes:
    """Which ends of a road have a line for giving way, by nodes along it that say so.

    One without a direction is for the nearer end. What is between two roads that cross, or too far
    from an end, says nothing of either.
    """
    found: Attributes = {}
    points = way["geometry"]
    for index, node in enumerate(way["nodes"]):
        tags = elements.get(f"node/{node}", {"tags": {}})["tags"]
        if tags.get("highway") != "give_way":
            continue
        before, after = _length(points[: index + 1]), _length(points[index:])
        known = {"forward": "mark_end", "backward": "mark_start"}
        nearer = "mark_start" if before < after else "mark_end"
        end = known.get(tags.get("direction", ""), nearer)
        if (before if end == "mark_start" else after) <= GIVES_WAY:
            found[end] = "double"
    return found


def painted_at(way: Mapping[str, Any], elements: Mapping[str, dict[str, Any]]) -> Attributes:
    """What nodes along a road say is painted there: lines for giving way, and mini-roundabouts."""
    found = giving_way(way, elements)
    minis = [
        f"osm:node/{node}"
        for node in dict.fromkeys(way["nodes"])
        if elements.get(f"node/{node}", {"tags": {}})["tags"].get("highway") == "mini_roundabout"
    ]
    return found | ({"mini_roundabouts": " ".join(minis)} if minis else {})


def _length(points: Sequence[Mapping[str, float]]) -> float:
    """Near enough, in metres."""
    return sum(
        math.hypot((b["lat"] - a["lat"]) * 111_200,
                   (b["lon"] - a["lon"]) * 111_320 * math.cos(math.radians(a["lat"])))
        for a, b in pairwise(points)
    )  # fmt: skip


def _sidewalk(tags: Mapping[str, str]) -> str | None:
    """Which sides of a road have a pavement that is part of it, along the way as it is drawn.

    One that is mapped as a way of its own is not a part of this one.
    """
    whole = tags.get("sidewalk")
    both = tags.get("sidewalk:both")
    left, right = (
        tags.get(f"sidewalk:{side}", both or ("yes" if whole in (side, "both", "yes") else whole))
        for side in ("left", "right")
    )
    if left is None and right is None:
        return None
    sides = [name for name, side in (("left", left), ("right", right)) if side == "yes"]
    return "both" if len(sides) == 2 else sides[0] if sides else "no"


def _miles_an_hour(text: str | None) -> int | None:
    """A speed limit, if it is in miles an hour as it should be here."""
    match = re.fullmatch(r"(\d{1,2}) ?mph", text or "")
    return int(match[1]) if match else None


def _number(text: str | None) -> float | None:
    """A number, in metres if it has a unit. Anything less plain is left out."""
    match = re.fullmatch(r"(\d+(?:\.\d+)?)(?: ?m)?", text or "")
    return float(match[1]) if match else None


def _whole(text: str | None) -> int | None:
    return int(text) if re.fullmatch(r"-?\d{1,2}", text or "") and text else None


type Place = tuple[float, float]


def _place(point: Mapping[str, float]) -> Place:
    return point["lon"], point["lat"]


def _convert(elements: Mapping[str, dict[str, Any]]) -> dict[Place, Place]:
    """Every position in some elements, in British National Grid."""
    places = sorted({_place(point) for each in elements.values() for point in _points(each)})
    eastings, northings = to_national_grid(
        longitudes=[place[0] for place in places], latitudes=[place[1] for place in places]
    )
    return dict(zip(places, zip(eastings, northings, strict=True), strict=True))


def _points(element: Mapping[str, Any]) -> Iterator[Mapping[str, float]]:
    match element["type"]:
        case "node":
            yield element
        case "way":
            yield from element["geometry"]
        case "relation":
            for member in element["members"]:
                if member["type"] == "way":
                    yield from member["geometry"]


def _geometry(element: Mapping[str, Any], places: Mapping[Place, Place]) -> BaseGeometry:
    """A point, a line, or whatever polygons a relation's members make."""

    def line(points: Any) -> list[Place]:  # noqa: ANN401 (unchecked JSON)
        return [places[_place(point)] for point in points]

    if element["type"] == "node":
        return shapely.Point(places[_place(element)])
    if element["type"] == "way":
        return shapely.LineString(line(element["geometry"]))
    rings: dict[bool, list[BaseGeometry]] = {True: [], False: []}
    for member in element["members"]:
        if member["type"] == "way" and member["role"] in ("outer", "inner", ""):
            path = line(member["geometry"])
            if len(path) > 1:
                rings[member["role"] != "inner"].append(shapely.LineString(path))
    outer, inner = (
        shapely.union_all(shapely.get_parts(shapely.polygonize(rings[side])))
        for side in (True, False)
    )
    return outer.difference(inner)


def _is_twice(element: Mapping[str, Any], elements: Mapping[str, dict[str, Any]]) -> bool:
    """Whether a gate that is drawn as a line has a point on it that is a gate too."""
    return element["type"] == "way" and any(
        BARRIERS.get(elements.get(f"node/{node}", {"tags": {}})["tags"].get("barrier", ""))
        == "barrier.gate"
        for node in element["nodes"]
    )


def drawn_across(geometry: BaseGeometry) -> Attributes:
    """How wide a gate is, and which way it goes, if it is drawn as a line."""
    if geometry.geom_type != "LineString":
        return {}
    (start, *_, end) = geometry.coords
    return {
        "width": round(geometry.length, 2),
        "facing": round(thing_families.towards(start, end) % 180, 1),
    }


def _shape_for(role: str, class_: str, geometry: BaseGeometry) -> BaseGeometry | None:
    """An element's geometry in the form that a role needs, or None if it has no such form."""
    kind = geometry.geom_type
    if class_ == "barrier.gate":
        if kind == "LineString" and 0 < geometry.length <= things_paths.GATEWAYS.widest:
            return geometry.interpolate(0.5, normalized=True)
        return geometry if kind == "Point" else None
    if role == "thing":
        # A bunker that is drawn around is a building, and is there as one.
        if class_ == "thing.bunker" and kind != "Point":
            return None
        # Wherever it is drawn around, it is at one place.
        return geometry if kind == "Point" else shapely.Point(tables.middle(geometry))
    if role in ("way", "barrier", "line") or class_ == "water.line":
        return geometry if kind == "LineString" and geometry.length > 0 else None
    if kind == "Point":
        return geometry if role in ("site", "place", "structure") else None
    if kind == "LineString":
        if not geometry.is_closed or len(geometry.coords) < 4:
            return None
        geometry = shapely.Polygon(geometry.coords)
    found = tables.polygons(geometry if geometry.is_valid else shapely.make_valid(geometry))
    if not found:
        return None
    return found[0] if len(found) == 1 else shapely.MultiPolygon(found)
