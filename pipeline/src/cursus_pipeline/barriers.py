"""Hedges, fences and walls on the finished ground, with their heights and the gaps in them.

Each is a line that someone mapped or that was found in lidar. It is opened where a way crosses it
and where a gate is mapped, so that nothing stands across a road.
"""

from collections import Counter
from collections.abc import Collection, Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from typing import Any

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import hedges, rasters, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.hedges import FINDER
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Barrier, Version
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_profiles import PROFILES

LINES = ("barrier.fence", "barrier.hedge", "barrier.wall")


@dataclass(frozen=True)
class Openings:
    """Where a barrier is open, and how high it is if nothing says. In metres, all provisional."""

    # Room on each side of a way that goes through.
    beside: float = 0.5
    # A way that crosses at less than this, in degrees, runs along the barrier, and is only drawn
    # on the wrong side of it here and there.
    angle: float = 25.0
    # A gate is in a barrier that is this near, and is this wide, by what the source calls it.
    near: float = 3.0
    gate: float = 3.6
    narrow: float = 1.2
    footgates: tuple[str, ...] = ("barrier=kissing_gate", "barrier=stile")
    # Anything shorter between two gaps is a post.
    shortest: float = 1.0
    # The longest stretch without a vertex, so that it follows the ground.
    spacing: float = 4.0
    # A hedge is as high as lidar has it if there is vegetation along this much of it.
    seen: float = 0.5
    heights: Mapping[str, float] = field(
        default_factory=lambda: {"barrier.hedge": 1.8, "barrier.fence": 1.2, "barrier.wall": 1.5}
    )
    # Fences of these forms are there to keep people out, or to hide what is behind.
    high_forms: Mapping[str, float] = field(default_factory=lambda: {"mesh": 1.8, "boards": 1.8})
    widths: Mapping[str, float] = field(
        default_factory=lambda: {"barrier.hedge": 1.6, "barrier.fence": 0.1, "barrier.wall": 0.4}
    )


OPENINGS = Openings()


def openings(
    line: shapely.LineString,
    ways: Sequence[Version],
    gates: Sequence[Version],
    widths: Mapping[str, float],
    options: Openings = OPENINGS,
) -> list[shapely.Geometry]:
    """What to take out of a barrier."""
    found = []
    for way in ways:
        if way.attrs.get("bridge") or way.attrs.get("tunnel") or way.attrs.get("layer"):
            continue
        for point in shapely.get_parts(line.intersection(way.geometry)):
            if point.geom_type != "Point":
                continue
            sine = abs(np.sin(_heading(line, point) - _heading(way.geometry, point)))
            if sine >= np.sin(np.radians(options.angle)):
                found.append(point.buffer((widths[way.class_] / 2 + options.beside) / sine))
    for gate in gates:
        if gate.geometry.distance(line) <= options.near:
            narrow = gate.attrs.get("value") in options.footgates
            place = line.interpolate(line.project(gate.geometry))
            found.append(place.buffer((options.narrow if narrow else options.gate) / 2))
    return found


def _heading(line: shapely.LineString, point: shapely.Point) -> float:
    """The direction of a line where it passes a point, in radians."""
    along = line.project(point)
    start, end = (line.interpolate(max(along + step, 0)) for step in (-0.5, 0.5))
    return float(np.arctan2(end.y - start.y, end.x - start.x))


def _samples(mosaic: Mosaic, points: NDArray[np.float64]) -> NDArray[np.float64]:
    """The values of a raster at some points, between samples. NaN where there is no data."""
    west, south = points.min(axis=0)
    east, north = points.max(axis=0)
    box = Box.around((west, south, east, north), 1)
    values = mosaic.read(box).astype(np.float64)
    x = points[:, 0] - (AREA_EAST[0] + 0.5 + box.west)
    y = points[:, 1] - (AREA_NORTH[0] + 0.5 + box.south)
    column, row = np.floor(x).astype(int), np.floor(y).astype(int)
    right, up = x - column, y - row
    found: NDArray[np.float64] = (
        values[row, column] * (1 - right) * (1 - up)
        + values[row, column + 1] * right * (1 - up)
        + values[row + 1, column] * (1 - right) * up
        + values[row + 1, column + 1] * right * up
    )
    return found


def hedge_heights(
    line: shapely.LineString, canopy: Mosaic, options: Openings
) -> tuple[NDArray[np.float64], float] | None:
    """The height of a hedge at each vertex, and its width, if lidar shows it."""
    box = Box.around(line.bounds, 8)
    samples = np.nan_to_num(canopy.read(box), nan=0.0)
    corner = np.array([AREA_EAST[0] + 0.5 + box.west, AREA_NORTH[0] + 0.5 + box.south])
    count = max(int(np.ceil(line.length)), 1) + 1
    along = np.linspace(0, line.length, count)
    points = shapely.get_coordinates(line.interpolate(along)) - corner
    strip = hedges.measured(points[:, ::-1], samples, FINDER)
    there = strip.height >= FINDER.lowest
    if there.mean() < options.seen:
        return None
    places = [line.project(shapely.Point(each)) for each in line.coords]
    heights = np.interp(places, along[there], strip.height[there])
    width = float(np.median(strip.width[there]))
    return np.clip(heights, FINDER.low, FINDER.high), float(np.clip(width, 1.0, FINDER.widest))


def raised(
    version: Version,
    ways: Sequence[Version],
    gates: Sequence[Version],
    ground: Mosaic,
    canopy: Mosaic | None,
    widths: Mapping[str, float] = PROFILES.widths,
    options: Openings = OPENINGS,
) -> Iterator[Barrier]:
    """The stretches of a barrier between its gaps. What has no ground under it is left out."""
    line = version.geometry
    gaps = openings(line, ways, gates, widths, options)
    rest = line.difference(shapely.union_all(gaps)) if gaps else line
    if len(shapely.get_parts(rest)) > 1:
        rest = shapely.line_merge(rest)
    stretches = sorted(
        (each for each in shapely.get_parts(rest) if each.length >= options.shortest),
        key=lambda each: line.project(each.interpolate(0.5, normalized=True)),
    )
    attrs, form, material = version.attrs, version.attrs.get("form"), version.attrs.get("material")
    for part, stretch in enumerate(stretches):
        stretch = shapely.segmentize(stretch, options.spacing)
        points = shapely.get_coordinates(stretch)
        grounds = _samples(ground, points)
        if not np.isfinite(grounds).all():
            continue
        width = attrs.get("width")
        found = None
        if (height := attrs.get("height")) is not None and version.basis == "asserted":
            source = "authored"
        elif (
            canopy is not None
            and version.class_ == "barrier.hedge"
            and (found := hedge_heights(stretch, canopy, options))
        ):
            source = "measured"
        elif height is not None:
            source = "mapped"
        else:
            height = options.high_forms.get(str(form), options.heights[version.class_])
            source = "inferred"
        heights = found[0] if found else np.full(len(points), float(height or 0))
        if width is None or found:
            width = found[1] if found else options.widths[version.class_]
        yield Barrier(
            feature=version.feature,
            part=part,
            class_=version.class_,
            name=None if attrs.get("name") is None else str(attrs["name"]),
            state=version.state,
            version=version.version,
            confidence=version.confidence,
            form=None if form is None else str(form),
            material=None if material is None else str(material),
            width=float(width),
            height_source=source,
            grounds=tuple(grounds.tolist()),
            heights=tuple(heights.tolist()),
            geometry=stretch,
            owner_tile=version.owner_tile,
        )


def barriers_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/barriers"
    return f"{within}/tile={tile.ea_name}/barriers.parquet"


def barriers_task(
    reconstruction: str,
    tile: Tile,
    sources: Collection[Tile],
    canopies: Mapping[Tile, Survey],
    options: Openings = OPENINGS,
    widths: Mapping[str, float] = PROFILES.widths,
) -> Task:
    """Raise the barriers that a tile owns.

    `sources` are the tiles that they reach. `canopies` are the surveys of those with a canopy
    height model, or nothing for a reconstruction that does not admit hedges found in lidar.
    """
    edited = Reconstruction(reconstruction, edited=True)
    grounds = {each: f"ground_{each.ea_name.lower()}" for each in sorted(sources)}
    above = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}
    ways = {each: f"ways_{each.ea_name.lower()}" for each in sorted(sources)}
    near = {each: f"near_{each.ea_name.lower()}" for each in sorted(sources)}

    def run(context: TaskContext) -> dict[str, Json]:
        found: list[Barrier] = []
        crossing = _indexed(tables.read_all(map(context.input, ways.values()), Version))
        beside = tables.read_all(map(context.input, near.values()), Version)
        gates = _indexed([each for each in beside if each.class_ == "barrier.gate"])
        mine = tables.read(context.input("barriers"), Version)
        lost = 0
        with (
            Mosaic({each: context.input(name) for each, name in grounds.items()}) as ground,
            Mosaic({each: context.input(name) for each, name in above.items()}) as measured,
        ):
            for version in mine:
                if version.class_ not in LINES:
                    continue
                stretches = list(
                    raised(
                        version,
                        _near(crossing, version.geometry, 0),
                        _near(gates, version.geometry, options.near),
                        ground,
                        measured if above else None,
                        widths,
                        options,
                    )
                )
                lost += not stretches
                found += stretches
        tables.write(context.output(barriers_key(reconstruction, tile)), Barrier, found)
        metres: Counter[str] = Counter()
        for each in found:
            kind = f"{each.class_} {each.confidence}"
            metres[kind] += round(each.geometry.length)
        sources = Counter(f"{each.class_} {each.height_source}" for each in found)
        return {
            "barriers": len(found),
            "metres": dict(sorted(metres.items())),
            "heights": dict(sorted(sources.items())),
            "nothing_left": lost,
        }

    return Task(
        name="reconstruct-barriers",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={**asdict(options), "class_widths": dict(widths)},
        inputs={
            "barriers": feature_key(reconstruction, "barrier", tile, "features"),
            **{
                name: feature_key(reconstruction, "barrier", each, "touches")
                for each, name in near.items()
            },
            **{
                name: feature_key(reconstruction, "way", each, "touches")
                for each, name in ways.items()
            },
            **{name: ground_key(edited, each) for each, name in grounds.items()},
            **{name: canopy_key(canopies[each]) for each, name in above.items()},
        },
        outputs=[barriers_key(reconstruction, tile)],
        run=run,
        modules=[hedges, rasters, tables, tile_grid],
    )


type Index = tuple[list[Version], Any]


def _indexed(rows: Sequence[Version]) -> Index:
    """Rows without repeats, as one that is near several tiles is in the tables of all of them."""
    found = list({each.feature: each for each in rows}.values())
    return found, shapely.STRtree(np.array([each.geometry for each in found], dtype=object))


def _near(index: Index, geometry: shapely.Geometry, reach: float) -> list[Version]:
    rows, tree = index
    found = tree.query(geometry, predicate="dwithin", distance=reach)
    return [rows[each] for each in sorted(found.tolist())]
