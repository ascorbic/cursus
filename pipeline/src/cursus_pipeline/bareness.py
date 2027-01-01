"""Observe how bare the ground is, from Sentinel-2's vegetation index in the spring of three years.

Ground counts as bare only if it is green in no spring, because in any one spring many fields are
just sown. It cannot tell chalk from concrete, so whatever is near mapped sealed ground, buildings
or water is marked as unknown. The result is a share: how much of the 10 m around a point is bare.
"""

from collections.abc import Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import classes, osgb, sentinel2, tables, way_profiles, worn
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.classes import PAINTING, Laid, Painting, laid, water_shapes
from cursus_pipeline.osgb import to_utm30
from cursus_pipeline.sentinel2 import BANDS, NIR, NO_DATA, NORTH, PIXEL, RED, START, WEST
from cursus_pipeline.tables import Observation
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import Tile
from cursus_pipeline.way_profiles import PROFILES
from cursus_pipeline.worn import SIDE, UNKNOWN, Shares, positions

LAYER = "bareness"

# How far beyond a tile the image is read, in metres: as far as `Bareness.around` and a little.
MARGIN = 150.0

type Floats = NDArray[np.float64]


@dataclass(frozen=True)
class Bareness:
    """How the vegetation index becomes a share of bare ground. All provisional."""

    # The index of ground with nothing growing on it.
    bare: float = 0.23
    # The index of full turf is the median this many pixels each way, kept within limits.
    around: int = 10
    turf: tuple[float, float] = (0.75, 0.9)
    # How much brighter bare ground is than turf, red and near-infrared together. It makes a mixed
    # pixel look barer than it is.
    brighter: float = 1.17
    # Within this many metres of sealed ground, buildings and water, nothing can be told.
    clear: float = 8.0


BARENESS = Bareness()


def vegetation(red: NDArray[np.int16], nir: NDArray[np.int16]) -> Floats:
    """The vegetation index (NDVI). NaN where either band has no data."""
    first, second = red.astype(np.float64), nir.astype(np.float64)
    index: Floats = (second - first) / np.maximum(second + first, 10)
    index[(red == NO_DATA) | (nir == NO_DATA)] = np.nan
    return index


def bare_share(springs: Sequence[Floats], options: Bareness) -> Floats:
    """The share of each pixel that is bare, from the index in each spring.

    The result is smaller than the images by `around` on each side. It is NaN where any spring is
    missing, because a field that is bare in the others could be green in that one.
    """
    greenest = np.max(springs, axis=0)
    size = 2 * options.around + 1
    rows, columns = (length - size + 1 for length in greenest.shape)
    turf = np.empty((rows, columns))
    for row in range(0, rows, 16):
        part = greenest[row : row + 15 + size]
        windows = np.lib.stride_tricks.sliding_window_view(part, (size, size))
        flat = windows.reshape(*windows.shape[:2], -1)
        turf[row : row + 16] = (
            np.median(flat, axis=2) if np.isfinite(part).all() else _median_of_known(flat)
        )
    turf = np.clip(turf, *options.turf)
    middle = greenest[options.around : -options.around, options.around : -options.around]
    missing = np.maximum(turf - middle, 0)
    left = np.maximum(middle - options.bare, 0) * options.brighter
    share: Floats = missing / np.maximum(missing + left, 1e-6)
    return share


def _median_of_known(windows: Floats) -> Floats:
    """NaN where more than half of a window is unknown, without the warning that numpy gives."""
    ordered = np.sort(windows, axis=2)
    known = np.isfinite(ordered).sum(axis=2)
    middle = np.take_along_axis(ordered, np.maximum(known - 1, 0)[..., None] // 2, axis=2)[..., 0]
    found: Floats = np.where(known * 2 > windows.shape[2], middle, np.nan)
    return found


def on_grid(share: Floats, left: int, top: int, tile: Tile) -> NDArray[np.uint8]:
    """Shares at the positions of a tile's raster, in percent, from those of pixels.

    `left` and `top` are where the first pixel is in the mosaic. Each is between the middles of
    four pixels, and is unknown if any of them is.
    """
    eastings, northings = positions(tile)
    percent = np.empty((SIDE, SIDE), dtype=np.uint8)
    for first in range(0, SIDE, 100):
        north, east = np.meshgrid(northings[first : first + 100], eastings, indexing="ij")
        x, y = (
            np.array(each).reshape(east.shape)
            for each in to_utm30(eastings=east.ravel().tolist(), northings=north.ravel().tolist())
        )
        column, row = (x - WEST) / PIXEL - 0.5 - left, (NORTH - y) / PIXEL - 0.5 - top
        i, j = np.floor(row).astype(np.int64), np.floor(column).astype(np.int64)
        down, across = row - i, column - j
        found = (share[i, j] * (1 - across) + share[i, j + 1] * across) * (1 - down) + (
            share[i + 1, j] * (1 - across) + share[i + 1, j + 1] * across
        ) * down
        percent[first : first + 100] = np.where(
            np.isfinite(found), np.rint(np.nan_to_num(found) * 100), UNKNOWN
        )
    return percent


# Land whose yards are mostly sealed, although the map rarely says so.
YARDS = frozenset({"commercial", "farmyard", "industrial", "residential", "retail"})


def hidden_by(rows: Sequence[Observation], painting: Painting) -> Iterator[shapely.Geometry]:
    """Everything mapped that can look like worn ground and is not: sealed ways, buildings, water,
    and the insides of barracks and other built-up land."""
    for row in rows:
        built = row.tags.get("landuse") in YARDS or row.tags.get("military") == "barracks"
        if row.role == "building" or (row.role == "landuse" and built):
            yield row.geometry
        elif row.role == "way" and not row.attrs.get("tunnel") and laid(row) is Laid.TARMAC:
            yield row.geometry.buffer(PROFILES.widths[row.class_] / 2)
    yield from water_shapes(rows, painting)


def bareness_key(snapshot: str, tile: Tile) -> str:
    return f"work/observe/{LAYER}/snapshot={snapshot}/tile={tile.ea_name}/bareness.tif"


def observe_task(
    snapshot: str,
    tile: Tile,
    sources: Mapping[str, str],
    osm: str,
    options: Bareness = BARENESS,
    painting: Painting = PAINTING,
) -> Task:
    """The task for a tile, given its parts of the mosaics by name, and its snapshot of the map."""
    key = bareness_key(snapshot, tile)

    def run(context: TaskContext) -> dict[str, Json]:
        window = sentinel2.pixels_around(tile, MARGIN)
        parts = sentinel2.parts_of(window)

        def band(name: str, quarter: str) -> NDArray[np.int16]:
            def path(part: str) -> str:
                return f"{name}_{quarter}_{part.removesuffix('.bin')}".lower()

            squares = {part: context.input(path(part.name)) for part in parts}
            return sentinel2.read(context.input(path(START)), squares, window)

        springs = [
            vegetation(band(RED, quarter), band(NIR, quarter))
            for quarter in sentinel2.SNAPSHOTS[snapshot]
        ]
        share = bare_share(springs, options)
        percent = on_grid(
            share, window.col_off + options.around, window.row_off + options.around, tile
        )
        unseen = int((percent == UNKNOWN).sum())
        near = [
            each.buffer(options.clear)
            for each in hidden_by(tables.read(context.input("osm"), Observation), painting)
        ]
        percent[Shares(percent, tile.easting, tile.northing).burn(near)] = UNKNOWN
        Shares.write(context.output(key), tile, percent)
        known = percent != UNKNOWN
        return {
            "without_image": unseen / percent.size,
            "unknown": round(1 - float(known.mean()), 4),
            "hectares_over": {
                str(least): round(float((known & (percent >= least)).sum()) * worn.CELL / 1e4, 2)
                for least in (20, 30, 50, 70)
            },
        }

    return Task(
        name="observe-bareness",
        version="1",
        scope={"tile": tile.ea_name, "snapshot": snapshot},
        params={
            "observed": LAYER,
            "quarters": list(sentinel2.SNAPSHOTS[snapshot]),
            "bands": list(BANDS),
            "options": asdict(options),
            "widths": dict(PROFILES.widths),
            "water": {**painting.water, "other": painting.other_water},
        },
        inputs={**sources, "osm": osm},
        outputs=[key],
        run=run,
        modules=[classes, osgb, sentinel2, tables, tile_grid, way_profiles, worn],
    )
