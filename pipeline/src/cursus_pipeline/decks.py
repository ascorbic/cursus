"""Decks: where the survey has taken the bridge out from under a road, and what closes the gap.

The terrain model leaves out bridge decks, so a road that crosses one falls into a trench. This
finds those gaps, and gives each a patch of heights that carries the road straight across. Where
something passes beneath, or the gap is long, the patch is a deck, apart from the ground: `slabs`
makes those. Otherwise the ground is filled.

A gap is looked for along every road and track, on a grid of distances from the way's start. What is
found depends only on the terrain, the surface and the ways within a fixed distance of the place,
so each tile can look for itself at the gaps that touch it, and neighbours find the same ones.

A gap is not taken for a deck because the ground falls away: valleys do that too. Something has to
say that the way is carried across. Either the map does, by a tag on this way or on the one
beneath, or the first returns do, by staying at the level of the road while the ground drops.
"""

from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from types import MappingProxyType
from typing import Any, NamedTuple

import numpy as np
import shapely
from numpy.lib.stride_tricks import sliding_window_view
from numpy.typing import NDArray

from cursus_pipeline import rasters, tables, way_widths
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Deck, Observation, Version, owner_of
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain_edits import shaped_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_widths import Widths, width_of

type Metres = NDArray[np.float64]
type Mask = NDArray[np.bool_]


@dataclass(frozen=True)
class Finding:
    """What counts as a gap, and how it is closed. In metres. All provisional."""

    # A way is in the gap where the ground is more than this below the line of the road.
    below: float = 0.3
    # A gap is at least this deep somewhere, and at most so deep and so long.
    shallowest: float = 0.5
    deepest: float = 15.0
    longest: float = 100.0
    # The limits on the length of one that only the first returns show.
    shortest_unmapped: float = 1.5
    longest_unmapped: float = 40.0
    # The line of the road is a curve through this much of it on each side, or at least so much,
    # leaving out what is next to the gap. What is left over may be this much, as a root mean
    # square, and the curve no steeper than this.
    side: float = 15.0
    least_side: float = 4.0
    beside: float = 1.0
    misfit: float = 0.15
    steepest: float = 0.2
    # First returns are off the ground if they are this far above it, in this share of the gap.
    above: float = 0.4
    clear: float = 0.5
    # They show the deck if they are this near the line in this share of the gap. Without a mapped
    # crossing, the middle one also has to be as near as `level`.
    near: float = 0.35
    mostly: float = 0.7
    # Where they are this near, the deck has their height, and elsewhere that of the line.
    level: float = 0.15
    # How far a gap may be from the crossing that explains it, because maps are not exact.
    astray: float = 15.0
    beyond_bridge: float = 8.0
    # A deck is followed sideways this far from its way, past stretches of this much that are
    # hidden, such as by a hedge in the central reservation.
    widest: float = 30.0
    hidden: int = 3
    # The fill reaches this far beyond the deck's sides, which is a way's shoulder, and blends into
    # the road over this much at its ends.
    shoulder: float = 2.5
    lap: float = 3.0
    # A gap is filled and has no deck if it is no longer than this, and nothing passes beneath, or
    # if it is so shallow that there would be no opening under a deck.
    fill: float = 5.0
    opening: float = 1.0
    # How far the outline of a deck goes on along the road past each end of its gap, so that it
    # covers what distant terrain, drawn with fewer samples, makes of the gap.
    overlap: float = 8.0

    def params(self) -> dict[str, Json]:
        return asdict(self)


FINDING = Finding()

# Distance between samples along a way.
STEP = 0.5
# A way is followed this far beyond each of its ends, along the ways that carry on from it.
BEYOND = 75.0
# The widest dips that are looked for, in turn. The largest are only for mapped crossings.
SCALES = (12.0, 24.0, 48.0, 104.0)
# How far from a gap anything that it depends on can be: terrain, surface or ways.
REACH = 200.0
# How many samples have their heights read at once.
RUN = 128
# How far past the sides of what closes a gap a deck has heights. Its cells are cut to its outline,
# and need all their corners, which are this far out at most.
OVERHANG = 2.0
# Ways are followed this far beyond a tile, so that every road on a deck that touches it is found.
AROUND = 128
# Water that is led past fields. A road goes over it on a pipe or a bank, and not on a bridge.
DITCHES = frozenset({"ditch", "drain"})


def level_of(way: Version) -> float:
    """Which of two ways goes over the other. A tag for the layer counts for more."""
    attrs = way.attrs
    return (
        float(attrs.get("layer") or 0)
        + 0.5 * bool(attrs.get("bridge"))
        - 0.5 * bool(attrs.get("tunnel"))
    )


def can_carry(way: Version) -> bool:
    """Whether a gap in a way is closed. Paths do not shape the ground, so theirs are left."""
    return way.class_ != "way.path" and not way.attrs.get("tunnel")


# Along a way.


class Axis:
    """The line of a way and of those that carry on from it, by distance from the way's start."""

    def __init__(self, way: Version, before: Sequence[Any], after: Sequence[Any]) -> None:
        own = shapely.get_coordinates(way.geometry)
        points = np.array([*before, *own, *after], dtype=np.float64)
        lengths = np.hypot(*np.diff(points, axis=0).T)
        kept = np.concatenate([[True], lengths > 0])
        self.points = points[kept]
        along = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(self.points, axis=0).T))])
        self.along = along - along[int(kept[: len(before) + 1].sum()) - 1]
        self.length = float(way.geometry.length)

    def at(self, along: Metres) -> Metres:
        return np.stack([np.interp(along, self.along, each) for each in self.points.T], axis=-1)

    def across(self, along: Metres) -> Metres:
        """The direction to the left of the way, smoothed over a few metres of a bend."""
        ahead = self.at(along + 2) - self.at(along - 2)
        size = np.sqrt((ahead**2).sum(axis=-1, keepdims=True))
        ahead = np.divide(ahead, size, out=np.zeros_like(ahead), where=size > 0)
        return np.stack([-ahead[..., 1], ahead[..., 0]], axis=-1)

    def beside(self, along: Metres, aside: float) -> Metres:
        return self.at(along) + aside * self.across(along)

    def place(self, points: Metres, first: float, last: float) -> tuple[Metres, Metres]:
        """Where points are along a stretch of the line, and how far to the left of it."""
        inner = self.along[(self.along > first) & (self.along < last)]
        line = shapely.LineString(self.at(np.array([first, *inner, last])))
        along = first + shapely.line_locate_point(line, shapely.points(points))
        offset = points - self.at(along)
        return along, (offset * self.across(along)).sum(axis=-1)


class Ways:
    """Every way near a tile, and how they join."""

    def __init__(self, ways: Iterable[Version]) -> None:
        self.ways = sorted({way.feature: way for way in ways}.values(), key=lambda w: w.feature)
        self.nodes = {way.feature: {node.id for node in way.nodes} for way in self.ways}
        self._ends: dict[str, list[tuple[Version, int]]] = {}
        for way in self.ways:
            if can_carry(way):
                for index, node in enumerate(way.nodes):
                    self._ends.setdefault(node.id, []).append((way, index))
        self._tree = shapely.STRtree([way.geometry for way in self.ways])

    def near(self, shape: shapely.Geometry) -> list[Version]:
        return [self.ways[index] for index in sorted(self._tree.query(shape, "intersects"))]

    def axis(self, way: Version) -> Axis:
        coordinates = shapely.get_coordinates(way.geometry)
        names = [node.id for node in way.nodes]
        after = self._beyond(way, names[-1] if names else None, coordinates[-2:])
        before = self._beyond(way, names[0] if names else None, coordinates[1::-1])
        return Axis(way, before[::-1], after)

    def _beyond(self, way: Version, node: str | None, last: Metres) -> list[tuple[float, float]]:
        """Points past the end of a way: along whichever way goes most nearly straight on, and then
        in a straight line."""
        found: list[tuple[float, float]] = []
        here, heading, left = last[1], last[1] - last[0], BEYOND
        seen = {way.feature}
        while node is not None and left > 0:
            best, straightest = None, 0.7
            for other, index in self._ends.get(node, ()):
                if other.feature in seen:
                    continue
                for step in (1, -1):
                    if not 0 <= index + step < len(other.nodes):
                        continue
                    following = other.nodes[index + step]
                    way_on = np.array([following.easting, following.northing]) - here
                    size = np.sqrt((way_on**2).sum() * (heading**2).sum())
                    straight = float(way_on @ heading / size) if size else -1.0
                    if straight > straightest:
                        best, straightest = (other, index, step), straight
            if best is None:
                break
            other, index, step = best
            seen.add(other.feature)
            while left > 0 and 0 <= index + step < len(other.nodes):
                index += step
                following = other.nodes[index]
                there = np.array([following.easting, following.northing])
                size = float(np.sqrt(((there - here) ** 2).sum()))
                if size:
                    heading, here, left = there - here, there, left - size
                    found.append((float(there[0]), float(there[1])))
            node = other.nodes[index].id
        if left > 0 and (size := float(np.sqrt((heading**2).sum()))):
            end = here + heading / size * left
            found.append((float(end[0]), float(end[1])))
        return found


class Crossing(NamedTuple):
    """Where the map has a way over or under another."""

    first: float
    last: float
    over: bool
    why: str


def crossings(way: Version, axis: Axis, ways: Ways, options: Finding) -> list[Crossing]:
    """What the map says of a way: that it is a bridge, or what it goes over or under."""
    found = []
    if way.attrs.get("bridge"):
        room = options.beyond_bridge
        found.append(Crossing(-room, axis.length + room, True, "mapped as a bridge"))
    level = level_of(way)
    for other in ways.near(way.geometry):
        if other.feature == way.feature or level_of(other) == level:
            continue
        shared = [
            shapely.Point(node.easting, node.northing)
            for node in way.nodes
            if node.id in ways.nodes[other.feature]
        ]
        crossed = way.geometry.intersection(other.geometry)
        for place in [] if crossed.is_empty else shapely.get_parts(crossed):
            if any(place.distance(node) < 0.5 for node in shared):
                continue
            along = float(
                shapely.line_locate_point(way.geometry, shapely.Point(tables.middle(place)))
            )
            over = level > level_of(other)
            beneath = "a tunnel" if other.attrs.get("tunnel") else "a lower way"
            why = f"over {beneath}, {other.feature}" if over else f"under {other.feature}"
            found.append(Crossing(along - options.astray, along + options.astray, over, why))
    return sorted(found)


# Reading the lidar.


class Lidar:
    """The terrain, and the first returns above it where there is a survey of them."""

    def __init__(self, terrain: Mosaic, canopy: Mosaic | None) -> None:
        self.terrain = terrain
        self._canopy = canopy

    def at(self, points: Metres) -> tuple[Metres, Metres]:
        """Heights of the terrain and of the first returns at points that are near each other in
        turn."""
        ground, surface = np.full(len(points), np.nan), np.full(len(points), np.nan)
        for start in range(0, len(points), RUN):
            part = slice(start, start + RUN)
            west, south = points[part].min(axis=0)
            east, north = points[part].max(axis=0)
            box = Box.around((west, south, east, north), 1)
            samples = self.terrain.read(box).astype(np.float64)
            ground[part] = _between(samples, box, points[part])
            if self._canopy is not None:
                surface[part] = _between(samples + self._canopy.read(box), box, points[part])
        return ground, surface


def _between(samples: Metres, box: Box, points: Metres) -> Metres:
    eastings, northings = box.positions()
    x, y = points[:, 0] - eastings[0], points[:, 1] - northings[0]
    column, row = np.floor(x).astype(int), np.floor(y).astype(int)
    x, y = x - column, y - row
    south = samples[row, column] * (1 - x) + samples[row, column + 1] * x
    north = samples[row + 1, column] * (1 - x) + samples[row + 1, column + 1] * x
    metres: Metres = south * (1 - y) + north * y
    return metres


# Finding a gap.


def dips(metres: Metres, width: int) -> Metres:
    """How far each sample is below the lower rim of any dip narrower than `width` samples.

    Where there is no terrain the dip has no bottom, unless there is none on one side either.
    """
    filled = np.where(np.isfinite(metres), metres, -np.inf)
    padded = np.pad(filled, width, constant_values=-np.inf)
    highest = sliding_window_view(padded, width + 1).max(axis=1)
    closed: Metres = sliding_window_view(highest, width + 1).min(axis=1)
    return np.where(np.isfinite(closed), closed - np.where(np.isfinite(closed), filled, 0), 0)


def runs(chosen: Mask, join: int = 0) -> list[tuple[int, int]]:
    """First and last of each stretch of samples, where those less than `join` apart are one."""
    edges = np.flatnonzero(np.diff(np.concatenate([[False], chosen, [False]]).astype(np.int8)))
    found: list[tuple[int, int]] = []
    for first, end in zip(edges[::2].tolist(), edges[1::2].tolist(), strict=True):
        if found and first - found[-1][1] <= join:
            found[-1] = (found[-1][0], end - 1)
        else:
            found.append((first, end - 1))
    return found


@dataclass(frozen=True)
class Row:
    """One line along a way at some distance beside it, where it crosses a gap."""

    first: float
    last: float
    # The line of the road, by distance along: a curve through both sides.
    curve: np.poly1d
    misfit: float
    depth: float
    # What the first returns show. `clear` is the share of the gap where they are off the ground,
    # and `near` that where they are at the line. Both are None without a survey.
    clear: float | None
    near: float | None
    off: float | None
    # Whether the first returns run from one side to the other like a road, whatever the curve is.
    like_road: bool

    @property
    def length(self) -> float:
        return self.last - self.first + STEP

    def shows_deck(self, options: Finding) -> bool:
        return (
            self.clear is not None
            and self.near is not None
            and self.clear >= options.clear
            and (self.near >= options.mostly or self.like_road)
        )


def _curve(
    along: Metres, ground: Metres, first: float, last: float, options: Finding
) -> tuple[np.poly1d, float] | None:
    """A curve through the road on both sides of a stretch, and its misfit."""
    left = (along <= first - options.beside) & (along >= first - options.beside - options.side)
    right = (along >= last + options.beside) & (along <= last + options.beside + options.side)
    known = np.isfinite(ground)
    least = options.least_side / STEP
    if min((left & known).sum(), (right & known).sum()) < least:
        return None
    used = (left | right) & known
    middle = (first + last) / 2
    curve = np.poly1d([0.0])
    for _ in range(6):
        if min((left & used).sum(), (right & used).sum()) < least:
            return None
        curve = np.poly1d(np.polyfit(along[used] - middle, ground[used], 2))
        over = np.abs(ground - curve(along - middle))
        limit = max(options.level, 3 * float(np.median(over[used])))
        again = (left | right) & known & (over <= limit)
        if np.array_equal(again, used):
            break
        used = again
    misfit = float(np.sqrt(np.mean((ground[used] - curve(along[used] - middle)) ** 2)))
    # In terms of the distance along the way itself.
    return np.poly1d(np.polyval(curve, np.poly1d([1.0, -middle]))), misfit


def measure(
    along: Metres, ground: Metres, surface: Metres, first: float, last: float, options: Finding
) -> Row | None:
    """Fit the line of the road over a gap that is somewhere near a stretch, and find its ends."""
    curve, misfit, settled = np.poly1d([0.0]), 0.0, False
    for _ in range(12):
        fitted = _curve(along, ground, first, last, options)
        if fitted is None:
            return None
        curve, misfit = fitted
        # Nothing known is as good as a hole.
        under = np.where(np.isfinite(ground), curve(along) - ground, np.inf) > options.below
        inside = np.flatnonzero(under & (along >= first - 2) & (along <= last + 2))
        if not inside.size:
            return None
        start, end = int(inside[0]), int(inside[-1])
        while start > 0 and under[start - 1]:
            start -= 1
        while end < len(along) - 1 and under[end + 1]:
            end += 1
        settled = along[start] == first and along[end] == last
        first, last = float(along[start]), float(along[end])
        if settled or last - first > options.longest + 2 * options.side:
            break
    gap = (along >= first) & (along <= last)
    below = (curve(along) - ground)[gap]
    depth = float(np.nanmax(below)) if np.isfinite(below).any() else options.below
    clear = near = off = None
    like_road = False
    known = np.isfinite(surface[gap])
    if known.mean() >= 0.5:
        height = (surface - ground)[gap][known]
        away = (surface - curve(along))[gap][known]
        clear = float((height > options.above).mean())
        near = float((np.abs(away) <= options.near).mean())
        off = float(np.median(away))
        inside = np.flatnonzero(gap)
        beside = [max(int(inside[0]) - 2, 0), min(int(inside[-1]) + 2, len(along) - 1)]
        ends = np.abs((surface - ground)[beside])
        wider = surface[(along >= first - 1) & (along <= last + 1)]
        steps = np.abs(wider[2:] - wider[:-2])
        like_road = bool(
            known.all()
            and (ends <= options.level).all()
            and np.isfinite(steps).all()
            and (steps <= options.steepest * 2 * STEP + 0.05).all()
        )
    return Row(first, last, curve, misfit, depth, clear, near, off, like_road)


def doubts(row: Row, mapped: bool, options: Finding) -> str | None:
    """Why a gap is not one to fill, if it is not."""
    slope = np.polyder(row.curve)
    grade = max(abs(float(slope(row.first))), abs(float(slope(row.last))))
    longest = options.longest if mapped else options.longest_unmapped
    if row.length > longest:
        return f"longer than {longest:g} m"
    if row.depth > options.deepest:
        return f"deeper than {options.deepest:g} m"
    if row.misfit > options.misfit:
        return "the ground on both sides is not like a road"
    if grade > options.steepest:
        return f"a deck would be steeper than {options.steepest:g}"
    if row.clear is not None and row.clear < options.clear:
        return "first returns reach the ground, so nothing spans it"
    if not mapped:
        if row.near is None or row.near < options.mostly or abs(row.off or 0) > options.level:
            return "no crossing is mapped, and first returns are not at the level of the road"
        if row.length < options.shortest_unmapped:
            return f"no crossing is mapped, and it is shorter than {options.shortest_unmapped:g} m"
    return None


class Gap(NamedTuple):
    """A gap along a way, and whether to fill it."""

    row: Row
    why: tuple[str, ...]
    refused: str | None


def gaps(
    along: Metres,
    ground: Metres,
    surface: Metres,
    length: float,
    mapped: Sequence[Crossing],
    options: Finding,
) -> list[Gap]:
    """The gaps whose middle is on a way, the narrowest first looked for.

    What is refused is given too, if the map or the first returns gave any reason to think of a
    deck. A dip that nothing speaks for is only the lie of the land.
    """
    found: list[Gap] = []
    over = [each for each in mapped if each.over]
    # Where there is no terrain there is nothing to compare with.
    raised = ~np.isfinite(ground) | (np.nan_to_num(surface - ground) > options.above)
    for scale in SCALES:
        deep = dips(ground, int(scale / STEP))
        for start, end in runs(deep > options.below, join=4):
            if deep[start : end + 1].max() < options.shallowest:
                continue
            first, last = float(along[start]), float(along[end])
            if last < 0 or first > length or _met(found, first, last):
                continue
            near = [each for each in over if each.first <= last and each.last >= first]
            lifted = float(raised[start : end + 1].mean())
            if not near and (scale > options.longest_unmapped + 10 or lifted < options.clear):
                continue
            row = measure(along, ground, surface, first, last, options)
            if row is None or not 0 <= (row.first + row.last) / 2 <= length:
                continue
            if row.depth < options.shallowest or _met(found, row.first, row.last):
                continue
            # A mapped crossing explains a gap only if the gap stays by it.
            near = [
                each for each in over if each.first <= row.last and each.last >= row.first
                and (not each.why.startswith("mapped as") or
                     (row.first >= each.first and row.last <= each.last))
            ]  # fmt: skip
            refused = doubts(row, bool(near), options)
            beneath = [
                each.why for each in mapped
                if not each.over and each.first + options.astray <= row.last
                and each.last - options.astray >= row.first
            ]  # fmt: skip
            if refused is None and beneath:
                refused = f"this way goes {beneath[0]}"
            shown = row.near is not None and row.near >= options.mostly
            if refused and not near and not shown:
                continue
            why = tuple(dict.fromkeys(each.why for each in near))
            if row.shows_deck(options):
                why = (*why, "first returns stay at the level of the road")
            found.append(Gap(row, why, refused))
    # A dip that is refused at one scale may be part of a gap that is found at a larger one.
    kept = [each for each in found if each.refused is None]
    for each in found:
        if each.refused and not any(_meet(other.row, each.row.first, each.row.last)
                                    for other in kept):  # fmt: skip
            kept.append(each)
    return kept


def _meet(row: Row, first: float, last: float) -> bool:
    return row.first - 1 <= last and row.last + 1 >= first


def _met(found: Iterable[Gap], first: float, last: float) -> bool:
    return any(each.refused is None and _meet(each.row, first, last) for each in found)


# Closing it.


@dataclass(frozen=True)
class Span:
    """A gap followed sideways: its rows by distance to the left, and how wide the deck is."""

    rows: Mapping[int, Row]
    tops: Mapping[int, Metres]
    along: Metres
    left: float
    right: float


def follow(axis: Axis, lidar: Lidar, middle: Row, half: float, options: Finding) -> Span:
    """Follow a gap to both sides of its way, for as long as a deck covers it.

    One deck can carry two roads, so its width is that of what the first returns show. It is never
    less than that of the way, and is that if they show nothing. The shoulder beside it is filled
    too, up to where they show open ground.
    """
    room = options.side + options.beside + 10
    start, end = (np.floor((each) / STEP) for each in (middle.first - room, middle.last + room))
    along = np.arange(start, end + 1) * STEP
    rows, tops = {}, {}
    edges = []
    for side in (1, -1):
        last, edge, missed = middle, half, 0
        for count in range(0 if side == 1 else 1, int(options.widest) + 1):
            ground, surface = lidar.at(axis.beside(along, side * count))
            # A gap at a slant moves along the way from one row to the next.
            row = measure(along, ground, surface, last.first, last.last, options)
            sound = (
                row is not None
                and row.misfit <= 2 * options.misfit
                and abs(row.length - last.length) <= max(4, last.length / 2)
                and abs(_middle(row) - _middle(last)) <= 0.15 * (1 + missed)
            )
            shown = sound and row is not None and row.shows_deck(options)
            needed = count <= max(half, edge) + options.shoulder
            if shown and count > edge:
                # What was hidden on the way here is under the deck too.
                edge = float(count)
            missed = 0 if shown else missed + 1
            if not needed and not shown and missed > options.hidden:
                break
            # Past the edge of the way, what lies open to the sky below its line is beside the deck.
            inside = (along >= last.first) & (along <= last.last)
            low = np.nan_to_num(last.curve(along) - surface)[inside] > options.below
            if count > max(half, edge) and low.mean() >= options.clear:
                break
            if not (sound and row is not None):
                row = last
            rows[side * count] = row
            tops[side * count] = _top(row, along, surface, options)
            last = row
        edges.append(edge)
    left, right = edges
    kept = [
        count for count in rows if -right - options.shoulder <= count <= left + options.shoulder
    ]
    return Span(
        {count: rows[count] for count in sorted(kept)},
        {count: tops[count] for count in kept},
        along,
        left,
        right,
    )


def _middle(row: Row) -> float:
    return float(row.curve((row.first + row.last) / 2))


def _top(row: Row, along: Metres, surface: Metres, options: Finding) -> Metres:
    """Heights of the deck along a row: the first returns where they can be the deck's own."""
    top: Metres = row.curve(along)
    inside = (along >= row.first) & (along <= row.last)
    with np.errstate(invalid="ignore"):
        own = inside & (np.abs(surface - top) <= options.level)
    if row.like_road and row.shows_deck(options):
        own = inside
    return np.where(own, surface, top)


class Patch(NamedTuple):
    """What closes a gap, on the lattice."""

    box: Box
    # NaN where the ground stays as it is.
    metres: Metres
    # The samples of the gap just beside that, which no road shapes.
    beside: Mask
    # The heights that a deck would have there, as far out as its cells reach.
    overhang: Metres


def patch(axis: Axis, span: Span, lidar: Lidar, options: Finding) -> Patch:
    """The heights that close a gap.

    They only raise the ground. They are in full across the gap, and fade into the road over the
    lap at each end.
    """
    lowest, highest = min(span.rows), max(span.rows)
    # As far as the outline of a deck goes, and the shoulders around that.
    room = max(options.lap, options.overlap) + options.shoulder
    first = min(row.first for row in span.rows.values()) - room
    last = max(row.last for row in span.rows.values()) + room
    line = np.arange(first, last + 1, 1.0)
    # As far as the shoulder of a way at the edge of the fill can reach.
    wider = 2 * options.shoulder
    corners = np.concatenate(
        [axis.beside(line, lowest - wider), axis.beside(line, highest + wider)]
    )
    west, south = corners.min(axis=0)
    east, north = corners.max(axis=0)
    box = Box.around((west, south, east, north), 1)
    eastings, northings = np.meshgrid(*box.positions())
    points = np.stack([eastings.ravel(), northings.ravel()], axis=-1)
    along, aside = axis.place(points, first - 5, last + 5)
    inside = (aside >= lowest - 0.5) & (aside <= highest + 0.5)
    outside = ~inside & (aside >= lowest - wider) & (aside <= highest + wider)
    over = ~inside & (aside >= lowest - OVERHANG) & (aside <= highest + OVERHANG)
    aside = np.clip(aside, lowest, highest)
    lower = np.minimum(np.floor(aside).astype(int), highest - 1) if highest > lowest else (
        np.full(len(aside), lowest))  # fmt: skip
    share = aside - lower
    index = np.clip((along - span.along[0]) / STEP, 0, len(span.along) - 1.001)
    column = np.floor(index).astype(int)
    part = index - column
    count = highest - lowest + 1
    tops = np.stack([span.tops[lowest + each] for each in range(count)])
    ends = np.array(
        [[span.rows[lowest + each].first, span.rows[lowest + each].last] for each in range(count)]
    )
    row, following = lower - lowest, np.minimum(lower - lowest + 1, count - 1)

    def across(values: Metres, others: Metres) -> Metres:
        mixed: Metres = values * (1 - share) + others * share
        return mixed

    top = across(
        tops[row, column] * (1 - part) + tops[row, column + 1] * part,
        tops[following, column] * (1 - part) + tops[following, column + 1] * part,
    )
    start, end = (across(ends[row, each], ends[following, each]) for each in (0, 1))
    beyond = np.maximum(np.maximum(start - along, along - end), 0)
    inside &= beyond < options.lap
    over &= beyond < options.lap
    ground = lidar.terrain.read(box).astype(np.float64).ravel()
    fade = np.clip(beyond / options.lap, 0, 1)
    fade = 1 - fade * fade * (3 - 2 * fade)
    hole = ~np.isfinite(ground) & (beyond == 0)
    outside &= (beyond == 0) & ~(top - ground <= options.below)
    above = (top > ground) | hole
    metres = np.where(hole, top, ground + fade * (top - ground))
    shape = (box.rows, box.columns)
    return Patch(
        box,
        np.where(inside & above, metres, np.nan).reshape(shape),
        outside.reshape(shape),
        np.where(over & above, metres, np.nan).reshape(shape),
    )


def outline(axis: Axis, span: Span) -> shapely.Polygon:
    """What is filled, between the places where the gap begins and ends on each row."""
    asides = sorted(span.rows)
    counts = np.array(sorted(span.rows), dtype=np.float64)
    firsts, lasts = (
        np.array([getattr(span.rows[int(count)], name) for count in counts])
        for name in ("first", "last")
    )
    ring = [
        *(axis.beside(np.array([np.interp(a, counts, firsts)]), a)[0] for a in asides),
        *(axis.beside(np.array([np.interp(a, counts, lasts)]), a)[0] for a in asides[::-1]),
    ]
    shape = shapely.Polygon(ring)
    return shape if shape.is_valid else shapely.Polygon(shape.convex_hull)


def deck_outline(axis: Axis, span: Span, options: Finding) -> shapely.Polygon:
    """A deck, from side to side without the shoulders, and on along the road past the gap.

    Its ends are straight, though those of the gap are ragged, and its sides follow the way.
    """
    asides = np.array([each for each in sorted(span.rows) if -span.right <= each <= span.left])

    def end(name: str, sign: int) -> np.poly1d:
        """Distance along the way by distance aside: a line that is past the gap on every row."""
        places = np.array([getattr(span.rows[int(each)], name) for each in asides])
        line = np.poly1d(np.polyfit(asides, places, 1) if len(asides) > 1 else [places[0]])
        line += sign * (options.overlap + float((sign * (places - line(asides))).max()))
        return line

    first, last = end("first", -1), end("last", 1)

    def side(aside: float) -> Metres:
        start, stop = float(first(aside)), float(last(aside))
        along = np.linspace(start, stop, max(int(np.ceil(stop - start)) + 1, 2))
        return axis.beside(along, aside)

    ring = shapely.Polygon([*side(-span.right), *side(span.left)[::-1]])
    # A straight side keeps only its ends.
    shape = ring.simplify(0.05)
    return shape if shape.is_valid else shapely.Polygon(shape.convex_hull)


def related(
    way: Version, axis: Axis, row: Row, shape: shapely.Polygon, ways: Ways
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """The ways that a deck carries, and those under it."""
    # Its own part of the gap, because past its ends the axis runs along other ways.
    first, last = max(row.first, 0.0), min(row.last, axis.length)
    line = shapely.LineString(
        axis.at(np.array([first, *np.arange(first + STEP, last, STEP), last]))
    )
    level = level_of(way)
    carried, under = {way.feature}, set()
    nodes = set(ways.nodes[way.feature])
    waiting = [each for each in ways.near(shape) if each.feature != way.feature]
    for other in waiting:
        if level_of(other) > level:
            continue
        shared = [
            shapely.Point(node.easting, node.northing) for node in other.nodes if node.id in nodes
        ]
        crossed = line.intersection(other.geometry)
        meets = [] if crossed.is_empty else shapely.get_parts(crossed)
        if any(all(place.distance(node) >= 0.5 for node in shared) for place in meets):
            under.add(other.feature)
        elif shared or (level_of(other) == level and _runs_along(axis, row, other, shape)):
            # A road up to a mapped bridge is not itself on it, but it has to meet it.
            carried.add(other.feature)
        else:
            under.add(other.feature)
    return tuple(sorted(carried)), tuple(sorted(under))


def _runs_along(axis: Axis, row: Row, other: Version, shape: shapely.Polygon) -> bool:
    """Whether a way goes from one end of a gap towards the other, and not across it."""
    parts = shapely.get_coordinates(other.geometry.intersection(shape))
    along, _ = axis.place(parts, row.first - 20, row.last + 20)
    return float(np.ptp(along)) >= 0.6 * row.length


class Water:
    """The water near a tile, where the map shows any."""

    def __init__(self, rows: Iterable[Observation] = ()) -> None:
        chosen = {
            row.obs_id: row
            for row in rows
            if row.class_ == "water.area"
            or (row.class_ == "water.line" and row.tags.get("waterway") not in DITCHES)
        }
        self._rows = [chosen[each] for each in sorted(chosen)]
        self._tree = shapely.STRtree([row.geometry for row in self._rows])

    def across(self, line: shapely.Geometry) -> tuple[tuple[str, ...], tuple[str, ...]]:
        """What a line crosses: water in the open, and water in a culvert."""
        found: tuple[list[str], list[str]] = [], []
        for index in sorted(self._tree.query(line, "intersects")):
            row = self._rows[index]
            found[row.tags.get("tunnel", "no") != "no"].append(row.obs_id)
        return tuple(found[0]), tuple(found[1])


def decks_of(
    way: Version,
    ways: Ways,
    lidar: Lidar,
    within: shapely.Polygon,
    widths: Widths,
    options: Finding,
    water: Water,
) -> list[Deck]:
    """Every gap along a way near a place, and the bridges on it that have none."""
    axis = ways.axis(way)
    along = np.arange(np.ceil(axis.along[0] / STEP), np.floor(axis.along[-1] / STEP) + 1) * STEP
    here = np.flatnonzero(shapely.intersects_xy(within, axis.at(along)))
    if not here.size:
        return []
    along = along[here[0] : here[-1] + 1]
    ground, surface = lidar.at(axis.at(along))
    mapped = crossings(way, axis, ways, options)
    half = width_of(way, widths) / 2
    found = []
    for gap in gaps(along, ground, surface, axis.length, mapped, options):
        if gap.refused is None:
            found.append(_closed(way, axis, ways, lidar, gap, half, options, water))
        else:
            row = gap.row
            line = shapely.LineString(axis.at(np.array([row.first, row.last + STEP])))
            found.append(_deck(way, gap, line.buffer(half, cap_style="flat"), "refused"))
    if way.attrs.get("bridge") and not found:
        found.append(_whole(way, half))
    return found


def same_deck(one: Deck, other: Deck) -> bool:
    """Whether one deck closes two gaps: each carries the other's way, and they are in one place."""
    return (
        one.way in other.carries
        and other.way in one.carries
        and bool(one.geometry.intersects(other.geometry))
    )


def grouped(decks: Iterable[Deck]) -> list[list[Deck]]:
    """Gaps that are closed, with those that share a deck together. All are in a fixed order."""
    chosen = {(deck.way, deck.start): deck for deck in decks if deck.treatment in CLOSED}
    groups: list[list[Deck]] = []
    for name in sorted(chosen):
        deck = chosen[name]
        joined = [group for group in groups if any(same_deck(deck, each) for each in group)]
        groups = [group for group in groups if group not in joined]
        whole = [*(each for group in joined for each in group), deck]
        groups.append(sorted(whole, key=lambda each: (each.way, each.start)))
    return sorted(groups, key=lambda group: (group[0].way, group[0].start))


def treatment(group: Sequence[Deck], passing: bool, options: Finding) -> str:
    """Whether the roads on one deck get it, or the ground is raised to them.

    It is a deck if a way or open water passes beneath, or if the gap is longer than a culvert or
    a ditch would make. A gap with no more than a culvert in it is filled, whatever its length,
    and so is one too shallow for anything to be under a deck.
    """
    if passing or any(each.water for each in group):
        return "deck"
    if any(each.culverts for each in group) or max(each.depth for each in group) < options.opening:
        return "fill"
    return "deck" if max(each.length for each in group) > options.fill else "fill"


def decks_near(
    tile: Tile,
    ways: Ways,
    lidar: Lidar,
    widths: Widths,
    options: Finding = FINDING,
    water: Water | None = None,
) -> list[Deck]:
    """Every gap that touches a tile, whoever owns the way, and any others on the same deck."""
    # Far enough that each is seen whole, with its sides.
    within = shapely.box(*tile.bounds).buffer(REACH + 100, join_style="mitre")
    water = water or Water()
    found = [
        deck
        for way in ways.ways
        if can_carry(way) and tables.touches(way.geometry, tile, AROUND)
        for deck in decks_of(way, ways, lidar, within, widths, options, water)
    ]

    def near(deck: Deck) -> bool:
        return tables.touches(deck.outline or deck.geometry, tile, 8) or tables.touches(
            deck.geometry, tile, 8
        )

    lines = {way.feature: way.geometry for way in ways.ways}
    kept = [deck for deck in found if deck.treatment not in CLOSED and near(deck)]
    for group in grouped(found):
        if any(map(near, group)):
            # A way that only brushes the shoulder of the road does not go under it.
            passing = any(
                each.outline is not None and lines[way].intersects(each.outline)
                for each in group
                for way in each.under
            )
            chosen = treatment(group, passing, options)
            kept += [replace(each, treatment=chosen) for each in group]
    return kept


def _deck(way: Version, gap: Gap, shape: shapely.Polygon, treatment: str) -> Deck:
    row = gap.row
    return Deck(
        way=way.feature,
        start=row.first,
        length=row.length,
        depth=row.depth,
        left=0.0,
        right=0.0,
        treatment=treatment,
        why=gap.why,
        refused=gap.refused,
        carries=(way.feature,),
        under=(),
        water=(),
        culverts=(),
        height_source="inferred",
        misfit=row.misfit,
        off=row.off,
        west=0,
        south=0,
        columns=0,
        heights=(),
        beside=(),
        overhang=(),
        outline=None,
        geometry=shape,
        owner_tile=owner_of(shape).ea_name,
    )


def _whole(way: Version, half: float) -> Deck:
    """A mapped bridge where the survey shows unbroken ground."""
    flat = Row(0.0, float(way.geometry.length) - STEP, np.poly1d([0.0]), 0.0, 0.0,
               None, None, None, False)  # fmt: skip
    shape = way.geometry.buffer(half, cap_style="flat")
    return _deck(way, Gap(flat, ("mapped as a bridge",), None), shape, "none")


def _closed(
    way: Version, axis: Axis, ways: Ways, lidar: Lidar, gap: Gap, half: float, options: Finding,
    water: Water,
) -> Deck:  # fmt: skip
    """A gap that is closed. Whether by a deck is settled later, with any others on the same one."""
    row = gap.row
    span = follow(axis, lidar, row, half, options)
    box, metres, outside, overhang = patch(axis, span, lidar, options)
    shape = outline(axis, span)
    shown = row.shows_deck(options)
    at_line = row.like_road or abs(row.off or 0) <= options.level
    carried, under = related(way, axis, row, shape, ways)
    # As for ways, the map may have the water some way from where it is.
    reach = np.arange(row.first - options.astray, row.last + options.astray + STEP, STEP)
    crossed, culverts = water.across(shapely.LineString(axis.at(reach)))
    return replace(
        _deck(way, gap, shape, "fill"),
        left=span.left,
        right=span.right,
        carries=carried,
        under=under,
        water=crossed,
        culverts=culverts,
        height_source="measured" if shown and at_line else "inferred",
        west=box.west,
        south=box.south,
        columns=box.columns,
        heights=tuple(metres.astype(np.float32).ravel().tolist()),
        beside=tuple(outside.ravel().tolist()),
        overhang=tuple(overhang.astype(np.float32).ravel().tolist()),
        outline=deck_outline(axis, span, options),
    )


# What the later stages read.


# The treatments that close a gap.
CLOSED = ("deck", "fill")


class Fill:
    """What closes one gap: a deck, or ground."""

    def __init__(self, deck: Deck) -> None:
        self.deck = deck
        self.box = Box(deck.west, deck.south, deck.columns, len(deck.heights) // deck.columns)
        self.metres = np.array(deck.heights).reshape(self.box.rows, self.box.columns)
        self.covers: Mask = np.isfinite(self.metres)
        self.beside: Mask = np.array(deck.beside, dtype=np.bool_).reshape(self.metres.shape)
        # Where what passes beneath would shape the road above, or the ends that the deck meets.
        self.above: Mask = self.covers
        if deck.outline is not None:
            points = shapely.points(*np.meshgrid(*self.box.positions()))
            near = shapely.dwithin(deck.outline, points, FINDING.shoulder)
            self.above = self.covers | (near & ~self.beside)

    @property
    def is_deck(self) -> bool:
        return self.deck.treatment == "deck"

    def barred(self, way: str) -> Mask | None:
        """Where a way has no say in the ground: one on the deck in what is left of the gap beside
        it, and one under the deck in all that carries those above."""
        if way in self.deck.under:
            return self.above
        return self.beside if way in self.deck.carries else None


def fills(decks: Iterable[Deck]) -> list[Fill]:
    """Every gap that is closed, each of them once."""
    chosen = {(deck.way, deck.start): deck for deck in decks if deck.treatment in CLOSED}
    return [Fill(chosen[name]) for name in sorted(chosen)]


class Joined(Mosaic):
    """The shaped terrain with its gaps closed.

    Where two fills overlap the higher counts, so their order does not matter. They are of one
    deck: each road on it has a fill of its own.
    """

    def __init__(self, terrain: Mosaic, closed: Sequence[Fill]) -> None:
        super().__init__({})
        self._terrain = terrain
        self._fills = closed

    def read(self, box: Box) -> Metres:
        surface = self._terrain.read(box).astype(np.float64)
        for each in self._fills:
            if shared := box.overlap(each.box):
                here = shared.within(box)
                surface[here] = np.fmax(surface[here], each.metres[shared.within(each.box)])
        return surface

    def for_way(self, way: str) -> "Joined":
        """What a way runs on: under a deck, the ground beneath it."""
        return Joined(self._terrain, [each for each in self._fills if way not in each.deck.under])


def decks_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/decks"
    return f"{within}/tile={tile.ea_name}/decks.parquet"


def slabs_key(reconstruction: str, tile: Tile) -> str:
    return decks_key(reconstruction, tile).replace("decks.parquet", "slabs.parquet")


def neighbours(tile: Tile, tiles: Collection[Tile]) -> list[Tile]:
    """The tiles, of some, whose ways can have a part in a gap that touches this one."""
    return sorted(
        each
        for each in tiles
        if max(abs(each.easting - tile.easting), abs(each.northing - tile.northing))
        <= tile_grid.TILE_SIZE
    )


def stretches(tile: Tile, ways: Iterable[Version]) -> list[shapely.Geometry]:
    """The parts of ways that can have a gap that touches a tile."""
    around = shapely.box(*tile.bounds).buffer(tables.MARGIN)
    return [
        part
        for way in ways
        if can_carry(way) and not (part := way.geometry.intersection(around)).is_empty
    ]


def _said(deck: Deck) -> dict[str, Json]:
    """What to put in the record about a gap."""
    middle = deck.geometry.centroid
    said: dict[str, Json] = {
        "at": [round(middle.x, 1), round(middle.y, 1)],
        "way": deck.way,
        "length": round(deck.length, 1),
        "depth": round(deck.depth, 2),
        "why": list(deck.why),
    }
    if deck.refused:
        return {**said, "refused": deck.refused}
    return {
        **said,
        "width": round(deck.left + deck.right, 1),
        "carries": list(deck.carries),
        "under": list(deck.under),
        "water": list(deck.water),
        "culverts": list(deck.culverts),
        "heights": deck.height_source,
        "misfit": round(deck.misfit, 3),
        "off": None if deck.off is None else round(deck.off, 3),
    }


def decks_task(
    reconstruction: str,
    tile: Tile,
    sources: Collection[Tile],
    owners: Collection[Tile],
    canopies: Mapping[Tile, Survey],
    widths: Widths,
    water: Mapping[Tile, str] = MappingProxyType({}),
    options: Finding = FINDING,
) -> Task:
    """Find the gaps that touch a tile, and what closes them.

    `sources` are the tiles whose terrain the ways here reach, `owners` are those whose ways count,
    and `canopies` the surveys of first returns, or nothing if the reconstruction admits none.
    `water` has the keys of the `touches` tables of the layer that maps it, if that is admitted.
    """
    grounds = {each: f"ground_{each.ea_name.lower()}" for each in sorted(sources)}
    above = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}
    tables_of = {each: f"ways_{each.ea_name.lower()}" for each in sorted(owners)}
    mapped = {f"water_{each.ea_name.lower()}": key for each, key in sorted(water.items())}

    def run(context: TaskContext) -> dict[str, Json]:
        ways = Ways(tables.read_all(map(context.input, tables_of.values()), Version))
        with (
            Mosaic({each: context.input(name) for each, name in grounds.items()}) as terrain,
            Mosaic({each: context.input(name) for each, name in above.items()}) as canopy,
        ):
            lidar = Lidar(terrain, canopy if above else None)
            rows = tables.read_all(map(context.input, mapped), Observation)
            near = decks_near(tile, ways, lidar, widths, options, Water(rows))
        tables.write(context.output(decks_key(reconstruction, tile)), Deck, near)
        own = [each for each in near if each.owner_tile == tile.ea_name]
        own.sort(key=lambda each: (each.way, each.start))
        said: dict[str, Any] = {
            name: [_said(each) for each in own if each.treatment == treatment]
            for name, treatment in (("spanned", "deck"), ("filled", "fill"), ("refused", "refused"))
        }
        return {**said, "whole_bridges": [each.way for each in own if each.treatment == "none"]}

    return Task(
        name="reconstruct-decks",
        version="2",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={"widths": dict(widths), **options.params()},
        inputs={
            **{name: shaped_key(reconstruction, each) for each, name in grounds.items()},
            **{name: canopy_key(canopies[each]) for each, name in above.items()},
            **{
                name: feature_key(reconstruction, "way", each, "touches")
                for each, name in tables_of.items()
            },
            **mapped,
        },
        outputs=[decks_key(reconstruction, tile)],
        run=run,
        modules=[rasters, tables, tile_grid, way_widths],
    )
