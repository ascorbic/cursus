"""What is on the land beyond a world's edge: its ground classes, and the roads that run on over it.

The classes are the same as the world's own, on two grids: a fine one by the edge, where somebody
can stand and look out, and a coarse one that reaches as far as the land does. Woods, towns, water
and the military ranges are where the map has them. The map says little of what is grown in fields,
so those are invented: see `fields`. Beside the edge, fields carry on with what the world has there.

Lines are the roads, railways and rivers that can be seen from far off, cut at the edge.
"""

from collections.abc import Collection, Iterable, Mapping, Sequence

import brotli
import numpy as np
import shapely
from numpy.typing import NDArray
from rasterio.features import rasterize
from rasterio.transform import from_origin

from cursus_pipeline import backdrop, classes, heights, rasters, surroundings, way_widths
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.backdrop import REACH, Frame, edge_tiles
from cursus_pipeline.classes import CODES, NO_DATA
from cursus_pipeline.rasters import Mosaic
from cursus_pipeline.surroundings import Cover, Line, surroundings_key
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Build
from cursus_pipeline.tiles import Tile
from cursus_pipeline.way_widths import WIDTHS

type Codes = NDArray[np.uint8]
type Metres = NDArray[np.float64]

# Metres between samples, how far out of the world they reach, and how far into it.
NEAR, NEAR_REACH, INSIDE = 10, 3_000, 100
FAR = 80

# What fields are made up of, as shares: those of farmed and grazed land on the first six tiles,
# with the army's ranges left out.
FIELDS: Mapping[str, float] = {
    "winter_cereal": 0.32,
    "grassland": 0.28,
    "spring_cereal": 0.12,
    "temporary_grass": 0.13,
    "oilseed_rape": 0.06,
    "chalk_grassland": 0.09,
}
# About how far it is across a field, in metres.
FIELD = 290
# How far what is by the edge goes on, at the least and at the most, as whole fields differ in it.
GOES_ON = (120, 520)
# What goes on there. Anything else by the edge is taken for what is next to it.
OPEN = (
    "chalk_grassland", "arable", "grassland", "scrub", "winter_cereal", "spring_cereal",
    "oilseed_rape", "temporary_grass", "rough_grassland",
)  # fmt: skip

# The order that the map's cover is painted in.
ORDER = ("chalk_grassland", "arable", "grassland", "built_up", "rough_grassland", "scrub",
         "bare_ground", "woodland", "water")  # fmt: skip

# What each line is made of, how wide it is, and how far from the world's edge it is drawn.
LINES: Mapping[str, tuple[str, float, int]] = {
    "trunk": ("dark_tarmac", WIDTHS["trunk"], REACH),
    "major": ("tarmac", WIDTHS["primary"], REACH),
    "minor": ("tarmac", WIDTHS["way.road.minor"], 5_000),
    "railway": ("bare_ground", 7.0, REACH),
    "river": ("water", 8.0, 12_000),
}
# A carriageway that goes one way.
CARRIAGEWAY = WIDTHS["trunk one way"]
# Lines lose detail with distance: by how far they are, how much.
DETAIL = ((1_500, 1.0), (6_000, 5.0), (REACH, 15.0))


def _scramble(x: NDArray[np.int64], y: NDArray[np.int64], salt: int) -> Metres:
    """A number from 0 to 1 for each pair, the same on every machine."""
    mixed = (x * 374761393 + y * 668265263 + salt * 974634777) & 0xFFFFFFFF
    mixed = ((mixed ^ (mixed >> 13)) * 1274126177) & 0xFFFFFFFF
    mixed = ((mixed ^ (mixed >> 16)) * 2246822519) & 0xFFFFFFFF
    found: Metres = (mixed ^ (mixed >> 13)).astype(np.float64) / 2**32
    return found


def fields(eastings: Metres, northings: Metres) -> tuple[Codes, Metres]:
    """An invented field for every place, in metres on the National Grid: what grows there, and a
    random number that is the same all over it.

    Fields are the ground that is nearest to each of a lattice of points, which have been moved
    about. They have straight sides, and go by position alone, so any grid gives the same ones.
    """
    x, y = eastings / FIELD, northings / (FIELD * 0.8)
    column, row = np.floor(x).astype(np.int64), np.floor(y).astype(np.int64)
    best = np.full(x.shape, np.inf)
    kind, other = np.zeros(x.shape), np.zeros(x.shape)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            a, b = column + dx, row + dy
            away = (a + 0.1 + 0.8 * _scramble(a, b, 1) - x) ** 2
            away += (b + 0.1 + 0.8 * _scramble(a, b, 2) - y) ** 2
            nearer = away < best
            best = np.where(nearer, away, best)
            kind = np.where(nearer, _scramble(a, b, 3), kind)
            other = np.where(nearer, _scramble(a, b, 4), other)
    limits = np.cumsum(list(FIELDS.values()))
    chosen = np.minimum(np.searchsorted(limits / limits[-1], kind), len(FIELDS) - 1)
    grown: Codes = np.array([CODES[name] for name in FIELDS], dtype=np.uint8)[np.asarray(chosen)]
    return grown, other


class Grid:
    """A grid of classes around a world. Its samples are at the middle of squares."""

    def __init__(self, frame: Frame, spacing: int, reach: int) -> None:
        self.spacing = spacing
        west, south, east, north = frame.bounds
        # Places are counted from the world's first sample.
        self.start = -(reach // spacing) * spacing
        self.columns, self.rows = (
            int((length + 2 * reach) // spacing) + 1 for length in (east - west, north - south)
        )
        self.west, self.south = west + self.start, south + self.start
        self.frame = frame

    def positions(self, rows: slice) -> tuple[Metres, Metres]:
        """Eastings and northings of the samples of some rows, south row first."""
        east, north = np.meshgrid(
            self.west + self.spacing * np.arange(self.columns, dtype=np.float64),
            self.south + self.spacing * np.arange(self.rows, dtype=np.float64)[rows],
        )
        return east, north

    def burn(self, shapes: Iterable[tuple[shapely.Geometry, int]]) -> Codes:
        listed = list(shapes)
        if not listed:
            return np.zeros((self.rows, self.columns), dtype=np.uint8)
        half = self.spacing / 2
        north = self.south + (self.rows - 1) * self.spacing + half
        painted: Codes = rasterize(
            listed,
            out_shape=(self.rows, self.columns),
            transform=from_origin(self.west - half, north, self.spacing, self.spacing),
            fill=0,
            dtype="uint8",
        )
        return painted[::-1]

    def describe(self) -> dict[str, Json]:
        return {
            "spacing": self.spacing,
            "start": self.start,
            "columns": self.columns,
            "rows": self.rows,
        }


def grids(frame: Frame) -> dict[str, Grid]:
    return {"near": Grid(frame, NEAR, NEAR_REACH), "far": Grid(frame, FAR, REACH)}


def paint(grid: Grid, covers: Sequence[Cover], beside: "Beside") -> Codes:
    """The classes of a grid. Those well inside the world are no data."""
    ranked = sorted(covers, key=lambda each: ORDER.index(each.ground))
    # Farmland is what the fields are.
    marks = grid.burn(
        (each.shape, CODES[each.ground]) for each in ranked if each.ground != "arable"
    )
    # A few rows at a time, as all of a large grid's numbers would take gigabytes.
    parts = [slice(first, first + 256) for first in range(0, grid.rows, 256)]
    return np.concatenate([_paint(grid, rows, marks[rows], beside) for rows in parts])


def _paint(grid: Grid, rows: slice, marks: Codes, beside: "Beside") -> Codes:
    east, north = grid.positions(rows)
    codes, other = fields(east, north)
    west, south, east_edge, north_edge = grid.frame.bounds
    dx = np.maximum(np.maximum(west - east, east - east_edge), 0)
    dy = np.maximum(np.maximum(south - north, north - north_edge), 0)
    out = np.hypot(dx, dy)
    low, high = GOES_ON
    on = out < low + (high - low) * other
    codes[on] = beside.at(east[on], north[on])
    # Grass on the map is often no more than a verge or a lawn, and by the edge the world is right.
    grassy = np.isin(marks, [CODES["grassland"], CODES["chalk_grassland"]])
    codes = np.where((marks == NO_DATA) | (grassy & on), codes, marks)
    depth = np.minimum(
        np.minimum(east - west, east_edge - east), np.minimum(north - south, north_edge - north)
    )
    return np.where(depth > INSIDE, np.uint8(NO_DATA), codes)


class Beside:
    """What is grown along the edge of a world, just inside it."""

    # How far in, so that what is by chance on the very edge does not count.
    IN = 12
    STEP = 10

    def __init__(self, ground: Mosaic, frame: Frame) -> None:
        self.frame = frame
        self.sides: dict[str, Codes] = {}
        for side in frame.sides:
            across = side.across - side.outward * self.IN
            long = side.length + 1
            box = (
                rasters.Box(across, side.start, 1, long)
                if side.upright
                else rasters.Box(side.start, across, long, 1)
            )
            line = ground.read(box).ravel()[:: self.STEP]
            known = np.flatnonzero(np.isin(line, [CODES[name] for name in OPEN]))
            if not known.size:
                self.sides[side.name] = np.full(len(line), CODES["grassland"], dtype=np.uint8)
                continue
            places = np.arange(len(line))
            after = np.minimum(np.searchsorted(known, places), known.size - 1)
            before = np.maximum(after - 1, 0)
            nearer = np.abs(known[before] - places) <= np.abs(known[after] - places)
            self.sides[side.name] = line[np.where(nearer, known[before], known[after])]

    def at(self, east: Metres, north: Metres) -> Codes:
        """What grows at the nearest place on the edge."""
        west, south, east_edge, north_edge = self.frame.bounds
        # How far out of each side, or how far in where that is below 0.
        out = np.stack([south - north, north - north_edge, west - east, east - east_edge])
        side = out.argmax(axis=0)
        found = np.zeros(east.shape, dtype=np.uint8)
        for number, each in enumerate(self.frame.sides):
            line = self.sides[each.name]
            along = (north - south) if each.upright else (east - west)
            index = np.clip(np.rint(along / self.STEP).astype(int), 0, len(line) - 1)
            found = np.where(side == number, line[index], found)
        return found


def lines_of(frame: Frame, lines: Iterable[Line]) -> list[dict[str, Json]]:
    """What the published file has of each line: positions are in tenths of a metre from the
    world's first sample, each after the first as the step from the one before."""
    world = shapely.box(*frame.bounds)
    west, south, *_ = frame.bounds
    records: list[dict[str, Json]] = []
    for line in lines:
        ground, width, reach = LINES[line.kind]
        if line.kind == "trunk" and line.one_way:
            width = CARRIAGEWAY
        rest = line.shape.difference(world)
        before = 0
        for limit, detail in DETAIL:
            limit = min(limit, reach)
            if limit <= before:
                break
            ring = world.buffer(limit, join_style="mitre")
            part = rest.intersection(ring)
            if before:
                part = part.difference(world.buffer(before, join_style="mitre"))
            before = limit
            for piece in shapely.get_parts(part):
                if piece.geom_type != "LineString" or piece.length < 1:
                    continue
                points = shapely.get_coordinates(piece.simplify(detail)) - (west, south)
                steps = np.diff(np.rint(points * 10).astype(np.int64), axis=0, prepend=0)
                records.append({
                    "ground": CODES[ground],
                    "width": round(width * 100),
                    "points": steps.ravel().tolist(),
                })  # fmt: skip
    return sorted(records, key=lambda each: (each["ground"], each["width"], each["points"]))


def files(build: Build) -> dict[str, str]:
    """Store keys of the three files of a build."""
    return {
        "near": f"{build.prefix}/backdrop/near{classes.SUFFIX}",
        "far": f"{build.prefix}/backdrop/far{classes.SUFFIX}",
        "lines": f"{build.prefix}/backdrop/lines.json.br",
    }


def bake_task(build: Build, tiles: Collection[Tile], snapshot: str) -> Task:
    """Given the source tiles that the build has, whose classes are finished."""
    keys, frame = files(build), Frame.around(tiles)
    edge = {tile: tile.ea_name.lower() for tile in edge_tiles(tiles)}
    name = build.reconstruction.name

    def run(context: TaskContext) -> dict[str, Json]:
        covers, lines = surroundings.read(context.input("surroundings"))
        paths = {tile: context.input(each) for tile, each in edge.items()}
        with Mosaic(paths, "uint8", NO_DATA) as ground:
            beside = Beside(ground, frame)
        details: dict[str, Json] = {}
        for which, grid in grids(frame).items():
            codes = paint(grid, covers, beside)
            packed = brotli.compress(codes.tobytes(), **heights.BROTLI)
            context.output(keys[which]).write_bytes(packed)
            found = np.bincount(codes.ravel(), minlength=len(classes.TABLE) + 1)
            total = max(1, int(found[1:].sum()))
            details[which] = {
                each.name: round(int(found[each.code]) / total, 4)
                for each in classes.TABLE
                if found[each.code]
            }
        records = lines_of(frame, lines)
        content = heights.canonical_json({"lines": records})
        context.output(keys["lines"]).write_bytes(brotli.compress(content, **heights.BROTLI))
        return {**details, "lines": len(records)}

    return Task(
        name="bake-backdrop-cover",
        version="1",
        scope=build.scope,
        params={"frame": [frame.west, frame.south, frame.width, frame.height]},
        inputs={
            "surroundings": surroundings_key(snapshot),
            **{each: classes.class_keys(name, tile)["classes"] for tile, each in edge.items()},
        },
        outputs=list(keys.values()),
        run=run,
        modules=[backdrop, classes, heights, rasters, surroundings, tile_grid, way_widths],
    )


def describe(build: Build, baked: Mapping[str, str], frame: Frame) -> dict[str, object]:
    """What the manifest's entry for the backdrop has besides the heights, given the SHA-256 of each
    file by store key."""
    names = {name: heights.published_name(baked[key]) for name, key in files(build).items()}
    return {
        "ground": {
            "encoding": "uint8",
            "blobSuffix": classes.SUFFIX,
            **{name: {**grid.describe(), "hash": names[name]}
               for name, grid in grids(frame).items()},
        },
        "lines": {"blobSuffix": ".json.br", "hash": names["lines"]},
    }  # fmt: skip
