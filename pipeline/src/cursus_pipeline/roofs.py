"""The shapes of roofs, read from the first returns of the lidar.

A footprint is split into rectangles, and each gets the simplest of a few forms that fits what the
laser met above it: a level top, one slope, or two slopes that meet in a ridge along the middle,
with or without a slope at either end. It is a shape for a whole roof, and not a survey of it:
there are no dormers, chimneys or porches. Where none fits, something as wide as a house whose top
is not level is taken to have two slopes, which is marked as inferred. Anything else has no roof,
and is drawn level.
"""

from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from itertools import product

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import tables
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Roof

type Floats = NDArray[np.float64]


@dataclass(frozen=True)
class Fitting:
    """How roofs are fitted, in metres and square metres. All provisional."""

    # A rectangle with fewer samples than this inside its walls has too little to go on.
    samples: int = 14
    # Samples nearer to a wall than this are left out, as the beam can catch the ground beside it.
    # A small building keeps those that are nearer.
    margin: float = 0.7
    # Anything lower than this is not a roof, and a sample beside one can be partly of it. They are
    # left out if this share of the samples is left, as there is then a footprint past its roof.
    low: float = 1.5
    left: float = 0.6
    # How far the roof may be from the middle of its footprint, which may be out of place.
    shifts: tuple[float, ...] = (-1.0, -0.5, 0.0, 0.5, 1.0)
    # A footprint that no roof fits is slid up to this far each way, in steps of this, to where most
    # of it is on something high and most of what is around it is not. Heights count up to a limit.
    astray: float = 3.0
    step: float = 0.5
    high: float = 3.0
    # So is one whose roof is out by more than this, if it then comes to no more than this share.
    doubtful: float = 0.12
    better: float = 0.75
    # The share of samples that a roof has to explain. Chimneys, dormers and boughs are the rest.
    share: float = 0.85
    # The most that the rest may be out, as a root mean square, and that for a level roof.
    worst: float = 0.35
    level: float = 0.22
    # A wider roof has more on it, and may be out by this share of its height above the eaves too.
    relief: float = 0.06
    # Which form is best goes by all of the samples, or a slope at the end of a ridge would be taken
    # for something that is in the way. None counts for more than if it were out by this much.
    cap: float = 1.0
    # What a pitched roof has to leave of the error of a level one.
    gain: float = 0.6
    # Each thing that makes a roof less simple has to take away this share of the error, and this
    # much of it in metres.
    simpler: float = 0.15
    least: float = 0.02
    # Slopes, as a rise for each metre: one that is less is level, and one that is more is a tree.
    gentle: float = 0.09
    steep: float = 1.8
    # A roof with one slope that is steeper than this is half of one with two.
    lean: float = 0.6
    # Above the ground: no eaves are lower, and no ridge is higher unless the building is large.
    eaves: float = 1.6
    ridge: float = 12.0
    large: float = 200.0
    # A wing is at least this big and this wide. Smaller parts go with what they are joined to.
    wing: float = 9.0
    narrow: float = 2.2
    wings: int = 4
    # Walls whose directions are this many degrees apart, or more, can be those of different wings
    # that are not square to each other. Each wing then goes by walls of its own.
    askew: float = 8.0
    # Such wings have to explain this many times as much of the footprint as square ones do.
    turning: float = 1.1
    # The most ridges side by side that a shed may have, each over a strip at least this wide.
    spans: int = 4
    strip: float = 6.0
    # A rectangle that fills this share of a footprint, or more, stands for all of it.
    fills: float = 0.88
    # Without that, rectangles have to fill this much of it between them.
    covers: float = 0.8
    # Where nothing fits: how steep a roof is then taken to be, which is what most houses measure,
    # with no more than `tall` from its eaves to its ridge, and how wide it can be. Its heights have
    # to differ by this share of its rise.
    usual: float = 0.65
    tall: float = 2.6
    widths: tuple[float, float] = (3.5, 13.0)
    uneven: float = 0.3


FITTING = Fitting()
# Which ends of a ridge can slope: neither, either or both.
HIPS = ((False, False), (False, True), (True, False), (True, True))


@dataclass(frozen=True)
class Frame:
    """A rectangle, by its middle, the direction of one side, and half the length of each."""

    east: float
    north: float
    # Radians anticlockwise from east.
    angle: float
    along: float
    across: float

    def local(self, east: Floats, north: Floats) -> tuple[Floats, Floats]:
        """Positions along its first side and across it, from the middle."""
        cos, sin = np.cos(self.angle), np.sin(self.angle)
        x, y = east - self.east, north - self.north
        return x * cos + y * sin, y * cos - x * sin

    def turned(self) -> "Frame":
        """The same rectangle, going by its other side."""
        return Frame(self.east, self.north, self.angle + np.pi / 2, self.across, self.along)


@dataclass(frozen=True)
class Fit:
    """A form, and how well it fits."""

    form: str
    frame: Frame
    hips: tuple[bool, bool]
    eaves: float
    ridge: float
    # Root mean square of what it leaves, or not a number if it is a guess.
    error: float
    # The same of all of the samples, with the worst of them cut down.
    score: float

    @property
    def slope(self) -> float:
        if self.form == "flat":
            return 0
        reach = 2 * self.frame.across if self.form == "mono-pitch" else self.frame.across
        return (self.ridge - self.eaves) / reach


def frame_of(polygon: shapely.Polygon, angle: float) -> Frame:
    """The smallest rectangle around a polygon with a side in some direction."""
    points = shapely.get_coordinates(polygon)
    cos, sin = np.cos(angle), np.sin(angle)
    u, v = points @ [cos, sin], points @ [-sin, cos]
    middle, across = (u.min() + u.max()) / 2, (v.min() + v.max()) / 2
    return Frame(
        float(middle * cos - across * sin),
        float(middle * sin + across * cos),
        angle,
        float(np.ptp(u)) / 2,
        float(np.ptp(v)) / 2,
    )


def main_angle(polygon: shapely.Polygon) -> float:
    """The direction, from 0 to a right angle, that most of the walls run along or across."""
    points = shapely.get_coordinates(polygon.exterior)
    steps = np.diff(points, axis=0)
    lengths = np.hypot(steps[:, 0], steps[:, 1])
    # Four times an angle is the same for walls that are square to each other.
    fours = np.exp(4j * np.arctan2(steps[:, 1], steps[:, 0]))
    # Rounded first, as what is just below 0 would come out as a right angle.
    return float(np.round(np.angle((lengths**2 * fours).sum()) / 4, 9) % (np.pi / 2))


# Wings.


def _largest(inside: NDArray[np.bool_], us: Floats, vs: Floats) -> tuple[float, tuple[int, ...]]:
    """The largest rectangle of cells that are all inside, as an area and its edges."""
    best, edges = 0.0, (0, 0, 0, 0)
    for low in range(inside.shape[0]):
        held = np.ones(inside.shape[1], dtype=np.bool_)
        for high in range(low, inside.shape[0]):
            held &= inside[high]
            start = None
            for k in range(len(held) + 1):
                if k < len(held) and held[k]:
                    start = k if start is None else start
                elif start is not None:
                    area = float((vs[high + 1] - vs[low]) * (us[k] - us[start]))
                    # Many can be the same size, so the last digits must not choose between them.
                    if area > best + 1e-6:
                        best, edges = area, (start, k, low, high + 1)
                    start = None
    return best, edges


def _levels(values: Floats, apart: float = 0.4) -> Floats:
    """Different positions of walls, with those that are nearly the same made one."""
    ordered = np.sort(values)
    groups = np.split(ordered, np.flatnonzero(np.diff(ordered) > apart) + 1)
    # The ends stay where they are, so that nothing sticks out.
    return np.array(
        [
            group.min() if k == 0 else group.max() if k == len(groups) - 1 else group.mean()
            for k, group in enumerate(groups)
        ]
    )


def wings(polygon: shapely.Polygon, options: Fitting = FITTING) -> list[shapely.Polygon]:
    """A footprint cut into parts that are each nearly a rectangle, the largest first.

    The parts cover it between them and do not overlap. It is left whole if it is a rectangle
    already, or if it is not made of them. No part has a hole, so one with a courtyard that does
    not come apart has no parts at all.
    """
    whole = [] if polygon.interiors else [polygon]
    angle = main_angle(polygon)
    frame = frame_of(polygon, angle)
    if polygon.area >= options.fills * 4 * frame.along * frame.across:
        return whole
    u, v = frame.local(*shapely.get_coordinates(polygon).T)
    us, vs = _levels(u), _levels(v)
    if len(us) < 2 or len(vs) < 2 or len(us) * len(vs) > 1600:
        return whole
    cos, sin = np.cos(angle), np.sin(angle)

    def outline(edges: tuple[int, ...]) -> shapely.Polygon:
        west, east, south, north = us[edges[0]], us[edges[1]], vs[edges[2]], vs[edges[3]]
        return shapely.Polygon(
            [
                (frame.east + x * cos - y * sin, frame.north + x * sin + y * cos)
                for x, y in ((west, south), (east, south), (east, north), (west, north))
            ]
        )

    middles = np.meshgrid((us[1:] + us[:-1]) / 2, (vs[1:] + vs[:-1]) / 2)
    x, y = middles
    free = shapely.contains_xy(
        polygon, frame.east + x * cos - y * sin, frame.north + x * sin + y * cos
    )
    parts: list[shapely.Polygon] = []
    while len(parts) < options.wings:
        area, edges = _largest(free, us, vs)
        if area < options.wing:
            break
        free[edges[2] : edges[3], edges[0] : edges[1]] = False
        sides = us[edges[1]] - us[edges[0]], vs[edges[3]] - vs[edges[2]]
        if min(sides) >= options.narrow:
            parts.append(outline(edges))
    if sum(part.area for part in parts) < options.covers * polygon.area:
        return whole
    return _divide(polygon, parts) or whole


def askew(
    polygon: shapely.Polygon, options: Fitting = FITTING
) -> list[tuple[shapely.Polygon, float]]:
    """A footprint cut as `wings` does, but where they need not be square to each other. Gives the
    direction of each too.

    Each is the largest rectangle that is left along any of the walls. Nothing if that does not
    cover the footprint, or if one rectangle would do.
    """
    angles = _directions(polygon, options)
    if len(angles) < 2 or polygon.interiors:
        return []
    rest: shapely.Geometry = polygon
    found: list[tuple[shapely.Polygon, float]] = []
    while len(found) < options.wings:
        pieces = [each for each in tables.polygons(rest) if each.area >= options.wing]
        best, angle = max(
            (
                (each, angle)
                for piece in pieces
                for angle in angles
                if (each := _rectangle(piece, angle))
            ),
            key=lambda each: round(each[0].area, 6),
            default=(None, 0.0),
        )
        if best is None or best.area < options.wing:
            break
        # What sticks out past a wall is no part of it.
        rest = rest.difference(best)
        frame = frame_of(best, angle)
        if 2 * min(frame.along, frame.across) >= options.narrow:
            found.append((best, angle))
    covered = sum(each.area for each, _ in found)
    if len(found) < 2 or covered < options.covers * polygon.area:
        return []
    parts = _divide(polygon, [each for each, _ in found])
    # Bits that were joined on to a part do not turn it.
    return [(part, angle) for part, (_, angle) in zip(parts, found, strict=True)] if parts else []


def _directions(polygon: shapely.Polygon, options: Fitting) -> list[float]:
    """The different directions of the walls, as `main_angle` has them, the longest walls first."""
    steps = np.diff(shapely.get_coordinates(polygon.exterior), axis=0)
    # Walls of one length to the millimetre go in the order that they are drawn in.
    lengths = np.round(np.hypot(steps[:, 0], steps[:, 1]), 3)
    turns = np.round(np.arctan2(steps[:, 1], steps[:, 0]), 9) % (np.pi / 2)
    found: list[float] = []
    for k in np.argsort(-lengths, kind="stable"):
        if lengths[k] < options.narrow:
            break
        apart = [abs((turns[k] - each + np.pi / 4) % (np.pi / 2) - np.pi / 4) for each in found]
        if all(each >= np.radians(options.askew) for each in apart):
            found.append(float(turns[k]))
    return found[: options.wings]


def _rectangle(polygon: shapely.Polygon, angle: float) -> shapely.Polygon | None:
    """Nearly the largest rectangle in a polygon with a side in some direction."""
    frame = frame_of(polygon, angle)
    us, vs = (
        np.linspace(-half, half, max(2, round(4 * half) + 1))
        for half in (frame.along, frame.across)
    )
    if len(us) * len(vs) > 40_000:
        return None
    cos, sin = np.cos(angle), np.sin(angle)
    x, y = np.meshgrid((us[1:] + us[:-1]) / 2, (vs[1:] + vs[:-1]) / 2)
    inside = shapely.contains_xy(
        polygon, frame.east + x * cos - y * sin, frame.north + x * sin + y * cos
    )
    area, (west, east, south, north) = _largest(inside, us, vs)
    if not area:
        return None
    return shapely.Polygon(
        [
            (frame.east + u * cos - v * sin, frame.north + u * sin + v * cos)
            for u, v in (
                (us[west], vs[south]),
                (us[east], vs[south]),
                (us[east], vs[north]),
                (us[west], vs[north]),
            )
        ]
    )


def _divide(polygon: shapely.Polygon, parts: Sequence[shapely.Polygon]) -> list[shapely.Polygon]:
    """Give every bit of a footprint to one of the rectangles in it, or nothing if that fails."""
    cells, rest = [], polygon
    for part in parts:
        cells.append(shapely.set_precision(polygon.intersection(part), 0.001))
        rest = rest.difference(part)
    for piece in tables.by_size(shapely.get_parts(rest)):
        if piece.geom_type != "Polygon" or piece.area < 1e-4:
            continue
        # With whatever it has most of its edge along.
        shared = [cell.buffer(0.02).intersection(piece.exterior).length for cell in cells]
        most = int(np.argmax(shared))
        joined = shapely.union(cells[most].buffer(0.005, join_style="mitre"), piece)
        cells[most] = shapely.set_precision(joined.intersection(polygon), 0.001)
    found = []
    for cell in cells:
        biggest = max(shapely.get_parts(cell), key=lambda each: each.area, default=None)
        if biggest is None or biggest.geom_type != "Polygon" or biggest.interiors:
            return []
        found.append(shapely.remove_repeated_points(biggest, 0.02))
    return found


# Fitting.


def _explain(
    shapes: Floats, heights: Floats, options: Fitting
) -> tuple[Floats, Floats, Floats, Floats]:
    """Scale shapes, a row each and from 0 to 1, to fit some heights, leaving out the worst of them.

    Gives the height of each at 0, its rise to 1, the error of the rest, and that of them all.
    """
    most = int(np.ceil(options.share * len(heights)))
    rows = np.arange(len(shapes))[:, None]
    keep = np.broadcast_to(np.arange(len(heights)), shapes.shape)
    for _ in range(4):
        t, z = shapes[rows, keep], heights[keep]
        middle, mean = t.mean(axis=1), z.mean(axis=1)
        t = t - middle[:, None]
        # One that is the same everywhere has no rise.
        rise = (t * z).sum(axis=1) / np.maximum((t**2).sum(axis=1), 1e-6)
        base = mean - rise * middle
        away = np.abs(heights - base[:, None] - rise[:, None] * shapes)
        keep = np.argpartition(away, most - 1, axis=1)[:, :most]
    error = np.sqrt((away[rows, keep] ** 2).mean(axis=1))
    return base, rise, error, np.sqrt((np.minimum(away, options.cap) ** 2).mean(axis=1))


def shape_of(
    form: str, frame: Frame, hips: tuple[bool, bool], along: Floats, across: Floats
) -> Floats:
    """How far up a roof is at some places, from 0 at the eaves to 1 at the ridge."""
    if form == "mono-pitch":
        return (1 + across / frame.across) / 2
    up = 1 - np.abs(across) / frame.across
    # An end slopes as steeply as the sides, unless the roof is too short for that.
    reach = min(frame.across, frame.along if all(hips) else 2 * frame.along)
    if hips[0]:
        up = np.minimum(up, (frame.along + along) / reach)
    if hips[1]:
        up = np.minimum(up, (frame.along - along) / reach)
    return up


def _candidates(
    frame: Frame, along: Floats, across: Floats, heights: Floats, options: Fitting
) -> Iterator[tuple[int, Fit]]:
    """Every form that could be a rectangle's, with how far from simple it is."""
    none = (False, False)

    def explain(shapes: Sequence[Floats]) -> tuple[int, tuple[float, float, float, float]]:
        """The best of some shapes: which it is, and its eaves, ridge, error and score."""
        base, rise, error, score = _explain(np.array(shapes), heights, options)
        k = int(np.argmin(np.where(rise >= 0, score, np.inf)))
        return k, (float(base[k]), float(base[k] + rise[k]), float(error[k]), float(score[k]))

    yield 0, Fit("flat", frame, none, *explain([np.zeros(len(heights))])[1])
    for each, u, v in ((frame, along, across), (frame.turned(), across, -along)):
        up = shape_of("mono-pitch", each, none, u, v)
        k, found = explain([up, 1 - up])
        high = Frame(each.east, each.north, each.angle + k * np.pi, each.along, each.across)
        yield 1, Fit("mono-pitch", high, none, *found)
        for hips in HIPS:
            # Without a hip it is the same wherever it is along the ridge.
            shifts = [
                (du, dv)
                for du in (options.shifts if any(hips) else (0.0,))
                for dv in options.shifts
                if abs(du) <= each.along / 3 and abs(dv) <= each.across / 3
            ]
            shapes = [shape_of("gabled", each, hips, u - du, v - dv) for du, dv in shifts]
            form = "hipped" if any(hips) else "gabled"
            yield 1 + sum(hips), Fit(form, each, hips, *explain(shapes)[1])


@dataclass(frozen=True)
class Returns:
    """What the laser met first around a building, as heights above its base."""

    east: Floats
    north: Floats
    heights: Floats
    # Whether each is high enough to be a roof, and whether all of those next to it are as well.
    raised: NDArray[np.bool_]
    clear: NDArray[np.bool_]

    def moved(self, east: float, north: float) -> "Returns":
        return replace(self, east=self.east + east, north=self.north + north)

    def over(self, polygon: shapely.Polygon) -> NDArray[np.bool_]:
        shapely.prepare(polygon)
        inside: NDArray[np.bool_] = shapely.contains_xy(polygon, self.east, self.north)
        return inside


def fit(
    polygon: shapely.Polygon, angle: float, returns: Returns, options: Fitting = FITTING
) -> Fit | None:
    """The simplest form that fits the returns over a rectangle, or None if none does."""
    inner = returns.over(polygon.buffer(-options.margin))
    if inner.sum() < options.samples:
        inner = returns.over(polygon.buffer(-0.2))
    if inner.sum() < options.samples:
        return None
    enough = max(options.samples, options.left * inner.sum())
    for better in (returns.clear, returns.raised):
        if (inner & better).sum() >= enough:
            inner = inner & better
            break
    heights = returns.heights[inner]
    frame = frame_of(polygon, angle)
    along, across = frame.local(returns.east[inner], returns.north[inner])
    (_, level), *pitched = _candidates(frame, along, across, heights, options)
    best: tuple[int, Fit] | None = None
    for steps, each in sorted(pitched, key=lambda found: found[0]):
        steepest = options.lean if each.form == "mono-pitch" else options.steep
        limit = max(options.worst, options.relief * (each.ridge - each.eaves))
        if not options.gentle <= each.slope <= steepest:
            continue
        if each.error > min(limit, options.gain * level.error):
            continue
        # Among those that are as simple, the better fit. Otherwise it has to be worth it.
        if best:
            more = steps - best[0]
            worth = (1 - options.simpler) ** more * best[1].score - options.least * more
        if best is None or each.score < worth:
            best = steps, each
    if best:
        return best[1]
    return level if level.error <= options.level else None


def astray(
    polygon: shapely.Polygon, returns: Returns, options: Fitting = FITTING
) -> tuple[float, float]:
    """How far east and north of a footprint the thing that it is an outline of seems to be."""
    heights = np.clip(returns.heights, 0, options.high) - options.high / 2
    ring = polygon.buffer(2).difference(polygon)
    far = round(options.astray / options.step)
    steps = [k * options.step for k in range(-far, far + 1)]
    best, found = -np.inf, (0.0, 0.0)
    for dx, dy in sorted(product(steps, steps), key=lambda each: np.hypot(*each)):
        moved = returns.moved(-dx, -dy)
        score = heights[moved.over(polygon)].sum() - heights[moved.over(ring)].sum() / 2
        if score > best + 1e-9:
            best, found = score, (dx, dy)
    return found


def _strips(
    polygon: shapely.Polygon, angle: float, options: Fitting
) -> Iterator[list[shapely.Polygon]]:
    """Ways to cut a large rectangle into equal strips, for a shed with several ridges."""
    for turn in (0, np.pi / 2):
        frame = frame_of(polygon, angle + turn)
        cos, sin = np.cos(frame.angle), np.sin(frame.angle)
        for count in range(2, options.spans + 1):
            width = 2 * frame.across / count
            if width < options.strip:
                break
            strips = []
            for k in range(count):
                low = -frame.across + k * width
                corners = [
                    (frame.east + x * cos - y * sin, frame.north + x * sin + y * cos)
                    for x, y in (
                        (-frame.along, low),
                        (frame.along, low),
                        (frame.along, low + width),
                        (-frame.along, low + width),
                    )
                ]
                strips.append(shapely.Polygon(corners))
            parts = _divide(polygon, strips)
            if len(parts) == count:
                yield parts


def roofs_of(
    polygon: shapely.Polygon,
    ground: Mosaic,
    canopy: Mosaic,
    base: float,
    height: float,
    options: Fitting = FITTING,
) -> tuple[Roof, ...]:
    """The roofs of a building whose ground is at `base`, or nothing if they cannot be told.

    The largest part has to fit. A wing that does not is taken to have two slopes, about the height
    that is over it, which is marked as inferred. So are all of the parts if the largest does not
    fit but is like a house, going by the building's `height`.
    """
    box = Box.around(polygon.bounds, options.astray + 3)
    surface = canopy.read(box).astype(np.float64) + ground.read(box)
    easts, norths = np.meshgrid(*box.positions())
    known = np.isfinite(surface)
    raised = known & (surface - base >= options.low)
    beside = np.pad(raised, 1)
    clear = raised & beside[2:, 1:-1] & beside[:-2, 1:-1] & beside[1:-1, 2:] & beside[1:-1, :-2]
    returns = Returns(
        easts[known], norths[known], surface[known] - base, raised[known], clear[known]
    )
    found = _fitted(polygon, returns, options)
    if not found or (found[0].error or 0) > options.doubtful:
        # As if the roof were where the footprint is, which is where it will be drawn.
        east, north = astray(polygon, returns, options)
        other = _fitted(polygon, returns.moved(-east, -north), options)
        if other and not (found and (other[0].error or 0) > options.better * (found[0].error or 0)):
            found = other
    return tuple(found or _guessed(polygon, returns, height, options))


def _fitted(polygon: shapely.Polygon, returns: Returns, options: Fitting) -> list[Roof]:
    main = main_angle(polygon)
    highest = np.inf if polygon.area >= options.large else options.ridge

    def measured(part: shapely.Polygon, angle: float = main) -> Fit | None:
        each = fit(part, angle, returns, options)
        return each if each and each.eaves >= options.eaves and each.ridge <= highest else None

    whole = None if polygon.interiors else measured(polygon)
    parts = wings(polygon, options)
    # A level roof is the same over every part, and needs no cutting up.
    if whole and (len(parts) == 1 or whole.form == "flat"):
        return [_roof(whole, polygon)]
    if len(parts) == 1:
        for strips in _strips(polygon, main, options):
            fits = [measured(strip) for strip in strips]
            if all(each and each.form == "gabled" for each in fits):
                return [
                    _roof(each, strip) for each, strip in zip(fits, strips, strict=True) if each
                ]
        parts = []

    def over(parts: Sequence[tuple[shapely.Polygon, float]]) -> list[Roof]:
        """A roof for each part, going by the largest, or nothing if that has none that fits."""
        found: list[Roof] = []
        first: Fit | None = None
        for part, angle in parts:
            each = measured(part, angle)
            if each:
                found.append(_roof(each, part))
                first = first or each
            elif first:
                above = returns.heights[returns.over(part.buffer(-0.2))]
                middle = float(np.median(above)) if above.size else 0.0
                top = float(np.percentile(above, 90)) if above.size else np.inf
                found.append(_roof(_like(first, frame_of(part, angle), middle, options, top), part))
            else:
                return []
        return found

    def told(found: Sequence[Roof]) -> float:
        """How much of the footprint is under a roof that was measured."""
        return sum(each.outline.area for each in found if each.source == "measured")

    square = over([(part, main) for part in parts])
    other = over(askew(polygon, options))
    return other if told(other) > options.turning * told(square) else square


def _guessed(
    polygon: shapely.Polygon, returns: Returns, height: float, options: Fitting
) -> list[Roof]:
    """Two slopes over each part of something like a house whose roof cannot be made out."""
    angle = main_angle(polygon)
    found: list[Roof] = []
    first: Fit | None = None
    for part in wings(polygon, options):
        frame = frame_of(part, angle)
        frame = frame if frame.along >= frame.across else frame.turned()
        over = returns.heights[returns.over(part.buffer(-0.2)) & returns.raised]
        rise = min(options.usual * frame.across, options.tall)
        middle = float(np.median(over)) if over.size else 0.0
        if first is None:
            narrowest, widest = options.widths
            if over.size < options.samples or not narrowest <= 2 * frame.across <= widest:
                return []
            if np.ptp(np.percentile(over, [10, 90])) < options.uneven * rise:
                return []
            # The height is that of nearly the highest thing in it, which is the ridge.
            eaves = max(height - rise, options.eaves)
            if height <= eaves:
                return []
            each = first = Fit("gabled", frame, HIPS[0], eaves, height, np.nan, np.nan)
        else:
            each = _like(first, frame, middle, options)
        found.append(_roof(each, part))
    return found


def _roof(fit: Fit, outline: shapely.Polygon) -> Roof:
    # Clockwise from north. A ridge has no front, but a roof with one slope has a high side.
    bearing = {"flat": 0.0, "mono-pitch": -fit.frame.angle}.get(
        fit.form, np.pi / 2 - fit.frame.angle
    )
    return Roof(
        form=fit.form,
        direction=float(np.degrees(bearing) % 360),
        hip_start=fit.hips[0],
        hip_end=fit.hips[1],
        eaves=fit.eaves,
        ridge=fit.ridge,
        source="inferred" if np.isnan(fit.error) else "measured",
        error=None if np.isnan(fit.error) else fit.error,
        outline=outline,
    )


def _like(main: Fit, frame: Frame, middle: float, options: Fitting, top: float = np.inf) -> Fit:
    """A roof for a wing that cannot be measured, as steep as what it is joined to but no higher,
    and no higher than `top`, which is nearly the highest thing seen over it."""
    none = (False, False)
    highest = main.eaves if main.slope == 0 else main.ridge
    if top > max(middle, options.eaves):
        highest = min(highest, top)
    if middle < options.eaves:
        middle = main.eaves
    middle = min(middle, highest)
    lengthwise = frame if frame.along >= frame.across else frame.turned()
    rise = 2 * min(main.slope * lengthwise.across / 2, middle - options.eaves, highest - middle)
    if main.form == "mono-pitch" or rise < options.gentle * lengthwise.across:
        return Fit("flat", frame, none, middle, middle, np.nan, np.nan)
    return Fit("gabled", lengthwise, none, middle - rise / 2, middle + rise / 2, np.nan, np.nan)
