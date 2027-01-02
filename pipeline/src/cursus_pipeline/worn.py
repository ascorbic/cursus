"""What bare ground seen from above says about tracks, and about ground worn bare around them.

A raster of shares has a value every 5 m: how much of the 10 m around it is bare, in percent, or
that it is unknown.
"""

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from itertools import pairwise, product
from pathlib import Path
from typing import Any

import numpy as np
import rasterio
import shapely
from numpy.typing import NDArray
from rasterio.features import rasterize, shapes
from rasterio.transform import from_origin
from shapely.ops import substring

from cursus_pipeline import tables
from cursus_pipeline.rasters import Box, Mosaic, tile_box
from cursus_pipeline.tiles import TILE_SIZE, Tile

SPACING = 5
SIDE = TILE_SIZE // SPACING
# Square metres that one value stands for.
CELL = SPACING * SPACING
UNKNOWN = 255
# How far around a tile shares have to be known, in metres. Nothing below looks further: at most it
# is two pieces of a track, and the ground beside them.
MARGIN = 250

type Floats = NDArray[np.float64]
type Whole = NDArray[np.int64]
type Mask = NDArray[np.bool_]


def positions(tile: Tile) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    along = (np.arange(SIDE) + 0.5) * SPACING
    return tile.easting + along, tile.northing + along


class Shares:
    """Shares in and around a tile. What no raster covers is unknown."""

    def __init__(self, percent: NDArray[np.uint8], west: int, south: int) -> None:
        # Where the south-west corner of the first cell is.
        self.percent, self.west, self.south = percent, west, south

    @property
    def transform(self) -> Any:  # noqa: ANN401 (rasterio has no types)
        """Of the raster the right way up, as the rest of the world has it."""
        north = self.south + len(self.percent) * SPACING
        return from_origin(self.west, north, SPACING, SPACING)

    def burn(self, geometries: Sequence[shapely.Geometry]) -> Mask:
        """Which values have their position in any of some shapes."""
        if not geometries:
            return np.zeros(self.percent.shape, dtype=np.bool_)
        burnt = rasterize(
            [(each, 1) for each in geometries],
            out_shape=self.percent.shape,
            transform=self.transform,
            fill=0,
            dtype="uint8",
        )
        found: Mask = burnt[::-1] == 1
        return found

    @staticmethod
    def write(path: Path, tile: Tile, percent: NDArray[np.uint8]) -> None:
        west, _, _, north = tile.bounds
        with rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=SIDE,
            height=SIDE,
            count=1,
            dtype="uint8",
            crs="EPSG:27700",
            transform=from_origin(west, north, SPACING, SPACING),
            nodata=UNKNOWN,
            compress="deflate",
        ) as target:
            target.write(percent[::-1], 1)

    @classmethod
    def read(cls, paths: Mapping[Tile, Path], tile: Tile, margin: int) -> "Shares":
        """A tile, and `margin` metres around it, which are a multiple of the spacing."""
        edge = margin // SPACING
        size = SIDE + 2 * edge
        whole = np.full((size, size), UNKNOWN, dtype=np.uint8)
        for each, path in paths.items():
            row = (each.northing - tile.northing) // SPACING + edge
            column = (each.easting - tile.easting) // SPACING + edge
            top, left = max(row, 0), max(column, 0)
            bottom, right = min(row + SIDE, size), min(column + SIDE, size)
            if top >= bottom or left >= right:
                continue
            with rasterio.open(path) as raster:
                values = raster.read(1)[::-1]
            whole[top:bottom, left:right] = values[
                top - row : bottom - row, left - column : right - column
            ]
        return cls(whole, tile.easting - margin, tile.northing - margin)


@dataclass(frozen=True)
class Wear:
    """How shares of bare ground become widths, and ground worn bare. All provisional. In metres,
    with shares in percent."""

    # A track's width is measured over pieces of about this length, and on lines across it that
    # are this far apart.
    piece: float = 50.0
    along: float = 5.0
    # How far to each side of a track its bare ground is added up, and between which distances the
    # ground beside it is taken to be as the land around.
    aside: float = 18.0
    beside: tuple[float, float] = (24.0, 46.0)
    # Another way is the nearer one only if it is nearer by this much.
    nearer: float = 0.5
    # Widths come in steps of this, up to the most. None is less than that of its class.
    step: float = 2.0
    most: float = 12.0
    # A wider piece narrows to the next over this distance.
    taper: float = 12.0

    # Ground counts as worn where a disc of this radius fits into what is at least so bare. That
    # finds round patches from about 23 m across and strips from about 15 m, and nothing smaller.
    least: int = 50
    disc: float = 7.5
    # It has to be this near to a track, or joined to ground that is by no more than this. A bare
    # block in the middle of a field is more likely a crop.
    from_track: float = 50.0
    joined: float = 100.0
    # It reaches this far beyond such discs, as far as it is bare at all.
    spread: float = 15.0
    # In samples each way: over this window the share of bare ground is right, and with it the lie
    # of the ground is compared.
    window: int = 10
    # A rut so deep, and a bank so steep, count in full. By how much, beside the noise.
    rut: float = 0.1
    bank: float = 0.3
    relief: float = 0.3
    slope: float = 0.3
    # The noise: the size of its bumps in metres, and how much each counts.
    noise: tuple[tuple[int, float], ...] = ((2, 0.3), (5, 0.5), (13, 0.4))

    # What is listed for review: ground at least so bare and this far from any way, if it is a line
    # this long and so many times as long as it is wide, or a patch of so many square metres.
    listed: int = 30
    from_way: float = 20.0
    longest: float = 50.0
    narrow: float = 4.0
    patch: float = 300.0


WEAR = Wear()


@dataclass(frozen=True)
class Piece:
    """A stretch of a track, with the width that it is drawn at."""

    line: shapely.LineString
    width: float
    # How much bare ground there is across it, or None if that could not be told.
    bare: float | None


def _at(shares: Shares, eastings: Floats, northings: Floats) -> Floats:
    """Shares at any positions, from 0 to 1, and NaN where one around them is unknown.

    The sums are on whole coordinates, so that every tile gives the same digits.
    """
    column, row = eastings / SPACING - 0.5, northings / SPACING - 0.5
    left, below = np.floor(column), np.floor(row)
    across, up = column - left, row - below
    j = left.astype(np.int64) - shares.west // SPACING
    i = below.astype(np.int64) - shares.south // SPACING
    rows, columns = shares.percent.shape
    inside = (i >= 0) & (j >= 0) & (i < rows - 1) & (j < columns - 1)
    i, j = np.where(inside, i, 0), np.where(inside, j, 0)
    corners = [shares.percent[i + a, j + b] for a, b in ((0, 0), (0, 1), (1, 0), (1, 1))]
    known = inside.copy()
    for each in corners:
        known &= each != UNKNOWN
    first, second, third, fourth = (each.astype(np.float64) for each in corners)
    found = (first * (1 - across) + second * across) * (1 - up) + (
        third * (1 - across) + fourth * across
    ) * up
    return np.where(known, found / 100, np.nan)


def track_pieces(
    track: shapely.LineString,
    width: float,
    others: Sequence[shapely.Geometry],
    shares: Shares,
    options: Wear,
) -> list[Piece]:
    """Cut a track into pieces of about a length, and measure how wide the bare ground on each is.

    Across the track, whatever is barer than the land beside it counts, apart from what is nearer
    to another way. Each piece then takes the median of itself and its neighbours along the track.
    """
    points = shapely.get_coordinates(track)
    steps = np.sqrt(((points[1:] - points[:-1]) ** 2).sum(axis=1))
    distance = np.concatenate([[0.0], np.cumsum(steps)])
    length = float(distance[-1])
    count = max(1, round(length / options.piece))
    edges = [length * each / count for each in range(count + 1)]

    def place(at: Floats) -> Floats:
        return np.stack([np.interp(at, distance, each) for each in points.T], axis=1)

    measured = [
        _bare_width(place, start, end, track, others, shares, options)
        for start, end in pairwise(edges)
    ]
    found = []
    for index, (start, end) in enumerate(pairwise(edges)):
        near = [each for each in measured[max(0, index - 1) : index + 2] if each is not None]
        bare = float(np.median(near)) if near else None
        inner = points[(distance > start) & (distance < end)]
        line = shapely.LineString(np.concatenate([place(np.array([start])), inner,
                                                  place(np.array([end]))]))  # fmt: skip
        found.append(Piece(line, drawn_width(bare, width, options), bare))
    return found


def outlines(pieces: Sequence[Piece], options: Wear) -> list[shapely.Geometry]:
    """The ground that the pieces of a track cover. A wide piece tapers towards a narrower one."""
    found: list[shapely.Geometry] = []
    for index, piece in enumerate(pieces):
        length = piece.line.length
        reach = min(options.taper, length / 2)
        start, end = 0.0, length
        if index and pieces[index - 1].width < piece.width:
            start = reach
            found.append(_taper(piece, 0.0, start, pieces[index - 1].width))
        if index + 1 < len(pieces) and pieces[index + 1].width < piece.width:
            end = length - reach
            found.append(_taper(piece, length, end, pieces[index + 1].width))
        middle = piece.line if (start, end) == (0, length) else substring(piece.line, start, end)
        found.append(middle.buffer(piece.width / 2))
    return found


def stop_at_roads(
    outlines: Sequence[shapely.Geometry],
    track: shapely.Geometry,
    roads: Sequence[shapely.Geometry],
) -> list[shapely.Geometry]:
    """Take off what is across a road that a track only joins.

    The end of a wide track is round and wider than the road, so it would come out on the far side.
    """
    if not roads:
        return list(outlines)
    cut = shapely.union_all(roads).buffer(0.01)
    found: list[shapely.Geometry] = []
    for outline in outlines:
        parts = shapely.get_parts(outline.difference(cut))
        kept = [each for each in parts if each.intersection(track).length > 0.5]
        found += kept or [outline]
    return found


def _taper(piece: Piece, narrow: float, wide: float, width: float) -> shapely.Geometry:
    """From the width of a neighbour at one distance along a piece to its own at another."""
    ends = [
        piece.line.interpolate(at).buffer(each / 2)
        for at, each in ((narrow, width), (wide, piece.width))
    ]
    return shapely.union_all(ends).convex_hull


def drawn_width(bare: float | None, width: float, options: Wear) -> float:
    """A width in steps, from that of the class to the most there may be."""
    if bare is None:
        return width
    stepped = options.step * float(np.floor(bare / options.step + 0.5))
    return max(width, min(stepped, options.most)) if stepped > width else width


def _bare_width(
    place: Callable[[Floats], Floats],
    start: float,
    end: float,
    track: shapely.LineString,
    others: Sequence[shapely.Geometry],
    shares: Shares,
    options: Wear,
) -> float | None:
    """Metres of bare ground across a piece, or None if too much there is unknown."""
    count = max(1, round((end - start) / options.along))
    at = start + (np.arange(count) + 0.5) * (end - start) / count
    middle = place(at)
    ahead = place(at + options.along) - place(at - options.along)
    size = np.sqrt((ahead**2).sum(axis=1, keepdims=True))
    ahead = np.divide(ahead, size, out=np.zeros_like(ahead), where=size > 0)
    offsets = np.arange(-options.beside[1], options.beside[1] + 1, 2.0)
    eastings = middle[:, :1] - ahead[:, 1:] * offsets
    northings = middle[:, 1:] + ahead[:, :1] * offsets
    found = _at(shares, eastings, northings)
    within = np.abs(offsets) <= options.aside
    enough = np.isfinite(found).sum(axis=0) * 2 >= count
    if not enough[within].all():
        return None
    profile = np.array([
        float(np.median(line[np.isfinite(line)])) if some else np.nan
        for line, some in zip(found.T, enough, strict=True)
    ])  # fmt: skip
    beside = profile[(np.abs(offsets) >= options.beside[0]) & enough]
    land = float(np.percentile(beside, 25)) if beside.size else 0.0
    if land >= 1:
        return None
    mine = np.ones(int(within.sum()))
    if others:
        points = shapely.points(eastings[:, within], northings[:, within])
        away = np.min([shapely.distance(each, points) for each in others], axis=0)
        mine = (away >= shapely.distance(track, points) - options.nearer).mean(axis=0)
    bare = np.maximum(profile[within] - land, 0) / (1 - land)
    total = 0.0
    for share, part in zip(bare.tolist(), mine.tolist(), strict=True):
        total += share * part * 2.0
    return total


# Worn ground.


def disc(radius: float) -> list[tuple[int, int]]:
    """Steps to every value within a distance of one."""
    most = int(radius // SPACING) + 1
    return [
        (row, column)
        for row in range(-most, most + 1)
        for column in range(-most, most + 1)
        if (row * row + column * column) * CELL <= radius * radius
    ]


def grow(mask: Mask, steps: Sequence[tuple[int, int]]) -> Mask:
    """Everything that is some steps from what is in a mask."""
    edge = max(max(map(abs, step)) for step in steps)
    padded = np.pad(mask, edge)
    rows, columns = mask.shape
    found = np.zeros_like(mask)
    for row, column in steps:
        found |= padded[edge - row : edge - row + rows, edge - column : edge - column + columns]
    return found


def worn_shares(shares: Shares, tracks: Sequence[shapely.Geometry], options: Wear) -> Whole:
    """The share of worn ground that is bare, in percent, and 0 everywhere else.

    Worn ground is where a disc fits into ground that is at least half bare, near a track or joined
    to such a place by more of the same. Everything here looks a fixed distance away, so that it is
    the same from any tile.
    """
    bare = (shares.percent != UNKNOWN) & (shares.percent >= options.least)
    steps = disc(options.disc)
    worn = grow(~grow(~bare, steps), steps)
    reached = worn & shares.burn([each.buffer(options.from_track) for each in tracks])
    for _ in range(int(options.joined // SPACING)):
        reached = worn & grow(reached, disc(SPACING))
    near = grow(reached, disc(options.spread)) & (shares.percent != UNKNOWN)
    return np.where(near, shares.percent, 0).astype(np.int64)


def spread_out(tile: Tile, percent: Whole, edge: int, box: Box) -> Whole:
    """Shares at the samples of a box, in parts of 2,500, from between the four values around each.

    `edge` is how many values there are around the tile.
    """
    whole = tile_box(tile)
    row, column = (
        first + np.arange(count) - 2
        for first, count in (
            (box.south - whole.south, box.rows),
            (box.west - whole.west, box.columns),
        )
    )
    i, up, j, across = row // 5 + edge, row[:, None] % 5, column // 5 + edge, column % 5
    south, north = (
        percent[np.ix_(at, j)] * (5 - across) + percent[np.ix_(at, j + 1)] * across
        for at in (i, i + 1)
    )
    found: Whole = south * (5 - up) + north * up
    return found


def noise(box: Box, scales: Mapping[int, float]) -> Floats:
    """Repeatable noise, mostly from -1 to 1, that depends only on where a sample is."""
    total = np.zeros((box.rows, box.columns))
    for size, weight in scales.items():
        row, column = (
            first + np.arange(count)
            for first, count in ((box.south, box.rows), (box.west, box.columns))
        )
        i, j = row // size, column // size
        up, across = (row % size / size)[:, None], column % size / size
        up, across = up * up * (3 - 2 * up), across * across * (3 - 2 * across)
        corners = [_random(i + a, j + b, size) for a, b in ((0, 0), (0, 1), (1, 0), (1, 1))]
        south = corners[0] * (1 - across) + corners[1] * across
        north = corners[2] * (1 - across) + corners[3] * across
        total += weight * (south * (1 - up) + north * up)
    return total


def _random(rows: Whole, columns: Whole, salt: int) -> Floats:
    """From -1 to 1, by mixing the bits of where each place in a grid is."""
    mixed = (
        rows.astype(np.uint64)[:, None] * np.uint64(0x9E3779B97F4A7C15)
        ^ columns.astype(np.uint64)[None, :] * np.uint64(0xC2B2AE3D27D4EB4F)
        ^ np.uint64(salt * 0x165667B19E3779F9 % 2**64)
    )
    for shift in (30, 27):
        mixed = (mixed ^ (mixed >> np.uint64(shift))) * np.uint64(0xBF58476D1CE4E5B9)
    return ((mixed ^ (mixed >> np.uint64(31))) >> np.uint64(12)).astype(np.float64) / 2**51 - 1


def _around(values: Whole, reach: int) -> Whole:
    """Sums over a square that reaches this far each way. Smaller than the values by as much."""
    size = 2 * reach + 1
    for axis in (0, 1):
        total = np.cumsum(values, axis=axis)
        total = np.insert(total, 0, 0, axis=axis)
        length = total.shape[axis]
        values = np.take(total, range(size, length), axis) - np.take(
            total, range(length - size), axis
        )
    return values


def likely(ground: Floats, box: Box, options: Wear) -> tuple[Floats, Mask]:
    """Where in worn ground the bare parts would be first, and which samples have ground.

    Ruts and hollows go before humps, level ground before banks, and noise does the rest. `ground`
    reaches `window + 1` samples further than the box. Heights are taken in whole millimetres, so
    that sums over a window do not depend on where the array starts.
    """
    there = np.isfinite(ground)
    metres = np.where(there, ground, 0)
    millimetres, count = np.rint(metres * 1000).astype(np.int64), there.astype(np.int64)
    wide = _around(millimetres, options.window) / np.maximum(_around(count, options.window), 1)
    close = _around(millimetres, 1) / np.maximum(_around(count, 1), 1)
    inner = close[options.window - 1 : 1 - options.window, options.window - 1 : 1 - options.window]
    low = np.clip((wide - inner)[1:-1, 1:-1] / (options.rut * 1000), -1, 1)
    east = (inner[1:-1, 2:] - inner[1:-1, :-2]) / 2000
    north = (inner[2:, 1:-1] - inner[:-2, 1:-1]) / 2000
    steep = np.minimum(np.sqrt(east * east + north * north) / options.bank, 1)
    score = options.relief * low - options.slope * steep + noise(box, dict(options.noise))
    edge = options.window + 1
    return score, there[edge:-edge, edge:-edge]


def place(share: Whole, score: Floats, there: Mask, options: Wear) -> Mask:
    """Which samples are bare: in any window, the likeliest, and as many as its share says.

    `score` and `there` reach `window` samples further than `share`.
    """
    levels = 64
    rank = np.floor(np.clip((score + 1.5) / 3, 0, 0.999) * levels).astype(np.int64)
    rank = np.where(there, rank, -1)
    edge = options.window
    mine = rank[edge:-edge, edge:-edge]
    count = _around(there.astype(np.int64), edge)
    bare = np.zeros(share.shape, dtype=np.bool_)
    better = np.zeros(share.shape, dtype=np.int64)
    for level in range(levels - 1, -1, -1):
        same = _around((rank == level).astype(np.int64), edge)
        here = mine == level
        bare |= here & ((2 * better + same) * 1250 < share * count)
        better += same
    return bare


def _widened(box: Box, edge: int) -> Box:
    return Box(box.west - edge, box.south - edge, box.columns + 2 * edge, box.rows + 2 * edge)


def worn_ground(
    tile: Tile,
    shares: Shares,
    tracks: Sequence[shapely.Geometry],
    terrain: Mosaic,
    options: Wear,
) -> tuple[Mask, Whole]:
    """Which samples of a tile are worn bare, and the shares of worn ground that they come from."""
    percent = worn_shares(shares, tracks, options)
    edge = (tile.easting - shares.west) // SPACING
    whole = tile_box(tile)
    bare = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.bool_)
    size = 250
    for row, column in product(range(0, TILE_SIZE, size), repeat=2):
        box = Box(whole.west + column, whole.south + row, size, size)
        share = spread_out(tile, percent, edge, box)
        if not share.any():
            continue
        around = _widened(box, options.window)
        ground = terrain.read(_widened(around, options.window + 1)).astype(np.float64)
        bare[box.within(whole)] = place(share, *likely(ground, around, options), options)
    return bare, percent


# What the map does not explain.


@dataclass(frozen=True)
class Unexplained:
    """Ground that looks bare, with no way on the map that it could be."""

    # `line` if it is long and narrow, and otherwise `patch`.
    kind: str
    shape: shapely.Polygon
    length: float
    width: float
    # The mean share in it, in percent.
    bare: int


def unexplained(
    tile: Tile,
    shares: Shares,
    ways: Sequence[shapely.Geometry],
    worn: Whole,
    options: Wear,
) -> list[Unexplained]:
    """What to look at by hand, out of what is in a tile."""
    known = shares.percent != UNKNOWN
    bare = known & (shares.percent >= options.listed) & (worn == 0)
    bare &= ~shares.burn([each.buffer(options.from_way) for each in ways])
    found = []
    for outline, _ in shapes(
        bare[::-1].astype(np.uint8), mask=bare[::-1], connectivity=8, transform=shares.transform
    ):
        shape = shapely.geometry.shape(outline)
        east_of, north_of = tables.middle(shape)
        west, south, east, north = tile.bounds
        if not (west <= east_of < east and south <= north_of < north):
            continue
        # The sides of a rectangle with the same area and the same length of edge.
        half = shape.simplify(SPACING).length / 2
        length = (half + max(half * half - 4 * shape.area, 0) ** 0.5) / 2
        width = shape.area / length
        line = length >= options.longest and length >= options.narrow * width
        if not line and shape.area < options.patch:
            continue
        mean = float(shares.percent[shares.burn([shape])].mean())
        kind = "line" if line else "patch"
        found.append(Unexplained(kind, shape, length, width, round(mean)))
    return sorted(found, key=lambda each: (each.kind, -each.shape.area, each.shape.bounds))
