"""The canopy height model: how high the first thing that the laser met is above the ground.

It is the surface model less the terrain model of the same flight, so it has trees, hedges,
buildings and standing stones, as they were on the day.
"""

from collections.abc import Mapping

import numpy as np
from rasterio.windows import Window

from cursus_pipeline import rasters
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.ea_lidar import PRODUCTS, Survey
from cursus_pipeline.rasters import Box, Mosaic, read_metres, tile_box, write_raster, zipped_raster
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import measured_key, mirrored_key
from cursus_pipeline.tiles import TILE_SIZE, Tile


def surface_surveys(store: LayeredStore, terrain: Mapping[Tile, Survey]) -> dict[Tile, Survey]:
    """The mirrored surface model from the same year as each tile's terrain, where there is one."""
    wanted = {tile: Survey(PRODUCTS["dsm"], each.year, tile) for tile, each in terrain.items()}
    return {tile: each for tile, each in wanted.items() if store.exists(mirrored_key(each))}


def canopy_key(survey: Survey) -> str:
    return f"work/terrain/canopy/tile={survey.tile.ea_name}/year={survey.year}/canopy.tif"


def canopy_task(terrain: Survey, surface: Survey) -> Task:
    tile = terrain.tile
    whole = tile_box(tile)

    def run(context: TaskContext) -> dict[str, Json]:
        with (
            Mosaic({tile: context.input("terrain")}) as ground,
            zipped_raster(context.input("surface")) as source,
        ):

            def height(box: Box) -> np.ndarray[tuple[int, int], np.dtype[np.float32]]:
                top = whole.south + TILE_SIZE - box.south - box.rows
                window = Window(box.west - whole.west, top, box.columns, box.rows)
                # Noise can put the surface just below the ground.
                above: np.ndarray[tuple[int, int], np.dtype[np.float32]] = np.maximum(
                    read_metres(source, window)[::-1] - ground.read(box), 0
                )
                return above

            write_raster(context.output(canopy_key(terrain)), tile, "float32", np.nan, height)
        return {}

    return Task(
        name="observe-canopy",
        version="1",
        scope={"tile": tile.ea_name},
        params={"year": terrain.year},
        inputs={"terrain": measured_key(terrain), "surface": mirrored_key(surface)},
        outputs=[canopy_key(terrain)],
        run=run,
        modules=[rasters, tile_grid],
    )
