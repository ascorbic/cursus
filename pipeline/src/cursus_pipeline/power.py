"""Overhead lines: what carries them, where it really stands, and how the wires hang between.

OpenStreetMap maps a line through the nodes that hold it up. Lidar shows where a pylon stands far
better than the map does, but not how high it is: a lattice is mostly air, so its highest return is
only a height that it has at least. It shows few poles and no wires at all.
"""

import math
from collections import defaultdict
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from itertools import pairwise
from typing import Literal

import numpy as np
from numpy.typing import NDArray

from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Attributes
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH

type HeightSource = Literal["measured", "mapped", "inferred"]
type Point = tuple[float, float]

SUPPORTS = ("thing.pylon", "thing.power_pole")


@dataclass(frozen=True)
class Layout:
    """How the wires of a line are held, in metres. All provisional.

    `tips` are where a support holds them: how far to the right of it, going along the line, and how
    far below its top. Each hangs `string` below that, or stands above it if that is less than 0.
    Where a support holds the pull of a line that turns or ends, its strings lie along the wires.
    """

    tips: tuple[tuple[float, float], ...]
    string: float
    # Wires of each conductor, side by side.
    bundle: int
    radius: float
    # A wire hangs in a curve that is this many metres times `cosh(x / curve)`.
    curve: float
    # How high its supports are if nothing says, and the highest that they come.
    height: float
    highest: float
    # Supports that are higher than the usual come so much higher at a time.
    step: float
    # Wires are put up to be no nearer to the ground than this.
    clearance: float
    # Two supports further apart than this have one between them that the map lacks.
    longest: float


def _both(*arms: tuple[float, float]) -> tuple[tuple[float, float], ...]:
    return tuple((side * across, below) for across, below in arms for side in (-1, 1))


# By voltage in kilovolts and number of circuits. The first wire of a pylon is its earth wire.
LAYOUTS: Mapping[str, Layout] = {
    # The L2 towers of the supergrid, with two wires in each conductor.
    "400": Layout(
        ((0.0, 0.0), *_both((5.6, 1.8), (6.2, 10.4), (5.8, 19.2))),
        3.6, 2, 0.0143, 1750, 41.6, 53.6, 3.0, 7.6, 500,
    ),
    "132": Layout(
        ((0.0, 0.0), *_both((4.3, 3.7), (5.2, 7.8), (4.5, 11.7))),
        1.6, 1, 0.0098, 1930, 25.6, 37.6, 3.0, 6.7, 420,
    ),
    "33x2": Layout(
        _both((1.1, 0.25), (1.1, 1.55), (1.1, 2.85)),
        -0.3, 1, 0.007, 1150, 11.5, 15.0, 0.5, 5.8, 260,
    ),
    "33": Layout(
        ((-1.25, 0.15), (0.0, 0.15), (1.25, 0.15)),
        -0.35, 1, 0.007, 1150, 10.5, 14.0, 0.5, 5.8, 260,
    ),
    "11": Layout(
        ((-0.75, 0.2), (0.0, 0.0), (0.75, 0.2)), -0.2, 1, 0.005, 1000, 9.2, 13.0, 0.5, 5.8, 190,
    ),
    "11x2wire": Layout(
        ((-0.6, 0.15), (0.6, 0.15)), -0.2, 1, 0.005, 1000, 9.0, 13.0, 0.5, 5.8, 190,
    ),
    # The wires of a village street, twisted together into one black cable.
    "low": Layout(((0.0, 0.35),), 0.0, 1, 0.02, 260, 7.6, 10.0, 0.5, 5.2, 80),
}  # fmt: skip
ORDER = tuple(LAYOUTS)


@dataclass(frozen=True)
class Options:
    """In metres, other than where it says. All provisional."""

    # Most of a pylon that lidar shows is within so much of where the map has it.
    near: float = 8.0
    # What is lower than this is a crop or a hedge.
    crop: float = 2.0
    # It is at least so many samples, no wider than this, and as high as this somewhere.
    samples: int = 4
    widest: float = 22.0
    tall: float = 4.0
    # A highest return that is at least this share of the usual height is the top.
    believed: float = 0.78
    # Wires that are nearer to the ground than this share of what they are put up at are too low for
    # the heights that lidar shows to be the whole of them.
    low: float = 0.75
    # A mast stands this far clear of what is around it.
    stands_out: float = 3.0
    mast: float = 15.0
    # A line whose voltage nobody has said is of low voltage if the middle one of its spans is
    # shorter than this.
    village: float = 55.0
    # A line that bends by more than this, in degrees, pulls on its support.
    turn: float = 5.0
    # A vertex that is no support and is further than this from straight is one that was not said.
    astray: float = 2.5
    # A second line is held this far below the first.
    under: float = 0.9
    step: float = 2.0
    # The support itself, and what grows at its foot, does not count as something in the way.
    beside: float = 4.0
    # A pole is stayed if its wires pull it to one side by this much, as a share of the pull of a
    # line that ends there.
    pulled: float = 0.25


OPTIONS = Options()


def thing_of(tags: Mapping[str, str]) -> tuple[str, Attributes] | None:
    """The class of the thing that an element is, and what it says about it.

    A street lamp is often mapped as a utility pole too, and is none. A tower is one only if it is
    for radio: the others are churches, follies and lookouts.
    """
    power, made = tags.get("power"), tags.get("man_made")
    if power in ("tower", "portal"):
        return "pylon", _said(tags)
    if power == "pole":
        return "power_pole", _said(tags)
    if power == "transformer":
        return "substation_kit", {"variant": "transformer"}
    if (
        power == "substation"
        and tags.get("building", "no") == "no"
        and tags.get("location") not in ("indoor", "underground", "rooftop")
    ):
        return "substation_kit", {"variant": "kiosk"}
    if made == "utility_pole" and "highway" not in tags:
        if tags.get("utility") in ("street_lighting", "power"):
            return ("power_pole", _said(tags)) if tags["utility"] == "power" else None
        return "telephone_pole", _said(tags)
    if tags.get("building", "no") != "no" and made not in ("mast", "water_tower"):
        return None
    if made == "water_tower":
        return "tower", {"variant": "water"}
    lattice = tags.get("tower:construction") == "lattice"
    if made == "communications_tower" or (
        made == "tower" and (lattice or tags.get("tower:type") == "communication")
    ):
        return "tower", {"variant": "lattice"} if lattice else {}
    if made == "mast":
        lit = tags.get("tower:type") == "lighting"
        return "mast", {"variant": "lighting"} if lit else {"variant": "lattice"} if lattice else {}
    return None


def _said(tags: Mapping[str, str]) -> Attributes:
    found: Attributes = {}
    if tags.get("poles") in ("bipole", "two") or tags.get("structure") in ("bipole", "H-frame"):
        found["variant"] = "twin"
    if "transformer" in tags:
        found["transformer"] = True
    if tags.get("line_attachment") == "anchor" or tags.get("line_management") == "termination":
        found["strain"] = True
    if tags.get("guyed") == "yes":
        found["stayed"] = True
    return found


def line_of(tags: Mapping[str, str]) -> bool:
    """Whether an element is a line in the open air, and not the bars of a substation."""
    return (
        tags.get("power") in ("line", "minor_line")
        and tags.get("location") not in ("underground", "underwater")
        and tags.get("line") not in ("bay", "busbar")
    )


def layout_of(tags: Mapping[str, str], spans: Sequence[float], options: Options = OPTIONS) -> str:
    """Which layout a line has, by its voltage and the number of its wires.

    Most lines on poles have no voltage in the map. Those of a village are on poles a garden or two
    apart, and those of 11,000 volts are about 90 m apart.
    """
    volts = [int(each) for each in tags.get("voltage", "").split(";") if each.isdigit()]
    wires = int(tags["cables"]) if tags.get("cables", "").isdigit() else None
    if volts:
        highest = max(volts)
        if highest >= 200_000:
            return "400"
        if highest >= 66_000:
            return "132"
        if highest >= 20_000:
            return "33x2" if (wires or 3) >= 6 else "33"
        if highest < 1_000:
            return "low"
    elif spans and float(np.median(spans)) < options.village:
        return "low"
    if (wires or 3) >= 6:
        return "33x2"
    return "11x2wire" if wires == 2 else "11"


@dataclass(frozen=True)
class Seen:
    """What lidar shows of something tall."""

    easting: float
    northing: float
    top: float


def see_pylon(canopy: Mosaic, place: Point, options: Options = OPTIONS) -> Seen | None:
    """Where a pylon stands, as the middle of what lidar shows of it, and its highest return.

    Nothing if it cannot be told from what is around it, such as trees.
    """
    reach = math.ceil(options.near + options.widest / 2)
    samples, easts, norths = _around(canopy, place, reach)
    best: NDArray[np.bool_] | None = None
    for patch in _patches(samples > options.crop):
        if patch.sum() < options.samples or samples[patch].max() < options.tall:
            continue
        edge = patch[0].any() or patch[-1].any() or patch[:, 0].any() or patch[:, -1].any()
        rows, columns = np.nonzero(patch)
        wide = max(np.ptp(rows), np.ptp(columns))
        nearest = np.hypot(easts[patch] - place[0], norths[patch] - place[1]).min()
        if edge or wide > options.widest or nearest > options.near:
            continue
        if best is None or patch.sum() > best.sum():
            best = patch
    if best is None:
        return None
    return Seen(float(easts[best].mean()), float(norths[best].mean()), float(samples[best].max()))


def see_mast(canopy: Mosaic, place: Point, options: Options = OPTIONS) -> Seen | None:
    """The same for a mast, if it stands well clear of everything around it."""
    samples, easts, norths = _around(canopy, place, 12)
    away = np.hypot(easts - place[0], norths - place[1])
    near = np.where(away <= 5, samples, 0)
    row, column = np.unravel_index(int(near.argmax()), near.shape)
    top, east, north = float(near[row, column]), easts[row, column], norths[row, column]
    ring = np.hypot(easts - east, norths - north)
    around = samples[(ring > 4) & (ring < 8)]
    if top < 8 or top < float(np.quantile(around, 0.9)) + options.stands_out:
        return None
    return Seen(float(east), float(north), top)


def _around(
    raster: Mosaic, place: Point, reach: float
) -> tuple[NDArray[np.float64], NDArray[np.float64], NDArray[np.float64]]:
    box = Box.around((*place, *place), reach)
    samples = np.nan_to_num(raster.read(box).astype(np.float64), nan=0.0)
    easts, norths = np.meshgrid(*box.positions())
    return samples, easts, norths


def _patches(there: NDArray[np.bool_]) -> Iterator[NDArray[np.bool_]]:
    """Samples that touch or are one apart, as a lattice shows with holes in it."""
    left = there.copy()
    rows, columns = there.shape
    for start in zip(*(each.tolist() for each in np.nonzero(there)), strict=True):
        if not left[start]:
            continue
        patch, edge = np.zeros_like(there), [start]
        left[start] = False
        while edge:
            row, column = edge.pop()
            patch[row, column] = True
            south, west = max(row - 2, 0), max(column - 2, 0)
            window = (slice(south, min(row + 3, rows)), slice(west, min(column + 3, columns)))
            found = np.argwhere(left[window]) + np.array([south, west])
            left[window] = False
            edge.extend((int(each[0]), int(each[1])) for each in found)
        yield patch


@dataclass(frozen=True)
class Support:
    """A pylon or a pole."""

    id: str
    class_: str
    easting: float
    northing: float
    # Of the ground.
    ground: float
    height: float
    height_source: HeightSource
    attrs: Attributes = field(default_factory=dict)

    @property
    def place(self) -> Point:
        return self.easting, self.northing


def height_of(
    layout: Layout, mapped: float | None, seen: float | None, options: Options = OPTIONS
) -> tuple[float, HeightSource]:
    """How high a support is above the ground. What the map says counts for more than lidar here, as
    somebody measured it and the highest return may be from any part of a lattice."""
    if mapped is not None:
        return mapped, "mapped"
    if seen is not None and options.believed * layout.height <= seen <= layout.highest * 1.1:
        return seen, "measured"
    return layout.height, "inferred"


@dataclass(frozen=True)
class Line:
    """A line with what holds it up, in order. Each part runs between two supports, and has the
    furthest that a vertex between them, which is no support, is from straight."""

    id: str
    layout: str
    supports: tuple[str, ...]
    astray: tuple[float, ...]


def line_from(
    feature: str,
    tags: Mapping[str, str],
    nodes: Sequence[tuple[str, Point]],
    known: Mapping[str, object],
    options: Options = OPTIONS,
) -> Line | None:
    """A line as the map has it, or nothing if fewer than two of its nodes hold it up."""
    at = [index for index, (node, _) in enumerate(nodes) if node in known]
    if len(at) < 2:
        return None
    lengths = [math.dist(nodes[a][1], nodes[b][1]) for a, b in pairwise(at)]
    astray = tuple(
        max((_off(place, nodes[a][1], nodes[b][1]) for _, place in nodes[a + 1 : b]), default=0.0)
        for a, b in pairwise(at)
    )
    return Line(
        feature, layout_of(tags, lengths, options), tuple(nodes[each][0] for each in at), astray
    )


def _off(place: Point, start: Point, end: Point) -> float:
    """How far a place is from the straight line between two others."""
    along = math.dist(start, end)
    if along == 0:
        return math.dist(place, start)
    east, north = end[0] - start[0], end[1] - start[1]
    return abs(east * (place[1] - start[1]) - north * (place[0] - start[0])) / along


def bearing(start: Point, end: Point) -> float:
    """In degrees clockwise from north."""
    return math.degrees(math.atan2(end[0] - start[0], end[1] - start[1])) % 360


def turned(one: float, other: float) -> float:
    """How far one bearing is from another, from -180 up to 180 degrees."""
    return (other - one + 180) % 360 - 180


def facings(places: Sequence[Point]) -> tuple[list[float], list[bool]]:
    """Which way a line goes at each of its supports, half way between how it comes and how it
    leaves, and whether each is at an end."""
    ways = [bearing(one, other) for one, other in pairwise(places)]
    found = [ways[0]]
    for before, after in pairwise(ways):
        found.append((before + turned(before, after) / 2) % 360)
    found.append(ways[-1])
    return found, [True, *(False for _ in ways[1:]), True]


@dataclass(frozen=True)
class End:
    """One end of a span: the support, which way the line goes there, and the height above `ODN`
    that the wires are held below."""

    support: str
    easting: float
    northing: float
    level: float
    facing: float
    strain: bool
    # Of that level, above the ground.
    height: float


@dataclass(frozen=True)
class Span:
    line: str
    layout: str
    # Counted from 0 along the line.
    part: int
    start: End
    end: End

    @property
    def length(self) -> float:
        return math.dist(
            (self.start.easting, self.start.northing), (self.end.easting, self.end.northing)
        )

    @property
    def sag(self) -> float:
        """How far the middle of a wire is below the straight line between its ends."""
        return self.length**2 / (8 * LAYOUTS[self.layout].curve)

    @property
    def middle(self) -> Point:
        return (
            (self.start.easting + self.end.easting) / 2,
            (self.start.northing + self.end.northing) / 2,
        )


def held(end: End, layout: Layout) -> list[tuple[float, float, float]]:
    """Where each wire is at one end of a span."""
    right = math.radians(end.facing + 90)
    return [
        (
            end.easting + across * math.sin(right),
            end.northing + across * math.cos(right),
            # An earth wire, which is the first of a pylon, has no insulator.
            end.level - below - (0 if below == 0 and layout.string > 0 else _hung(end, layout)),
        )
        for across, below in layout.tips
    ]


def _hung(end: End, layout: Layout) -> float:
    return 0.0 if end.strain and layout.string > 0 else layout.string


def curves(span: Span, step: float) -> NDArray[np.float64]:
    """Points along each wire: an easting, a northing and a height above `ODN`. The first axis is
    of wires, and the second runs along them."""
    layout = LAYOUTS[span.layout]
    share = np.linspace(0, 1, max(math.ceil(span.length / step), 2) + 1)
    drop = 4 * span.sag * share * (1 - share)
    return np.array(
        [
            np.column_stack(
                [*(a + (b - a) * share for a, b in zip(one[:2], other[:2], strict=True)),
                 one[2] + (other[2] - one[2]) * share - drop]
            )
            for one, other in zip(held(span.start, layout), held(span.end, layout), strict=True)
        ]
    )  # fmt: skip


@dataclass(frozen=True)
class Clearance:
    """How far the wires of a span are above the ground, and above what lidar shows on it, at the
    nearest. That is less than 0 where they would go through it."""

    ground: float
    above: float
    # Where they come nearest to what stands there.
    place: Point


def clearance(span: Span, ground: Mosaic, canopy: Mosaic, options: Options = OPTIONS) -> Clearance:
    """Nothing within `beside` of a support counts as in the way. Where there is no ground, nothing
    is known to be there either."""
    points = curves(span, options.step)
    along = np.linspace(0, span.length, points.shape[1])
    open_ = (along >= options.beside) & (along <= span.length - options.beside)
    points = points[:, open_ if open_.any() else slice(None)].reshape(-1, 3)
    (west, south), (east, north) = (
        edge.tolist() for edge in (points[:, :2].min(axis=0), points[:, :2].max(axis=0))
    )
    box = Box.around((west, south, east, north), 1)
    columns = np.rint(points[:, 0] - AREA_EAST[0] - 0.5).astype(int) - box.west
    rows = np.rint(points[:, 1] - AREA_NORTH[0] - 0.5).astype(int) - box.south
    over = points[:, 2] - ground.read(box).astype(np.float64)[rows, columns]
    over = np.nan_to_num(over, nan=np.inf)
    above = over - np.nan_to_num(canopy.read(box).astype(np.float64), nan=0.0)[rows, columns]
    nearest = int(above.argmin())
    return Clearance(
        float(over.min()),
        float(above[nearest]),
        (float(points[nearest, 0]), float(points[nearest, 1])),
    )


def hang(
    lines: Sequence[Line], supports: Mapping[str, Support], options: Options = OPTIONS
) -> tuple[list[Span], dict[str, Support]]:
    """Hang every line on its supports, and say of each support what it carries.

    A support has its arms across the line with the highest voltage. Any other line that it holds
    and that goes another way is a little below, on arms of its own.
    """
    first: dict[str, tuple[int, str, float]] = {}
    ways: dict[tuple[str, str], tuple[float, bool]] = {}
    ends: dict[str, int] = defaultdict(int)
    ranked = sorted(lines, key=lambda each: (ORDER.index(each.layout), each.id))
    for line in ranked:
        facing, last = facings([supports[each].place for each in line.supports])
        for each, way, end in zip(line.supports, facing, last, strict=True):
            ways.setdefault((line.id, each), (way, end))
            ends[each] += 1 if end else 2
            first.setdefault(each, (ORDER.index(line.layout), line.id, way))
    spans = []
    for line in ranked:
        places = [supports[each].place for each in line.supports]
        for part, (a, b) in enumerate(pairwise(line.supports)):
            if a == b:
                continue
            made = []
            for index, each in ((part, a), (part + 1, b)):
                support = supports[each]
                way, end = ways[line.id, each]
                main = first[each]
                under = 0.0
                if main[1] != line.id:
                    # A line that is mapped in two pieces goes straight on where they meet.
                    if abs(math.sin(math.radians(turned(main[2], way)))) < 0.35:
                        way = (main[2] + (180 if abs(turned(main[2], way)) > 90 else 0)) % 360
                    elif support.class_ != "thing.pylon":
                        under = options.under
                before = bearing(places[index - 1], places[index]) if index else way
                after = (
                    bearing(places[index], places[index + 1]) if index + 1 < len(places) else way
                )
                strain = (
                    bool(support.attrs.get("strain"))
                    or ends[each] < 2
                    or (end and under > 0)
                    or abs(turned(before, after)) > options.turn
                )
                level = support.ground + support.height - under
                made.append(
                    End(
                        each,
                        support.easting,
                        support.northing,
                        level,
                        way,
                        strain,
                        support.height - under,
                    )
                )
            spans.append(Span(line.id, line.layout, part, *made))
    carried = dict(supports)
    holds: dict[str, list[tuple[Span, End]]] = defaultdict(list)
    for span in spans:
        for held_at in (span.start, span.end):
            holds[held_at.support].append((span, held_at))
    for name, held_here in holds.items():
        main_span, main_end = held_here[0]
        attrs: Attributes = {
            **supports[name].attrs,
            "carries": main_span.layout,
            "facing": main_end.facing,
        }
        if any(each.strain for _, each in held_here):
            attrs["strain"] = True
        if supports[name].class_ != "thing.pylon":
            stay = _stay(name, held_here, options)
            if stay is not None:
                attrs["stay"] = stay
        for _, other in held_here[1:]:
            if abs(math.sin(math.radians(turned(main_end.facing, other.facing)))) >= 0.35:
                attrs["branch"] = round(other.facing, 1)
                break
        carried[name] = replace(supports[name], attrs=attrs)
    return spans, carried


def _stay(name: str, holds: Sequence[tuple[Span, End]], options: Options = OPTIONS) -> float | None:
    """The bearing of a wire that holds a pole against what it carries, if that is needed."""
    east = north = 0.0
    for span, end in holds:
        other = span.end if span.start.support == name else span.start
        way = math.radians(bearing((end.easting, end.northing), (other.easting, other.northing)))
        east, north = east + math.sin(way), north + math.cos(way)
    if math.hypot(east, north) < options.pulled:
        return None
    return round(bearing((east, north), (0, 0)), 1)


@dataclass(frozen=True)
class Hung:
    """A span that is drawn, or the reason that it is not."""

    span: Span
    clearance: Clearance
    # None if it is drawn.
    refused: str | None
    # What a person who maps should look at, drawn or not.
    notes: tuple[str, ...]


def judge(span: Span, astray: float, found: Clearance, options: Options = OPTIONS) -> Hung:
    """Whether to draw a span. One with a support that the map lacks is drawn only if it is clear of
    everything, and not if the line went elsewhere between."""
    layout = LAYOUTS[span.layout]
    notes = []
    if span.length > layout.longest or astray > options.astray:
        notes.append("missing support")
    if found.ground < options.low * layout.clearance:
        notes.append("low")
    if found.above < 0:
        notes.append("through something")
    refused = None
    if astray > 4 * options.astray:
        refused = "the line goes elsewhere between its supports"
    elif "missing support" in notes and len(notes) > 1:
        refused = "a support is missing and the wires would not be clear"
    elif span.length > 2 * layout.longest:
        refused = "a support is missing"
    elif found.ground < 2:
        refused = "the wires would touch the ground"
    return Hung(span, found, refused, tuple(notes))


def raised(
    lines: Sequence[Line],
    supports: Mapping[str, Support],
    ground: Mosaic,
    canopy: Mosaic,
    options: Options = OPTIONS,
) -> tuple[list[Hung], dict[str, Support]]:
    """Hang some lines, with supports as high as their wires need to be clear, unless the map says
    how high they are.

    A longer pole is what is put up where a line crosses a dip or a tree, so the height that nobody
    knows is the lowest usual one that will do, up to the highest that they come. What lidar shows
    is no more than a height that a pylon has at least.

    What each span needs is found from the usual heights, and a support has the most that any of
    its spans needs. So how high one is depends on nothing further off than the next ones along.
    """
    supports = dict(supports)
    astray = {line.id: line.astray for line in lines}

    def look(span: Span) -> Hung:
        found = clearance(span, ground, canopy, options)
        return judge(span, astray[span.line][span.part], found, options)

    more: dict[str, float] = {}
    for span in hang(lines, supports, options)[0]:
        for name, metres in _needed(span, supports, look).items():
            more[name] = max(metres, more.get(name, 0.0))
    for name, metres in more.items():
        height = round(supports[name].height + metres, 2)
        supports[name] = replace(supports[name], height=height, height_source="inferred")
    spans, carried = hang(lines, supports, options)
    return [look(span) for span in spans], carried


def _needed(
    span: Span, supports: Mapping[str, Support], look: Callable[[Span], Hung]
) -> dict[str, float]:
    """How much higher each support of a span has to be for its wires to be clear of everything, or
    of the ground if they cannot be of all else. Nothing for one that is high enough or known."""
    layout = LAYOUTS[span.layout]
    at_first = look(span)
    # Higher poles are no answer to one that the map lacks.
    if "missing support" in at_first.notes:
        return {}
    unknown = ("inferred", "measured") if "low" in at_first.notes else ("inferred",)
    clear_of_ground: dict[str, float] | None = None
    for count in range(math.ceil((layout.highest - layout.height) / layout.step) + 1):
        up = {
            end.support: min(count * layout.step, max(layout.highest - support.height, 0.0))
            for end in (span.start, span.end)
            if (support := supports[end.support]).height_source in unknown
        }
        start, end = (
            replace(
                each,
                level=each.level + up.get(each.support, 0.0),
                height=each.height + up.get(each.support, 0.0),
            )
            for each in (span.start, span.end)
        )
        found = look(replace(span, start=start, end=end))
        wanted = {name: metres for name, metres in up.items() if metres > 0}
        if found.clearance.ground >= layout.clearance:
            if found.clearance.above >= 0:
                return wanted
            if clear_of_ground is None:
                clear_of_ground = wanted
        if not up:
            break
    return clear_of_ground or {}
