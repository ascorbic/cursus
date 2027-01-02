"""The land beyond a world's edge, as `docs/formats/terrain.md` defines it under "Backdrop".

It is OS Terrain 50 in rings around the world, further apart the further out they are. The innermost
ring is the edge of the published terrain itself, sample for sample, and the land outside is bent to
meet it, never the other way round.

A world's edge is that of the source tiles that it is built of, which need not be all of the area:
see `Frame`. So a world of a few tiles has land right up to it, as the whole area does.

Three tasks make the heights: one crops OS Terrain 50 to the land that is needed, one takes the
ground along its edges from each source tile, and one bakes the two files. `backdrop_cover` adds
what is on the land.
"""

import math
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass

import brotli
import numpy as np
import rasterio
from numpy.typing import NDArray
from rasterio.transform import from_origin

from cursus_pipeline import heights, os_terrain50, rasters
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.heights import Samples
from cursus_pipeline.os_terrain50 import GRID_TILE, SPACING
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Json, Result, Task, TaskContext, completed, run_task
from cursus_pipeline.terrain import Build, Reconstruction, Report, TerrainError, ground_key
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, TILE_SIZE, Tile

type Metres = NDArray[np.float64]

# How far the land goes beyond the area, in metres.
REACH = 25_000
# Metres between heights along the edge. Levels 0 to 3 of the terrain have samples at all of them
# but the last of a side, so the join is exact at those levels.
EDGE_SPACING = 8
# Metres between heights along a ring where it is the length of the edge. They spread out with it.
LAND_SPACING = 64
# Rings are this far apart, or this share of their distance, up to a limit.
NEAREST, GROWTH, WIDEST = 50, 0.06, 750
# Under the terrain, down to its coarsest spacing: at coarse levels it stops short of the edge.
FLOOR_STEP, FLOOR_REACH = 64, heights.INTERVALS
# How far below the terrain the floor is kept, so that the two never touch.
CLEARANCE = 0.5
# Within this distance the land is bent to meet the terrain.
BLEND = 600
# Differences between the two are first smoothed along the edge over this many metres either way, so
# that a ditch in the lidar does not become a furrow running away from the edge.
SMOOTH = 64

# OS Terrain 50 is to the nearest 0.1 m. Tidal mud is below zero.
LAND_SCALE, LAND_OFFSET = 0.1, -50

# Of the whole lattice, in intervals.
WIDTH, HEIGHT = heights.WIDTH - 1, heights.HEIGHT - 1
COARSEST = 1 << (heights.LEVELS - 1)
# How much of the terrain the floor is worked out from, in samples from the edge.
BAND = 2 * COARSEST + 1

LAND = f"work/terrain/measured/terrain50={os_terrain50.RELEASE}/backdrop.tif"
# The land that was cropped: whole tiles of the product, with room to interpolate.
LAND_WEST, LAND_SOUTH = (
    (low - REACH - SPACING) // GRID_TILE * GRID_TILE for low in (AREA_EAST[0], AREA_NORTH[0])
)
LAND_EAST, LAND_NORTH = (
    -((-high - REACH - SPACING) // GRID_TILE * GRID_TILE) for high in (AREA_EAST[1], AREA_NORTH[1])
)
LAND_BOUNDS = (LAND_WEST, LAND_SOUTH, LAND_EAST, LAND_NORTH)
if any((low - REACH) % SPACING for low in (AREA_EAST[0], AREA_NORTH[0])):
    raise AssertionError("the land has to begin on the grid of OS Terrain 50")


@dataclass(frozen=True)
class Side:
    """One side of a world. Heights along it are in order of easting or of northing."""

    name: str
    length: int
    # Whether it runs from south to north.
    upright: bool
    # Which way is out of the world: to higher positions, or to lower ones.
    outward: int
    # Lattice position of the edge, on the axis that the side does not run along.
    across: int
    # Lattice position of its start, on the one that it does.
    start: int = 0


@dataclass(frozen=True)
class Frame:
    """The edge of a world: a rectangle on the lattice, from its first sample to its last.

    Its first sample each way is at a multiple of `EDGE_SPACING`, as source tiles start at one.
    """

    west: int
    south: int
    # In intervals.
    width: int
    height: int

    @classmethod
    def around(cls, tiles: Collection[Tile]) -> "Frame":
        """The rectangle that holds some source tiles. Where that has others, there is no land."""
        boxes = [rasters.tile_box(tile) for tile in tiles]
        west, south = min(box.west for box in boxes), min(box.south for box in boxes)
        east = max(box.west + box.columns for box in boxes) - 1
        north = max(box.south + box.rows for box in boxes) - 1
        return cls(west, south, east - west, north - south)

    @property
    def sides(self) -> tuple[Side, ...]:
        """In the order of the published columns."""
        east, north = self.west + self.width, self.south + self.height
        return (
            Side("south", self.width, False, -1, self.south, self.west),
            Side("north", self.width, False, 1, north, self.west),
            Side("west", self.height, True, -1, self.west, self.south),
            Side("east", self.height, True, 1, east, self.south),
        )

    @property
    def bounds(self) -> tuple[float, float, float, float]:
        """West, south, east and north, in metres."""
        west, south = heights.ORIGIN_EAST + self.west, heights.ORIGIN_NORTH + self.south
        return west, south, west + self.width, south + self.height

    def has_edge(self, tile: Tile) -> bool:
        """Whether a source tile is at it."""
        box = rasters.tile_box(tile)
        return (
            box.west == self.west
            or box.south == self.south
            or box.west + box.columns - 1 == self.west + self.width
            or box.south + box.rows - 1 == self.south + self.height
        )


WHOLE = Frame(0, 0, WIDTH, HEIGHT)
SIDES = WHOLE.sides


def stops(length: int, spacing: int) -> NDArray[np.int64]:
    """Positions along a side: every multiple of the spacing, and then the end of it."""
    return np.minimum(np.arange(math.ceil(length / spacing) + 1) * spacing, length)


def _rings() -> list[int]:
    found = [0]
    while found[-1] < REACH:
        step = min(max(NEAREST, round(found[-1] * GROWTH)), WIDEST)
        found.append(min(found[-1] + step, REACH))
    return found


# Distance of each row of the land from the edge: first the floor, which is inside, and then the
# rings. The row at 0 is the floor below the edge. The edge itself is kept more finely.
OFFSETS = (*range(-FLOOR_REACH, 0, FLOOR_STEP), *_rings())
FLOORS = FLOOR_REACH // FLOOR_STEP + 1


def positions(side: Side, offset: int, spacing: int) -> tuple[Metres, Metres]:
    """Lattice positions along one side of a ring, which is a rectangle this far out all round."""
    along = stops(side.length, spacing).astype(np.float64)
    along += side.start + offset * (2 * along / side.length - 1)
    across = np.full(along.shape, float(side.across + side.outward * offset))
    return (across, along) if side.upright else (along, across)


# Observe: OS Terrain 50 for the land around the area.


def mirrored(store: LayeredStore) -> bool:
    return store.exists(os_terrain50.KEY)


def observe_task() -> Task:
    def run(context: TaskContext) -> dict[str, Json]:
        metres, tiles = os_terrain50.read(
            context.input("terrain50"), LAND_WEST, LAND_SOUTH, LAND_EAST, LAND_NORTH
        )
        with rasterio.open(
            context.output(LAND),
            "w",
            driver="GTiff",
            width=metres.shape[1],
            height=metres.shape[0],
            count=1,
            dtype="float32",
            crs="EPSG:27700",
            transform=from_origin(LAND_WEST, LAND_NORTH, SPACING, SPACING),
            tiled=True,
            compress="deflate",
            predictor=3,
        ) as target:
            target.write(metres[::-1], 1)
        return {"tiles": tiles, "min": float(metres.min()), "max": float(metres.max())}

    return Task(
        name="observe-terrain50",
        version="1",
        inputs={"terrain50": os_terrain50.KEY},
        outputs=[LAND],
        run=run,
        modules=[os_terrain50, tile_grid],
    )


# Reconstruct: the ground along all four edges of a source tile, whichever of them is a world's.
# Keeping only that lets one task read it for the whole area.


def edge_key(reconstruction: Reconstruction, tile: Tile) -> str:
    return ground_key(reconstruction, tile).removesuffix("ground.tif") + "edge.tif"


def edge_task(reconstruction: Reconstruction, tile: Tile) -> Task:
    edge, whole = edge_key(reconstruction, tile), rasters.tile_box(tile)

    def run(context: TaskContext) -> None:
        with Mosaic({tile: context.input("ground")}) as source:

            def fill(box: Box) -> Samples:
                samples = heights.encode(source.read(box))
                columns, rows = (
                    start - first + np.arange(count)
                    for start, first, count in (
                        (box.west, whole.west, box.columns),
                        (box.south, whole.south, box.rows),
                    )
                )
                kept = _in_band(columns) | _in_band(rows)[:, np.newaxis]
                samples[~kept] = heights.NO_DATA
                return samples

            rasters.write_raster(context.output(edge), tile, "uint16", heights.NO_DATA, fill)

    return Task(
        name="reconstruct-edge",
        version="2",
        scope={"reconstruction": reconstruction.name, "tile": tile.ea_name},
        inputs={"ground": ground_key(reconstruction, tile)},
        outputs=[edge],
        run=run,
        modules=[heights, rasters, tile_grid],
    )


def _first_band(side: Side) -> int:
    """Where the band along a side starts, across it: on the lattice of every level."""
    return (side.across - (0 if side.outward < 0 else BAND)) // COARSEST * COARSEST


def _in_band(positions: NDArray[np.int64]) -> NDArray[np.bool_]:
    """Which positions, counted from a source tile's first, a band along either edge can have."""
    return (positions < BAND) | (positions >= TILE_SIZE - BAND - COARSEST)


# Bake.


def files(build: Build) -> dict[str, str]:
    """Store keys of the two files of a build."""
    return {name: f"{build.prefix}/backdrop/{name}{heights.SUFFIX}" for name in ("edge", "land")}


def bake_task(build: Build, tiles: Collection[Tile]) -> Task:
    """Given the source tiles that the build has."""
    keys, frame = files(build), Frame.around(tiles)
    tiles = edge_tiles(tiles)

    def run(context: TaskContext) -> dict[str, Json]:
        with rasterio.open(context.input("land")) as source:
            land = Land(source.read(1)[::-1].astype(np.float64))
        paths = {tile: context.input(tile.ea_name.lower()) for tile in tiles}
        with Mosaic(paths, "uint16", heights.NO_DATA) as ground:
            edge, rings, details = make(ground, land, frame)
        context.output(keys["edge"]).write_bytes(pack(edge[np.newaxis]))
        context.output(keys["land"]).write_bytes(pack(rings))
        return details

    return Task(
        name="bake-backdrop",
        version="2",
        scope=build.scope,
        params={"frame": [frame.west, frame.south, frame.width, frame.height]},
        inputs={
            "land": LAND,
            **{tile.ea_name.lower(): edge_key(build.reconstruction, tile) for tile in tiles},
        },
        outputs=list(keys.values()),
        run=run,
        modules=[heights, rasters, tile_grid],
    )


def pack(samples: Samples) -> bytes:
    """Arranged and compressed like a height tile, whatever its size."""
    # Used as it is, because any change to heights.py makes every height tile be baked again.
    packed: bytes = brotli.compress(heights._to_planes(samples), **heights.BROTLI)
    return packed


class Land:
    """Heights of OS Terrain 50, anywhere on the lattice or outside it."""

    def __init__(self, metres: Metres) -> None:
        self._metres = metres

    def at(self, i: Metres, j: Metres) -> Metres:
        # Its heights are at the middle of cells, and so are the lattice's.
        x = (i + heights.ORIGIN_EAST - LAND_WEST) / SPACING - 0.5
        y = (j + heights.ORIGIN_NORTH - LAND_SOUTH) / SPACING - 0.5
        column, row = np.floor(x).astype(np.int64), np.floor(y).astype(np.int64)
        u, v = x - column, y - row
        m = self._metres
        found: Metres = (1 - v) * ((1 - u) * m[row, column] + u * m[row, column + 1]) + v * (
            (1 - u) * m[row + 1, column] + u * m[row + 1, column + 1]
        )
        return found


def make(
    ground: Mosaic, land: Land, frame: Frame = WHOLE
) -> tuple[Samples, Samples, dict[str, Json]]:
    """The published samples of the edge and of the land, and what to record of them."""
    sides = frame.sides
    bands = {side.name: _read_band(ground, side) for side in sides}
    measured = {side.name: _read_edge(*bands[side.name], side) for side in sides}
    gaps = {
        side.name: heights.decode(measured[side.name])
        - land.at(*positions(side, 0, EDGE_SPACING))
        for side in sides
    }  # fmt: skip
    known, smooth = _around(gaps, sides)

    edges, rings = [], []
    for side in sides:
        # What the lidar does not have comes from OS Terrain 50, shifted to agree with what it has.
        guessed = heights.encode(
            np.maximum(0, land.at(*positions(side, 0, EDGE_SPACING)) + known[side.name])
        )
        edge = measured[side.name]
        edges.append(np.where(edge == heights.NO_DATA, guessed, edge))

        chosen = np.searchsorted(stops(side.length, EDGE_SPACING), stops(side.length, LAND_SPACING))
        gap = smooth[side.name][chosen]
        rows = [_floor(side, *bands[side.name], land)]
        for offset in OFFSETS[FLOORS:]:
            share = max(0.0, 1 - offset / BLEND)
            eased = share * share * (3 - 2 * share)
            metres = land.at(*positions(side, offset, LAND_SPACING)) + eased * gap
            rows.append(metres[np.newaxis])
        rings.append(np.concatenate(rows))
    _join_floors(rings)
    found = np.concatenate([each[np.isfinite(each)] for each in gaps.values()])
    details: dict[str, Json] = {
        "edge_measured": len(found) / sum(len(each) for each in gaps.values()),
        "rings": len(OFFSETS) - FLOORS,
    }
    if len(found):
        # How the lidar compares with OS Terrain 50 along the edge, in metres.
        details["gap"] = {
            "mean": round(float(found.mean()), 3),
            "std": round(float(found.std()), 3),
            "max": round(float(np.abs(found).max()), 3),
        }
    return np.concatenate(edges), _encode_land(np.concatenate(rings, axis=1)), details


def _encode_land(metres: Metres) -> Samples:
    # The floor is rounded down, so that it stays below the terrain.
    steps = (metres - LAND_OFFSET) / LAND_SCALE
    values = np.concatenate([np.floor(steps[:FLOORS]), np.rint(steps[FLOORS:])])
    if values.min() < 0 or values.max() >= heights.NO_DATA:
        raise heights.HeightError(
            f"the backdrop goes from {metres.min()} m to {metres.max()} m, which does not fit"
        )
    return values.astype(np.uint16)


def _around(
    gaps: Mapping[str, Metres], sides: Sequence[Side]
) -> tuple[dict[str, Metres], dict[str, Metres]]:
    """Fill in and smooth a value along the edge, going all the way round so that corners agree.

    Gives the values with what is missing filled in from either side of it, and the same smoothed.
    """
    # Anticlockwise from the south-west, each side without its last position, which is the next's.
    turns = (("south", 1), ("east", 1), ("north", -1), ("west", -1))
    lengths = {side.name: side.length for side in sides}
    values, places, start = [], [], 0
    for name, direction in turns:
        along = stops(lengths[name], EDGE_SPACING)
        if direction < 0:
            along = lengths[name] - along[::-1]
        values.append(gaps[name][::direction][:-1])
        places.append(along[:-1] + start)
        start += lengths[name]
    loop, at = np.concatenate(values), np.concatenate(places).astype(np.float64)
    has = np.isfinite(loop)
    full = np.interp(at, at[has], loop[has], period=start) if has.any() else np.zeros(len(loop))
    spread = np.arange(-SMOOTH, SMOOTH + 1, EDGE_SPACING)
    # The mean of it at places that are evenly spaced, as the positions are not quite.
    mean = np.mean([np.interp(at + each, at, full, period=start) for each in spread], axis=0)

    def split(whole: Metres) -> dict[str, Metres]:
        found, first = {}, 0
        for name, direction in turns:
            count = len(stops(lengths[name], EDGE_SPACING)) - 1
            part = np.take(whole, np.arange(first, first + count + 1), mode="wrap")
            found[name] = part[::direction]
            first += count
        return found

    return split(full), split(mean)


# The terrain by the edge.


def _read_band(ground: Mosaic, side: Side) -> tuple[Samples, int, int]:
    """The ground along one side, and the lattice position of its south-west sample, which is on
    the lattice of every level."""
    first, along = _first_band(side), side.start // COARSEST * COARSEST
    depth = side.across + (BAND if side.outward < 0 else 1) - first
    length = side.start + side.length + 1 - along
    box = Box(first, along, depth, length) if side.upright else Box(along, first, length, depth)
    return ground.read(box), box.west, box.south


def _read_edge(band: Samples, west: int, south: int, side: Side) -> Samples:
    line = band[:, side.across - west] if side.upright else band[side.across - south]
    return line[side.start - (south if side.upright else west) + stops(side.length, EDGE_SPACING)]


def lowest(band: Samples) -> Metres:
    """The lowest that the terrain is at any level of detail, over squares of 8 m.

    The band starts on the lattice of every level. NaN is where nothing is drawn. Every level's
    surface is flat over triangles that have edges along the squares or their diagonals, so up to
    8 m the lowest sample bounds it, and beyond that the corners of the square do.
    """
    step = EDGE_SPACING
    rows, columns = ((count - 2) // step + 1 for count in band.shape)
    # No data is the highest value there is.
    low = np.full((rows * step + 1, columns * step + 1), heights.NO_DATA, dtype=np.uint16)
    low[: band.shape[0], : band.shape[1]] = band[: low.shape[0], : low.shape[1]]
    for axis in (0, 1):
        starts = np.arange(0, low.shape[axis] - 1, step)
        inner = np.minimum.reduceat(low.take(range(low.shape[axis] - 1), axis), starts, axis)
        low = np.minimum(inner, low.take(starts + step, axis))
    found = heights.decode(low)
    for level in range(step.bit_length(), heights.LEVELS):
        surface = _surface(band, 1 << level, (rows + 1, columns + 1))
        for corner in (
            surface[:-1, :-1],
            surface[:-1, 1:],
            surface[1:, :-1],
            surface[1:, 1:],
        ):
            found = np.fmin(found, corner)
    return found


def _surface(band: Samples, spacing: int, shape: tuple[int, int]) -> Metres:
    """Heights every 8 m of the surface that is drawn at a coarser spacing."""
    coarse = heights.decode(band[::spacing, ::spacing])
    ratio = spacing // EDGE_SPACING
    found = np.full(shape, np.nan)
    rows, columns = (count - 1 for count in coarse.shape)
    if rows < 1 or columns < 1:
        return found
    sw, se = coarse[:-1, :-1], coarse[:-1, 1:]
    nw, ne = coarse[1:, :-1], coarse[1:, 1:]
    drawn = np.isfinite(sw + se + nw + ne)
    for b in range(ratio + 1):
        for a in range(ratio + 1):
            u, v = a / ratio, b / ratio
            # Cells are split from south-west to north-east.
            height = sw + u * (se - sw) + v * (ne - se) if u >= v else (
                sw + v * (nw - sw) + u * (ne - nw)
            )  # fmt: skip
            target = found[b::ratio, a::ratio][:rows, :columns]
            target[drawn[: target.shape[0], : target.shape[1]]] = height[
                : target.shape[0], : target.shape[1]
            ][drawn[: target.shape[0], : target.shape[1]]]
    return found


def _floor(side: Side, band: Samples, west: int, south: int, land: Land) -> Metres:
    """Heights just below the terrain, whichever level of detail it is shown at."""
    low = lowest(band)
    at = np.array([positions(side, offset, LAND_SPACING) for offset in OFFSETS[:FLOORS]])
    i, j = at[:, 0], at[:, 1]
    found = land.at(i, j)
    if np.isnan(low).all():
        return found - CLEARANCE
    rows, columns = i.shape
    for row in range(rows):
        for column in range(columns):
            # Everywhere that a triangle with this corner reaches.
            near = (slice(max(0, row - 1), row + 2), slice(max(0, column - 1), column + 2))
            (x0, x1), (y0, y1) = (
                (
                    max(0, math.floor((each[near].min() - start) / EDGE_SPACING)),
                    math.ceil((each[near].max() - start) / EDGE_SPACING),
                )
                for each, start in ((i, west), (j, south))
            )
            under = low[y0:y1, x0:x1]
            if np.isfinite(under).any():
                found[row, column] = np.nanmin(under)
    return found - CLEARANCE


def _join_floors(rings: Sequence[Metres]) -> None:
    """Make the floors of two sides agree where they meet, at the lower of their heights."""
    south, north, west, east = (each[:FLOORS] for each in rings)
    for first, at_first, second, at_second in (
        (south, 0, west, 0),
        (south, -1, east, 0),
        (north, 0, west, -1),
        (north, -1, east, -1),
    ):
        both = np.minimum(first[:, at_first], second[:, at_second])
        first[:, at_first] = second[:, at_second] = both


# Publish.


@dataclass(frozen=True)
class Baked:
    """What a build's backdrop was baked as: the SHA-256 of its files by store key, and the edge
    that it is around."""

    files: Mapping[str, str]
    frame: Frame


def describe(build: Build, baked: Baked) -> dict[str, object]:
    """The manifest's entry."""
    names = {name: heights.published_name(baked.files[key]) for name, key in files(build).items()}
    frame = baked.frame
    # An older client takes it that a backdrop is around the whole lattice.
    part = {"frame": vars(frame)} if frame != WHOLE else {}
    return {
        **part,
        "encoding": heights.ENCODING,
        "blobSuffix": heights.SUFFIX,
        "edge": {
            "spacing": EDGE_SPACING,
            "scale": heights.SCALE,
            "offset": 0,
            "hash": names["edge"],
        },
        "land": {
            "spacing": LAND_SPACING,
            "scale": LAND_SCALE,
            "offset": LAND_OFFSET,
            "rows": list(OFFSETS),
            "hash": names["land"],
        },
    }


# Running the tasks.


def edge_tiles(tiles: Collection[Tile]) -> list[Tile]:
    """The source tiles, of those of a build, that are at its edge."""
    frame = Frame.around(tiles)
    return sorted(filter(frame.has_edge, tiles))


def plan(build: Build, tiles: Collection[Tile]) -> dict[str, Task]:
    """Every task for a build of some source tiles, by label, in the order to run them. They need
    the finished ground of those tiles."""
    name = build.reconstruction.name
    edge = edge_tiles(tiles)
    return {
        "observe OS Terrain 50": observe_task(),
        **{f"edge {each.os_name} {name}": edge_task(build.reconstruction, each) for each in edge},
        "bake backdrop": bake_task(build, tiles),
    }


def bake(
    build: Build,
    tiles: Collection[Tile],
    store: LayeredStore,
    report: Report,
    *,
    force: bool = False,
    verify: bool = False,
) -> None:
    """Run what is out of date. Does nothing if OS Terrain 50 is not mirrored."""
    if not mirrored(store):
        return
    for label, task in plan(build, tiles).items():
        done = None if force or verify else completed(task, store)
        report(label, done or run_task(task, store, force=force, verify=verify))


def baked(build: Build, tiles: Collection[Tile], store: LayeredStore) -> Baked | None:
    """A finished bake, if the build has a backdrop."""
    if not mirrored(store):
        return None
    result: Result | None = None
    for task in plan(build, tiles).values():
        if (result := completed(task, store)) is None:
            raise TerrainError("the backdrop is out of date: bake the terrain again")
    assert result
    return Baked(digests(result), Frame.around(tiles))


def digests(result: Result) -> dict[str, str]:
    return {key: entry["sha256"] for key, entry in result.record["outputs"].items()}
