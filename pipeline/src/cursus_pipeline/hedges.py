"""Hedges: long thin strips of low vegetation in the canopy height model.

A strip is found by looking along lines in every direction. In a hedge there is vegetation for most
of the way along, and little a few metres to each side. What is found is thinned to lines, which
are joined where a hedge passes under a tree that stands in it, and measured.

The work is done in cells of a fixed grid, each from its own samples and a margin around it, and
lines are cut at the edges of cells. So a hedge is the same whichever tile it is found from.

Walls, fences and overgrown banks of about the same size look much the same, so what is found is
inferred and no more. `tests/fixtures/hedge-checks.json` has what was really there, out of
photographs, in 104 places beside public roads.
"""

from collections.abc import Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass
from itertools import pairwise

import numpy as np
import shapely
import shapely.ops
from numpy.typing import NDArray

from cursus_pipeline import canopy as canopies
from cursus_pipeline import rasters, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.rasters import Box, Mosaic, burn, tile_box
from cursus_pipeline.tables import Observation, owner_of
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, TILE_SIZE, Tile

LAYER = "hedges"

type Samples = NDArray[np.float32]
type Mask = NDArray[np.bool_]
# Positions in an array, as row and column, in order along a line.
type Path = NDArray[np.float64]


@dataclass(frozen=True)
class Finder:
    """What counts as a hedge, in metres. All provisional."""

    # Canopy lower than this is not looked at: long grass, crops and noise.
    lowest: float = 0.7
    # The line looked along, in all, and the share of it that must have vegetation.
    reach: int = 6
    along: float = 0.75
    directions: int = 16
    # There must be a distance to each side, out of these, where no more than this share has any.
    beside: tuple[int, ...] = (3, 4, 5)
    clear: float = 0.3
    # Two ends are one hedge if they are this near, or if vegetation goes on between them, as under
    # a tree. They must point at each other to within `turn` degrees.
    gap: float = 3.0
    under: float = 20.0
    covered: float = 0.85
    turn: float = 30.0
    # Anything shorter is a bush, a vehicle or a stretch of something else.
    shortest: float = 25.0
    # Hedges are straight or bend slowly, apart from a corner here and there, and the shrubs of a
    # garden wander. This is the middle turn, in degrees, from each 5 m to the next.
    wander: float = 12.0
    # Side branches shorter than this are bumps.
    spur: float = 6.0
    # The middle width and height of a hedge.
    widest: float = 6.0
    low: float = 0.9
    high: float = 5.5
    # Crowns of separate trees in a row have dips between them. So anything higher than `tall`, by
    # the middle of its highest points, must be at least `even` of that for most of its length.
    tall: float = 3.5
    even: float = 0.7
    # Nothing counts this near a building, which the canopy height model shows too.
    clearance: float = 1.5
    # What is this near the middle of a road is on it: a vehicle, or a branch over it.
    road: float = 1.2
    # Further inside a mapped wood than this is the wood.
    wood: float = 6.0
    # A hedge or a wall on the map, this near, is the same thing.
    mapped: float = 4.0
    # The shortest piece worth keeping of what is left when those are taken away. Anything less is
    # a bush beside a gap. A piece that is as short where a cell ends goes with the rest of it.
    scrap: float = 10.0


FINDER = Finder()
CELL = 1000
# How far beyond a cell is looked at. Whether a line is a hedge goes by all of it that is within.
MARGIN = 50


def _shifted(samples: NDArray[np.float32], down: int, right: int) -> NDArray[np.float32]:
    """An array moved by whole samples, with 0 where there is nothing."""
    result = np.zeros_like(samples)
    rows, columns = samples.shape
    result[max(-down, 0) : rows - max(down, 0), max(-right, 0) : columns - max(right, 0)] = samples[
        max(down, 0) : rows - max(-down, 0), max(right, 0) : columns - max(-right, 0)
    ]
    return result


def strips(vegetation: Mask, options: Finder = FINDER) -> Mask:
    """Where there is vegetation along a line, and little to each side of it."""
    there = vegetation.astype(np.float32)
    found = np.zeros(vegetation.shape, dtype=np.bool_)
    count = 2 * options.reach + 1
    for index in range(options.directions):
        angle = np.pi * index / options.directions
        step = np.array([np.sin(angle), np.cos(angle)])
        side = np.array([step[1], -step[0]])
        # As wide as three samples, so that a line can bend or lie between directions.
        wide = there
        for sign in (-1, 1):
            wide = np.maximum(wide, _shifted(there, *np.rint(sign * side).astype(int).tolist()))

        def along(
            samples: Samples, offset: float = 0, side: Path = side, step: Path = step
        ) -> Samples:
            total = np.zeros_like(samples)
            for distance in range(-options.reach, options.reach + 1):
                place = np.rint(distance * step + offset * side).astype(int)
                total += _shifted(samples, *place.tolist())
            return total / count

        strip = along(wide) >= options.along
        for sign in (-1, 1):
            if not strip.any():
                break
            edge = np.minimum.reduce([along(there, sign * each) for each in options.beside])
            strip &= edge <= options.clear
        found |= strip
    return found


_AROUND = ((-1, 0), (-1, 1), (0, 1), (1, 1), (1, 0), (1, -1), (0, -1), (-1, -1))


def thinned(mask: Mask) -> Mask:
    """A mask reduced to lines one sample wide, by the method of Zhang and Suen (1984)."""
    lines = np.pad(mask, 1).astype(np.uint8)
    changed = True
    while changed:
        changed = False
        for odd in (False, True):
            around = [np.roll(lines, (-down, -right), (0, 1)) for down, right in _AROUND]
            count = np.sum(around, axis=0, dtype=np.uint8)
            turns = np.sum(
                [(one == 0) & (other == 1)
                 for one, other in zip(around, [*around[1:], around[0]], strict=True)],
                axis=0,
            )  # fmt: skip
            north, east, south, west = around[0], around[2], around[4], around[6]
            sides = (
                (north * east * west == 0) & (north * south * west == 0)
                if odd
                else (north * east * south == 0) & (east * south * west == 0)
            )
            gone = (lines == 1) & (count >= 2) & (count <= 6) & (turns == 1) & sides
            if gone.any():
                lines[gone] = 0
                changed = True
    return lines[1:-1, 1:-1] == 1


def paths(lines: Mask) -> list[Path]:
    """The lines of a thinned mask, cut wherever they meet."""
    points = {(int(row), int(column)) for row, column in zip(*np.nonzero(lines), strict=True)}

    def near(point: tuple[int, int]) -> list[tuple[int, int]]:
        row, column = point
        beside = [(row + down, column + right) for down, right in _AROUND[::2]]
        found = [each for each in beside if each in points]
        # A corner that can be reached by way of a side is not a neighbour of its own.
        for down, right in _AROUND[1::2]:
            corner = row + down, column + right
            if corner in points and not {(row + down, column), (row, column + right)} & points:
                found.append(corner)
        return found

    links = {point: near(point) for point in points}
    seen: set[frozenset[tuple[int, int]]] = set()
    found = []
    ends = sorted(point for point, others in links.items() if len(others) != 2)
    # What is left after following every end is rings.
    for start in [*ends, *sorted(points)]:
        for first in links[start]:
            if frozenset((start, first)) in seen or (
                len(links[start]) == 2 and any(frozenset((start, o)) in seen for o in links[start])
            ):
                continue
            path = [start, first]
            seen.add(frozenset((start, first)))
            while len(links[path[-1]]) == 2 and path[-1] != start:
                ahead = next((o for o in links[path[-1]] if o != path[-2]), None)
                if ahead is None or frozenset((path[-1], ahead)) in seen:
                    break
                seen.add(frozenset((path[-1], ahead)))
                path.append(ahead)
            found.append(np.array(path, dtype=np.float64))
    return found


def _length(path: Path) -> float:
    return float(np.hypot(*np.diff(path, axis=0).T).sum())


def _closed(mask: Mask) -> Mask:
    """A mask with its pinholes filled, which would thin to rings."""

    def spread(samples: Mask) -> Mask:
        wider = np.pad(samples, 1)
        down = wider[:-2] | wider[1:-1] | wider[2:]
        return down[:, :-2] | down[:, 1:-1] | down[:, 2:]

    return ~spread(~spread(mask)) | mask


def _without_spurs(lines: Mask, options: Finder) -> Mask:
    """Lines without the short side branches that bumps on the side of a strip give."""
    kept = lines.copy()
    found = paths(lines)
    ends: dict[tuple[float, float], int] = {}
    for path in found:
        for row, column in (path[0], path[-1]):
            ends[row, column] = ends.get((row, column), 0) + 1
    for path in found:
        free = [ends[row, column] == 1 for row, column in (path[0], path[-1])]
        if sum(free) == 1 and _length(path) < options.spur:
            # The point where it meets the others stays.
            loose = path[:-1] if free[0] else path[1:]
            rows, columns = loose.astype(int).T
            kept[rows, columns] = False
    return thinned(kept)


def _heading(path: Path, last: bool) -> Path:
    """The direction in which a line leaves one of its ends, over its last few metres."""
    inward = path[::-1] if last else path
    away: Path = inward[0] - inward[min(6, len(inward) - 1)]
    return away / max(float(np.hypot(*away)), 1e-9)


def _values(samples: Samples | Mask, points: Path) -> Samples:
    """The nearest samples to some points."""
    rows, columns = np.rint(points).astype(int).T
    inside = (rows >= 0) & (rows < samples.shape[0]) & (columns >= 0)
    inside &= columns < samples.shape[1]
    found = np.zeros(len(points), dtype=np.float32)
    found[inside] = samples[rows[inside], columns[inside]]
    return found


def _between(one: Path, other: Path) -> Path:
    """Points a metre apart or less from one place to another, without the two themselves."""
    count = int(np.ceil(np.hypot(*(other - one))))
    return one + (other - one) * (np.arange(1, count) / max(count, 1))[:, None]


def joined(found: Sequence[Path], vegetation: Mask, options: Finder) -> list[Path]:
    """Lines joined end to end where one hedge goes on, the nearest and straightest first."""
    lines: dict[int, Path] = dict(enumerate(found))
    places = np.array([path[end] for path in found for end in (0, -1)]).reshape(-1, 2)
    headings = np.array([_heading(path, last) for path in found for last in (False, True)])
    headings = headings.reshape(-1, 2)
    near = shapely.STRtree(shapely.points(places)).query(
        shapely.points(places), predicate="dwithin", distance=options.under
    )
    limit = np.cos(np.radians(options.turn))
    wanted = []
    for one, other in near.T.tolist():
        if one >= other or one // 2 == other // 2:
            continue
        across = places[other] - places[one]
        distance = float(np.hypot(*across))
        straight = -float(headings[one] @ headings[other])
        if distance > 2:
            way = across / distance
            straight = min(straight, float(headings[one] @ way), -float(headings[other] @ way))
        if straight < limit:
            continue
        points = _between(places[one], places[other])
        if distance > options.gap and _values(vegetation, points).mean() < options.covered:
            continue
        wanted.append((distance + 10 * (1 - straight), one, other))
    # The line that each end belongs to now, and whether it is its last point.
    used: set[int] = set()
    holder = {index: index for index in lines}
    for _, one, other in sorted(wanted):
        if one in used or other in used:
            continue
        first, second = _holder(holder, one // 2), _holder(holder, other // 2)
        if first == second:
            continue
        used |= {one, other}
        a, b = lines[first], lines.pop(second)
        if np.array_equal(a[0], places[one]):
            a = a[::-1]
        if np.array_equal(b[-1], places[other]):
            b = b[::-1]
        lines[first] = np.concatenate([a, _between(a[-1], b[0]), b])
        holder[second] = first
    return list(lines.values())


def _holder(holder: dict[int, int], index: int) -> int:
    while holder[index] != index:
        index = holder[index]
    return index


def _resampled(path: Path) -> Path:
    """A line with points a metre apart."""
    along = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(path, axis=0).T))])
    places = np.linspace(0, along[-1], max(int(np.rint(along[-1])), 1) + 1)
    return np.stack([np.interp(places, along, path[:, axis]) for axis in (0, 1)], axis=1)


def _smoothed(values: Path, reach: int) -> Path:
    """A moving average, over fewer points towards the ends."""
    result = np.empty_like(values)
    for index in range(len(values)):
        here = min(reach, index, len(values) - 1 - index)
        result[index] = values[index - here : index + here + 1].mean(axis=0)
    return result


def _normals(path: Path) -> Path:
    along = np.gradient(path, axis=0) if len(path) > 2 else np.repeat(np.diff(path, axis=0), 2, 0)
    along = along / np.maximum(np.hypot(*along.T), 1e-9)[:, None]
    return np.stack([-along[:, 1], along[:, 0]], axis=1)


def _across(path: Path, canopy: Samples, reach: float = 4.0) -> tuple[Samples, Path]:
    """The canopy on lines square to a path, a row for each point, and how far off columns are."""
    offsets = np.arange(-reach, reach + 0.25, 0.5)
    places = path[:, None] + _normals(path)[:, None] * offsets[:, None]
    return _values(canopy, places.reshape(-1, 2)).reshape(len(path), -1), offsets


def centred(path: Path, canopy: Samples, options: Finder) -> Path:
    """A line moved onto the middle of its strip."""
    path = _smoothed(_resampled(path), 2)
    rows, offsets = _across(path, canopy, 2.5)
    there = rows >= options.lowest
    middle = (there * offsets).sum(axis=1) / np.maximum(there.sum(axis=1), 1)
    return _smoothed(path + _normals(path) * middle[:, None], 3)


def lengthened(path: Path, vegetation: Mask, options: Finder) -> Path:
    """A line taken on to where the vegetation ends, as strips stop short of that."""
    for last in (False, True):
        end = path[-1] if last else path[0]
        ahead = end + _heading(path, last) * np.arange(1, options.reach + 1)[:, None]
        there = _values(vegetation, ahead) > 0
        count = int(np.argmin(there)) if not there.all() else len(there)
        path = np.concatenate([path, ahead[:count]] if last else [ahead[:count][::-1], path])
    return path


@dataclass(frozen=True)
class Strip:
    """A hedge in an array: points a metre apart, with the width and height of each."""

    path: Path
    width: NDArray[np.float64]
    height: NDArray[np.float64]
    # The middle of its highest points, trees and all, and how high most of them are beside that.
    top: float
    evenness: float


def measured(path: Path, canopy: Samples, options: Finder = FINDER) -> Strip:
    """The width and height along a line. Trees that stand in a hedge are not part of its height."""
    rows, offsets = _across(path, canopy)
    there = rows >= options.lowest
    middle = len(offsets) // 2
    # The run of vegetation about the line, out to the first sample without any on each side.
    right = np.cumprod(there[:, middle:], axis=1).sum(axis=1)
    left = np.cumprod(there[:, middle::-1], axis=1).sum(axis=1)
    width = np.maximum(left + right - 1, 0) * 0.5
    height = rows[:, middle - 2 : middle + 3].max(axis=1).astype(np.float64)
    top = float(np.median(height))
    evenness = float(np.percentile(height, 15)) / max(top, 1e-9)
    return Strip(path, _rolled(width, 50), _rolled(height, 50), top, evenness)


def _rolled(values: NDArray[np.float64], percentile: float, reach: int = 12) -> Path:
    padded = np.pad(values, reach, mode="reflect" if len(values) > reach else "edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, 2 * reach + 1)
    found: Path = np.percentile(windows, percentile, axis=1)
    return found


def wandering(path: Path, step: int = 5) -> float:
    """The middle turn of a line, in degrees, from each few metres of it to the next."""
    legs = np.diff(path[:: max(1, round(step * len(path) / max(_length(path), 1)))], axis=0)
    if len(legs) < 2:
        return 0.0
    headings = np.unwrap(np.arctan2(legs[:, 0], legs[:, 1]))
    return float(np.degrees(np.median(np.abs(np.diff(headings)))))


def find(canopy: Samples, options: Finder = FINDER) -> Iterator[Strip]:
    """The hedges in an array of heights above the ground. What is no hedge should be 0 there."""
    vegetation = canopy >= options.lowest
    if not vegetation.any():
        return
    filled = _closed(vegetation)
    lines = _without_spurs(thinned(_closed(strips(vegetation, options) & filled)), options)
    found = [path for path in paths(lines) if len(path) > 2]
    if not found:
        return
    for path in joined(found, vegetation, options):
        if _length(path) < options.reach:
            continue
        strip = measured(
            lengthened(centred(path, canopy, options), vegetation, options), canopy, options
        )
        if (
            _length(strip.path) >= options.shortest
            and wandering(strip.path) <= options.wander
            and np.median(strip.width) <= options.widest
            and options.low <= np.median(strip.height) <= options.high
            and (strip.top <= options.tall or strip.evenness >= options.even)
        ):
            yield strip


# Observe.


def observations_key(snapshot: str, tile: Tile) -> str:
    """Where a tile's hedges are. `snapshot` is of OpenStreetMap, which says what is no hedge."""
    return f"work/observe/{LAYER}/snapshot={snapshot}/tile={tile.ea_name}/observations.parquet"


def hidden_by(rows: Sequence[Observation], options: Finder) -> list[shapely.Geometry]:
    """Where nothing can be a hedge, or where the map already has one."""
    found = []
    for each in rows:
        if each.role == "way" and each.class_.startswith("way.road."):
            found.append(each.geometry.buffer(options.road))
        elif each.role == "wood":
            found.append(each.geometry.buffer(-options.wood))
        elif each.class_ in ("barrier.hedge", "barrier.wall"):
            found.append(each.geometry.buffer(options.mapped, cap_style="flat"))
    return [each for each in found if not each.is_empty]


def hedges_of(
    tile: Tile, canopy: Mosaic, rows: Sequence[Observation], options: Finder = FINDER
) -> Iterator[tuple[shapely.LineString, Strip]]:
    """The hedges of a tile, cut at the edges of cells, each with the strip that it is part of.

    `rows` are what OpenStreetMap has in the tile and around it.
    """
    roofs = burn(
        tile,
        [(each.geometry.buffer(options.clearance), 1) for each in rows if each.role == "building"],
        MARGIN,
    )
    hidden = np.array(hidden_by(rows, options), dtype=object)
    tree = shapely.STRtree(hidden)
    whole = tile_box(tile)
    for south in range(0, TILE_SIZE, CELL):
        for west in range(0, TILE_SIZE, CELL):
            size = CELL + 2 * MARGIN
            box = Box(whole.west + west - MARGIN, whole.south + south - MARGIN, size, size)
            samples = np.nan_to_num(canopy.read(box), nan=0.0)
            samples[roofs[south : south + size, west : west + size] > 0] = 0
            east, north = AREA_EAST[0] + box.west, AREA_NORTH[0] + box.south
            for strip in find(samples, options):
                # A sample is at the middle of its square.
                line = shapely.LineString(strip.path[:, ::-1] + [east + 0.5, north + 0.5])
                near = hidden[tree.query(line, predicate="intersects")]
                left = line.difference(shapely.union_all(near)) if len(near) else line
                if len(near):
                    parts = [each for each in _lines(left) if each.length >= options.scrap]
                    left = shapely.MultiLineString(parts)
                for piece in _lines(left):
                    for own in split_at_cells(piece, options.scrap):
                        middle = own.interpolate(0.5, normalized=True)
                        if not (east <= middle.x - MARGIN < east + CELL):
                            continue
                        if not (north <= middle.y - MARGIN < north + CELL):
                            continue
                        # With a vertex between its ends, which gets a height of its own.
                        simple = shapely.simplify(own, 0.25)
                        yield shapely.segmentize(simple, simple.length / 1.99), strip


def split_at_cells(line: shapely.LineString, scrap: float) -> list[shapely.LineString]:
    """The parts of a line that are in different cells. One shorter than `scrap` stays with the part
    that it goes on from, so that no hedge ends in a crumb where a cell does."""
    edges = []
    west, south, east, north = line.bounds
    for at in range(int(west // CELL) + 1, int(east // CELL) + 1):
        edges.append(shapely.LineString([(at * CELL, south - 1), (at * CELL, north + 1)]))
    for at in range(int(south // CELL) + 1, int(north // CELL) + 1):
        edges.append(shapely.LineString([(west - 1, at * CELL), (east + 1, at * CELL)]))
    crossed = [
        line.project(shapely.Point(point))
        for edge in edges
        for point in shapely.get_coordinates(line.intersection(edge))
    ]
    places = [0.0]
    for place in sorted(crossed):
        if place - places[-1] >= scrap and line.length - place >= scrap:
            places.append(place)
    places.append(line.length)
    return [
        shapely.ops.substring(line, start, end) for start, end in pairwise(places) if end > start
    ]


def _lines(geometry: shapely.Geometry) -> list[shapely.LineString]:
    found = [each for each in shapely.get_parts(geometry) if each.geom_type == "LineString"]
    return sorted(
        (each for each in found if each.length > 0), key=lambda each: (each.bounds, each.wkb)
    )


def observe_task(
    tile: Tile, surveys: Mapping[Tile, Survey], osm: str, snapshot: str, options: Finder = FINDER
) -> Task:
    """Find the hedges of a tile. `surveys` are those of it and its neighbours that have a canopy
    height model, and `osm` is the key of the tile's `touches` table."""
    names = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(surveys)}
    key = observations_key(snapshot, tile)

    def run(context: TaskContext) -> dict[str, Json]:
        mapped = tables.read(context.input("osm"), Observation)
        found: dict[str, Observation] = {}
        with Mosaic({each: context.input(name) for each, name in names.items()}) as canopy:
            for line, strip in hedges_of(tile, canopy, mapped, options):
                middle = line.interpolate(0.5, normalized=True)
                # Found again in the same place, it is the same hedge.
                name = f"{LAYER}:{round(middle.x, 3):.0f}-{round(middle.y, 3):.0f}"
                while name in found:
                    name += "+"
                found[name] = Observation(
                    obs_id=name,
                    role="barrier",
                    source=LAYER,
                    source_version=str(surveys[tile].year),
                    retrieved=None,
                    observed_from=None,
                    observed_to=None,
                    observed_basis="unknown",
                    class_="barrier.hedge",
                    attrs={
                        "height": round(float(np.median(strip.height)), 1),
                        "width": round(float(np.median(strip.width)), 1),
                    },
                    tags={},
                    nodes=(),
                    geometry=line,
                    owner_tile=owner_of(line).ea_name,
                )
        tables.write(context.output(key), Observation, found.values())
        metres = sum(each.geometry.length for each in found.values())
        return {"hedges": len(found), "metres": round(metres)}

    return Task(
        name="observe-hedges",
        version="2",
        scope={"tile": tile.ea_name, "snapshot": snapshot},
        params=asdict(options),
        inputs={"osm": osm, **{name: canopy_key(surveys[each]) for each, name in names.items()}},
        outputs=[key],
        run=run,
        modules=[canopies, rasters, tables, tile_grid],
    )
