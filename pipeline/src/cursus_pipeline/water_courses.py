"""Rivers, streams and ponds: where each runs, and how high its water is all the way along.

The lidar has the surface of wide water to a centimetre or two, and the bottom of a narrow channel
or a dry one. It also has the bridges over them, and what hangs over the banks. So the height of the
water is the lowest ground across each stretch of the mapped line, without humps and pits that are
short, and then made to fall all the way downstream.

It is worked out for the whole area at once, as a river only falls all the way if all of it is
looked at together. `waters` then lays it on the lattice.
"""

import json
from collections import defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import heights, rasters, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.decks import DITCHES
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Observation
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain_edits import shaped_key
from cursus_pipeline.tiles import Tile

type Metres = NDArray[np.float64]
type Place = tuple[int, int]


@dataclass(frozen=True)
class Flow:
    """How water is found and laid out. In metres. All provisional."""

    # Distance between stations along a line.
    step: float = 2.0
    # How far to the side of a mapped line its channel may be.
    aside: int = 5
    # Ground this little above the lowest across a channel is also under the water.
    within: float = 0.12
    # How wide a channel without a mapped outline may be, by the map's word for it.
    widths: Mapping[str, tuple[float, float]] = field(
        default_factory=lambda: {
            "river": (2.5, 12.0),
            "canal": (8.0, 12.0),
            "stream": (1.6, 4.0),
            "ditch": (1.2, 2.0),
            "drain": (1.2, 2.0),
            # Whatever the map calls it: the valley floor is as flat as the water is.
            "winterbourne": (1.6, 4.5),
        }
    )
    # A hump along the channel that is no longer than this is something over it, and a pit that is
    # no longer than this is a hole.
    hump: float = 36.0
    pit: float = 10.0
    # The fall of a ditch, as a share of its length, beyond which it holds no water.
    steepest_ditch: float = 0.01
    # How much higher the water is than the lowest ground.
    above: float = 0.03
    # How deep the bed is made where the lidar does not show it deeper: in the middle, by the width
    # of the channel, and next to the bank.
    deepest: float = 0.9
    share: float = 0.07
    shallowest: float = 0.22
    edge: float = 0.12
    slope: float = 0.45
    # How much higher than the water the ground beside it has to be.
    bank: float = 0.06
    # Samples beyond the channel that have a height too, so that the surface goes into the bank.
    margin: int = 2
    # Depth of a ford.
    ford: float = 0.1
    # What share of the ground in a pond is below its surface, if all of it is taken as it is.
    pond: float = 30.0
    # Water that is only on the map of land cover, which is of squares of 10 m, counts if it is at
    # least this large, in square metres, and the lidar has it this flat from side to side.
    least: float = 300.0
    flat: float = 0.15

    def params(self) -> dict[str, Json]:
        found: dict[str, Json] = {name: value for name, value in asdict(self).items()
                                  if name != "widths"}  # fmt: skip
        return {**found, "widths": {name: list(each) for name, each in self.widths.items()}}


FLOW = Flow()
# Winterbournes: rivers whose upper parts run in winter and spring, and are dry by late summer.
# Whatever flows into one is one too.
WINTERBOURNES = frozenset({"River Till"})
STILL, STEADY, SEASONAL = "still", "steady", "seasonal"
RUNNING = frozenset({"river", "stream", "canal"})


@dataclass(frozen=True)
class Course:
    """A river or a stream between two places where others join it, from its source downwards."""

    id: str
    name: str | None
    kind: str
    # Whether it always runs, or only for some of the year.
    flow: str
    # Each is an easting, a northing, the height of the water and the width of the channel.
    stations: Metres

    @property
    def line(self) -> shapely.LineString:
        return shapely.LineString(self.stations[:, :2])


@dataclass(frozen=True)
class Body:
    """Water with an outline on the map. `level` is None if it flows, as its courses say then."""

    id: str
    name: str | None
    kind: str
    level: float | None
    outline: shapely.Geometry


@dataclass(frozen=True)
class Waters:
    courses: list[Course]
    bodies: list[Body]

    def write(self, path: Path) -> None:
        record = {
            "courses": [
                {"id": each.id, "name": each.name, "kind": each.kind, "flow": each.flow,
                 "stations": np.round(each.stations, 3).tolist()}
                for each in self.courses
            ],
            "bodies": [
                {"id": each.id, "name": each.name, "kind": each.kind, "level": each.level,
                 "outline": shapely.to_wkt(each.outline, rounding_precision=2)}
                for each in self.bodies
            ],
        }  # fmt: skip
        path.write_bytes(heights.canonical_json(record))

    @classmethod
    def read(cls, path: Path) -> "Waters":
        record = json.loads(path.read_bytes())
        return cls(
            [
                Course(**{**each, "stations": np.array(each["stations"], dtype=np.float64)})
                for each in record["courses"]
            ],
            [
                Body(**{**each, "outline": shapely.from_wkt(each["outline"])})
                for each in record["bodies"]
            ],
        )


# Courses: the lines of rivers and streams, and how high the water is along them.


def _place(point: Iterable[float]) -> Place:
    """What two lines that meet have in common."""
    east, north = point
    return round(east * 100), round(north * 100)


def _chains(lines: Sequence[Observation]) -> list[tuple[Observation, Metres]]:
    """Join lines end to end, as far as the next place where three meet, and split them there.

    A chain is known by the longest line in it.
    """
    meets: defaultdict[Place, int] = defaultdict(int)
    for line in lines:
        points = shapely.get_coordinates(line.geometry)
        for index, point in enumerate(points):
            # An end counts once, and a place along the way has water on both sides.
            meets[_place(point)] += 1 if index in (0, len(points) - 1) else 2
    parts: list[tuple[Observation, list[tuple[float, float]]]] = []
    for line in lines:
        points = [(float(x), float(y)) for x, y in shapely.get_coordinates(line.geometry)]
        piece = [points[0]]
        for index, point in enumerate(points[1:], 1):
            piece.append(point)
            if index == len(points) - 1 or meets[_place(point)] > 2:
                parts.append((line, piece))
                piece = [point]
    starts: defaultdict[Place, list[int]] = defaultdict(list)
    ends: defaultdict[Place, list[int]] = defaultdict(list)
    for number, (_, piece) in enumerate(parts):
        starts[_place(piece[0])].append(number)
        ends[_place(piece[-1])].append(number)

    def follows(place: Place) -> bool:
        return meets[place] == 2 and len(starts[place]) == len(ends[place]) == 1

    found = []
    used: set[int] = set()
    # From every start, and then round what is left, which are rings.
    order = sorted(range(len(parts)), key=lambda each: follows(_place(parts[each][1][0])))
    for first in order:
        if first in used:
            continue
        chain, whole = [first], list(parts[first][1])
        used.add(first)
        while follows(here := _place(whole[-1])) and starts[here][0] not in used:
            chain.append(starts[here][0])
            used.add(chain[-1])
            whole += parts[chain[-1]][1][1:]
        longest = max(chain, key=lambda each: (shapely.LineString(parts[each][1]).length, -each))
        found.append((parts[longest][0], np.array(whole)))
    return found


def _stations(points: Metres, step: float) -> Metres:
    """Evenly spaced places along a line, its two ends among them."""
    line = shapely.LineString(points)
    count = max(2, round(line.length / step) + 1)
    places = shapely.line_interpolate_point(line, np.linspace(0, line.length, count))
    found: Metres = shapely.get_coordinates(places)
    return found


def _across(points: Metres) -> Metres:
    """The direction to the left at each place along a line, smoothed over its neighbours."""
    last = len(points) - 1
    at = np.arange(len(points))
    ahead = points[np.minimum(at + 2, last)] - points[np.maximum(at - 2, 0)]
    size = np.maximum(np.hypot(*ahead.T), 1e-9)
    found: Metres = np.stack([-ahead[:, 1], ahead[:, 0]], axis=1) / size[:, np.newaxis]
    return found


def _sections(points: Metres, sides: Metres, aside: Metres, terrain: Mosaic) -> Metres:
    """The ground across a line, a row for each place along it. Infinite where there is none."""
    found = np.full((len(points), len(aside)), np.inf)
    # A piece at a time, as a long river is in a box that is mostly not river.
    for first in range(0, len(points), 128):
        part = slice(first, first + 128)
        places = points[part, np.newaxis] + aside[:, np.newaxis] * sides[part, np.newaxis]
        box = Box.around((*places.min((0, 1)), *places.max((0, 1))), 1)
        samples = terrain.read(box)
        eastings, northings = box.positions()
        columns = np.rint(places[..., 0] - eastings[0]).astype(int)
        rows = np.rint(places[..., 1] - northings[0]).astype(int)
        metres = samples[rows, columns]
        found[part] = np.where(np.isfinite(metres), metres, np.inf)
    return found


def _follow(sections: Metres, pinned: bool) -> NDArray[np.int64]:
    """The column of each section that the channel is in: the lowest path along them all that does
    not swerve. With `pinned` it starts and ends in the middle."""
    rows, columns = sections.shape
    low = np.min(sections, axis=1, keepdims=True)
    cost = np.where(np.isfinite(low), np.minimum(sections - np.where(np.isfinite(low), low, 0),
                                                 1.0), 0.0)  # fmt: skip
    middle = columns // 2
    cost = cost + 0.004 * np.abs(np.arange(columns) - middle)
    if pinned:
        away = np.minimum(np.arange(rows), np.arange(rows)[::-1])[:, np.newaxis]
        cost = np.where(np.abs(np.arange(columns) - middle) > away, 1e6, cost)
    best = cost[0]
    back = np.zeros((rows, columns), dtype=np.int64)
    for row in range(1, rows):
        # A metre to the side for every two along, at the most.
        options = np.stack([
            np.concatenate([[np.inf], best[:-1]]) + 0.05,
            best,
            np.concatenate([best[1:], [np.inf]]) + 0.05,
        ])  # fmt: skip
        chosen = options.argmin(axis=0)
        back[row] = np.arange(columns) + chosen - 1
        best = options.min(axis=0) + cost[row]
    path = np.zeros(rows, dtype=np.int64)
    path[-1] = int(best.argmin())
    for row in range(rows - 1, 0, -1):
        path[row - 1] = back[row, path[row]]
    return path


def _running(values: Metres, count: int, most: bool) -> Metres:
    """The highest, or the lowest, of each value and those within `count` of it."""
    padded = np.pad(values, count, mode="edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, 2 * count + 1)
    found: Metres = windows.max(axis=1) if most else windows.min(axis=1)
    return found


def clear(low: Metres, options: Flow) -> Metres:
    """Heights along a channel without what is over it, and then without holes."""
    hump, pit = (max(1, round(each / options.step / 2)) for each in (options.hump, options.pit))
    opened = _running(_running(low, hump, most=False), hump, most=True)
    return _running(_running(opened, pit, most=True), pit, most=False)


def _smooth(values: Metres, count: int = 5) -> Metres:
    """A running mean that keeps the two ends, and which never turns a fall into a rise."""
    count = min(count, len(values) - 1)
    before = 2 * values[0] - values[count:0:-1]
    after = 2 * values[-1] - values[-2 : -count - 2 : -1]
    padded = np.concatenate([before, values, after])
    weights = np.full(2 * count + 1, 1 / (2 * count + 1))
    found: Metres = np.convolve(padded, weights, mode="valid")
    found[0], found[-1] = values[0], values[-1]
    return np.minimum.accumulate(found)


def fall(chains: Sequence[tuple[Place, Place, Metres]], options: Flow) -> list[Metres]:
    """Heights of the water along chains that join, which never rise on the way down.

    Each chain is where it starts and ends, and the lowest ground along it. Going down, the water
    can be no higher than anywhere before, and going up, no lower than anywhere after. Where those
    two differ the truth is between them, and so is the result. Chains agree where they meet.
    """
    clean = [clear(low, options) for _, _, low in chains]
    into: defaultdict[Place, list[int]] = defaultdict(list)
    out: defaultdict[Place, list[int]] = defaultdict(list)
    for number, (start, end, _) in enumerate(chains):
        out[start].append(number)
        into[end].append(number)
    order = _downstream(chains, into, out)

    def sweep(names: Iterable[int], lowest: bool) -> tuple[list[Metres], dict[Place, float]]:
        """The lowest so far on the way down, or the highest so far on the way up."""
        pick = np.minimum if lowest else np.maximum
        at: dict[Place, float] = {}
        found: dict[int, Metres] = {}
        for number in names:
            first, last, _ = chains[number]
            if not lowest:
                first, last = last, first
            values = clean[number] if lowest else clean[number][::-1]
            begun = at.get(first, float(values[0]))
            so_far = pick.accumulate(np.concatenate([[begun], values]))[1:]
            found[number] = so_far if lowest else so_far[::-1]
            # Where there are several ways down from a place, the water goes by the lowest.
            at[last] = float(min(at.get(last, so_far[-1]), so_far[-1]))
            at.setdefault(first, begun)
        return [found[number] for number in range(len(chains))], at

    down, low_at = sweep(order, lowest=True)
    up, high_at = sweep(order[::-1], lowest=False)
    meets = {place: (low_at[place] + high_at[place]) / 2 for place in low_at}
    for number in order:
        # A side channel that only goes up hill ends no higher than it starts.
        start, end, _ = chains[number]
        meets[end] = min(meets[end], meets[start])
    found = []
    for number, (start, end, _) in enumerate(chains):
        values = (down[number] + up[number]) / 2
        values[0], values[-1] = meets[start], meets[end]
        found.append(_smooth(np.minimum.accumulate(np.maximum(values, values[-1]))))
    return found


def _downstream(
    chains: Sequence[tuple[Place, Place, Metres]],
    into: Mapping[Place, Sequence[int]],
    out: Mapping[Place, Sequence[int]],
) -> list[int]:
    """Chains in an order in which each comes after all that flow into it. Where the map has water
    going round in a ring, that is broken somewhere."""
    waiting = {number: len(into.get(start, ())) for number, (start, _, _) in enumerate(chains)}
    order: list[int] = []
    ready = [number for number, count in waiting.items() if not count]
    while waiting:
        if not ready:
            ready = [min(waiting, key=lambda each: (waiting[each], each))]
        number = ready.pop()
        if waiting.pop(number, None) is None:
            continue
        order.append(number)
        for after in out.get(chains[number][1], ()):
            if after in waiting:
                waiting[after] -= 1
                if waiting[after] <= 0:
                    ready.append(after)
    return order


def find_waters(
    rows: Iterable[Observation], terrain: Mosaic, options: Flow = FLOW
) -> tuple[Waters, dict[str, Json]]:
    """Every course and body of water, given what maps have of them, and what to record."""
    lines: dict[str, Observation] = {}
    areas: dict[str, Observation] = {}
    for row in rows:
        if row.class_ == "water.line" and row.tags.get("waterway") in RUNNING | DITCHES:
            lines[row.obs_id] = row
        elif row.class_ in ("water.area", "cover.water"):
            areas[row.obs_id] = row
    reach = options.aside + 6
    aside = np.arange(-reach, reach + 1, dtype=np.float64)
    near = slice(6, -6)
    chains, turned, dry = [], [], []
    for row, points in _chains([lines[name] for name in sorted(lines)]):
        places = _stations(points, options.step)
        sides = _across(places)
        sections = _sections(places, sides, aside, terrain)
        known = np.isfinite(sections[:, near]).any(axis=1)
        if known.sum() < 2:
            continue
        path = _follow(sections[:, near], pinned=True) + 6
        columns = np.clip(path[:, np.newaxis] + np.array([-1, 0, 1]), 0, len(aside) - 1)
        low = np.take_along_axis(sections, columns, axis=1).min(axis=1)
        known = np.isfinite(low)
        if known.sum() < 2:
            continue
        # Only what is on the terrain counts, and it is taken to be all in one piece.
        first, last = np.flatnonzero(known)[[0, -1]]
        part = slice(int(first), int(last) + 1)
        low = np.interp(np.arange(len(low)), np.flatnonzero(known), low[known])[part]
        places, sides, sections, path = places[part], sides[part], sections[part], path[part]
        drop = float(
            np.median(low[: max(1, len(low) // 8)]) - np.median(low[-(len(low) // 8 + 1) :])
        )
        kind, length = str(row.tags["waterway"]), (len(low) - 1) * options.step
        if kind in DITCHES and abs(drop) > options.steepest_ditch * length:
            dry.append(row.obs_id)
            continue
        centres = places + aside[path][:, np.newaxis] * sides
        if drop < -0.5 and kind != "canal":
            turned.append(row.obs_id)
            centres, low = centres[::-1], low[::-1]
            sections, path, places = sections[::-1], path[::-1], places[::-1]
        if row.tags.get("name") in WINTERBOURNES:
            kind = "winterbourne"
        chains.append((row, places, centres, low, _wide(sections, path, low, kind, options)))

    ends = [(_place(places[0]), _place(places[-1]), low) for _, places, _, low, _ in chains]
    levels = fall(ends, options)
    seasonal = _above(ends, [row.tags.get("name") in WINTERBOURNES for row, *_ in chains])
    courses = [
        Course(
            id=row.obs_id,
            name=row.tags.get("name"),
            kind=str(row.tags["waterway"]),
            flow=SEASONAL if dries else STEADY,
            stations=np.column_stack([centres, level + options.above, wide]),
        )
        for (row, _, centres, _, wide), level, dries in zip(chains, levels, seasonal, strict=True)
    ]
    bodies = find_bodies([areas[name] for name in sorted(areas)], courses, terrain, options)
    return Waters(courses, bodies), {
        "courses": len(courses),
        "kilometres": round(sum(each.line.length for each in courses) / 1000, 1),
        "bodies": len(bodies),
        "turned": list(turned),
        "dry": list(dry),
        # How far the water is from the lowest ground that was found, where the two differ most.
        "moved": {
            row.obs_id: round(float(np.abs(level - low).max()), 2)
            for (row, _, _, low, _), level in zip(chains, levels, strict=True)
        },
    }


def _above(chains: Sequence[tuple[Place, Place, Metres]], chosen: Sequence[bool]) -> list[bool]:
    """Some chains, and all that flow into them."""
    found = list(chosen)
    into: defaultdict[Place, list[int]] = defaultdict(list)
    for number, (_, end, _) in enumerate(chains):
        into[end].append(number)
    ready = [number for number, each in enumerate(chosen) if each]
    while ready:
        for number in into[chains[ready.pop()][0]]:
            if not found[number]:
                found[number] = True
                ready.append(number)
    return found


def _wide(
    sections: Metres, path: NDArray[np.int64], low: Metres, kind: str, options: Flow
) -> Metres:
    """How wide the channel is at each place: how much of the section is as low as the water."""
    under = sections <= (low + options.within)[:, np.newaxis]
    columns = np.arange(sections.shape[1])
    wide = np.zeros(len(path))
    for side in (-1, 1):
        # Out from the middle until the first that is not.
        beyond = (columns - path[:, np.newaxis]) * side
        stopped = np.where(~under & (beyond > 0), beyond, sections.shape[1])
        wide += stopped.min(axis=1) - 0.5
    least, most = options.widths[kind]
    count = min(15, len(wide) // 2)
    padded = np.pad(np.clip(wide, least, most), count, mode="edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, 2 * count + 1)
    found: Metres = np.median(windows, axis=1)
    return found


def find_bodies(
    areas: Sequence[Observation], courses: Sequence[Course], terrain: Mosaic, options: Flow
) -> list[Body]:
    """Outlines on the map, with a level for those that no course goes through."""
    found: list[Body] = []
    mapped = [each for each in areas if each.class_ == "water.area"]
    known = shapely.union_all([each.geometry for each in mapped])
    lines = shapely.STRtree([each.line for each in courses])
    for row in (*mapped, *(each for each in areas if each.class_ != "water.area")):
        outline = row.geometry
        if row.class_ != "water.area":
            # The map of land cover adds what the other lacks.
            outline = outline.difference(known.buffer(2))
            outline = shapely.union_all(
                [each for each in tables.polygons(outline) if each.area >= options.least]
            )
        outline = shapely.union_all([
            each for each in tables.polygons(outline)
            if row.class_ == "water.area" or _spread(each, terrain) <= options.flat
        ])  # fmt: skip
        if outline.is_empty:
            continue
        through = [
            courses[each] for each in sorted(lines.query(outline, "intersects").tolist())
            if courses[each].line.intersection(outline).length > 10
        ]  # fmt: skip
        kind = str(row.tags.get("water") or ("river" if through else "pond"))
        name = row.tags.get("name") or next((each.name for each in through), None)
        if through:
            found.append(Body(row.obs_id, name, kind, None, outline))
            continue
        for part in tables.polygons(outline):
            box = Box.around(part.bounds)
            inside = shapely.contains_xy(part, *np.meshgrid(*box.positions()))
            metres = terrain.read(box)[inside]
            if (metres := metres[np.isfinite(metres)]).size:
                level = float(np.percentile(metres, options.pond)) + options.above
                found.append(Body(row.obs_id, name, kind, round(level, 3), part))
    return found


def _spread(shape: shapely.Polygon, terrain: Mosaic) -> float:
    """How far apart most of the heights in a shape are."""
    box = Box.around(shape.bounds)
    metres = terrain.read(box)[shapely.contains_xy(shape, *np.meshgrid(*box.positions()))]
    metres = metres[np.isfinite(metres)]
    return float(np.subtract(*np.percentile(metres, [85, 15]))) if metres.size else np.inf


def courses_key(reconstruction: str) -> str:
    return f"work/reconstruct/reconstruction={reconstruction}/waters/courses.json"


def courses_task(
    reconstruction: str,
    tiles: Collection[Tile],
    mapped: Mapping[str, str],
    options: Flow = FLOW,
) -> Task:
    """Find all the water there is. `mapped` are the `touches` tables of what maps it, by name."""
    shaped = {tile: f"shaped_{tile.ea_name.lower()}" for tile in sorted(tiles)}

    def run(context: TaskContext) -> dict[str, Json]:
        rows = tables.read_all(map(context.input, mapped), Observation)
        with Mosaic({tile: context.input(name) for tile, name in shaped.items()}) as terrain:
            found, details = find_waters(rows, terrain, options)
        found.write(context.output(courses_key(reconstruction)))
        return details

    return Task(
        name="reconstruct-courses",
        version="1",
        scope={"reconstruction": reconstruction},
        params=options.params(),
        inputs={
            **mapped,
            **{name: shaped_key(reconstruction, tile) for tile, name in shaped.items()},
        },
        outputs=[courses_key(reconstruction)],
        run=run,
        modules=[heights, rasters, tables, tile_grid],
    )


# The water near a place.


@dataclass(frozen=True)
class Channels:
    """The ground that water covers, and how high the water is at any place near it."""

    waters: Waters

    def near(self, area: shapely.Polygon) -> "list[Channel]":
        """Each stretch of water that reaches an area."""
        found = []
        bodies = [each for each in self.waters.bodies if each.outline.intersects(area)]
        outlined = shapely.union_all([each.outline for each in bodies if each.level is None])
        for body in bodies:
            if body.level is not None:
                found.append(Channel(body.id, body.name, body.kind, STILL, body.outline, None,
                                     body.level))  # fmt: skip
        for course in self.waters.courses:
            line = course.line
            if not shapely.dwithin(line, area, 40):
                continue
            shape = _ribbon(course.stations)
            wide = [each.outline for each in bodies
                    if each.level is None and line.intersects(each.outline)]  # fmt: skip
            if wide:
                # The outline on the map is better than what the section shows, where there is one.
                shape = shapely.union_all([shape.difference(outlined.buffer(1.5)), *wide,
                                           shape.intersection(outlined)])  # fmt: skip
                shape = shape.buffer(1, join_style="mitre").buffer(-1, join_style="mitre")
            found.append(Channel(course.id, course.name, course.kind, course.flow, shape,
                                 course.stations, None))  # fmt: skip
        return [each for each in found if each.shape.intersects(area)]


@dataclass(frozen=True)
class Channel:
    id: str
    name: str | None
    kind: str
    flow: str
    shape: shapely.Geometry
    # As those of a course, or None for still water, which has a level instead.
    stations: Metres | None
    level: float | None

    def at(self, points: Metres) -> tuple[Metres, Metres, Metres]:
        """The height of the water at each place, which way it runs there, and how far the place is
        from the course."""
        if self.stations is None:
            still = np.full(len(points), float(self.level or 0))
            return still, np.zeros((len(points), 2)), np.zeros(len(points))
        ends = self.stations[:, :2]
        starts, runs = ends[:-1], np.diff(ends, axis=0)
        pieces = shapely.linestrings(np.stack([starts, ends[1:]], axis=1))
        tree = shapely.STRtree(pieces)
        nearest = tree.query_nearest(shapely.points(points), all_matches=False)[1]
        size = np.maximum((runs[nearest] ** 2).sum(axis=1), 1e-9)
        share = np.clip(((points - starts[nearest]) * runs[nearest]).sum(axis=1) / size, 0, 1)
        metres = self.stations[nearest, 2] * (1 - share) + self.stations[nearest + 1, 2] * share
        away = shapely.distance(pieces[nearest], shapely.points(points))
        # Over a few stations, so that it turns gently.
        first, last = (np.clip(nearest + by, 0, len(ends) - 1) for by in (-3, 4))
        ahead = ends[last] - ends[first]
        return metres, ahead / np.maximum(np.hypot(*ahead.T), 1e-9)[:, np.newaxis], away


def level_at(channels: Sequence[Channel], points: Metres) -> Metres:
    """The height of the water at each place, by whichever course is nearest. Several can share an
    outline, as above and below a weir, where the water is at different heights."""
    found = [channel.at(points) for channel in channels]
    nearest = np.argmin([away for _, _, away in found], axis=0)
    levels: Metres = np.array([level for level, _, _ in found])[nearest, np.arange(len(points))]
    return levels


def _ribbon(stations: Metres) -> shapely.Geometry:
    """The ground that a line covers, given its width at each place."""
    pieces = shapely.linestrings(np.stack([stations[:-1, :2], stations[1:, :2]], axis=1))
    halves = (stations[:-1, 3] + stations[1:, 3]) / 4
    return shapely.union_all(shapely.buffer(pieces, halves))
