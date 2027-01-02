"""The synthetic world: an invented place, 400 m by 240 m, that straddles two source tiles.

Nothing here is real. The layout is in metres from the corner (414800, 142050), so that it can be
read: the tile edge is at x = 200, and a chunk edge at y = 118.5. `responses` turns it into what the
Overpass API would send, which is committed under `fixtures/world/source`; run this file to write
that again. The rasters are made from it when the tests run, because they are 5 km across however
little is in them.
"""

import io
import json
import shutil
import zipfile
from collections.abc import Callable
from functools import cache
from itertools import pairwise
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import numpy as np
from fake_sources import terrain50_tile, terrain50_zip
from mosaics import mosaic
from numpy.typing import NDArray
from rasterio.io import MemoryFile
from rasterio.transform import from_origin
from rasterio.windows import Window
from species_file import species_file, wood

from cursus_pipeline import backdrop, bareness, os_terrain50, sentinel2, species_map
from cursus_pipeline.authored import Authored
from cursus_pipeline.osgb import to_degrees, to_utm30
from cursus_pipeline.sentinel2 import NORTH, PIXEL, SQUARE, Part
from cursus_pipeline.store import LocalStore
from cursus_pipeline.tiles import TILE_SIZE, Tile, parse_tile

FIXTURE = Path(__file__).parent / "fixtures" / "world"
WEST, EAST = parse_tile("SU14SW"), parse_tile("SU14SE")
SNAPSHOT = "2026-12-01"
SECOND = "2026-12-20"

CORNER = (414_800, 142_050)
SIZE = (400, 240)

type Point = tuple[float, float]
type Metres = NDArray[np.float64]

# Nodes that ways use, by the last digits of their identifiers.
NODES: dict[int, Point] = {
    1: (30, 50),
    2: (100, 70),
    3: (190, 100),
    4: (260, 130),
    5: (370, 150),
    # A footpath, which crosses the track at (140, 83.3) without a node there.
    11: (140, 20),
    12: (140, 210),
    # A road, which ends on the track.
    21: (260, 220),
    # A road over a lane, across the edge of the tiles.
    41: (150, 54),
    42: (255, 57),
    51: (195, 40),
    52: (203, 76),
    # A fence, which the track goes through and a chunk edge cuts, and a wall.
    61: (298, 95),
    62: (298, 165),
    71: (64, 146),
    72: (90, 146),
    # A stream, along the south of both tiles.
    81: (390, 8),
    82: (230, 11),
    83: (12, 7),
    31: (20, 20),
    32: (380, 30),
    # An overhead line, over the edge of the tiles and that of a chunk. Its last node is no pole.
    91: (30, 112),
    92: (115, 125),
    93: (210, 138),
    94: (290, 149),
}
WAYS: dict[int, tuple[list[int], dict[str, str]]] = {
    9001: ([1, 2, 3, 4, 5], {"highway": "track", "name": "Invented Track", "tracktype": "grade3"}),
    9002: ([11, 12], {"highway": "footway"}),
    9003: (
        [4, 21],
        {
            "highway": "unclassified",
            "name": "Imaginary Road",
            "ref": "X1",
            "sidewalk": "left",
            "lane_markings": "no",
            "maxspeed": "30 mph",
        },
    ),
    9004: (
        [41, 42],
        {
            "highway": "secondary",
            "name": "Pretend Bypass",
            "ref": "X2",
            "lanes": "2",
            "maxspeed": "60 mph",
        },
    ),
    # As the real one is mapped: the road has no tag, and the lane is a tunnel.
    9005: ([51, 52], {"highway": "track", "tunnel": "yes", "layer": "-1"}),
    9061: ([61, 62], {"barrier": "fence", "fence_type": "split_rail"}),
    9071: ([71, 72], {"barrier": "wall", "wall": "brick", "height": "1.4"}),
    9080: ([81, 82, 83], {"waterway": "stream", "name": "Pretend Brook"}),
    9090: ([31, 32], {"highway": "proposed", "proposed": "trunk"}),
    9095: ([91, 92, 93, 94], {"power": "minor_line", "voltage": "11000", "cables": "3"}),
}

# Single nodes: a gate in the fence, which is not one of its vertices, and poles, which are of their
# line.
POINTS: dict[int, tuple[Point, dict[str, str]]] = {
    9065: ((298, 110), {"barrier": "gate"}),
    # Beside where the footpath crosses the track, and beside the cottage.
    9066: ((143, 86), {"tourism": "information", "information": "guidepost"}),
    9067: ((76, 147.5), {"amenity": "bench", "material": "wood"}),
    9068: ((345, 100), {"man_made": "mast", "tower:type": "communication"}),
    800_091: (NODES[91], {"power": "pole", "transformer": "distribution"}),
    800_092: (NODES[92], {"power": "pole"}),
    800_093: (NODES[93], {"power": "pole"}),
}


def _rectangle(west: float, south: float, east: float, north: float) -> list[Point]:
    return [(west, south), (east, south), (east, north), (west, north)]


COTTAGE = _rectangle(70, 150, 82, 158)
STONE = _rectangle(320, 180, 323, 182)
# Two uprights and a lintel, which the map has as one stone and an authored file as three.
TRILITHON = _rectangle(350, 160, 356, 161.5)
BARROW: list[Point] = [
    (332, 60),
    (328, 68),
    (320, 72),
    (312, 68),
    (308, 60),
    (312, 52),
    (320, 48),
    (328, 52),
]
AREAS: dict[int, tuple[list[Point], dict[str, str]]] = {
    # The misspelling is put right by an override.
    9010: (COTTAGE, {"building": "house", "name": "Made-up Cotage", "building:levels": "2"}),
    # One element with two roles: a site, and grassland.
    9020: (
        BARROW,
        {
            "historic": "archaeological_site",
            "archaeological_site": "tumulus",
            "natural": "grassland",
            "name": "Fictional Barrow",
        },
    ),
    9021: (STONE, {"natural": "stone", "historic": "stone"}),
    9022: (TRILITHON, {"natural": "stone", "historic": "stone"}),
    9030: (_rectangle(30, 180, 60, 220), {"natural": "wood"}),
}

# The second snapshot: what it has in place of the first, where None is an element deleted. Its new
# elements have numbers from 9100.
SECOND_NODES: dict[int, Point] = {
    13: (141, 20),
    14: (139, 210),
    22: (260, 175),
    # Well to the north, in a source tile that is not mirrored.
    33: (380, 210),
    34: (380, 5_000),
    35: (380, 10_000),
}
SECOND_WAYS: dict[int, tuple[list[int], dict[str, str]] | None] = {
    # Renumbered: deleted, and drawn again almost where it was.
    9002: None,
    9102: ([13, 14], {"highway": "footway"}),
    # Split: the identifier stays with the southern half.
    9003: ([4, 22], WAYS[9003][1]),
    9103: ([22, 21], WAYS[9003][1]),
    # Its owner is outside the patch.
    9105: ([33, 34, 35], {"highway": "bridleway"}),
}
SECOND_AREAS: dict[int, tuple[list[Point], dict[str, str]] | None] = {
    # Replaced: another building has the identifier of the cottage.
    9010: (_rectangle(74, 154, 98, 172), {"building": "hall", "name": "Pretend Hall"}),
    # Merged: the barrow is now drawn with the stone in it.
    9020: (_rectangle(306, 46, 334, 186), AREAS[9020][1]),
    9021: None,
    # Deleted.
    9030: None,
    # The barn of the invented past, which only an authored file had until now.
    9140: (_rectangle(286, 195, 298, 206), {"building": "barn", "name": "Pretend Barn"}),
}

# Where the surface model has a tree, and how high. In the present, one is where the barn of the
# invented past was, one is over the track and one is over the cottage, where none may be found.
TREES: dict[Point, float] = {
    (40.5, 190.5): 14,
    (50.5, 205.5): 11,
    (198.5, 200.5): 9,
    (201.5, 30.5): 8,
    (290.5, 200.5): 12,
    (100.5, 70.5): 7,
    (76.5, 154.5): 7,
}

# A hedge that only the surface model shows, over the edge of the tiles: from west to east, with a
# gateway, and how high it is. It is 2 m wide.
HEDGE, HEDGE_HEIGHT = ((150, 228), (272, 228)), 1.9
GATEWAY = (215, 221)

# A modern ditch over the edge of the tiles, which a terrain edit fills in.
DITCH = (185, 170, 215, 195)

# The cutting of the lane, from south to north, and how deep it is and how far it reaches to each
# side. A deck covers the middle of it, which only the first returns show.
CUTTING, DEPTH, REACH = (42, 74), 5, 5
DECK = (48, 63)


# What covers the ground, by the layer that says so. Each feature has its outline and properties.

HABITATS: list[tuple[list[Point], dict[str, Any]]] = [
    (
        _rectangle(150, 190, 300, 240),
        {
            "uid": "INVENTED_1",
            "mainhabs": "Lowland calcareous grassland",
            "primsource": "An Invented Survey 1996-97 (LCGRA)",
        },
    ),
]
LAND_COVER: list[tuple[list[Point], dict[str, Any]]] = [
    (outline, {"segid": f"INVENTED_{number}", "prmry_h": kind, "relblty": reliability})
    for number, (outline, kind, reliability) in enumerate(
        [
            (_rectangle(0, 120, 340, 240), "Unimproved Grassland", "Very High"),
            (_rectangle(50, 130, 110, 180), "Built-up Areas and Gardens", "High"),
            # The verge of a road, which is not built up.
            (_rectangle(110, 150, 250, 160), "Built-up Areas and Gardens", "High"),
            (_rectangle(340, 120, 400, 180), "Bare Ground", "Very Low"),
        ]
    )
]
WOODS: list[tuple[list[Point], dict[str, Any]]] = [
    (_rectangle(28, 178, 62, 222), {"CATEGORY": "Woodland", "IFT_IOA": "Broadleaved"}),
    (_rectangle(340, 190, 390, 230), {"CATEGORY": "Woodland", "IFT_IOA": "Felled"}),
    (_rectangle(40, 195, 50, 200), {"CATEGORY": "Non woodland", "IFT_IOA": "Grassland"}),
]


def _crops() -> list[tuple[list[Point], dict[str, Any]]]:
    """Hexagons over the south of the place: wheat in the west, then sown grass."""
    found: list[tuple[list[Point], dict[str, Any]]] = []
    for column in range(-1, 8):
        for row in range(-2, 2):
            x, y = column * 60.0, row * 69.28 + (34.64 if column % 2 else 0)
            code = "AC66" if x < 210 else "TG01"
            # One of the mistakes that the crop map has along the edges of fields.
            if (column, row) == (2, 0):
                code = "CA02"
            corners = [(40.0, 0.0), (20.0, 34.64), (-20.0, 34.64),
                       (-40.0, 0.0), (-20.0, -34.64), (20.0, -34.64)]  # fmt: skip
            outline = [(x + dx, y + dy) for dx, dy in corners]
            properties = {"cromeid": f"INVENTED_{column}_{row}", "lucode": code, "prob": 0.5}
            found.append((outline, properties))
    return found


def cover_pages(tile: Tile) -> dict[str, dict[str, Any]]:
    """What the services would send for a tile, by key. Every other layer that is asked is empty."""
    wanted = {
        "source/ne/priority_habitats_inventory/2026-09/Priority_Habitat_Inventory_England": (
            HABITATS
        ),
        "source/rpa/crop_map_of_england/2025/Prediction": _crops(),
        "source/fc/national_forest_inventory_england/2025-20260909": [
            (outline, {**properties, "FID": number})
            for number, (outline, properties) in enumerate(WOODS, 1)
        ],
        **{
            f"source/ne/living_england/2022-23/Living_England_2022_2023_Zone_{zone}": (
                LAND_COVER if zone == 12 else []
            )
            for zone in range(1, 14)
        },
    }
    edge = WEST.bounds[2] - CORNER[0]
    pages = {}
    for place, rows in wanted.items():
        features = [
            {
                "type": "Feature",
                "id": f"invented.{number}",
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [
                        [[CORNER[0] + x, CORNER[1] + y] for x, y in (*outline, outline[0])]
                    ],
                },
                "properties": properties,
            }
            for number, (outline, properties) in enumerate(rows)
            if (
                min(x for x, _ in outline) <= edge
                if tile == WEST
                else max(x for x, _ in outline) >= edge
            )
        ]
        body: dict[str, Any] = {"type": "FeatureCollection", "features": features}
        if "/fc/" not in place:
            body |= {
                "numberMatched": len(features),
                "numberReturned": len(features),
                "timeStamp": f"{SNAPSHOT}T12:00:00Z",
            }
        pages[f"{place}/{tile.os_name}/000000.json"] = body
    return pages


# What Historic England's service would send: entries on its list, and a ditch drawn from the air.
ENCLOSURE = _rectangle(48, 46, 76, 74)
HERITAGE: dict[str, tuple[list[Point], dict[str, Any]]] = {
    "scheduled_monuments/1": (
        # The barrow on the map, with a margin around it.
        _rectangle(304, 44, 336, 76),
        {"ListEntry": 9000001, "Name": "Bowl barrow known as the Fictional Barrow"},
    ),
    # Nothing on the map. The track runs through it.
    "scheduled_monuments/2": (
        ENCLOSURE,
        {"ListEntry": 9000002, "Name": "Enclosure 100m south of the Made-up Cottage"},
    ),
    "aerial_mapping/1": (
        BARROW,
        {
            "OBJECTID": 1,
            "LAYER": "DITCH",
            "PERIOD": "BRONZE AGE\\20TH CENTURY",
            "MONUMENT_TYPE": "BOWL BARROW\\GUNPOST",
            "EVIDENCE_1": "CROPMARK",
            "HE_UID": "9000003",
        },
    ),
    "listed_buildings/1": (
        [(76, 154)],
        {"ListEntry": 9000004, "Name": "COTTAGE OF THE IMAGINATION", "Grade": "II*"},
    ),
}


def heritage_pages() -> dict[str, dict[str, Any]]:
    """What the service would send for the whole area, by key."""
    pages: dict[str, dict[str, Any]] = {}
    for number, (name, (outline, properties)) in enumerate(HERITAGE.items()):
        product = name.partition("/")[0]
        ring = [[CORNER[0] + x, CORNER[1] + y] for x, y in (*outline, outline[0])]
        key = f"source/he/{product}/{SNAPSHOT}/000000.json"
        body = pages.setdefault(key, {"type": "FeatureCollection", "features": []})
        body["features"].append(
            {
                "type": "Feature",
                "id": number,
                "geometry": {"type": "MultiPoint", "coordinates": ring[:1]}
                if len(outline) == 1
                else {"type": "Polygon", "coordinates": [ring]},
                "properties": dict(properties),
            }
        )
    return pages


def responses(snapshot: str = SNAPSHOT) -> dict[Tile, dict[str, Any]]:
    """What the Overpass API would send for each tile."""
    found: dict[Tile, list[dict[str, Any]]] = {WEST: [], EAST: []}
    for number, (points, nodes, tags) in sorted(_elements(snapshot).items()):
        longitudes, latitudes = to_degrees(
            eastings=[CORNER[0] + x for x, _ in points],
            northings=[CORNER[1] + y for _, y in points],
        )
        geometry = [
            {"lat": round(latitude, 7), "lon": round(longitude, 7)}
            for latitude, longitude in zip(latitudes, longitudes, strict=True)
        ]
        element = {
            "type": "way",
            "id": number,
            "timestamp": "2026-11-01T12:00:00Z",
            "version": 1,
            "changeset": 1,
            "user": "invented",
            "uid": 1,
            "bounds": {
                "minlat": min(each["lat"] for each in geometry),
                "minlon": min(each["lon"] for each in geometry),
                "maxlat": max(each["lat"] for each in geometry),
                "maxlon": max(each["lon"] for each in geometry),
            },
            "nodes": nodes,
            "geometry": geometry,
            "tags": tags,
        }
        edge = WEST.bounds[2] - CORNER[0]
        if min(x for x, _ in points) <= edge:
            found[WEST].append(element)
        if max(x for x, _ in points) >= edge:
            found[EAST].append(element)
    for number, ((x, y), tags) in POINTS.items():
        (longitude,), (latitude,) = to_degrees(eastings=[CORNER[0] + x], northings=[CORNER[1] + y])
        found[WEST if x <= WEST.bounds[2] - CORNER[0] else EAST].append(
            {
                "type": "node",
                "id": number,
                "lat": round(latitude, 7),
                "lon": round(longitude, 7),
                "timestamp": "2026-11-01T12:00:00Z",
                "version": 1,
                "changeset": 1,
                "user": "invented",
                "uid": 1,
                "tags": tags,
            }
        )
    return {
        tile: {
            "version": 0.6,
            "generator": "pipeline/tests/synthetic.py: invented data, not OpenStreetMap",
            "osm3s": {"timestamp_osm_base": f"{snapshot}T12:00:00Z", "copyright": "Invented data"},
            "elements": elements,
        }
        for tile, elements in found.items()
    }


def _elements(snapshot: str) -> dict[int, tuple[list[Point], list[int], dict[str, str]]]:
    second = snapshot == SECOND
    places = NODES | (SECOND_NODES if second else {})
    ways = WAYS | (SECOND_WAYS if second else {})
    areas = AREAS | (SECOND_AREAS if second else {})
    lines = {
        number: ([places[node] for node in way[0]], [800_000 + node for node in way[0]], way[1])
        for number, way in ways.items()
        if way
    }
    rings = {
        number: (
            [*area[0], area[0][0]],
            [number * 100 + index for index in (*range(len(area[0])), 0)],
            area[1],
        )
        for number, area in areas.items()
        if area
    }
    return {**lines, **rings}


# Rasters. Only plain arithmetic, so that they are the same on any machine.


def ground(x: Metres, y: Metres) -> Metres:
    """A slope with bumps along it, and the ditch. Positions are metres from the corner."""
    bumps = np.abs(np.mod(x, 24) - 12) / 24 + np.abs(np.mod(y, 34) - 17) / 50
    rough = np.mod(np.floor(x) * 7 + np.floor(y) * 3, 11) * 0.01
    metres = 100 + 0.02 * x + 0.03 * y + bumps + rough
    west, south, east, north = DITCH
    inside = (x > west) & (x < east) & (y > south) & (y < north)
    return np.where(inside, metres - 1.5, metres) - cutting(x, y)


def cutting(x: Metres, y: Metres) -> Metres:
    """How far the ground falls away to the lane, with sides like those of a V."""
    (west, south), (east, north) = NODES[51], NODES[52]
    away = np.abs(x - west - (y - south) * (east - west) / (north - south))
    deep = np.maximum(DEPTH * (1 - away / REACH), 0)
    return np.where((y > CUTTING[0]) & (y < CUTTING[1]), deep, 0)


def surface(x: Metres, y: Metres) -> Metres:
    """The ground with everything that stands on it."""
    above = np.zeros_like(x)
    for (at_x, at_y), height in TREES.items():
        away = np.maximum(np.abs(x - at_x), np.abs(y - at_y))
        above = np.maximum(above, height - 2 * away)
    for corners, height in ((COTTAGE, 6.5), (STONE, 3.2), (TRILITHON, 5.5)):
        (west, south), (east, north) = corners[0], corners[2]
        inside = (x > west) & (x < east) & (y > south) & (y < north)
        above = np.where(inside, np.maximum(above, height), above)
    (start, middle), (end, _) = HEDGE
    along = (x > start) & (x < end) & ~((x > GATEWAY[0]) & (x < GATEWAY[1]))
    hedge = along & (np.abs(y - middle) < 1)
    above = np.where(hedge, np.maximum(above, HEDGE_HEIGHT + np.mod(np.floor(x), 3) * 0.1), above)
    under_deck = (y > DECK[0]) & (y < DECK[1])
    return ground(x, y) + np.where(under_deck, cutting(x, y), 0) + above


def intensity(x: Metres, y: Metres) -> Metres:
    """Bright grass, and a dark yard beside the cottage."""
    west, south = COTTAGE[0]
    yard = (x > west - 9) & (x < west - 1) & (y > south) & (y < south + 8)
    return np.where(yard, 40.0, 120.0)


@cache
def raster_zip(tile: Tile, product: str, shape: Callable[[Metres, Metres], Metres]) -> bytes:
    """A ZIP as the Environment Agency makes them. Nothing outside the place has data."""
    x = tile.easting + 0.5 + np.arange(TILE_SIZE) - CORNER[0]
    y = tile.northing + 0.5 + np.arange(TILE_SIZE) - CORNER[1]
    columns, rows = (
        np.flatnonzero((each >= 0) & (each < size)) for each, size in ((x, SIZE[0]), (y, SIZE[1]))
    )
    samples = np.full((TILE_SIZE, TILE_SIZE), -9999, dtype=np.float32)
    samples[np.ix_(rows, columns)] = shape(*np.meshgrid(x[columns], y[rows]))
    with MemoryFile() as memory:
        with memory.open(
            driver="GTiff",
            width=TILE_SIZE,
            height=TILE_SIZE,
            count=1,
            dtype="float32",
            crs="EPSG:27700",
            transform=from_origin(tile.bounds[0], tile.bounds[3], 1, 1),
            nodata=-9999,
            compress="lzw",
            tiled=True,
        ) as raster:
            raster.write(samples[::-1], 1)
        content = memory.read()
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as opened:
        opened.writestr(f"{product}_{tile.ea_name}_P_1_20210404_20210404.tif", content)
    return archive.getvalue()


def put(store: LocalStore, key: str, content: bytes) -> None:
    """Put a file in the source layer, as an ingest would. Tests may replace what is there."""
    path = store.path(key)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


def dtm_key(tile: Tile) -> str:
    return f"source/ea/national_lidar_programme_dtm/2021/{tile.ea_name}.zip"


def dsm_key(tile: Tile) -> str:
    return f"source/ea/national_lidar_programme_first_return_dsm/2021/{tile.ea_name}.zip"


def intensity_key(tile: Tile) -> str:
    return f"source/ea/national_lidar_programme_intensity/2021/{tile.ea_name}.zip"


def osm_key(tile: Tile, snapshot: str = SNAPSHOT) -> str:
    return f"source/osm/overpass/features-v1/{snapshot}/{tile.os_name}.json"


def far_land(easting: Metres, northing: Metres) -> Metres:
    """Heights that OS Terrain 50 has: they fall to the north-east, with ridges from north to south.
    The client's tests have the same sum."""
    found: Metres = 300 - easting / 2000 - northing / 4000 + ((easting % 9000) - 4500) ** 2 / 1e6
    return found


@cache
def terrain50() -> bytes:
    tiles = {}
    for west in range(backdrop.LAND_WEST, backdrop.LAND_EAST, 10_000):
        for south in range(backdrop.LAND_SOUTH, backdrop.LAND_NORTH, 10_000):
            name = Tile(west, south).os_name[:4]
            tiles[name] = terrain50_tile((west, south), far_land)
    return terrain50_zip(tiles)


# What is bare in the satellite images: the track, 9 m wide from its second vertex to its fourth, a
# disc worn beside it, and a field that is green in every spring but one.
WIDE, WIDE_HALF = (NODES[2], NODES[3], NODES[4]), 4.5
YARD, YARD_RADIUS = (306, 160), 24
FIELD, FIELD_SPRING = (20, 5, 120, 45), "2024Q2"


def bare(x: Metres, y: Metres, quarter: str) -> NDArray[np.bool_]:
    """Whether the ground is bare in a spring. Positions are metres from the corner."""
    found: NDArray[np.bool_] = (x - YARD[0]) ** 2 + (y - YARD[1]) ** 2 < YARD_RADIUS**2
    for (x0, y0), (x1, y1) in pairwise(WIDE):
        dx, dy = x1 - x0, y1 - y0
        along = np.clip(((x - x0) * dx + (y - y0) * dy) / (dx * dx + dy * dy), 0, 1)
        found |= (x - x0 - along * dx) ** 2 + (y - y0 - along * dy) ** 2 < WIDE_HALF**2
    if quarter == FIELD_SPRING:
        west, south, east, north = FIELD
        found |= (x > west) & (x < east) & (y > south) & (y < north)
    return found


# The wood of the map, which is beech and has no leaves in winter.
BEECHES = (28, 178, 62, 222)


@cache
def species() -> tuple[bytes, bytes]:
    """The parts of the species map. Every pixel that the wood reaches is beech."""
    west, south, east, north = BEECHES
    x, y = to_utm30(
        eastings=[CORNER[0] + each for each in (west, west, east, east)],
        northings=[CORNER[1] + each for each in (south, north, south, north)],
    )
    left, right = (int((each(x) - species_map.WEST) // PIXEL) for each in (min, max))
    top, bottom = (int((species_map.NORTH - each(y)) // PIXEL) for each in (max, min))
    window = Window(left, top, right - left + 1, bottom - top + 1)
    return species_file(wood(window, species_map.SPECIES.index("beech"), 80))


@cache
def images() -> dict[str, bytes]:
    """The parts of the satellite mosaics, by key. Where the place is not, all is turf."""
    edge = 50
    x, y = np.meshgrid(
        *(np.arange(-edge, size + edge, dtype=np.float64) + 0.5 for size in SIZE), indexing="xy"
    )
    eastings, northings = to_utm30(
        eastings=(CORNER[0] + x).ravel().tolist(), northings=(CORNER[1] + y).ravel().tolist()
    )
    columns = ((np.array(eastings) - sentinel2.WEST) // PIXEL).astype(int)
    rows = ((NORTH - np.array(northings)) // PIXEL).astype(int)
    parts = {
        part
        for tile in (WEST, EAST)
        for part in sentinel2.parts_of(sentinel2.pixels_around(tile, bareness.MARGIN))
    }
    found = {}
    for quarter in [each for name in sentinel2.LATEST for each in sentinel2.SNAPSHOTS[name]]:
        if quarter in sentinel2.SNAPSHOTS[sentinel2.SPRINGS]:
            is_bare = bare(x, y, quarter).ravel().astype(np.float64)
        else:
            west, south, east, north = BEECHES if quarter.endswith("Q1") else (0, 0, 0, 0)
            within = (x > west) & (x < east) & (y > south) & (y < north)
            is_bare = within.ravel() * 0.5

        def share(part: Part, is_bare: Metres = is_bare) -> Metres | None:
            row, column = rows - part.row * SQUARE, columns - part.column * SQUARE
            here = (row >= 0) & (row < SQUARE) & (column >= 0) & (column < SQUARE)
            if not here.any():
                return None
            at = row[here] * SQUARE + column[here]
            size = SQUARE * SQUARE
            total = np.maximum(np.bincount(at, minlength=size), 1)
            return (np.bincount(at, is_bare[here], size) / total).reshape(SQUARE, SQUARE)

        for band, name in enumerate(sentinel2.BANDS):
            content = mosaic(band, parts, share)
            start = content[: sentinel2.START_BYTES]
            found[sentinel2.key(quarter, name, sentinel2.START)] = start
            with TemporaryDirectory() as directory:
                path = Path(directory) / "start"
                path.write_bytes(start)
                with sentinel2.assembled(path, {}) as raster:
                    places = {part: sentinel2.ranges(raster, part) for part in parts}
            for part, ranges in places.items():
                found[sentinel2.key(quarter, name, part.name)] = b"".join(
                    content[each.start : each.start + each.size] for each in ranges
                )
    return found


def mirror(store: LocalStore) -> None:
    """Fill the source layer with the whole synthetic world."""
    shutil.copytree(FIXTURE / "source", store.root / "source", dirs_exist_ok=True)
    for tile in (WEST, EAST):
        put(store, dtm_key(tile), raster_zip(tile, "DTM", ground))
        put(store, dsm_key(tile), raster_zip(tile, "FZ_DSM", surface))
        put(store, intensity_key(tile), raster_zip(tile, "Intensity_LZ", intensity))
        for key, body in cover_pages(tile).items():
            put(store, key, json.dumps(body).encode())
    for key, body in heritage_pages().items():
        put(store, key, json.dumps(body).encode())
    put(store, os_terrain50.KEY, terrain50())
    for key, content in images().items():
        put(store, key, content)
    for part, content in zip((species_map.START, species_map.AREA), species(), strict=True):
        put(store, species_map.key(species_map.EDITION, part), content)


def authored(directory: Path, snapshot: str = SNAPSHOT) -> Authored:
    """A copy of the hand-made inputs, to change. Those for the second snapshot are the first ones
    with a few files replaced."""
    shutil.copytree(FIXTURE / "authored", directory)
    if snapshot == SECOND:
        shutil.copytree(FIXTURE / "authored-second", directory, dirs_exist_ok=True)
    return Authored(directory)


if __name__ == "__main__":
    for date in (SNAPSHOT, SECOND):
        for place, body in responses(date).items():
            target = FIXTURE / osm_key(place, date)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(body, indent="\t") + "\n")
