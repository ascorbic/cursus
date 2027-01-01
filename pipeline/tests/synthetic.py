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
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray
from rasterio.io import MemoryFile
from rasterio.transform import from_origin

from cursus_pipeline.authored import Authored
from cursus_pipeline.osgb import to_degrees
from cursus_pipeline.store import LocalStore
from cursus_pipeline.tiles import TILE_SIZE, Tile, parse_tile

FIXTURE = Path(__file__).parent / "fixtures" / "world"
WEST, EAST = parse_tile("SU14SW"), parse_tile("SU14SE")
SNAPSHOT = "2026-12-01"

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
    31: (20, 20),
    32: (380, 30),
}
WAYS: dict[int, tuple[list[int], dict[str, str]]] = {
    9001: ([1, 2, 3, 4, 5], {"highway": "track", "name": "Invented Track", "tracktype": "grade3"}),
    9002: ([11, 12], {"highway": "footway"}),
    9003: ([4, 21], {"highway": "unclassified", "name": "Imaginary Road", "ref": "X1"}),
    9090: ([31, 32], {"highway": "proposed", "proposed": "trunk"}),
}


def _rectangle(west: float, south: float, east: float, north: float) -> list[Point]:
    return [(west, south), (east, south), (east, north), (west, north)]


COTTAGE = _rectangle(70, 150, 82, 158)
STONE = _rectangle(320, 180, 323, 182)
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
    9030: (_rectangle(30, 180, 60, 220), {"natural": "wood"}),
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

# A modern ditch over the edge of the tiles, which a terrain edit fills in.
DITCH = (185, 170, 215, 195)


def responses() -> dict[Tile, dict[str, Any]]:
    """What the Overpass API would send for each tile."""
    found: dict[Tile, list[dict[str, Any]]] = {WEST: [], EAST: []}
    for number, (points, nodes, tags) in sorted(_elements().items()):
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
    return {
        tile: {
            "version": 0.6,
            "generator": "pipeline/tests/synthetic.py: invented data, not OpenStreetMap",
            "osm3s": {"timestamp_osm_base": f"{SNAPSHOT}T12:00:00Z", "copyright": "Invented data"},
            "elements": elements,
        }
        for tile, elements in found.items()
    }


def _elements() -> dict[int, tuple[list[Point], list[int], dict[str, str]]]:
    lines = {
        number: ([NODES[node] for node in nodes], [800_000 + node for node in nodes], tags)
        for number, (nodes, tags) in WAYS.items()
    }
    rings = {
        number: (
            [*corners, corners[0]],
            [number * 100 + index for index in (*range(len(corners)), 0)],
            tags,
        )
        for number, (corners, tags) in AREAS.items()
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
    return np.where(inside, metres - 1.5, metres)


def surface(x: Metres, y: Metres) -> Metres:
    """The ground with everything that stands on it."""
    above = np.zeros_like(x)
    for (at_x, at_y), height in TREES.items():
        away = np.maximum(np.abs(x - at_x), np.abs(y - at_y))
        above = np.maximum(above, height - 2 * away)
    for corners, height in ((COTTAGE, 6.5), (STONE, 3.2)):
        (west, south), (east, north) = corners[0], corners[2]
        inside = (x > west) & (x < east) & (y > south) & (y < north)
        above = np.where(inside, np.maximum(above, height), above)
    return ground(x, y) + above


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


def osm_key(tile: Tile) -> str:
    return f"source/osm/overpass/features-v1/{SNAPSHOT}/{tile.os_name}.json"


def mirror(store: LocalStore) -> None:
    """Fill the source layer with the whole synthetic world."""
    shutil.copytree(FIXTURE / "source", store.root / "source", dirs_exist_ok=True)
    for tile in (WEST, EAST):
        put(store, dtm_key(tile), raster_zip(tile, "DTM", ground))
        put(store, dsm_key(tile), raster_zip(tile, "FZ_DSM", surface))


def authored(directory: Path) -> Authored:
    """A copy of the hand-made inputs, to change."""
    shutil.copytree(FIXTURE / "authored", directory)
    return Authored(directory)


if __name__ == "__main__":
    for place, body in responses().items():
        target = FIXTURE / osm_key(place)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(body, indent="\t") + "\n")
