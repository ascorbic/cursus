"""The boundaries of plots, put on the finished ground as barriers.

Nothing that is made up may stand across anything that is there: a building, a road, a drive, a
yard, or a hedge, a fence or a wall that is mapped or that was found in lidar.
"""

from collections import Counter
from collections.abc import Collection, Iterator, Sequence
from dataclasses import asdict, dataclass
from typing import Any

import numpy as np
import shapely

from cursus_pipeline import rasters, tables, way_widths
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.barriers import barriers_key, lines_of, samples_of
from cursus_pipeline.plots import plots_key
from cursus_pipeline.rasters import Mosaic
from cursus_pipeline.tables import Barrier, Hem, Version, Yard
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_widths import width_of

KIND = "garden"


@dataclass(frozen=True)
class Clearance:
    """How much room there is beside what a boundary may not cross. In metres, all provisional."""

    way: float = 0.25
    building: float = 0.05
    yard: float = 0.1
    barrier: float = 0.7
    # How near to each other two boundaries of different plots may run.
    another: float = 0.45
    # Anything shorter is a post.
    shortest: float = 1.2
    # A piece shorter than this stands alone only if it is this near to another, or to a building.
    alone: float = 3.0
    joins: float = 1.0
    # A gate hangs from something that is this near to one of its ends.
    hung: float = 0.6
    # The longest stretch without a vertex, so that it follows the ground.
    spacing: float = 3.0


CLEARANCE = Clearance()


class Around:
    """Shapes that a boundary may not be in, by where they are."""

    def __init__(self, shapes: Sequence[shapely.Geometry]) -> None:
        self._shapes = np.array(shapes, dtype=object)
        self._tree: Any = shapely.STRtree(self._shapes)

    def cut(self, line: shapely.Geometry) -> shapely.Geometry:
        near = sorted(self._tree.query(line, "intersects").tolist())
        return line.difference(shapely.union_all(self._shapes[near])) if near else line


def without_strays(
    found: Sequence[Barrier], buildings: Sequence[Version], options: Clearance = CLEARANCE
) -> list[Barrier]:
    """Without the short pieces that are left of a boundary with nothing to either side of them."""
    lines = np.array([each.geometry for each in found], dtype=object)
    others = shapely.STRtree(np.concatenate([lines, [each.geometry for each in buildings]]))
    return [
        each
        for each in found
        if each.class_ == "barrier.gate"
        or each.geometry.length >= options.alone
        # Itself, and another.
        or len(others.query(each.geometry, "dwithin", options.joins)) > 1
    ]


def raised(
    hems: Sequence[Hem],
    ways: Sequence[Version],
    buildings: Sequence[Version],
    yards: Sequence[Yard],
    barriers: Sequence[Barrier],
    ground: Mosaic,
    options: Clearance = CLEARANCE,
) -> Iterator[Barrier]:
    """What is left of each boundary, on the ground. What has none under it is left out."""
    solid = Around(
        [
            *(
                each.geometry.buffer(width_of(each) / 2 + options.way, cap_style="flat")
                for each in ways
                if not each.attrs.get("tunnel")
            ),
            *(each.geometry.buffer(max(each.widths) / 2 + options.barrier) for each in barriers),
        ]
    )
    # By how wide each boundary is, as a hedge that stops at its middle would be in the wall.
    built = {
        width: Around([each.geometry.buffer(width / 2 + options.building) for each in buildings])
        for width in {each.width for each in hems}
    }
    # A gate goes across what it is the way in to.
    hard = Around(
        [
            each.geometry.buffer(options.yard, join_style="mitre")
            for each in yards
            if each.class_.startswith("yard.") and each.class_ != "yard.bed"
        ]
    )
    parts: Counter[str] = Counter()
    before: list[shapely.Geometry] = []
    owners: list[str] = []
    # Gates last, when it is known what is left to hang them from.
    for hem in sorted(hems, key=lambda each: each.class_ == "barrier.gate"):
        gate = hem.class_ == "barrier.gate"
        rest = built[hem.width].cut(solid.cut(hem.geometry))
        if not gate:
            rest = hard.cut(rest)
            if before:
                near = shapely.dwithin(np.array(before, dtype=object), rest, options.another)
                others = [
                    before[each].buffer(options.another)
                    for each in np.flatnonzero(near).tolist()
                    # What stands behind a wall goes with it.
                    if owners[each] != hem.building
                ]
                rest = rest.difference(shapely.union_all(others)) if others else rest
        for line in lines_of(rest):
            if line.length < (options.hung if gate else options.shortest):
                continue
            if gate and not any(
                owner == hem.building and line.distance(other) < options.hung
                for other, owner in zip(before, owners, strict=True)
            ):
                continue
            stretch = line if gate else shapely.segmentize(line, options.spacing)
            points = shapely.get_coordinates(stretch)
            if gate:
                points = points[[0, -1]]
            grounds = samples_of(ground, points)
            if not np.isfinite(grounds).all():
                continue
            if not gate:
                before.append(line)
                owners.append(hem.building)
            yield Barrier(
                feature=hem.feature,
                part=parts[hem.feature],
                class_=hem.class_,
                name=None,
                state="intact",
                version="derived",
                confidence="surveyed" if hem.source == "seen" else "inferred",
                form=hem.form,
                material=hem.material,
                height_source="authored" if hem.source == "seen" else "inferred",
                grounds=tuple(grounds.tolist()),
                heights=(hem.height,) * len(points),
                widths=(hem.width,) * len(points),
                geometry=shapely.LineString(points),
                owner_tile=hem.owner_tile,
                kind=KIND,
            )
            parts[hem.feature] += 1


def gardens_key(reconstruction: str, tile: Tile) -> str:
    return plots_key(reconstruction, tile, "barriers")


def gardens_task(
    reconstruction: str, tile: Tile, sources: Collection[Tile], options: Clearance = CLEARANCE
) -> Task:
    """Raise the boundaries of the plots that a tile owns. `sources` are the tiles they reach."""
    edited = Reconstruction(reconstruction, edited=True)
    grounds = {each: f"ground_{each.ea_name.lower()}" for each in sorted(sources)}

    def run(context: TaskContext) -> dict[str, Json]:
        with Mosaic({each: context.input(name) for each, name in grounds.items()}) as ground:
            buildings = tables.read(context.input("buildings"), Version)
            found = list(
                raised(
                    tables.read(context.input("hems"), Hem),
                    tables.read(context.input("ways"), Version),
                    buildings,
                    tables.read(context.input("yards"), Yard),
                    tables.read(context.input("barriers"), Barrier),
                    ground,
                    options,
                )
            )
        found = without_strays(found, buildings, options)
        tables.write(context.output(gardens_key(reconstruction, tile)), Barrier, found)
        metres: Counter[str] = Counter()
        for each in found:
            metres[f"{each.class_} {each.confidence}"] += round(each.geometry.length)
        return {"barriers": len(found), "metres": dict(sorted(metres.items()))}

    return Task(
        name="reconstruct-gardens",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params=asdict(options),
        inputs={
            "hems": plots_key(reconstruction, tile, "hems"),
            "yards": plots_key(reconstruction, tile, "yards"),
            "ways": feature_key(reconstruction, "way", tile, "touches"),
            "buildings": feature_key(reconstruction, "building", tile, "touches"),
            "barriers": barriers_key(reconstruction, tile),
            **{name: ground_key(edited, each) for each, name in grounds.items()},
        },
        outputs=[gardens_key(reconstruction, tile)],
        run=run,
        modules=[rasters, tables, tile_grid, way_widths],
    )
