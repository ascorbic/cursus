"""What a family of things is: single objects that stand at a point, such as gates or pylons.

Each family is a module with a `Family` in it, and a line in `thing_registry.py`. It says which
elements of OpenStreetMap are things of its classes, and where and how each one stands.
"""

import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

import shapely

from cursus_pipeline.rasters import Mosaic
from cursus_pipeline.tables import MARGIN, Attributes, Barrier, Held, Observation, Version
from cursus_pipeline.way_widths import Widths


@dataclass(frozen=True)
class Around:
    """What a thing stands among, for working out how it stands. Nothing is further than `REACH`."""

    ways: Sequence[Version]
    # Hedges, fences and walls as they are mapped, and the stretches that are left of those of the
    # tile once they have been opened and moved off the ways.
    lines: Sequence[Version]
    stretches: Sequence[Barrier]
    buildings: Sequence[Version]
    # Other things, and gates.
    things: Sequence[Version]
    # All that the map has here, in every role, such as the land that it is in.
    mapped: Sequence[Observation]
    # The height of the ground at an easting and a northing, or NaN where there is none.
    ground: Callable[[float, float], float]
    # How high the first return of the lidar is above the measured ground at its highest within some
    # metres of a place, or None without a surface model there.
    above: Callable[[float, float, float], float | None]
    widths: Widths
    # The same heights as rasters, for a family that looks at the shape of what stands there.
    terrain: Mosaic
    canopy: Mosaic | None
    # Pylons and poles as the wires that they hold have them, by feature.
    held: Mapping[str, Held] = field(default_factory=dict)


# Metres around a thing within which it is told of what there is: as far as the tables of a tile go
# past its edges.
REACH = float(MARGIN)


@dataclass(frozen=True)
class Placed:
    """How a thing stands. The ground under it is found from where it is, which need not be where it
    is mapped: a family may find it in the lidar."""

    easting: float
    northing: float
    # Degrees clockwise from north: the line of what it stands in, or else the way that it looks.
    facing: float | None = None
    # `mapped`, or `inferred` from what is around it.
    facing_source: str | None = None
    height: float | None = None
    # `mapped`, `measured` in the lidar, or `inferred` from what it is.
    height_source: str | None = None
    # What only its class has. Every name must be one that its family publishes.
    attrs: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Family:
    name: str
    # The classes that it has, each with the names of the attributes that are published for it.
    classes: Mapping[str, tuple[str, ...]]
    # The class and the attributes of a thing, out of an element's tags, or None if it is not one.
    observe: Callable[[Mapping[str, str]], tuple[str, Attributes] | None]
    # None to leave it out.
    place: Callable[[Version, Around], Placed | None]


POINTS = ("N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
          "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW")  # fmt: skip


def bearing(text: str | None) -> float | None:
    """Degrees clockwise from north, out of a tag such as `direction=NE` or `direction=45`."""
    if text is None:
        return None
    if text.strip().upper() in POINTS:
        return POINTS.index(text.strip().upper()) * 22.5
    try:
        degrees = float(text)
    except ValueError:
        return None
    return degrees % 360 if math.isfinite(degrees) else None


def towards(start: tuple[float, float], end: tuple[float, float]) -> float:
    """Degrees clockwise from north of the way from one place to another."""
    return math.degrees(math.atan2(end[0] - start[0], end[1] - start[1])) % 360


def heading(line: shapely.Geometry, along: float, reach: float = 0.5) -> float:
    """The direction of a line where it is some metres from its start."""
    start, end = (
        line.interpolate(min(max(along + step, 0), line.length)) for step in (-reach, reach)
    )
    return towards((start.x, start.y), (end.x, end.y))
