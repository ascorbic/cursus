"""Things on the military training area: hulks of vehicles, pillboxes and flagpoles. And the
concrete posts of a timber circle, whose tags look like those of range markers.

The map has a hulk or a pillbox as a point, and says no more of it than what it is. How big it is,
where its middle is and which way it lies are measured: the lidar has each as a lump.
"""

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from functools import cached_property
from itertools import pairwise

import numpy as np
import shapely

from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Attributes, Version
from cursus_pipeline.thing_families import Around, Family, Placed
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH


@dataclass(frozen=True)
class Lumps:
    """What is a lump in the lidar, in metres."""

    # Higher than the long grass.
    above: float = 0.7
    # How far from a point its lump may begin. Points are traced from images that are out by this.
    near: float = 2.0
    # How far around a point to look, which is further than any lump goes.
    reach: int = 14
    # Anything of fewer square metres than this is a bush, or a piece of a hulk.
    least: int = 6
    # There are two sizes of hulk, of about 20 and 38 cubic metres. This is between them.
    large: float = 28.0


LUMPS = Lumps()
# Metres from the edge of a danger area within which a flagpole is there to warn of it.
WARNS = 64.0


@dataclass(frozen=True)
class Oval:
    """The shape of the six rings of the timber circle: which way they are longest, how much longer,
    and the least room between one ring and the next once that is allowed for."""

    axis: float = 35.0
    longer: float = 1.16
    apart: float = 0.9
    rings: int = 6


TIMBERS = Oval()


@dataclass(frozen=True)
class Lump:
    """Each square metre that it has, by its middle, and how high that is."""

    cells: tuple[tuple[float, float, float], ...]

    @cached_property
    def volume(self) -> float:
        return sum(high for _, _, high in self.cells)

    @property
    def top(self) -> float:
        return max(high for _, _, high in self.cells)

    @cached_property
    def middle(self) -> tuple[float, float]:
        return (
            sum(east * high for east, _, high in self.cells) / self.volume,
            sum(north * high for _, north, high in self.cells) / self.volume,
        )

    @property
    def axis(self) -> float:
        """The way that it is longest, in degrees clockwise from north, less than 180."""
        east, north = self.middle
        across = sum((e - east) ** 2 * high for e, _, high in self.cells)
        along = sum((n - north) ** 2 * high for _, n, high in self.cells)
        both = sum((e - east) * (n - north) * high for e, n, high in self.cells)
        return math.degrees(math.atan2(2 * both, along - across)) / 2 % 180


def lump_at(canopy: Mosaic | None, place: shapely.Point, options: Lumps = LUMPS) -> Lump | None:
    """What stands at a point, going by the lidar, or None if nothing of any size does."""
    if canopy is None:
        return None
    box = Box.around((place.x, place.y, place.x, place.y), options.reach)
    heights = canopy.read(box)
    high = np.isfinite(heights) & (heights > options.above)
    west = AREA_EAST[0] + 0.5 + box.west
    south = AREA_NORTH[0] + 0.5 + box.south
    wanted = {(int(row), int(column)) for row, column in np.argwhere(high)}

    def away(cell: tuple[int, int]) -> float:
        return math.hypot(west + cell[1] - place.x, south + cell[0] - place.y)

    start = min(wanted, key=lambda cell: (round(away(cell), 3), cell), default=None)
    if start is None or away(start) > options.near:
        return None
    found, edge = {start}, [start]
    while edge:
        row, column = edge.pop()
        for cell in ((row + y, column + x) for y in (-1, 0, 1) for x in (-1, 0, 1)):
            if cell in wanted and cell not in found:
                found.add(cell)
                edge.append(cell)
    if len(found) < options.least:
        return None
    return Lump(
        tuple(
            (float(west + column), float(south + row), float(heights[row, column]))
            for row, column in sorted(found)
        )
    )


def observe(tags: Mapping[str, str]) -> tuple[str, Attributes] | None:
    if tags.get("historic") == "tank":
        return "hulk", {}
    if tags.get("military") == "bunker":
        pillbox = "pillbox" if tags.get("bunker_type") == "pillbox" else None
        underground = tags.get("location") == "underground"
        return "bunker", {"variant": "underground" if underground else pillbox}
    if tags.get("man_made") == "flagpole":
        return "flagpole", {}
    if tags.get("historic") == "marker" and tags.get("marker") == "post":
        return "marker_post", {
            "material": "concrete" if tags.get("material") == "concrete" else None
        }
    return None


def danger_areas(around: Around) -> list[shapely.Geometry]:
    return [
        each.geometry
        for each in around.mapped
        if each.role == "landuse" and each.tags.get("military") == "danger_area"
    ]


def place_hulk(hulk: Version, around: Around) -> Placed | None:
    """Put a hulk where its lump is. One with no lump is left out, as nothing says what is there. So
    is one that is not in a danger area, which is no hulk but a vehicle that is kept for show."""
    if not any(area.contains(hulk.geometry) for area in danger_areas(around)):
        return None
    lump = lump_at(around.canopy, hulk.geometry)
    if lump is None:
        return None

    def order(each: Version) -> tuple[float, str]:
        east, north = lump.middle
        return round(math.hypot(each.geometry.x - east, each.geometry.y - north), 3), each.feature

    # Some points are on the same lump. It is one hulk, for the nearest of them.
    for other in around.things:
        if (
            other.class_ == hulk.class_
            and order(other) < order(hulk)
            and lump_at(around.canopy, other.geometry) == lump
        ):
            return None
    east, north = lump.middle
    return Placed(
        round(east, 2),
        round(north, 2),
        facing=round(lump.axis, 1) % 180,
        facing_source="measured",
        height=round(lump.top, 2),
        height_source="measured",
        attrs={"variant": "large" if lump.volume > LUMPS.large else "small"},
    )


def place_bunker(bunker: Version, around: Around) -> Placed | None:
    """Put a pillbox where its lump is. Of what is beneath the ground only the way in shows, and it
    is where it is mapped. Others are left out, as nothing says what they are like."""
    if bunker.attrs.get("variant") == "underground":
        return Placed(bunker.geometry.x, bunker.geometry.y, attrs={"variant": "underground"})
    if bunker.attrs.get("variant") != "pillbox":
        return None
    lump = lump_at(around.canopy, bunker.geometry)
    if lump is None:
        return None
    east, north = lump.middle
    return Placed(
        round(east, 2),
        round(north, 2),
        height=round(lump.top, 2),
        height_source="measured",
        # That of a circle with the same area.
        attrs={"variant": "pillbox", "width": round(200 * math.sqrt(len(lump.cells) / math.pi))},
    )


def place_flagpole(pole: Version, around: Around) -> Placed:
    """One at the edge of a danger area has the red flag that warns of it."""
    warns = any(area.boundary.distance(pole.geometry) <= WARNS for area in danger_areas(around))
    height = pole.attrs.get("height")
    mapped = isinstance(height, int | float)
    return Placed(
        pole.geometry.x,
        pole.geometry.y,
        height=float(height) if isinstance(height, int | float) else None,
        height_source="mapped" if mapped else None,
        attrs={"variant": "warning", "variantSource": "inferred"} if warns else {},
    )


def rings_of(places: Sequence[tuple[float, float]], oval: Oval = TIMBERS) -> list[int] | None:
    """Which ring each of some posts is in, from 1 for the outermost, or None if they are not in as
    many rings as they should be."""
    middle = [math.fsum(each[k] for each in places) / len(places) for k in (0, 1)]
    sine, cosine = math.sin(math.radians(oval.axis)), math.cos(math.radians(oval.axis))
    sizes = []
    for east, north in places:
        x, y = east - middle[0], north - middle[1]
        sizes.append(math.hypot(x * sine + y * cosine, (x * cosine - y * sine) * oval.longer))
    order = sorted(sizes, reverse=True)
    edges = [(a + b) / 2 for a, b in pairwise(order) if a - b > oval.apart]
    if len(edges) != oval.rings - 1:
        return None
    return [1 + sum(size < edge for edge in edges) for size in sizes]


def place_post(post: Version, around: Around) -> Placed:
    posts = [post, *(each for each in around.things if each.class_ == post.class_)]
    # In one order for all, so that they all find the same rings.
    posts.sort(key=lambda each: each.feature)
    rings = rings_of([(each.geometry.x, each.geometry.y) for each in posts])
    height = post.attrs.get("height")
    mapped = isinstance(height, int | float)
    return Placed(
        post.geometry.x,
        post.geometry.y,
        height=float(height) if isinstance(height, int | float) else None,
        height_source="mapped" if mapped else None,
        attrs={
            "material": post.attrs.get("material"),
            "ring": rings[posts.index(post)] if rings else None,
        },
    )


def place(thing: Version, around: Around) -> Placed | None:
    match thing.class_:
        case "thing.hulk":
            return place_hulk(thing, around)
        case "thing.bunker":
            return place_bunker(thing, around)
        case "thing.flagpole":
            return place_flagpole(thing, around)
    return place_post(thing, around)


FAMILY = Family(
    name="ranges",
    classes={
        "hulk": ("variant",),
        "bunker": ("variant", "width"),
        "flagpole": ("variant", "variantSource"),
        "marker_post": ("material", "ring"),
    },
    observe=observe,
    place=place,
)
