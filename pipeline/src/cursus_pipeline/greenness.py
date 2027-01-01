"""Observe how much greenness each place loses in winter, from Sentinel-2's vegetation index.

A wood that loses its leaves is much less green in January to March than in July to September, and
one of pines hardly changes. The index of a season is the middle one of three years. This says
nothing of a lone tree, a hedge or a thin belt, where most of a 10 m pixel is something else.
"""

from collections.abc import Mapping, Sequence

import numpy as np

from cursus_pipeline import osgb, pixels, sentinel2
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.pixels import PIXEL, Floats, Pixels
from cursus_pipeline.sentinel2 import BANDS, NIR, NORTH, RED, START, WEST, vegetation
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import Tile

LAYER = "greenness"
WINTER, SUMMER = "Q1", "Q3"


def typical(years: Sequence[Floats]) -> Floats:
    """The middle value of some years. NaN where no more than half of them are known."""
    ordered = np.sort(np.stack(years), axis=0)
    known = np.isfinite(ordered).sum(axis=0)
    low, high = (
        np.take_along_axis(ordered, each[None], axis=0)[0]
        for each in (np.maximum(known - 1, 0) // 2, np.minimum(known // 2, len(years) - 1))
    )
    found: Floats = np.where(known * 2 > len(years), (low + high) / 2, np.nan)
    return found


def drop(winters: Sequence[Floats], summers: Sequence[Floats]) -> Floats:
    """How much lower the index is in winter than in summer."""
    return typical(summers) - typical(winters)


def greenness_key(snapshot: str, tile: Tile) -> str:
    return f"work/observe/{LAYER}/snapshot={snapshot}/tile={tile.ea_name}/drop.tif"


def observe_task(snapshot: str, tile: Tile, sources: Mapping[str, str], margin: float) -> Task:
    """The task for a tile, given its parts of the mosaics by name."""
    key = greenness_key(snapshot, tile)
    quarters = sentinel2.SNAPSHOTS[snapshot]

    def run(context: TaskContext) -> dict[str, Json]:
        window = sentinel2.pixels_around(tile, margin)

        def index(quarter: str) -> Floats:
            def path(band: str, part: str) -> str:
                return f"{band}_{quarter}_{part.removesuffix('.bin')}".lower()

            red, nir = (
                sentinel2.read(
                    context.input(path(band, START)),
                    {
                        part: context.input(path(band, part.name))
                        for part in sentinel2.parts_of(window)
                    },
                    window,
                )
                for band in (RED, NIR)
            )
            return vegetation(red, nir)

        winters, summers = (
            [index(quarter) for quarter in quarters if quarter.endswith(season)]
            for season in (WINTER, SUMMER)
        )
        found = drop(winters, summers)
        west, north = WEST + window.col_off * PIXEL, NORTH - window.row_off * PIXEL
        Pixels(found[None].astype(np.float32), west, north).write(context.output(key), np.nan)
        return {"without_image": round(float(np.isnan(found).mean()), 4)}

    return Task(
        name="observe-greenness",
        version="1",
        scope={"tile": tile.ea_name, "snapshot": snapshot},
        params={
            "observed": LAYER,
            "quarters": list(quarters),
            "bands": list(BANDS),
            "margin": margin,
        },
        inputs=sources,
        outputs=[key],
        run=run,
        modules=[osgb, pixels, sentinel2, tile_grid],
    )
