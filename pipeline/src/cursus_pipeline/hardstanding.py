"""Hard ground around buildings, out of the lidar's intensity: yards, drives and parking.

Grass gives back the laser strongly. Tarmac gives back about a third as much, and concrete, gravel
and paving about two thirds. So what is darker than the grass of its own tile, has nothing standing
on it and is beside a building is hard ground. Parked vehicles leave holes, which are filled.

Dug soil is dark too, so what is found is inferred and no more.
"""

import zipfile
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import shapely
from numpy.typing import NDArray
from rasterio.features import shapes
from rasterio.transform import from_origin

from cursus_pipeline import canopy as canopies
from cursus_pipeline import rasters, tables, way_widths
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import PRODUCTS, Survey
from cursus_pipeline.rasters import Mosaic, burn, tile_box, zipped_raster
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tables import Observation, owner_of
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import mirrored_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.way_widths import width_of

LAYER = "hardstanding"

type Samples = NDArray[np.float32]
type Mask = NDArray[np.bool_]


@dataclass(frozen=True)
class Hardness:
    """What counts as hard ground. In metres, and shares of what grass gives back."""

    # How far from a building it can be.
    around: float = 26.0
    hard: float = 0.72
    # Nothing stands on it that is higher than this, other than what vehicles are as high as.
    clear: float = 0.3
    vehicle: float = 2.4
    # Ground beside a road or a track is that way's.
    beside: float = 0.6
    # The smallest piece in square metres, and the narrowest.
    least: float = 14.0
    # How far corners are cut.
    smooth: float = 0.55
    bend: float = 0.9


HARDNESS = Hardness()


def intensity_surveys(store: LayeredStore, terrain: Mapping[Tile, Survey]) -> dict[Tile, Survey]:
    """The rasters of intensity that are from the same flights as the terrain."""
    wanted = {tile: Survey(PRODUCTS["intensity"], it.year, tile) for tile, it in terrain.items()}
    return {tile: each for tile, each in wanted.items() if store.exists(mirrored_key(each))}


def broken(archive: Path) -> bool:
    """Whether an archive has a raster of no bytes in it, as the one for SU24NE does."""
    with zipfile.ZipFile(archive) as opened:
        return any(
            each.filename.lower().endswith(".tif") and each.file_size == 0
            for each in opened.infolist()
        )


def _spread(mask: Mask) -> Mask:
    """A mask with every sample that touches it."""
    wider = np.pad(mask, 1)
    down = wider[:-2] | wider[1:-1] | wider[2:]
    return down[:, :-2] | down[:, 1:-1] | down[:, 2:]


def _shrunk(mask: Mask) -> Mask:
    return ~_spread(~mask)


def _middling(samples: Samples) -> Samples:
    """The middle one of the nine samples around each."""
    padded = np.pad(samples, 1, mode="edge")
    rows, columns = samples.shape
    around = np.stack(
        [padded[y : y + rows, x : x + columns] for y in range(3) for x in range(3)], axis=0
    )
    around.partition(4, axis=0)
    found: Samples = around[4]
    return found


def hard_ground(
    tile: Tile,
    intensity: Samples,
    canopy: Samples,
    rows: Sequence[Observation],
    options: Hardness = HARDNESS,
) -> Iterator[tuple[shapely.Polygon, float]]:
    """The pieces of hard ground of a tile, each with the share of grass's light that it has.

    `rows` are what OpenStreetMap has in the tile and around it.
    """
    buildings = [each.geometry for each in rows if each.role == "building"]
    if not buildings:
        return
    near = burn(tile, [(each.buffer(options.around), 1) for each in buildings]) == 1
    under = burn(tile, [(each.buffer(0.3), 1) for each in buildings]) == 1
    taken = [
        each.geometry.buffer(width_of(each) / 2 + options.beside)
        for each in rows
        if each.role == "way"
    ]
    taken += [each.geometry for each in rows if each.class_ == "water.area"]
    free = near & ~under & ~(burn(tile, [(each, 1) for each in taken]) == 1)
    open_ground = free & (canopy < options.clear) & np.isfinite(intensity)
    if not open_ground.any():
        return
    grass = float(np.median(intensity[open_ground]))
    level = np.where(np.isfinite(intensity), intensity, grass).astype(np.float32)
    dark = open_ground & (_middling(level) < options.hard * grass)
    # A vehicle is a hole in it, and a narrow gap is a wall's shadow or the like.
    filled = _shrunk(_spread(dark)) & free & (canopy < options.vehicle)
    kept = _spread(_shrunk(filled | dark)) & (filled | dark)
    west, _, _, north = tile.bounds
    found = []
    for shape, _ in shapes(
        kept[::-1].astype(np.uint8), mask=kept[::-1], transform=from_origin(west, north, 1, 1)
    ):
        polygon = shapely.geometry.shape(shape)
        if polygon.area < options.least:
            continue
        # Without the steps of the raster, and without threads that join one piece to another.
        plain = polygon.buffer(0.9).buffer(-1.7).buffer(0.8).simplify(options.smooth)
        bend = options.bend
        rounded = plain.buffer(-bend).buffer(2 * bend, quad_segs=3).buffer(-bend, quad_segs=3)
        rounded = rounded.simplify(0.05)
        found += [each for each in tables.polygons(rounded) if each.area >= options.least]
    for polygon in sorted(found, key=lambda each: (each.bounds, each.wkb)):
        left, low, right, top = (round(each) for each in polygon.bounds)
        part = (
            slice(max(low - tile.northing, 0), top - tile.northing),
            slice(max(left - tile.easting, 0), right - tile.easting),
        )
        here = dark[part]
        yield polygon, round(float(level[part][here].mean()) / grass, 2) if here.any() else 0.6


def observations_key(snapshot: str, tile: Tile) -> str:
    """Where a tile's hard ground is. `snapshot` is of OpenStreetMap, which has the buildings."""
    return f"work/observe/{LAYER}/snapshot={snapshot}/tile={tile.ea_name}/observations.parquet"


def observe_task(
    survey: Survey, canopy: Survey, osm: str, snapshot: str, options: Hardness = HARDNESS
) -> Task:
    """Find the hard ground of a tile. `osm` is the key of the tile's `touches` table."""
    tile = survey.tile
    key = observations_key(snapshot, tile)

    def run(context: TaskContext) -> dict[str, Json]:
        rows = tables.read(context.input("osm"), Observation)
        if broken(context.input("intensity")):
            tables.write(context.output(key), Observation, [])
            return {"pieces": 0, "square_metres": 0, "notes": {"broken rasters of intensity": 1}}
        with zipped_raster(context.input("intensity")) as source:
            level = source.read(1).astype(np.float32)[::-1]
            if source.nodata is not None:
                level = np.where(level == np.float32(source.nodata), np.nan, level)
        with Mosaic({tile: context.input("canopy")}) as above:
            high = np.nan_to_num(above.read(tile_box(tile)), nan=0.0)
        found = []
        for index, (polygon, share) in enumerate(hard_ground(tile, level, high, rows, options)):
            found.append(
                Observation(
                    obs_id=f"{LAYER}:{tile.ea_name}-{index:05}",
                    role="cover",
                    source=LAYER,
                    source_version=str(survey.year),
                    retrieved=None,
                    observed_from=None,
                    observed_to=None,
                    observed_basis="unknown",
                    class_="cover.hard",
                    attrs={"reflects": share},
                    tags={},
                    nodes=(),
                    geometry=polygon,
                    owner_tile=owner_of(polygon).ea_name,
                )
            )
        tables.write(context.output(key), Observation, found)
        return {"pieces": len(found), "square_metres": round(sum(e.geometry.area for e in found))}

    return Task(
        name="observe-hardstanding",
        version="1",
        scope={"tile": tile.ea_name, "snapshot": snapshot},
        params=asdict(options),
        inputs={"osm": osm, "intensity": mirrored_key(survey), "canopy": canopy_key(canopy)},
        outputs=[key],
        run=run,
        modules=[canopies, rasters, tables, tile_grid, way_widths],
    )
