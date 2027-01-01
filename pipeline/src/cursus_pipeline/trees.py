"""Trees: found in the canopy height model for the present day, or scattered over cover polygons.

Both producers write the same table. A tree belongs to the source tile that it stands in.
"""

import hashlib
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass

import numpy as np
import rasterio
import shapely
from numpy.lib.stride_tricks import sliding_window_view
from numpy.typing import NDArray

from cursus_pipeline import decks as decking
from cursus_pipeline import genera, osgb, pixels, rasters, solids, species_map, tables, way_widths
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.authored import Cover, Plan
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.decks import decks_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.genera import RULE, Rule
from cursus_pipeline.pixels import Pixels
from cursus_pipeline.rasters import Box, Mosaic, burn, strip_boxes, tile_box
from cursus_pipeline.solids import STANDING
from cursus_pipeline.tables import TREE_TYPES, Deck, Observation, TreeColumns, Version
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.tiles import TILE_SIZE, Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_profiles import PROFILES
from cursus_pipeline.way_widths import Widths, width_of


@dataclass(frozen=True)
class Detection:
    """What counts as a tree, in metres. All provisional."""

    lowest: float = 3.0
    # Higher than this is a mast or a fault.
    highest: float = 45.0
    # A tree is the highest thing within this distance, by its height: a tall tree has a wide
    # crown, whose branches are not trees of their own. Each pair is a height and a distance, and
    # the last one whose height a tree reaches counts.
    spacing: tuple[tuple[float, float], ...] = ((0, 1.5), (8, 2.5), (14, 3.5), (20, 4.5))
    # A crown ends where the canopy falls below this share of the tree's height, or where it has
    # risen by this much from the lowest point on the way out, which is another tree.
    crown_share: float = 0.5
    crown_rise: float = 1.0
    crown_reach: int = 8
    # Fewer samples than this above that share, out of the 9 around the top, is a pole or a wire.
    solid: int = 4
    # A top is a roof that the map does not have if the samples around it are this near to a plane,
    # by the root of the mean square of what is left. The first is for the 25 samples around it, and
    # the second for the 9, which finds the corners of flat roofs too.
    roughness: float = 0.5
    level: float = 0.1
    # A peak this little above a hedge, as a share of its height, is the hedge. It is as wide as the
    # hedge and this much more on each side.
    hedge: float = 1.5
    beside: float = 0.5
    # No tree stands this near a building or a standing stone.
    clearance: float = 2.0

    @property
    def margin(self) -> int:
        """How far from a tree the detector looks, in samples. One more is for the smoothing."""
        widest = max(distance for _, distance in self.spacing)
        return max(int(widest), self.crown_reach) + 1


DETECTION = Detection()

type Points = tuple[NDArray[np.float64], NDArray[np.float64], NDArray[np.float64]]
type Samples = NDArray[np.float32]


def smoothed(canopy: Samples) -> Samples:
    """The canopy with each sample averaged with its neighbours, weighted 1, 2, 1 each way.

    One crown gives many small peaks in the lidar, and this leaves one. What has no data counts as
    the ground. The border is left as it is.
    """
    samples = np.nan_to_num(canopy, nan=0.0).astype(np.float32)
    result = samples.copy()
    rows = samples[:-2] + 2 * samples[1:-1] + samples[2:]
    result[1:-1, 1:-1] = (rows[:, :-2] + 2 * rows[:, 1:-1] + rows[:, 2:]) / 16
    return result


def maxima(samples: Samples, distance: float, margin: int) -> NDArray[np.bool_]:
    """Samples higher than all others within a distance, leaving out a border of `margin`.

    Of several that are equally high, the first from the south and then from the west counts, so
    the result does not depend on where the array starts.
    """
    rows, columns = samples.shape
    middle = samples[margin : rows - margin, margin : columns - margin]
    highest = np.ones(middle.shape, dtype=np.bool_)
    window = int(distance)
    for dy in range(-window, window + 1):
        for dx in range(-window, window + 1):
            if dx == dy == 0 or dx * dx + dy * dy > distance**2:
                continue
            other = samples[margin + dy : rows - margin + dy, margin + dx : columns - margin + dx]
            highest &= middle > other if (dy, dx) < (0, 0) else middle >= other
    return highest


def roughness(around: Samples) -> NDArray[np.float64]:
    """How far squares of samples are from a plane. The first axis is of squares."""
    count, rows, columns = around.shape
    y, x = (each.ravel() for each in np.indices((rows, columns)))
    plane = np.column_stack([np.ones(rows * columns), y, x])
    left = np.eye(rows * columns) - plane @ np.linalg.pinv(plane)
    metres: NDArray[np.float64] = np.sqrt(
        ((around.reshape(count, rows * columns).astype(np.float64) @ left) ** 2).mean(axis=1)
    )
    return metres


def crowns(
    samples: Samples, rows: NDArray[np.intp], columns: NDArray[np.intp], options: Detection
) -> NDArray[np.float64]:
    """Radius of the crown around each tree top: the middle one of eight directions.

    The canopy is followed outwards from the top until it ends or starts to rise to another.
    """
    top = samples[rows, columns]
    found = []
    for dy, dx in ((0, 1), (1, 1), (1, 0), (1, -1), (0, -1), (-1, -1), (-1, 0), (-1, 1)):
        step = float(np.hypot(dy, dx))
        length = np.full(len(top), 0.5)
        lowest, open_ = top.copy(), np.ones(len(top), dtype=np.bool_)
        for count in range(1, int(options.crown_reach / step) + 1):
            here = samples[rows + count * dy, columns + count * dx]
            open_ &= (here >= options.crown_share * top) & (here <= lowest + options.crown_rise)
            lowest = np.minimum(lowest, here)
            length[open_] = count * step + 0.5
        found.append(length)
    middle: NDArray[np.float64] = np.median(found, axis=0)
    return middle


def detect(
    tile: Tile, canopy: Mosaic, blocked: NDArray[np.uint8], options: Detection
) -> tuple[Points, NDArray[np.float64]]:
    """Where a canopy height model shows trees, with their heights, and the radii of their crowns.

    The top of a tree is found in a smoothed canopy, and its height is the highest sample by it.
    What is `blocked` is left out at the end, so that a building hides the small bumps beside it.
    """
    found: list[Points] = []
    radii: list[NDArray[np.float64]] = []
    whole, margin = tile_box(tile), options.margin
    for box in strip_boxes(tile):
        wider = Box(
            box.west - margin, box.south - margin, box.columns + 2 * margin, box.rows + 2 * margin
        )
        raw = canopy.read(wider)
        if not (raw >= options.lowest).any():
            continue
        known = np.isfinite(raw[margin:-margin, margin:-margin])
        raw = np.nan_to_num(raw, nan=0.0)
        samples = smoothed(raw)
        near = sliding_window_view(raw, (3, 3))[margin - 1 : 1 - margin, margin - 1 : 1 - margin]
        tall = near.max(axis=(2, 3))
        trees = np.zeros(tall.shape, dtype=np.bool_)
        for (least, distance), (limit, _) in zip(
            options.spacing, (*options.spacing[1:], (np.inf, 0.0)), strict=True
        ):
            trees |= (tall >= least) & (tall < limit) & maxima(samples, distance, margin)
        trees &= known & (tall >= options.lowest) & (tall <= options.highest)
        trees &= blocked[box.within(whole)] == 0
        rows, columns = np.nonzero(trees)
        heights = tall[rows, columns]
        share = near[rows, columns] >= options.crown_share * heights[:, None, None]
        solid = share.sum(axis=(1, 2)) >= options.solid
        around = sliding_window_view(raw, (5, 5))[rows + margin - 2, columns + margin - 2]
        solid &= roughness(around) >= options.roughness
        solid &= roughness(near[rows, columns]) >= options.level
        rows, columns, heights = rows[solid], columns[solid], heights[solid]
        eastings, northings = box.positions()
        found.append((eastings[columns], northings[rows], heights.astype(np.float64)))
        radii.append(crowns(samples, rows + margin, columns + margin, options))
    return _join(found), np.concatenate(radii or [np.empty(0)])


def _join(parts: Sequence[Points]) -> Points:
    first, second, third = (
        np.concatenate([part[index] for part in parts] or [np.empty(0)]) for index in range(3)
    )
    return first, second, third


def scatter(tile: Tile, cover: Cover) -> Points:
    """Trees over a cover polygon, one at random in each cell of a grid.

    Where a tree stands depends only on its cell and the polygon's name, so it is the same from
    whichever tile it is worked out.
    """
    assert cover.trees
    side = (10_000 / cover.trees.per_hectare) ** 0.5
    outline = shapely.box(*tile.bounds)
    shared = cover.geometry.intersection(outline)
    if shared.is_empty:
        return _join([])
    west, south, east, north = shared.bounds
    rows = []
    for row in range(int(south // side), int(north // side) + 1):
        for column in range(int(west // side), int(east // side) + 1):
            seed = hashlib.sha256(f"{cover.name}/{column}/{row}".encode()).digest()
            x, y, tall = (
                int.from_bytes(seed[start : start + 4], "big") / 2**32 for start in (0, 4, 8)
            )
            height = cover.trees.lowest + tall * (cover.trees.highest - cover.trees.lowest)
            rows.append(((column + x) * side, (row + y) * side, height))
    points = np.array(rows)
    west, south, east, north = tile.bounds
    inside = shapely.contains_xy(cover.geometry, points[:, 0], points[:, 1])
    inside &= (points[:, 0] >= west) & (points[:, 0] < east)
    inside &= (points[:, 1] >= south) & (points[:, 1] < north)
    chosen = points[inside]
    return chosen[:, 0], chosen[:, 1], chosen[:, 2]


def blocked_by(
    buildings: Iterable[Version],
    ways: Iterable[Version],
    sites: Iterable[Version],
    widths: Widths,
    clearance: float,
    decks: Iterable[Deck] = (),
) -> list[tuple[shapely.Geometry, int]]:
    """Where no tree can stand. The canopy height model shows buildings and stones too, and the
    decks of bridges, which the terrain model leaves out."""
    return [
        *((each.geometry.buffer(clearance), 1) for each in buildings),
        *((each.geometry.buffer(width_of(each, widths) / 2), 1) for each in ways),
        *((each.geometry.buffer(clearance), 1) for each in sites if each.class_ in STANDING),
        *((each.geometry, 1) for each in decks if each.treatment in decking.CLOSED),
    ]


def in_hedges(points: Points, hedges: Sequence[Version], options: Detection) -> NDArray[np.bool_]:
    """Which trees are only the top of a hedge. Those that stand well above it are trees."""
    found = np.zeros(len(points[0]), dtype=np.bool_)
    rows = [
        (each.geometry, _size(each, "width", 1.6) / 2, _size(each, "height", 1.8))
        for each in hedges
        if each.class_ == "barrier.hedge"
    ]
    places = shapely.points(points[0], points[1])
    shapes = np.array([shape for shape, _, _ in rows], dtype=object)
    reach = np.array([half + options.beside for _, half, _ in rows])
    hedge_of, tree_of = shapely.STRtree(places).query(shapes, predicate="dwithin", distance=reach)
    highest = np.array([height * options.hedge for _, _, height in rows])
    found[tree_of[points[2][tree_of] <= highest[hedge_of]]] = True
    return found


def _size(version: Version, name: str, otherwise: float) -> float:
    return float(version.attrs.get(name) or otherwise)


# The types of tree in the woods of the forest inventory. Other woods there give no type.
WOOD_TYPES = {
    "cover.wood.broadleaved": "broadleaved",
    "cover.wood.conifer": "conifer",
    "cover.wood.mixed": "mixed",
}


def types_at(points: Points, woods: Sequence[Observation]) -> NDArray[np.uint8]:
    """The type of the typed wood that each tree stands in, or unknown."""
    kinds = np.full(len(points[0]), TREE_TYPES.index("unknown"), dtype=np.uint8)
    typed = [wood for wood in woods if wood.class_ in WOOD_TYPES]
    places = shapely.points(points[0], points[1])
    shapes = np.array([wood.geometry for wood in typed], dtype=object)
    wood_of, tree_of = shapely.STRtree(places).query(shapes, predicate="intersects")
    for wood, tree in zip(wood_of.tolist(), tree_of.tolist(), strict=True):
        kinds[tree] = TREE_TYPES.index(WOOD_TYPES[typed[wood].class_])
    return kinds


@dataclass(frozen=True)
class Leaves:
    """The keys of what tells the kinds of trees in woods, for a reconstruction that admits it."""

    species: str
    # Without it, nothing is more than conjectural.
    greenness: str | None = None
    # The `touches` table of OpenStreetMap, whose woods may have a genus.
    osm: str | None = None


def kinds_at(
    points: Points,
    woods: Sequence[Observation],
    species: Pixels,
    greenness: Pixels | None,
    mapped: Sequence[Observation],
    rule: Rule,
) -> tuple[genera.Found, genera.Evidence]:
    """What kind of tree each one is, and the evidence."""
    eastings, northings, _ = points
    species_code, confidence = species.at(eastings, northings)
    drop = np.full(len(eastings), np.nan)
    if greenness is not None:
        block = genera.in_block(eastings, northings, woods, rule.block)
        drop[block] = greenness.between(eastings[block], northings[block])
    wood = genera.wood_at(eastings, northings, woods)
    evidence = genera.Evidence(
        species=species_code,
        confidence=confidence,
        drop=drop,
        inventory=genera.inventory_at(wood, woods),
        wood=wood,
        tagged=genera.tagged_at(eastings, northings, mapped),
    )
    return genera.decide(evidence, rule), evidence


def trees_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/trees"
    return f"{within}/tile={tile.ea_name}/trees.parquet"


def trees_task(
    plan: Plan,
    tile: Tile,
    canopies: Mapping[Tile, Survey],
    cover: Sequence[Cover],
    woods: str | None = None,
    leaves: Leaves | None = None,
    options: Detection = DETECTION,
    widths: Widths = PROFILES.widths,
    rule: Rule = RULE,
) -> Task:
    """Place the trees of a tile.

    `canopies` are the surveys of the tile and its neighbours that have a canopy height model, for
    a reconstruction that detects trees, and `woods` is the key of the `touches` table of the
    forest inventory, which gives their types. `leaves` tells more of those in woods. `cover` is for
    one that generates trees.
    """
    producer = plan.producers["vegetation"]
    names = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}
    told = (
        {name: key for name, key in asdict(leaves).items() if key is not None}
        if leaves and woods
        else {}
    )
    wooded = [each for each in cover if each.trees and tables.touches(each.geometry, tile, 0)]

    def run(context: TaskContext) -> dict[str, Json]:
        buildings, ways, sites = (
            tables.read(context.input(name), Version) for name in ("building", "way", "site")
        )
        decks = tables.read(context.input("decks"), Deck)
        typed: list[Observation] = []
        blocked = burn(tile, blocked_by(buildings, ways, sites, widths, options.clearance, decks))
        if producer == "detected":
            with Mosaic({each: context.input(name) for each, name in names.items()}) as canopy:
                points, radii = detect(tile, canopy, blocked, options)
            typed = tables.read(context.input("woods"), Observation) if woods else []
            kinds = types_at(points, typed)
        else:
            parts = [
                (scatter(tile, each), TREE_TYPES.index(each.trees.type))
                for each in wooded
                if each.trees
            ]
            points = _join([each for each, _ in parts])
            radii = np.zeros(len(points[0]))
            kinds = np.concatenate(
                [np.full(len(each[0]), kind, dtype=np.uint8) for each, kind in parts]
                or [np.empty(0, dtype=np.uint8)]
            )
        eastings, northings, tall = points
        rows = (northings - tile.northing).astype(np.int64)
        columns = (eastings - tile.easting).astype(np.int64)
        with rasterio.open(context.input("ground")) as raster:
            ground = raster.read(1)[::-1][rows, columns].astype(np.float64)
        kept = np.isfinite(ground) & (blocked[rows, columns] == 0)
        in_hedge = 0
        if producer == "detected":
            barriers = tables.read(context.input("barrier"), Version)
            hedged = in_hedges(points, barriers, options)
            in_hedge = int((hedged & kept).sum())
            kept &= ~hedged
        points, kinds = (eastings[kept], northings[kept], tall[kept]), kinds[kept]
        details: dict[str, Json] = {}
        known = genera.nothing(len(kinds))
        if told:
            known, evidence = kinds_at(
                points,
                typed,
                Pixels.read(context.input("species")),
                Pixels.read(context.input("greenness")) if "greenness" in told else None,
                tables.read(context.input("osm"), Observation) if "osm" in told else [],
                rule,
            )
            details["kinds"] = genera.summary(known, evidence)
        found: TreeColumns = {
            "easting": eastings[kept],
            "northing": northings[kept],
            "ground": ground[kept],
            "height": tall[kept],
            "crown": radii[kept],
            "type": kinds,
            "kind": known.kind,
            "decided": known.decided,
            "overruled": known.overruled,
        }
        count = tables.write_trees(context.output(trees_key(plan.name, tile)), found)
        of_type = np.bincount(found["type"], minlength=len(TREE_TYPES)).tolist()
        return {
            "trees": count,
            "types": dict(zip(TREE_TYPES, of_type, strict=True)),
            "in_hedges": in_hedge,
            **details,
        }

    edited = Reconstruction(plan.name, edited=True)
    return Task(
        name="reconstruct-trees",
        version="3",
        scope={"reconstruction": plan.name, "tile": tile.ea_name},
        params={
            "producer": producer,
            "options": asdict(options),
            "widths": dict(widths),
            **({"rule": asdict(rule)} if told else {}),
            "cover": [
                {
                    "name": each.name,
                    "trees": asdict(each.trees) if each.trees else None,
                    "geometry": each.geometry.wkt,
                }
                for each in wooded
            ],
        },
        inputs={
            "ground": ground_key(edited, tile),
            "decks": decks_key(plan.name, tile),
            **{
                kind: feature_key(plan.name, kind, tile, "touches")
                for kind in (
                    "building",
                    "way",
                    "site",
                    *(("barrier",) if producer == "detected" else ()),
                )
            },
            **{name: canopy_key(canopies[each]) for each, name in names.items()},
            **({"woods": woods} if woods else {}),
            **told,
        },
        outputs=[trees_key(plan.name, tile)],
        run=run,
        modules=[
            decking,
            rasters,
            solids,
            tables,
            tile_grid,
            way_widths,
            *((genera, osgb, pixels, species_map) if told else ()),
        ],
    )


def near(tile: Tile, tiles: Collection[Tile]) -> set[Tile]:
    """A tile and its neighbours, out of those there are."""
    return {
        each
        for each in tiles
        if max(abs(each.easting - tile.easting), abs(each.northing - tile.northing)) <= TILE_SIZE
    }
