"""Faults in the surveyed terrain that are put right before anything is built on it.

There are two. A sample can be missing, which is filled from the ground around it as the terrain is
observed. And the foot of a tree can be left in, as a spike of earth: the survey's own sorting of
returns into ground and vegetation is not perfect. Those are levelled in a reconstruction that
admits what tells them from real earthworks, and every one is listed in the task's record.
"""

from collections.abc import Collection, Iterator, Mapping
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import shapely
from numpy.typing import NDArray
from rasterio.features import rasterize, shapes

from cursus_pipeline import rasters, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.rasters import Box, Mosaic, burn, tile_box, write_raster
from cursus_pipeline.tables import Observation
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import TILE_SIZE, Tile

type Metres = NDArray[np.float32]
type Mask = NDArray[np.bool_]
type Window = tuple[slice, slice]

# The most samples in a gap that is filled. Over more than this the ground would be made up.
LARGEST = 2_500
# How far from a patch the ground is that fills it, in samples.
AROUND = 2


def patches(mask: Mask) -> Iterator[tuple[Window, Mask]]:
    """Each group of samples of a mask that touch, corners included, as a window with room around
    it and which samples of that are in the group."""
    for outline, _ in shapes(mask.astype(np.uint8), mask=mask, connectivity=8):
        columns, rows = zip(*outline["coordinates"][0], strict=True)
        window = (
            slice(max(0, int(min(rows)) - AROUND), int(max(rows)) + AROUND),
            slice(max(0, int(min(columns)) - AROUND), int(max(columns)) + AROUND),
        )
        # Counted from the corner of the window.
        moved = shapely.transform(
            shapely.geometry.shape(outline),
            lambda points, corner=(window[1].start, window[0].start): points - corner,
        )
        here = mask[window]
        yield window, here & (rasterize([moved], out_shape=here.shape, dtype=np.uint8) == 1)


def beside(inside: Mask) -> Mask:
    """The samples next to a patch, as far as `AROUND` from it."""
    near = np.zeros_like(inside)
    rows, columns = inside.shape
    padded = np.pad(inside, AROUND)
    for dy in range(2 * AROUND + 1):
        for dx in range(2 * AROUND + 1):
            near |= padded[dy : dy + rows, dx : dx + columns]
    return near & ~inside


def from_around(heights: Metres, inside: Mask, usable: Mask) -> Metres | None:
    """Heights for the samples `inside`, each the mean of the usable ground next to the patch,
    weighted by inverse square distance. None if there is no such ground."""
    y, x = np.nonzero(beside(inside) & usable)
    if not y.size:
        return None
    to_y, to_x = np.nonzero(inside)
    weights = 1 / ((to_y[:, None] - y) ** 2 + (to_x[:, None] - x) ** 2)
    values = heights[y, x].astype(np.float64)
    filled: Metres = ((weights * values).sum(axis=1) / weights.sum(axis=1)).astype(np.float32)
    return filled


def fill_gaps(heights: Metres) -> list[tuple[int, int, int]]:
    """Fill the gaps of a raster that are small, in place. Gives the first row and column of each,
    and how many samples it had."""
    missing = np.isnan(heights)
    found = []
    for window, inside in patches(missing):
        if (count := int(inside.sum())) > LARGEST:
            continue
        here = heights[window]
        if (values := from_around(here, inside, ~missing[window])) is not None:
            row, column = np.argwhere(inside)[0]
            found.append((window[0].start + int(row), window[1].start + int(column), count))
            here[inside] = values
    return found


def holes(valid: Mask) -> list[tuple[int, int, int]]:
    """The gaps in some samples that have ground all around them, as `fill_gaps` gives them."""
    found = []
    for window, inside in patches(~valid):
        rows, columns = (np.flatnonzero(inside.any(axis=axis)) for axis in (1, 0))
        ends = (
            window[0].start + rows[0],
            window[1].start + columns[0],
            len(valid) - 1 - window[0].start - rows[-1],
            valid.shape[1] - 1 - window[1].start - columns[-1],
        )
        if min(ends) > 0:
            row, column = np.argwhere(inside)[0]
            position = (window[0].start + int(row), window[1].start + int(column))
            found.append((*position, int(inside.sum())))
    return found


@dataclass(frozen=True)
class Trunks:
    """What is the foot of a tree and not ground, in metres. All of it has to hold, so that what is
    left alone is left because it could be real. Provisional."""

    # How far to look for the ground that something stands on. What is narrower than twice this
    # stands out.
    reach: int = 3
    # Samples this much above that ground are a part of a bump.
    edge: float = 0.25
    # The least that its highest sample is above it, and above a plane through the samples next to
    # the bump.
    least: float = 0.5
    # How near those samples are to the plane, by the root of the mean square of what is left. A
    # lip of a bank, a pit or a wall stands out as a trunk does, but the ground beside it is
    # broken. Of 18 bumps that fitted all else here, the five under trees on even ground came to
    # 0.15 at most, and the 13 on edges to 0.2 or more.
    even: float = 0.18
    # No ground here rises this much from one sample to the next, which is 45 degrees.
    steep: float = 1.0
    # The most samples that it has, and that it is across.
    samples: int = 8
    across: int = 4
    # How high the canopy over its highest sample is above that ground. Less is not a tree.
    canopy: float = 3.0
    # Nothing is levelled this near a site, a scheduled monument, or a building. A site that is
    # only a point on the map has no edge, so more is left around it.
    clearance: float = 3.0
    point_clearance: float = 20.0

    @property
    def margin(self) -> int:
        """How far from a sample anything is that says what becomes of it."""
        return 2 * (self.reach + 1) + self.across + AROUND


TRUNKS = Trunks()


def above_ground(heights: Metres, reach: int) -> Metres:
    """How far each sample is above the ground around it, where things narrower than twice `reach`
    are not ground. An even slope is, however steep, and so is the top of a bank."""
    within = [
        (dy, dx)
        for dy in range(-reach, reach + 1)
        for dx in range(-reach, reach + 1)
        if dy * dy + dx * dx <= reach * reach + 1
    ]
    rows, columns = heights.shape

    def spread(samples: Metres, outside: float, choose: np.ufunc) -> Metres:
        padded = np.pad(samples, reach, constant_values=outside)
        result = np.full_like(samples, outside)
        for dy, dx in within:
            shifted = padded[reach + dy :, reach + dx :][:rows, :columns]
            choose(result, shifted, out=result)
        return result

    lowest = spread(np.where(np.isnan(heights), np.inf, heights), np.inf, np.minimum)
    ground = spread(np.where(np.isinf(lowest), -np.inf, lowest), -np.inf, np.maximum)
    above: Metres = heights - ground
    return above


def steepest(heights: Metres) -> Metres:
    """The most that each sample is above any of the four next to it."""
    padded = np.pad(heights, 1, mode="edge")
    steps = [heights - each for each in (padded[1:-1, 2:], padded[1:-1, :-2],
                                         padded[2:, 1:-1], padded[:-2, 1:-1])]  # fmt: skip
    found: Metres = np.fmax.reduce(steps)
    return found


def over_plane(heights: Metres, around: Mask, place: tuple[int, int]) -> tuple[float, float]:
    """How far a sample is above the plane through those around it, and how far they are from it."""
    y, x = np.nonzero(around)
    if y.size < 8:
        return 0.0, np.inf
    rows, columns = y - place[0], x - place[1]
    plane = np.column_stack([np.ones(y.size), rows, columns])
    values = heights[y, x].astype(np.float64)
    fit, *_ = np.linalg.lstsq(plane, values, rcond=None)
    left = float(np.sqrt(((values - plane @ fit) ** 2).mean()))
    return float(heights[place] - fit[0]), left


def level_trunks(
    heights: Metres, canopy: Metres, kept: Mask, options: Trunks = TRUNKS
) -> tuple[Metres, list[tuple[int, int, float, int]]]:
    """Put ground in place of the feet of trees, other than where it is to be `kept` as it is.

    Gives the heights, and for each of them the row and column of its highest sample, how far that
    was above the ground around it, and how many samples it had.
    """
    above = above_ground(heights, options.reach)
    bump = above >= options.edge
    # The canopy is measured from the spike's own top, and a tree stands on the ground.
    likely = (above >= options.least) & (canopy + above >= options.canopy) & ~kept
    result = heights.copy()
    found: list[tuple[int, int, float, int]] = []
    if not likely.any():
        return result, found
    steep = steepest(heights) >= options.steep
    for window, inside in patches(bump):
        rows, columns = (np.flatnonzero(inside.any(axis=axis)) for axis in (1, 0))
        if (
            (count := int(inside.sum())) > options.samples
            or max(np.ptp(rows), np.ptp(columns)) >= options.across
            or not (steep[window] & inside).any()
            or (kept[window] & inside).any()
        ):
            continue
        rise = np.where(inside, above[window], -np.inf)
        row, column = np.unravel_index(int(rise.argmax()), rise.shape)
        if not likely[window][row, column]:
            continue
        here = heights[window]
        level = np.isfinite(here) & ~bump[window]
        over, left = over_plane(here, beside(inside) & level, (int(row), int(column)))
        if over < options.least or left > options.even:
            continue
        values = from_around(here, inside, level)
        if values is not None:
            result[window][inside] = values
            found.append(
                (
                    window[0].start + int(row),
                    window[1].start + int(column),
                    float(rise[row, column]),
                    count,
                )
            )
    return result, found


def kept_by(
    rows: Collection[Observation], options: Trunks = TRUNKS
) -> list[tuple[shapely.Geometry, int]]:
    """Where the ground is left as it was surveyed, whatever is on it."""
    found = []
    for each in rows:
        if each.role in ("site", "building"):
            point = each.geometry.geom_type == "Point"
            room = options.point_clearance if point else options.clearance
            found.append((each.geometry.buffer(room), 1))
    return found


def mended_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/mended"
    return f"{within}/tile={tile.ea_name}/terrain.tif"


def mend_task(
    reconstruction: str,
    tile: Tile,
    terrain: Mapping[Tile, str],
    canopies: Mapping[Tile, str],
    rows: Mapping[str, str],
    options: Trunks = TRUNKS,
) -> Task:
    """Level the feet of trees in the measured terrain of a tile.

    `terrain` and `canopies` are the keys of the rasters of it and its neighbours, and `rows` those
    of the `touches` tables that have its buildings, its sites and its scheduled monuments.
    """
    names = {
        **{f"terrain_{each.ea_name.lower()}": terrain[each] for each in sorted(terrain)},
        **{f"canopy_{each.ea_name.lower()}": canopies[each] for each in sorted(canopies)},
    }

    def run(context: TaskContext) -> dict[str, Json]:
        listed: list[Json] = []
        whole, margin = tile_box(tile), options.margin
        observed = tables.read_all((context.input(each) for each in rows), Observation)
        kept = burn(tile, kept_by(observed, options), margin) == 1

        def paths(kind: str, of: Collection[Tile]) -> dict[Tile, Path]:
            return {each: context.input(f"{kind}_{each.ea_name.lower()}") for each in of}

        with Mosaic(paths("terrain", terrain)) as ground, Mosaic(paths("canopy", canopies)) as top:

            def mend(box: Box) -> Metres:
                wide = Box(
                    box.west - margin,
                    box.south - margin,
                    box.columns + 2 * margin,
                    box.rows + 2 * margin,
                )
                around = Box(
                    whole.west - margin,
                    whole.south - margin,
                    TILE_SIZE + 2 * margin,
                    TILE_SIZE + 2 * margin,
                )
                heights, found = level_trunks(
                    ground.read(wide), top.read(wide), kept[wide.within(around)], options
                )
                eastings, northings = wide.positions()
                for row, column, height, count in found:
                    if (
                        margin <= row < margin + box.rows
                        and margin <= column < margin + box.columns
                    ):
                        listed.append(
                            {
                                "at": [float(eastings[column]), float(northings[row])],
                                "height": round(height, 2),
                                "samples": count,
                            }
                        )
                return heights[margin:-margin, margin:-margin]

            write_raster(
                context.output(mended_key(reconstruction, tile)), tile, "float32", np.nan, mend
            )
        return {"trunks": listed}

    return Task(
        name="reconstruct-mended",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params=asdict(options),
        inputs={**names, **rows},
        outputs=[mended_key(reconstruction, tile)],
        run=run,
        modules=[rasters, tables, tile_grid],
    )
