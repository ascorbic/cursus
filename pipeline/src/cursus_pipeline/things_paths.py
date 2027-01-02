"""Things on paths: gates, stiles, guideposts, boards, benches and the like.

Gates and what else opens a barrier are features of the kind `barrier`, of the class `barrier.gate`,
and have been since before there were things. They keep that identity, and are things as well.
"""

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import shapely

from cursus_pipeline.tables import Attributes, Barrier, Version
from cursus_pipeline.thing_families import Around, Family, Placed, bearing, heading, towards
from cursus_pipeline.way_widths import Widths, width_of

GATE = "barrier.gate"
# What the source's words for openings in a barrier are as things. An `entrance` has nothing in it.
OPENINGS: Mapping[str, str] = {
    "barrier=gate": "gate",
    "barrier=hampshire_gate": "gate",
    "barrier=sliding_gate": "gate",
    "barrier=wicket_gate": "gate",
    "barrier=kissing_gate": "kissing_gate",
    "barrier=stile": "stile",
    "barrier=squeeze": "stile",
    "barrier=cattle_grid": "cattle_grid",
    "barrier=lift_gate": "lift_gate",
    "barrier=swing_gate": "lift_gate",
}
# Those that only people on foot go through.
NARROW = ("kissing_gate", "stile")
VARIANTS: Mapping[str, str] = {
    "barrier=hampshire_gate": "wire",
    "barrier=sliding_gate": "sliding",
    "barrier=wicket_gate": "wicket",
    "barrier=squeeze": "squeeze",
    "barrier=swing_gate": "swing",
}
# The source's words for sorts of stile, and for how many poles or hoops there are.
SORTS: Mapping[tuple[str, str], str] = {
    ("stile", "stepover"): "step",
    ("stile", "squeezer"): "squeeze",
    ("stile", "ladder"): "ladder",
    ("lift_gate:type", "double"): "double",
    ("cycle_barrier", "single"): "single",
    ("cycle_barrier", "double"): "double",
    ("cycle_barrier", "triple"): "triple",
    ("cycle_barrier", "diagonal"): "diagonal",
    ("bollard", "removable"): "removable",
    ("bollard", "rising"): "rising",
    ("backrest", "no"): "backless",
}
MATERIALS: Mapping[str, str] = {
    "metal": "metal",
    "steel": "metal",
    "aluminium": "metal",
    "wood": "wood",
    "concrete": "concrete",
    "stone": "stone",
    "plastic": "plastic",
}
INFORMATION: Mapping[str, str] = {
    "guidepost": "guidepost",
    "route_marker": "guidepost",
    "board": "board",
    "map": "board",
}


@dataclass(frozen=True)
class Gateways:
    """How wide what closes a gap is, in metres, if the map does not say."""

    # The usual gate of a field is 12 feet, and they are made a foot or two wider and narrower.
    field: float = 3.6
    wider: tuple[float, ...] = (3.6, 4.2, 4.8)
    # Two of them, for what is too wide for one.
    widest: float = 11.0
    bridle: float = 1.6
    foot: float = 1.2
    kissing: float = 1.6
    # Room beside a track or a road that goes through one gate, and through two.
    beside: float = 0.4
    verge: float = 0.7
    least: float = 0.8
    # A way goes through a gate that is one of its nodes, or that is this near to it.
    through: float = 1.5
    # And a gate is in a barrier this near, however the two are drawn.
    near: float = 3.0
    # How much further than the gate itself the ends of a barrier on each side of it can be.
    slack: float = 4.0


GATEWAYS = Gateways()


def gate_attributes(tags: Mapping[str, str]) -> Attributes:
    """The attributes of a gate that are about what it is like, and not where it is."""
    return {
        "variant": _sort(tags) or VARIANTS.get(f"barrier={tags['barrier']}"),
        "material": MATERIALS.get(tags.get("material", "")),
    }


def observe(tags: Mapping[str, str]) -> tuple[str, Attributes] | None:
    """Things that open no barrier. Gates are observed with the barriers that they are in."""
    found: str | None = None
    attrs: Attributes = {}
    if tags.get("barrier") in ("bollard", "cycle_barrier"):
        found = tags["barrier"]
    elif tags.get("tourism") == "information" and tags.get("information") in INFORMATION:
        found = INFORMATION[tags["information"]]
        if tags["information"] == "route_marker":
            attrs["variant"] = "marker"
    elif tags.get("amenity") == "bench":
        found = "bench"
    elif tags.get("leisure") == "picnic_table":
        found = "picnic_table"
    if found is None:
        return None
    return found, {
        "facing": bearing(tags.get("direction")),
        "variant": _sort(tags),
        "material": MATERIALS.get(tags.get("material", "")),
    } | attrs


def _sort(tags: Mapping[str, str]) -> str | None:
    return next((SORTS[each] for each in tags.items() if each in SORTS), None)


def thing_class(gate: Version) -> str | None:
    """What a feature of the class `barrier.gate` is as a thing, or None if there is nothing."""
    return OPENINGS.get(str(gate.attrs.get("value")))


def through(
    gate: Version, ways: Sequence[Version], widths: Widths, options: Gateways = GATEWAYS
) -> list[Version]:
    """The ways that go through a gate, the widest first."""
    found = [
        each
        for each in ways
        if not any(each.attrs.get(name) for name in ("bridge", "tunnel", "layer"))
        and (
            any(node.id in gate.evidence for node in each.nodes)
            or each.geometry.distance(gate.geometry) <= options.through
        )
    ]
    return sorted(found, key=lambda each: (-width_of(each, widths), each.feature))


def opening_of(
    gate: Version, ways: Sequence[Version], widths: Widths, options: Gateways = GATEWAYS
) -> float:
    """How wide the gap is that a gate closes."""
    mapped = gate.attrs.get("width")
    if isinstance(mapped, int | float) and options.least <= mapped <= options.widest:
        return float(mapped)
    class_ = thing_class(gate)
    if class_ == "kissing_gate":
        return options.kissing
    if class_ == "stile" or gate.attrs.get("variant") == "wicket":
        return options.foot
    passing = through(gate, ways, widths, options)
    if not passing:
        return options.field
    widest = passing[0]
    if widest.class_ != "way.path":
        road = width_of(widest, widths)
        # It is closed by one gate as long as there are gates of that size.
        sizes = options.wider if class_ in ("gate", None) else ()
        one = next((each for each in sizes if each >= road + options.beside), None)
        return min(one or road + options.verge, options.widest)
    if any(each.attrs.get("value") == "highway=bridleway" for each in passing):
        return options.bridle
    return options.foot


@dataclass(frozen=True)
class Settings:
    """What sort of place something is in, by what is how near. In metres."""

    # A gate this near to a building is a home's or a yard's, and not a field's.
    home: float = 25.0


SETTINGS = Settings()


def setting_of(place: shapely.Geometry, around: Around, options: Settings = SETTINGS) -> str | None:
    """`camp` on the army's land, `home` by a building, or None."""
    for each in around.mapped:
        if (
            each.role == "landuse"
            and each.attrs.get("value") == "landuse=military"
            and each.geometry.intersects(place)
        ):
            return "camp"
    if any(each.geometry.distance(place) <= options.home for each in around.buildings):
        return "home"
    return None


@dataclass(frozen=True)
class Gap:
    """Where what is in a barrier stands, which way the barrier goes there, and how wide the gap is
    from one end of it to the other, if both are known."""

    at: tuple[float, float]
    facing: float
    wide: float | None


def gap_of(gate: Version, width: float, around: Around, options: Gateways = GATEWAYS) -> Gap | None:
    """Where the gap is that a gate stands in, if there is a barrier near."""
    near = [
        (round(each.geometry.distance(gate.geometry), 3), each.feature, each)
        for each in around.lines
        if each.geometry.distance(gate.geometry) <= options.near
    ]
    if not near:
        return None
    _, feature, barrier = min(near, key=lambda each: each[:2])
    line = barrier.geometry
    along = line.project(gate.geometry)
    # Ends of what is left of it, each at how far along the line as it is drawn.
    before: tuple[float, shapely.Point] | None = None
    after: tuple[float, shapely.Point] | None = None
    for stretch in around.stretches:
        if stretch.feature != feature:
            continue
        for end in (shapely.Point(stretch.geometry.coords[k]) for k in (0, -1)):
            place = line.project(end)
            if abs(place - along) > width / 2 + options.slack:
                continue
            if place <= along and _is_end(stretch, line, along, later=True):
                before = max(before or (place, end), (place, end), key=lambda each: each[0])
            elif place >= along and _is_end(stretch, line, along, later=False):
                after = min(after or (place, end), (place, end), key=lambda each: each[0])
    if before and after:
        (_, one), (_, other) = before, after
        wide = one.distance(other)
        if wide > options.least / 2:
            return Gap(
                ((one.x + other.x) / 2, (one.y + other.y) / 2),
                towards((one.x, one.y), (other.x, other.y)),
                wide,
            )
    place = line.interpolate(along)
    return Gap((place.x, place.y), heading(line, along), None)


def _is_end(stretch: Barrier, line: shapely.Geometry, along: float, *, later: bool) -> bool:
    """Whether a stretch is all on the one side of a gate."""
    ends = [line.project(shapely.Point(stretch.geometry.coords[k])) for k in (0, -1)]
    return bool(max(ends) <= along if later else min(ends) >= along)


KIND_OF_WAY: Mapping[str, str] = {"way.track": "track", "way.path": "path"}


def place_opening(gate: Version, around: Around, options: Gateways = GATEWAYS) -> Placed:
    """Put a gate in the gap of its barrier. Without one near, it stands across its way."""
    passing = through(gate, around.ways, around.widths, options)
    width = opening_of(gate, around.ways, around.widths, options)
    drawn = gate.attrs.get("facing")
    # One that is drawn from post to post is where it is drawn.
    gap = None if drawn is not None else gap_of(gate, width, around, options)
    source = "inferred"
    if gap:
        (easting, northing), facing = gap.at, gap.facing
        if gap.wide is not None and gap.wide < width:
            width = max(gap.wide, options.least)
    else:
        easting, northing = gate.geometry.x, gate.geometry.y
        if isinstance(drawn, int | float):
            facing, source = float(drawn), "mapped"
        elif passing:
            line = passing[0].geometry
            facing = heading(line, line.project(gate.geometry), 2) + 90
        else:
            facing = 0.0
            source = ""
    attrs: dict[str, Any] = {
        "width": round(width * 100),
        "variant": gate.attrs.get("variant"),
        "material": gate.attrs.get("material"),
        "through": KIND_OF_WAY.get(passing[0].class_, "road") if passing else None,
    }
    if thing_class(gate) == "gate":
        attrs["setting"] = setting_of(gate.geometry, around)
    if gap and gap.wide is not None and gap.wide > width + 0.3:
        attrs["gap"] = round(gap.wide * 100)
    if source:
        # A line has no front, so only half the circle is needed to say which way it goes.
        # To a tenth of a degree first, or what is a hair short of due south would stay there.
        facing = round(facing, 1) % 180
        east, north = (
            math.sin(math.radians(facing)) * width / 2,
            math.cos(math.radians(facing)) * width / 2,
        )
        rise = around.ground(easting + east, northing + north) - around.ground(
            easting - east, northing - north
        )
        if math.isfinite(rise) and abs(rise) >= 0.01:
            attrs["rise"] = round(rise * 100)
    return Placed(easting, northing, facing if source else None, source or None, attrs=attrs)


@dataclass(frozen=True)
class Seats:
    """What a bench, a table or a board turns to, in metres."""

    # It has its back to a barrier or a building this near,
    behind: float = 6.0
    # and otherwise looks at a way this near.
    beside: float = 15.0
    # Without either, it looks down a slope, over this far, that falls by this much.
    over: float = 12.0
    fall: float = 0.4


SEATS = Seats()


def _nearest(
    place: shapely.Point, shapes: Sequence[Version], reach: float
) -> tuple[float, float] | None:
    near = [
        (round(each.geometry.distance(place), 3), each.feature, each.geometry)
        for each in shapes
        if each.geometry.distance(place) <= reach
    ]
    if not near or min(near, key=lambda each: each[:2])[0] < 0.05:
        return None
    _, _, shape = min(near, key=lambda each: each[:2])
    line = shape.boundary if shape.geom_type.endswith("Polygon") else shape
    at = line.interpolate(line.project(place))
    return at.x, at.y


def place_seat(thing: Version, around: Around, options: Seats = SEATS) -> Placed:
    """A bench has its back to what is behind it. A board is for who comes by."""
    place = thing.geometry
    here = (place.x, place.y)
    attrs = {name: thing.attrs.get(name) for name in ("variant", "material")}
    if isinstance(mapped := thing.attrs.get("facing"), int | float):
        return Placed(*here, float(mapped), "mapped", attrs=attrs)
    if thing.class_ == "thing.bench" and (
        behind := _nearest(place, [*around.lines, *around.buildings], options.behind)
    ):
        return Placed(*here, towards(behind, here), "inferred", attrs=attrs)
    if way := _nearest(place, around.ways, options.beside):
        return Placed(*here, towards(here, way), "inferred", attrs=attrs)
    if thing.class_ == "thing.bench":
        falls = [
            (round(around.ground(*here) - around.ground(
                here[0] + options.over * math.sin(math.radians(turn)),
                here[1] + options.over * math.cos(math.radians(turn)),
            ), 3), turn)
            for turn in range(0, 360, 15)
        ]  # fmt: skip
        fall, turn = max((each for each in falls if math.isfinite(each[0])), default=(0.0, 0))
        if fall >= options.fall:
            return Placed(*here, float(turn), "inferred", attrs=attrs)
    return Placed(*here, attrs=attrs)


def place_across(thing: Version, around: Around) -> Placed:
    """A bollard or a cycle barrier stands across the path that it is on."""
    place = thing.geometry
    attrs = {name: thing.attrs.get(name) for name in ("variant", "material")}
    passing = through(thing, around.ways, around.widths)
    if not passing:
        return Placed(place.x, place.y, attrs=attrs)
    # The narrowest, as a path that ends at a road is what it is there to close.
    way = passing[-1]
    facing = round(heading(way.geometry, way.geometry.project(place), 2) + 90, 1) % 180
    width = {"width": round(width_of(way, around.widths) * 100)}
    return Placed(place.x, place.y, facing, "inferred", attrs=attrs | width)


@dataclass(frozen=True)
class Fingers:
    """Which ways a guidepost points along, in metres and degrees."""

    near: float = 12.0
    # How far along a way its direction is taken.
    ahead: float = 20.0
    # Two ways that leave closer together than this share a finger.
    apart: float = 30.0
    most: int = 4
    # Where this many roads leave, this near, it is the signpost of a crossroads or a fork.
    junction: float = 15.0
    roads: int = 3


FINGERS = Fingers()
# What a finger says of a way, by the source's word for the right that the public has on it.
RIGHTS: Mapping[str, str] = {
    "public_footpath": "footpath",
    "public_bridleway": "bridleway",
    "restricted_byway": "restricted_byway",
    "byway_open_to_all_traffic": "byway",
}


def right_of(way: Version) -> str | None:
    """What right the public has on a way, where somebody has recorded it."""
    return RIGHTS.get(str(way.attrs.get("designation")))


def place_guidepost(post: Version, around: Around, options: Fingers = FINGERS) -> Placed:
    """Point the fingers of a guidepost along the ways that meet there and are not roads, or along
    the roads if it is at a junction of those."""
    place = post.geometry
    attrs: dict[str, Any] = {name: post.attrs.get(name) for name in ("variant", "material")}
    marker = attrs["variant"] == "marker"
    roads = sorted(
        (
            each
            for each in around.ways
            if each.class_ in ("way.road.major", "way.road.minor")
            and each.geometry.distance(place) <= options.junction
        ),
        key=lambda each: (round(each.geometry.distance(place), 3), each.feature),
    )
    arms = _fingers(place, [(each, None) for each in roads], options)
    if len(arms) >= options.roads and not marker:
        attrs |= {"variant": "road", "fingers": arms}
        return Placed(place.x, place.y, attrs=attrs)
    near = sorted(
        (
            each
            for each in around.ways
            if not each.class_.startswith("way.road.")
            and each.geometry.distance(place) <= options.near
        ),
        # What is known to be a right of way comes first.
        key=lambda each: (
            right_of(each) is None,
            round(each.geometry.distance(place), 3),
            each.feature,
        ),
    )
    known = any(right_of(each) for each in near)
    chosen = _fingers(
        place, [(each, right_of(each)) for each in near if right_of(each) or not known], options
    )
    if chosen:
        attrs["fingers"] = chosen
    return Placed(place.x, place.y, attrs=attrs)


def _fingers(
    place: shapely.Point, ways: Sequence[tuple[Version, str | None]], options: Fingers
) -> list[list[int | str | None]]:
    """A direction for each way that leaves a place, with the right that there is on it."""
    fingers: list[list[int | str | None]] = []
    for way, right in ways:
        line = way.geometry
        along = line.project(place)
        at = line.interpolate(along)
        for step in (-options.ahead, options.ahead):
            end = min(max(along + step, 0), line.length)
            # What is left of the way past the post is too short to point along.
            if abs(end - along) < options.ahead / 4:
                continue
            ahead = line.interpolate(end)
            turn = round(towards((at.x, at.y), (ahead.x, ahead.y))) % 360
            if all(_between(turn, float(str(each[0]))) >= options.apart for each in fingers):
                fingers.append([turn, right])
    return sorted(fingers[: options.most], key=lambda each: int(str(each[0])))


def _between(one: float, other: float) -> float:
    return abs((one - other + 180) % 360 - 180)


def place(thing: Version, around: Around) -> Placed | None:
    if thing.class_ == GATE:
        return place_opening(thing, around)
    if thing.class_ == "thing.guidepost":
        return place_guidepost(thing, around)
    if thing.class_ in ("thing.bollard", "thing.cycle_barrier"):
        return place_across(thing, around)
    return place_seat(thing, around)


_OPENING = ("width", "variant", "material", "through", "gap", "rise")
_PLAIN = ("variant", "material")
FAMILY = Family(
    name="paths",
    classes={
        "gate": (*_OPENING, "setting"),
        "kissing_gate": _OPENING,
        "stile": _OPENING,
        "cattle_grid": _OPENING,
        "lift_gate": _OPENING,
        "bollard": (*_PLAIN, "width"),
        "cycle_barrier": (*_PLAIN, "width"),
        "guidepost": (*_PLAIN, "fingers"),
        "board": _PLAIN,
        "bench": _PLAIN,
        "picnic_table": _PLAIN,
    },
    observe=observe,
    place=place,
)
