"""The shaped terrain of a reconstruction: measured terrain after restorations and landforms.

Each edit is worked out over the whole of its own reach, whatever tile is being built, and then the
part that falls in the tile is used. So two tiles that an edit crosses agree, and can be built
together or apart.

To add an operation, give it a function here and its parameters in `authored.OPERATIONS`.
"""

from collections.abc import Callable, Collection, Mapping, Sequence
from functools import cached_property

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import authored, rasters
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.authored import TerrainEdit
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.errors import TaskError
from cursus_pipeline.rasters import Box, Mosaic, write_raster
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import measured_key
from cursus_pipeline.tiles import Tile

type Metres = NDArray[np.float64]
type Mask = NDArray[np.bool_]
# Given an edit, where it is and the surface there, gives the new heights and where they apply.
type Operation = Callable[[TerrainEdit, Box, Metres], tuple[Metres, Mask]]

# The most samples of the surroundings that a fill uses. If there are more, it takes every second
# one, or every third, and so on.
FILL_SAMPLES = 4000
# How many pairs of samples a fill works on at once.
FILL_PAIRS = 2_000_000


def fill(edit: TerrainEdit, box: Box, surface: Metres) -> tuple[Metres, Mask]:
    """Replace the inside of a polygon with a surface drawn from the ground just outside it.

    Each sample is the mean of those within `margin` of the edge, weighted by inverse square
    distance, so that the fill meets the ground around it.
    """
    eastings, northings = np.meshgrid(*box.positions())
    points = shapely.points(eastings, northings)
    shapely.prepare(edit.geometry)
    inside: Mask = shapely.covers(edit.geometry, points)
    outside = ~inside & (shapely.distance(edit.geometry, points) <= edit.params["margin"])
    around = np.flatnonzero(outside & np.isfinite(surface))
    if not around.size:
        raise TaskError(f"terrain edit {edit.name} has no ground around it to fill from")
    around = around[:: -(-around.size // FILL_SAMPLES)]
    x, y, heights = (each.ravel()[around] for each in (eastings, northings, surface))
    filled = surface.copy()
    targets = np.flatnonzero(inside)
    for part in np.array_split(targets, targets.size * around.size // FILL_PAIRS + 1):
        east, north = eastings.ravel()[part, None], northings.ravel()[part, None]
        weights = 1 / ((east - x) ** 2 + (north - y) ** 2)
        filled.ravel()[part] = (weights * heights).sum(axis=1) / weights.sum(axis=1)
    return filled, inside


def mound(edit: TerrainEdit, box: Box, surface: Metres) -> tuple[Metres, Mask]:
    """Raise a round mound that is highest in the middle and meets the ground at its radius."""
    eastings, northings = np.meshgrid(*box.positions())
    square = (eastings - edit.geometry.x) ** 2 + (northings - edit.geometry.y) ** 2
    share = square / edit.params["radius"] ** 2
    return surface + edit.params["height"] * (1 - share) ** 2, share < 1


OPERATIONS: Mapping[str, Operation] = {"fill": fill, "mound": mound}


class _Applied:
    """One edit, worked out once over its whole reach."""

    def __init__(self, shaper: "Shaper", index: int) -> None:
        self._shaper = shaper
        self._index = index
        self.edit = shaper.edits[index]
        self.box = Box.around(self.edit.reach.bounds)

    @cached_property
    def result(self) -> tuple[Metres, Mask]:
        before = self._index if self.edit.samples_from == "edited" else 0
        surface = self._shaper.surface(self.box, before)
        return OPERATIONS[self.edit.operation](self.edit, self.box, surface)


class Shaper:
    """The terrain after some edits, given in the order that they apply."""

    def __init__(self, measured: Mosaic, edits: Sequence[TerrainEdit]) -> None:
        self.edits = edits
        self._measured = measured
        self._applied = [_Applied(self, index) for index in range(len(edits))]

    def surface(self, box: Box, count: int | None = None) -> Metres:
        """The terrain in a box after the first `count` edits, or after all of them."""
        surface: Metres = self._measured.read(box).astype(np.float64)
        for each in self._applied[:count]:
            if shared := box.overlap(each.box):
                values, changed = each.result
                there, here = shared.within(each.box), shared.within(box)
                surface[here] = np.where(changed[there], values[there], surface[here])
        return surface


def edits_for(tile: Tile, edits: Sequence[TerrainEdit]) -> list[TerrainEdit]:
    """The edits that matter to a tile: those that reach it, and earlier ones that those read."""
    outline = shapely.box(*tile.bounds)
    chosen: list[TerrainEdit] = []
    for edit in reversed(edits):
        reach = edit.reach
        if reach.intersects(outline) or any(
            each.samples_from == "edited" and reach.intersects(each.reach) for each in chosen
        ):
            chosen.append(edit)
    return chosen[::-1]


def near(tiles: Collection[Tile], shapes: Collection[shapely.Geometry], margin: float) -> set[Tile]:
    """The tiles, of some, that any of these shapes reaches with a margin."""
    if not shapes:
        return set()
    array = np.array(list(shapes), dtype=object)
    shapely.prepare(array)
    return {
        tile for tile in tiles if shapely.dwithin(array, shapely.box(*tile.bounds), margin).any()
    }


def shaped_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/shaped"
    return f"{within}/tile={tile.ea_name}/shaped.tif"


def shape_task(
    reconstruction: str,
    tile: Tile,
    edits: Sequence[TerrainEdit],
    surveys: Mapping[Tile, Survey],
) -> Task:
    """Apply the restorations and landforms of a reconstruction to one tile."""
    chosen = edits_for(tile, edits)
    sources = {tile} | near(surveys.keys(), [each.reach for each in chosen], 2)
    names = {each: each.ea_name.lower() for each in sorted(sources)}

    def run(context: TaskContext) -> dict[str, Json]:
        with Mosaic({each: context.input(name) for each, name in names.items()}) as measured:
            shaper = Shaper(measured, chosen)
            path = context.output(shaped_key(reconstruction, tile))
            write_raster(path, tile, "float32", np.nan, shaper.surface)
        return {"edits": [each.name for each in chosen]}

    return Task(
        name="reconstruct-shaped",
        version="2",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={
            "edits": [
                {
                    "name": each.name,
                    "operation": each.operation,
                    "params": dict(each.params),
                    "samples_from": each.samples_from,
                    "geometry": each.geometry.wkt,
                }
                for each in chosen
            ]
        },
        inputs={name: measured_key(surveys[each]) for each, name in names.items()},
        outputs=[shaped_key(reconstruction, tile)],
        run=run,
        modules=[authored, rasters, tile_grid],
    )
