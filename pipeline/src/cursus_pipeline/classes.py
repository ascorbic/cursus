"""Ground classes: what the ground is, at each sample of the terrain's lattice.

The class table here is the one that every reconstruction shares and that the manifest carries.
Codes are never reused or renumbered: only add to the end.

Coarse levels go by area. The sample of level L at a lattice position stands for the square of side
2^L around it, which holds its west and south edges but not the other two, so that each level 0
sample counts once. The class with the most samples there wins.
"""

import json
import math
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from enum import Enum
from itertools import product
from pathlib import Path
from types import MappingProxyType
from typing import Any

import brotli
import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import decks as decking
from cursus_pipeline import heights, rasters, tables, waters, way_profiles, way_widths, worn
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.authored import Cover, Plan
from cursus_pipeline.decks import decks_key, slabs_key
from cursus_pipeline.errors import CursusError, TaskError
from cursus_pipeline.heights import APRON, INTERVALS, LEVELS, SIDE, TileId, source_start
from cursus_pipeline.rasters import Box, Mosaic, burn, write_raster
from cursus_pipeline.tables import Deck, Observation, Slab, Version, Yard
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import BLOCK_LEVEL, Build, Reconstruction, ground_key
from cursus_pipeline.tiles import TILE_SIZE, Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_profiles import PROFILES, box_of, grounded_by, is_on_ground, rests
from cursus_pipeline.way_widths import Widths, width_of
from cursus_pipeline.worn import WEAR, Piece, Shares, Unexplained, Wear

type Codes = NDArray[np.uint8]
# The coarsest samples stand for 65,536 others, which is one too many for 16 bits.
type Counts = NDArray[np.uint32]


@dataclass(frozen=True)
class GroundClass:
    code: int
    name: str
    # Which class wins where two cover as much of a coarse sample: the higher.
    priority: int
    # The older class that this is a sort of. A client that has not heard of it goes by that.
    sort_of: str | None = None

    @property
    def record(self) -> dict[str, Json]:
        """What the manifest says of it."""
        if self.sort_of is None:
            return {"name": self.name, "priority": self.priority}
        return {"name": self.sort_of, "variant": self.name, "priority": self.priority}


TABLE = (
    GroundClass(1, "building", 120),
    GroundClass(2, "tarmac", 110),
    GroundClass(3, "chalk_track", 100),
    GroundClass(4, "path", 90),
    GroundClass(5, "water", 80),
    GroundClass(6, "woodland", 70),
    GroundClass(7, "chalk_grassland", 60),
    GroundClass(8, "arable", 50),
    GroundClass(9, "grassland", 40),
    GroundClass(10, "scrub", 30),
    GroundClass(11, "bare_ground", 20),
    GroundClass(12, "built_up", 10),
    # Autumn-sown wheat, barley and oats, which are green by spring.
    GroundClass(13, "winter_cereal", 58),
    # Spring-sown cereals: bare soil, or a haze of green over it.
    GroundClass(14, "spring_cereal", 56),
    GroundClass(15, "oilseed_rape", 54),
    # Grass sown as a crop for a few years.
    GroundClass(16, "temporary_grass", 45),
    # Grass that is not improved, which the source does not call chalk grassland.
    GroundClass(17, "rough_grassland", 35),
    # Cracked and patched, where `tarmac` is in good repair.
    GroundClass(18, "worn_tarmac", 105, sort_of="tarmac"),
    # Two lines where wheels run, with grass between them. It is one class over all of the track, as
    # lines a metre wide would come and go on samples a metre apart. What draws it adds the grass.
    GroundClass(19, "grassy_track", 95, sort_of="chalk_track"),
    # In good repair, and darker and more even than other roads.
    GroundClass(20, "dark_tarmac", 108, sort_of="tarmac"),
    # Hard ground that goes with a building and is no road, which would otherwise be built up. Then
    # a garden, a bed of flowers in one, and the ground around a church.
    GroundClass(21, "yard_tarmac", 18, sort_of="built_up"),
    GroundClass(22, "yard_concrete", 17, sort_of="built_up"),
    GroundClass(23, "yard_gravel", 16, sort_of="built_up"),
    GroundClass(24, "yard_paving", 15, sort_of="built_up"),
    GroundClass(25, "garden", 14, sort_of="built_up"),
    GroundClass(26, "flower_bed", 13, sort_of="built_up"),
    GroundClass(27, "churchyard", 12, sort_of="built_up"),
)
# How much smaller yards are painted than they are, in metres, as their outlines are published too.
YARD_INSET = 0.6
# What is painted for the ground that goes with a building, the last on top.
YARDS: Mapping[str, str] = {
    "plot.churchyard": "churchyard",
    "plot.garden": "garden",
    "yard.bed": "flower_bed",
    "yard.gravel": "yard_gravel",
    "yard.paving": "yard_paving",
    "yard.concrete": "yard_concrete",
    "yard.tarmac": "yard_tarmac",
}
CODES = {each.name: each.code for each in TABLE}
NO_DATA = 0
SUFFIX = ".u8.br"

# Counts for the coarsest levels are kept for blocks of this many samples a side, the largest
# power of two that divides a source tile.
COUNT_LEVEL = 3
COUNT_SIDE = TILE_SIZE >> COUNT_LEVEL


class ClassError(CursusError):
    """A ground class is not in the table, or a tile of them is the wrong shape."""


def code_of(name: str) -> int:
    if name not in CODES:
        raise ClassError(f"{name!r} is not a ground class: see classes.TABLE")
    return CODES[name]


def pack(codes: Codes) -> bytes:
    """Contents of a class tile file, from its samples and apron."""
    if codes.shape != (SIDE, SIDE) or codes.dtype != np.uint8:
        raise ClassError(f"a tile has {SIDE} x {SIDE} bytes, not {codes.shape}")
    packed: bytes = brotli.compress(codes.tobytes(), **heights.BROTLI)
    return packed


def unpack(content: bytes) -> Codes:
    return np.frombuffer(brotli.decompress(content), np.uint8).reshape(SIDE, SIDE)


# What covers the ground of a source tile: ways.

SEALED = frozenset(
    {"asphalt", "chipseal", "concrete", "concrete:lanes", "concrete:plates", "metal", "paved",
     "paving_stones", "sett"}
)  # fmt: skip
LOOSE = frozenset(
    {"compacted", "dirt", "earth", "fine_gravel", "gravel", "ground", "mud", "pebblestone",
     "rock", "sand", "unpaved"}
)  # fmt: skip
GRASS = frozenset({"grass"})
# How smooth a sealed way is, where the map says so. What is `intermediate` could be either.
SMOOTH = frozenset({"excellent", "good"})
ROUGH = frozenset({"bad", "very_bad", "horrible", "very_horrible", "impassable"})
# Roads that are streets, whoever owns them.
STREETS = frozenset({"highway=living_street", "highway=residential"})
# Roads that are surfaced for heavy traffic, and oftener. In the lidar's intensity the A303 is the
# darkest road on six tiles, and in photographs it is darker and less brown than the rest.
TRUNK = frozenset({"highway=motorway", "highway=motorway_link", "highway=trunk"})
# A minor road that the public cannot use is a military, farm or works road.
CLOSED = frozenset({"agricultural", "forestry", "military", "no", "permit", "private"})
# The classes that grass ways leave as they are, and that they turn others into.
GRASSY = ("chalk_grassland", "grassland", "rough_grassland", "temporary_grass")
# Classes of farmed land, which stops short of a road.
FARMED = (
    "arable", "winter_cereal", "spring_cereal", "oilseed_rape", "temporary_grass"
)  # fmt: skip


# What a map of crops or of land cover has on the island of a roundabout, which is all one sort of
# grass, as no such map can tell anything that small.
ISLAND = [CODES[name] for name in (*FARMED, *GRASSY, "built_up")]
# Square metres of what is too large to be one: about 75 m across.
MOST_ISLAND = 4500.0
# A ring of road that goes round less than this, 8 m from its middle, is a mini-roundabout that was
# drawn as a loop, if all that meets there is as slow as one has to be (Traffic Signs Manual,
# chapter 5, 6.3.2). Of 77 rings around Salisbury Plain one of 6.6 m has a limit of 40, and an
# island with a kerb. The client has the same rule, in `streaming/roads.ts`.
MOST_MINI = math.pi * 8.0**2
MINI_LIMIT = 30


class Laid(Enum):
    """How a way marks the ground. The later ones go on top where two meet."""

    GRASS = "grass"
    # Chalk or stone where wheels run, with grass between them.
    WHEELS = "grassy_track"
    PATH = "path"
    CHALK = "chalk_track"
    WORN = "worn_tarmac"
    TARMAC = "tarmac"
    DARK = "dark_tarmac"

    @property
    def is_sealed(self) -> bool:
        return self in (Laid.WORN, Laid.TARMAC, Laid.DARK)


@dataclass(frozen=True)
class Painting:
    """How ways and observed cover are turned into ground classes. All provisional. In metres."""

    # Width of water that is mapped only as a line.
    water: Mapping[str, float] = field(
        default_factory=lambda: {"river": 10.0, "canal": 10.0, "stream": 2.0}
    )
    other_water: float = 1.5
    # Width of the grass between a sealed road and farmed land, by the class of the road. Maps of
    # crops go up to the road, or across it.
    verges: Mapping[str, float] = field(
        default_factory=lambda: {
            "way.road.major": 5.0,
            "way.road.minor": 2.5,
            "way.road.service": 1.5,
        }
    )
    # Built-up land narrower than this is the verge of a road.
    built_up: float = 15.0
    # And so is what has no building within so far of it, as by Longbarrow, where the land cover has
    # the roundabout and its verges in patches.
    near_building: float = 25.0
    # How far edges between crops, and between kinds of land cover, are smoothed: see `soften`.
    # Twice this is how far it looks, which has to be within `tables.MARGIN`.
    crop_edge: int = 28
    land_cover_edge: int = 6


PAINTING = Painting()
# The one class that a way has all over a deck, for those whose marks on the ground are in parts.
ON_DECK = {Laid.GRASS: "grassland"}
# The classes that go on under a deck.
PASSES = ("tarmac", "dark_tarmac", "worn_tarmac", "chalk_track", "grassy_track", "path", "water")


def laid(way: Version | Observation) -> Laid:
    """What a way's surface is, from its surface tag, then its track grade, then its class.

    A track that says nothing is a chalk track.
    """
    surface, grade = way.attrs.get("surface"), way.attrs.get("grade")
    if surface in SEALED:
        return sealed(way)
    if surface in GRASS or grade == 5:
        return Laid.GRASS
    if grade == 4:
        return Laid.WHEELS
    if surface in LOOSE or grade in (2, 3):
        return Laid.CHALK
    if grade == 1 or way.class_.startswith("way.road."):
        return sealed(way)
    return Laid.PATH if way.class_ == "way.path" else Laid.CHALK


# What a path that nobody has surfaced is trodden into.
EARTH = frozenset({"dirt", "earth", "ground", "mud"})


def is_trodden(way: Version | Observation) -> bool:
    """Whether a way is a line that feet have worn, and no more. It is narrower than a sample, and
    would be a row of squares in the classes, so a client draws it from the way itself."""
    if way.class_ != "way.path":
        return False
    return laid(way) is Laid.PATH or way.attrs.get("surface") in EARTH


def ground_of(way: Version | Observation) -> str:
    """The name of the ground class that a way is made of. Dark tarmac is only `tarmac` here, as it
    is for how good the road is that this is read."""
    kind = laid(way)
    if kind is Laid.DARK:
        return Laid.TARMAC.value
    return ON_DECK.get(kind, kind.value)


def sealed(way: Version | Observation) -> Laid:
    """How good the surface of a sealed way is, from its smoothness, then from who looks after it.
    Trunk roads in good repair are dark.

    Main roads, streets and public lanes are in good repair. Service roads, tracks, paths and
    minor roads that are closed to the public are worn.
    """
    smoothness = way.attrs.get("smoothness")
    good = Laid.DARK if way.attrs.get("value") in TRUNK else Laid.TARMAC
    if smoothness in SMOOTH or smoothness in ROUGH:
        return good if smoothness in SMOOTH else Laid.WORN
    if way.class_ == "way.road.major" or way.attrs.get("value") in STREETS:
        return good
    public = way.class_ == "way.road.minor" and way.attrs.get("access") not in CLOSED
    return Laid.TARMAC if public else Laid.WORN


def lies_on_ground(way: Version) -> bool:
    return is_on_ground(*(way.attrs.get(name) for name in ("bridge", "tunnel", "layer")))


def islands(ways: Iterable[Version]) -> tuple[list[shapely.Geometry], list[shapely.Geometry]]:
    """The ground that the ways of each roundabout go round, and that of each mini-roundabout, which
    has no island: it is a disc of paint on the road."""
    rings = [way for way in ways if way.attrs.get("roundabout")]
    found: tuple[list[shapely.Geometry], list[shapely.Geometry]] = ([], [])
    if not rings:
        return found
    lines = [way.geometry for way in rings]
    for each in shapely.polygonize([shapely.node(shapely.union_all(lines))]).geoms:
        if each.area >= MOST_ISLAND:
            continue
        limits = [
            way.attrs.get("speed_limit") for way in rings if way.geometry.distance(each) < 0.01
        ]
        slow = all(isinstance(limit, int) and limit <= MINI_LIMIT for limit in limits)
        found[each.area < MOST_MINI and slow].append(each)
    return found


def paint_yards(codes: Codes, tile: Tile, yards: Iterable[Yard]) -> Codes:
    """Put the ground that goes with buildings on top of what covers a tile."""
    order = list(YARDS)
    found = sorted(yards, key=lambda each: (order.index(each.class_), each.feature))
    shapes = []
    for each in found:
        hard = each.class_.startswith("yard.") and each.class_ != "yard.bed"
        # Colours are blended between samples, and would spread past an edge that is drawn sharp.
        shape = each.geometry.buffer(-YARD_INSET) if hard else each.geometry
        if not shape.is_empty:
            shapes.append((shape, CODES[YARDS[each.class_]]))
    marks = burn(tile, shapes)
    return np.where(marks == NO_DATA, codes, marks)


def paint_ways(
    codes: Codes,
    tile: Tile,
    ways: Iterable[Version],
    widths: Widths,
    decks: Iterable[Deck] = (),
    outlines: Mapping[str, Sequence[shapely.Geometry]] = MappingProxyType({}),
    verges: Mapping[str, float] = MappingProxyType({}),
) -> Codes:
    """Put ways on top of whatever covers a tile. Those off the ground leave no mark, other than
    bridges over a gap that is closed.

    A way has the width of its class, unless `outlines` has the ground that it covers. `verges` are
    the widths of grass that farmed land leaves beside sealed roads, by class.
    """
    ways, decks = list(ways), list(decks)
    grounded = grounded_by(decks)
    found: dict[Laid, list[shapely.Geometry]] = {kind: [] for kind in Laid}
    beside = []
    trodden = []
    for way in sorted(ways, key=lambda each: each.feature):
        bridge, tunnel, layer = (way.attrs.get(name) for name in ("bridge", "tunnel", "layer"))
        if not rests(way.feature, bridge, tunnel, layer, grounded):
            continue
        kind = laid(way)
        if is_trodden(way):
            shape = way.geometry.buffer(width_of(way, widths) / 2)
            trodden.append((shape, CODES[kind.value]))
            continue
        found[kind] += outlines.get(way.feature) or [way.geometry.buffer(width_of(way, widths) / 2)]
        if kind.is_sealed and (verge := verges.get(way.class_)):
            beside.append(way.geometry.buffer(width_of(way, widths) / 2 + verge))
    farmed = np.isin(codes, [CODES[name] for name in FARMED])
    uncut = burn(tile, [(each, 1) for each in beside]) == 1
    codes = np.where(uncut & farmed, np.uint8(CODES["grassland"]), codes)
    grass, flat = islands(ways)
    found[Laid.TARMAC] += flat
    inside = burn(tile, [(each, 1) for each in grass]) == 1
    codes = np.where(inside & np.isin(codes, ISLAND), np.uint8(CODES["grassland"]), codes)
    # In a village a path is as wide as it is mapped, and elsewhere it leaves the ground as it is.
    paths = burn(tile, trodden)
    codes = np.where((paths != NO_DATA) & (codes == CODES["built_up"]), paths, codes)
    grassed = burn(tile, [(each, 1) for each in found[Laid.GRASS]]) == 1
    kept = np.isin(codes, [CODES[name] for name in (*GRASSY, "water")])
    codes = np.where(grassed & ~kept, np.uint8(CODES["grassland"]), codes)
    marks = burn(
        tile,
        [
            (shape, CODES[kind.value])
            for kind in (Laid.WHEELS, Laid.PATH, Laid.CHALK, Laid.WORN, Laid.TARMAC, Laid.DARK)
            for shape in found[kind]
        ],
    )
    return paint_decks(np.where(marks == NO_DATA, codes, marks), tile, ways, decks)


def paint_decks(codes: Codes, tile: Tile, ways: Iterable[Version], decks: Iterable[Deck]) -> Codes:
    """Give the ground that closes a gap the class of the road on it, from side to side, in place
    of the water or the track beneath."""
    kinds = {way.feature: laid(way) for way in ways}
    order = list(Laid)
    shapes = []
    for deck in decks:
        # Where several ways share a deck, the one that goes on top decides.
        here = [kinds[way] for way in deck.carries if way in kinds]
        if deck.treatment == "fill" and here:
            kind = max(here, key=order.index)
            shapes.append((deck.geometry, CODES[ON_DECK.get(kind, kind.value)]))
    marks = burn(tile, shapes)
    return np.where(marks == NO_DATA, codes, marks)


def paint_beneath(codes: Codes, below: Codes, tile: Tile, slab: Slab) -> Codes:
    """Give the ground in the gap under a deck the class of what passes there.

    `below` has the tile without the ways on the deck. Nothing grows in the dark, so the ground
    there is bare but for ways and water.
    """
    box, whole = box_of(slab), rasters.tile_box(tile)
    shared = box.overlap(whole)
    if shared is None:
        return codes
    codes, here, part = codes.copy(), shared.within(whole), shared.within(box)
    dark = shapely.contains_xy(slab.geometry, *np.meshgrid(*shared.positions()))
    kept = np.isin(below[here], [CODES[name] for name in PASSES])
    under = np.where(dark & ~kept, np.uint8(CODES["bare_ground"]), below[here])
    gap = np.array(slab.gap, dtype=np.bool_).reshape(box.rows, box.columns)[part]
    codes[here] = np.where(gap, under, codes[here])
    return codes


# What covers the ground of a source tile: observed cover.

# The observation layers that `classified` reads, apart from the features.
OBSERVED = ("osm", "habitat", "landcover", "crops", "woods_nfi")

# Anything else that is grown counts as arable. None is for cells that are left out: they say that
# nothing is farmed there, or are of the classes that are mostly mistakes along the edges of fields.
CROPS: Mapping[str, str | None] = {
    "crop.barley.spring": "spring_cereal",
    "crop.barley.winter": "winter_cereal",
    "crop.cover": None,
    "crop.fallow": None,
    "crop.grass.permanent": "grassland",
    "crop.grass.temporary": "temporary_grass",
    "crop.maize": None,
    "crop.none": None,
    "crop.oats.spring": "spring_cereal",
    "crop.oats.winter": "winter_cereal",
    "crop.oilseed.winter": "oilseed_rape",
    "crop.wheat.spring": "spring_cereal",
    "crop.wheat.winter": "winter_cereal",
}
SPECKLE = frozenset({"crop.cover", "crop.fallow", "crop.maize"})
# Distance between the centres of neighbouring cells of the crop map is 69.3 m.
CELL_REACH = 75.0

LAND_COVER = {
    "cover.arable": "arable",
    "cover.bare_ground": "bare_ground",
    "cover.built_up": "built_up",
    "cover.fen": "rough_grassland",
    "cover.grassland.improved": "grassland",
    "cover.grassland.rough": "rough_grassland",
    "cover.heath": "scrub",
    "cover.scrub": "scrub",
    "cover.water": "water",
    "cover.wood.broadleaved": "woodland",
    "cover.wood.conifer": "woodland",
}
# These are copied from a survey map, so they are true to a few metres, and go over the crop map.
SURVEYED = frozenset({"cover.built_up", "cover.water"})
UNRELIABLE = frozenset({"Low", "Very Low"})

# A wood that has been felled is open ground until it is planted again.
WOODS = {"cover.wood.felled": "rough_grassland", "cover.scrub": "scrub"}


def clean_crops(cells: Sequence[Observation]) -> list[tuple[shapely.Geometry, str]]:
    """The cells of the crop map that count, each with its ground class.

    A cell with fewer than two neighbours like it takes the class of at least three of its six
    neighbours, if so many agree. So does one of the classes that are mostly mistakes.
    """
    if not cells:
        return []
    names = [CROPS.get(cell.class_, "arable") for cell in cells]
    centres = shapely.centroid([cell.geometry for cell in cells])
    near: list[list[int]] = [[] for _ in cells]
    for one, other in zip(
        *shapely.STRtree(centres).query(centres, "dwithin", CELL_REACH).tolist(), strict=True
    ):
        if one != other:
            near[one].append(other)
    found = []
    for index, (cell, name) in enumerate(zip(cells, names, strict=True)):
        around = Counter(names[each] for each in near[index])
        odd = cell.class_ in SPECKLE or (name is not None and around[name] < 2)
        if odd and around:
            common, count = min(around.items(), key=lambda each: (-each[1], each[0] or ""))
            if count >= 3:
                name = common
        if name is not None:
            found.append((cell.geometry, name))
    return found


def soften(codes: Codes, radius: int, *, fill: bool = False) -> Codes:
    """Smooth the edges between classes, and lose what is much smaller than `radius` samples.

    Each sample takes the class that weighs most around it, with a weight that falls off in a
    straight line each way to nothing at twice the radius. The result is smaller than `codes` by
    that much on each side. With `fill`, no data never beats a class.
    """
    reach = 2 * radius
    rows, columns = (size - 2 * reach for size in codes.shape)
    smooth = np.zeros((rows, columns), dtype=np.uint8)
    step = rasters.STRIP
    for row, column in product(range(0, rows, step), range(0, columns, step)):
        target = smooth[row : row + step, column : column + step]
        height, width = target.shape
        window = codes[row : row + height + 2 * reach, column : column + width + 2 * reach]
        present = np.unique(window)
        if len(present) == 1:
            target[:] = present[0]
            continue
        most = np.zeros(target.shape, dtype=np.int32)
        for code in present:
            if fill and code == NO_DATA:
                continue
            weight = (window == code).astype(np.int32)
            for axis in (0, 0, 1, 1):
                weight = _sums(weight, 2 * radius + 1, axis)
            more = weight > most
            most[more], target[more] = weight[more], code
    return smooth


def _sums(values: NDArray[np.int32], width: int, axis: int) -> NDArray[np.int32]:
    """Sums of every `width` values in a row along an axis."""
    pad = [(1, 0) if each == axis else (0, 0) for each in range(2)]
    total = np.cumsum(np.pad(values, pad), axis=axis, dtype=np.int32)
    size = total.shape[axis]
    summed: NDArray[np.int32] = np.take(total, range(width, size), axis) - np.take(
        total, range(size - width), axis
    )
    return summed


def observed_cover(
    tile: Tile,
    rows: Mapping[str, Sequence[Observation]],
    woods: Sequence[Version],
    options: Painting,
    buildings: Sequence[Version],
) -> Codes:
    """What covers a tile below its ways and buildings, by the rows of each layer there is. Water is
    not among it: `waters` says where that is. `buildings` are those of the tile."""
    land = rows.get("landcover", ())
    urban = shapely.union_all([each.geometry for each in land if each.class_ == "cover.built_up"])
    half = options.built_up / 2
    urban = urban.buffer(-half).buffer(half * 1.5).intersection(urban)
    if not urban.is_empty:
        # With the gaps between them closed. What is beside the tile is not known here.
        reach = options.near_building
        around = shapely.union_all([each.geometry for each in buildings]).buffer(reach * 2)
        beside = shapely.box(*tile.bounds).exterior.buffer(reach + 2 * options.land_cover_edge)
        urban = urban.intersection(around.buffer(-reach).union(beside))
    shapes = [
        (each.geometry, CODES[LAND_COVER[each.class_]])
        for each in land
        if each.class_ in LAND_COVER
        and each.class_ not in SURVEYED
        and each.attrs.get("reliability") not in UNRELIABLE
    ]
    reach = 2 * options.land_cover_edge
    codes = soften(burn(tile, shapes, reach), options.land_cover_edge, fill=True)
    cells = [(shape, CODES[name]) for shape, name in clean_crops(rows.get("crops", ()))]
    crops = soften(burn(tile, cells, 2 * options.crop_edge), options.crop_edge)
    codes = np.where(crops == NO_DATA, codes, crops)
    if not urban.is_empty:
        # On its own, so that it does not fill in the gaps in the rest.
        town = soften(burn(tile, [(urban, CODES["built_up"])], reach), options.land_cover_edge)
        codes = np.where(town == NO_DATA, codes, town)

    marks = [
        *(
            (each.geometry, "chalk_grassland")
            for each in rows.get("habitat", ())
            if each.class_ == "cover.grassland.chalk"
        ),
        *((each.geometry, "woodland") for each in woods),
        *(
            (each.geometry, WOODS.get(each.class_, "woodland"))
            for each in rows.get("woods_nfi", ())
        ),
    ]
    over = burn(tile, [(shape, CODES[name]) for shape, name in marks])
    return np.where(over == NO_DATA, codes, over)


def water_shapes(rows: Iterable[Observation], options: Painting) -> Iterator[shapely.Geometry]:
    """Water on the map, more or less. It is for telling bare ground from water: what has the class
    of water is for `waters` to say."""
    for row in rows:
        if row.class_ == "water.area":
            yield row.geometry
        elif row.class_ == "water.line" and row.tags.get("tunnel", "no") == "no":
            width = options.water.get(str(row.tags.get("waterway")), options.other_water)
            yield row.geometry.buffer(width / 2)


# What covers the ground of a source tile: what has been worn bare.

# What worn ground can show through. Farmed land is left out, as a field that is bare every spring
# is a crop that is sown late, and so is built-up land, whose yards may be sealed.
WEARS = ("chalk_grassland", "grassland", "rough_grassland", "scrub")
FARMED = ("arable", "winter_cereal", "spring_cereal", "oilseed_rape", "temporary_grass")


@dataclass(frozen=True)
class Evidence:
    """The tables and rasters that say what is worn, by source tile: a tile and its neighbours."""

    # Shares of bare ground, in `worn.Shares`.
    shares: Mapping[Tile, str]
    # The `touches` table of ways.
    ways: Mapping[Tile, str]
    # Measured terrain, which still has the ruts that the finished ground does not.
    terrain: Mapping[Tile, str]

    @property
    def inputs(self) -> dict[str, str]:
        """By name."""
        return {
            f"{what}_{tile.ea_name.lower()}": key
            for what, keys in self._tables()
            for tile, key in keys.items()
        }

    def paths(self, context: TaskContext) -> list[dict[Tile, Path]]:
        """Shares, ways and terrain."""
        return [
            {tile: context.input(f"{what}_{tile.ea_name.lower()}") for tile in keys}
            for what, keys in self._tables()
        ]

    def _tables(self) -> tuple[tuple[str, Mapping[Tile, str]], ...]:
        return ("shares", self.shares), ("ways", self.ways), ("terrain", self.terrain)


def track_widths(
    tile: Tile,
    ways: Iterable[Version],
    shares: Shares,
    widths: Widths,
    options: Wear,
) -> dict[str, list[Piece]]:
    """The pieces of every unsealed track that reaches a tile, by feature, with their widths.

    `ways` has those around the neighbouring tiles too, because the bare ground beside a track may
    belong to another way.
    """
    loose = [way for way in ways if lies_on_ground(way) and not laid(way).is_sealed]
    tree = shapely.STRtree([way.geometry for way in loose])
    found = {}
    for way in loose:
        if way.class_ != "way.track" or laid(way) is Laid.GRASS:
            continue
        if not tables.touches(way.geometry, tile):
            continue
        near = tree.query(way.geometry, "dwithin", 2 * options.aside + options.nearer)
        others = [loose[each].geometry for each in sorted(near.tolist()) if loose[each] is not way]
        found[way.feature] = worn.track_pieces(
            way.geometry, width_of(way, widths), others, shares, options
        )
    return found


def track_outlines(
    pieces: Mapping[str, Sequence[Piece]], ways: Iterable[Version], options: Wear
) -> dict[str, list[shapely.Geometry]]:
    """The ground that each track covers, by feature, as far as the sealed ways that it joins."""
    roads = [way.geometry for way in ways if lies_on_ground(way) and laid(way).is_sealed]
    tree = shapely.STRtree(roads)
    found = {}
    for name, each in pieces.items():
        track = shapely.union_all([piece.line for piece in each])
        near = sorted(tree.query(track, "dwithin", options.most).tolist())
        found[name] = worn.stop_at_roads(
            worn.outlines(each, options), track, [roads[index] for index in near]
        )
    return found


@dataclass
class Worn:
    """What the evidence says of a tile, and what came of it, for the record."""

    pieces: dict[str, list[Piece]]
    bare: NDArray[np.bool_]
    unexplained: list[Unexplained]

    def on(self, codes: Codes) -> tuple[Codes, dict[str, Json]]:
        """Show worn ground where it can show, and give how much of it each class has."""
        under = np.bincount(codes[self.bare], minlength=len(TABLE) + 1)
        shows = self.bare & np.isin(codes, [CODES[name] for name in WEARS])
        return np.where(shows, np.uint8(CODES["bare_ground"]), codes), {
            "painted": int(shows.sum()),
            "on": {each.name: int(under[each.code]) for each in TABLE if under[each.code]},
        }

    def widths(self, tile: Tile, widths: Widths) -> dict[str, Json]:
        """The tracks that are wider than their class: how far along, in metres, how wide each
        piece there is and how much bare ground was measured."""
        here = shapely.box(*tile.bounds)
        lengths: defaultdict[float, float] = defaultdict(float)
        wider: dict[str, Json] = {}
        measured = count = 0
        for feature, pieces in sorted(self.pieces.items()):
            along, listed = 0.0, []
            for piece in pieces:
                start, along = along, along + piece.line.length
                if inside := piece.line.intersection(here).length:
                    lengths[piece.width] += inside
                    count += 1
                    measured += piece.bare is not None
                    if piece.bare is not None and piece.width > widths["way.track"]:
                        listed.append([round(start), piece.width, round(piece.bare, 1)])
            if listed:
                wider[feature] = listed
        return {
            "pieces": count,
            "measured": measured,
            "metres_by_width": {f"{each:g}": round(lengths[each]) for each in sorted(lengths)},
            "wider": wider,
        }


def weigh_evidence(
    tile: Tile,
    evidence: Evidence,
    context: TaskContext,
    widths: Widths,
    options: Wear,
) -> Worn:
    shared, mapped, measured = evidence.paths(context)
    shares = Shares.read(shared, tile, worn.MARGIN)
    # By feature, as neighbours' tables have some of the same ones.
    ways = {way.feature: way for way in tables.read_all(mapped.values(), Version)}
    near = [
        ways[each]
        for each in sorted(ways)
        if tables.touches(ways[each].geometry, tile, worn.MARGIN)
    ]
    tracks = [
        way.geometry
        for way in near
        if way.class_ != "way.path" and lies_on_ground(way) and not laid(way).is_sealed
    ]
    with Mosaic(measured) as terrain:
        bare, worn_shares = worn.worn_ground(tile, shares, tracks, terrain, options)
    unexplained = worn.unexplained(
        tile, shares, [way.geometry for way in near], worn_shares, options
    )
    return Worn(track_widths(tile, near, shares, widths, options), bare, unexplained)


def review_list(tile: Tile, found: Iterable[Unexplained], codes: Codes) -> dict[str, Any]:
    """What looks bare and is not explained, as GeoJSON, without what is on farmed land."""
    features = []
    for each in found:
        under = np.bincount(codes[burn(tile, [(each.shape, 1)]) == 1], minlength=len(TABLE) + 1)
        most = TABLE[int(np.argmax(under[1:]))].name
        if most in FARMED:
            continue
        features.append({
            "type": "Feature",
            "properties": {
                "kind": each.kind,
                "length": round(each.length),
                "width": round(each.width),
                "bare": each.bare,
                "class": most,
            },
            "geometry": shapely.geometry.mapping(each.shape),
        })  # fmt: skip
    return {
        "type": "FeatureCollection",
        "crs": {"type": "name", "properties": {"name": "urn:ogc:def:crs:EPSG::27700"}},
        "features": features,
    }


def class_keys(reconstruction: str, tile: Tile) -> dict[str, str]:
    """Where a source tile's class raster is, with its counts and the runtime tiles it covers."""
    within = f"work/reconstruct/reconstruction={reconstruction}/classes/tile={tile.ea_name}"
    return {
        "classes": f"{within}/classes.tif",
        "counts": f"{within}/counts.npz",
        "coverage": f"{within}/coverage.json",
    }


def review_key(reconstruction: str, tile: Tile) -> str:
    """Where the list is of what looks bare and no mapped way explains."""
    return f"{class_keys(reconstruction, tile)['classes'].rpartition('/')[0]}/unexplained.geojson"


def classes_task(
    plan: Plan,
    tile: Tile,
    cover: Sequence[Cover],
    observed: Mapping[str, str],
    evidence: Evidence | None = None,
    widths: Widths = PROFILES.widths,
    options: Painting = PAINTING,
    wear: Wear = WEAR,
    water: str | None = None,
    plots: Mapping[Tile, str] = MappingProxyType({}),
) -> Task:
    """Classify a source tile: the fallback, then what covers it, what is worn bare, then ways,
    then buildings.

    `cover` is the cover polygons of a reconstruction whose classes come from those. `observed` is
    for one whose classes come from observations: the key of the `touches` table of each layer.
    `evidence` is for one that admits observations of bare ground, and `water`, the samples of the
    tile's water, for one that admits what maps it. `plots` are the keys of the tables of yards and
    gardens of it and its neighbours, for one that has them.
    """
    edited = Reconstruction(plan.name, edited=True)
    keys = class_keys(plan.name, tile)
    near = [each for each in cover if tables.touches(each.geometry, tile)]
    for each in near:
        code_of(each.ground_class)
    yards = {each: f"yards_{each.ea_name.lower()}" for each in sorted(plots)}

    def run(context: TaskContext) -> dict[str, Json]:
        if observed:
            codes = observed_cover(
                tile,
                {name: tables.read(context.input(name), Observation) for name in observed},
                tables.read(context.input("woods"), Version),
                options,
                tables.read(context.input("buildings"), Version),
            )
        else:
            codes = burn(tile, [(each.geometry, code_of(each.ground_class)) for each in near])
        codes = np.where(codes == NO_DATA, np.uint8(code_of(plan.fallback)), codes)
        ways = tables.read(context.input("ways"), Version)
        details: dict[str, Json] = {}
        outlines: Mapping[str, Sequence[shapely.Geometry]] = {}
        if evidence:
            seen = weigh_evidence(tile, evidence, context, widths, wear)
            review = review_list(tile, seen.unexplained, codes)
            context.output(review_key(plan.name, tile)).write_bytes(heights.canonical_json(review))
            codes, showing = seen.on(codes)
            outlines = track_outlines(seen.pieces, ways, wear)
            kinds = Counter(each["properties"]["kind"] for each in review["features"])
            details = {
                "worn": showing,
                "tracks": seen.widths(tile, widths),
                "unexplained": {"line": kinds["line"], "patch": kinds["patch"]},
            }
        if plots:
            found_yards = tables.read_all(map(context.input, yards.values()), Yard)
            codes = paint_yards(
                codes, tile, [each for each in found_yards if tables.touches(each.geometry, tile)]
            )
        decks = tables.read(context.input("decks"), Deck)
        slabs = tables.read(context.input("slabs"), Slab)
        cover = codes
        rest = (widths, decks, outlines, options.verges)
        codes = paint_ways(cover, tile, ways, *rest)
        for slab in slabs:
            lower = [way for way in ways if way.feature not in slab.carries]
            below = paint_ways(cover, tile, lower, *rest)
            codes = paint_beneath(codes, below, tile, slab)
        if water:
            # Last of the ground, as it goes under decks and over fords, and nowhere else.
            codes[waters.wet_samples(tile, waters.read_cells(context.input("water"))[0])] = CODES[
                "water"
            ]
        buildings = tables.read(context.input("buildings"), Version)
        codes[burn(tile, [(each.geometry, 1) for each in buildings]) == 1] = CODES["building"]
        valid = rasters.valid_samples(context.input("ground"))
        codes[~valid] = NO_DATA
        whole = rasters.tile_box(tile)
        write_raster(
            context.output(keys["classes"]),
            tile,
            "uint8",
            NO_DATA,
            lambda box: codes[box.within(whole)],
        )
        np.savez_compressed(context.output(keys["counts"]), **count_blocks(codes))
        covered = coverage(valid, tile)
        context.output(keys["coverage"]).write_bytes(heights.canonical_json(covered))
        found = np.bincount(codes.ravel(), minlength=len(TABLE) + 1)
        return {"samples": {each.name: int(found[each.code]) for each in TABLE}, **details}

    return Task(
        name="reconstruct-classes",
        version="5",
        scope={"reconstruction": plan.name, "tile": tile.ea_name},
        params={
            **({"yard_inset": YARD_INSET} if yards else {}),
            "producer": plan.producers["classes"],
            "fallback": plan.fallback,
            "widths": dict(widths),
            "painting": asdict(options),
            "cover": [{"class": each.ground_class, "geometry": each.geometry.wkt} for each in near],
            **({"wear": asdict(wear)} if evidence else {}),
        },
        inputs={
            "ground": ground_key(edited, tile),
            "decks": decks_key(plan.name, tile),
            "slabs": slabs_key(plan.name, tile),
            "ways": feature_key(plan.name, "way", tile, "touches"),
            "buildings": feature_key(plan.name, "building", tile, "touches"),
            **({"woods": feature_key(plan.name, "wood", tile, "touches")} if observed else {}),
            **observed,
            **(evidence.inputs if evidence else {}),
            **({"water": water} if water else {}),
            **{name: plots[each] for each, name in yards.items()},
        },
        outputs=[*keys.values(), *([review_key(plan.name, tile)] if evidence else [])],
        run=run,
        modules=[
            decking,
            heights,
            rasters,
            tables,
            tile_grid,
            way_profiles,
            way_widths,
            worn,
            *([waters] if water else []),
        ],
    )


def count_blocks(codes: Codes) -> dict[str, Any]:
    """How many samples of each class there are in each small block of a source tile."""
    size = 1 << COUNT_LEVEL
    return {
        str(each.code): (codes == each.code)
        .reshape(COUNT_SIDE, size, COUNT_SIDE, size)
        .sum(axis=(1, 3), dtype=np.uint8)
        for each in TABLE
        if (codes == each.code).any()
    }


def reach(level: int) -> int:
    """How far a sample of a level stands for, to the west and south of itself."""
    return (1 << level) >> 1


def coverage(valid: NDArray[np.bool_], tile: Tile) -> list[TileId]:
    """Runtime class tiles for which a source tile has data. Aprons do not count.

    There can be more of them than height tiles, as a coarse class stands for an area.
    """
    west, south = source_start(tile)
    found = []
    for level in range(LEVELS):
        span, before = INTERVALS << level, reach(level)
        # The last sample of a tile stands for this much beyond the tile's edge.
        after = before or 1
        for y in range(max(0, (south - after) // span), (south + TILE_SIZE + before) // span + 1):
            for x in range(max(0, (west - after) // span), (west + TILE_SIZE + before) // span + 1):
                rows, columns = (
                    slice(max(0, first - before), max(0, first + span + after))
                    for first in (y * span - south, x * span - west)
                )
                if valid[rows, columns].any():
                    found.append(TileId(level, x, y))
    return found


# Coarse levels.


@dataclass(frozen=True)
class Level:
    """The samples of one level over some area. Positions count steps of that level."""

    codes: Codes
    west: int
    south: int

    def cut(self, tile: TileId) -> Codes:
        """A tile with its apron. Samples outside the area are no data."""
        samples = np.full((SIDE, SIDE), NO_DATA, dtype=np.uint8)
        rows, columns = self.codes.shape
        here = Box(self.west, self.south, columns, rows)
        wanted = Box(tile.x * INTERVALS - APRON, tile.y * INTERVALS - APRON, SIDE, SIDE)
        if shared := here.overlap(wanted):
            samples[shared.within(wanted)] = self.codes[shared.within(here)]
        return samples


def vote(
    counts: Iterable[tuple[int, Counts]], base: int, west: int, south: int, top: int
) -> dict[int, Level]:
    """The levels above `base`, up to `top`, from how many samples of each class are in each block.

    A block is 2^base samples a side. `west` and `south` are where the first is, counted in
    blocks. Classes must come highest priority first, as the first to reach a count keeps it.
    """
    best: dict[int, tuple[Counts, Codes, int, int]] = {}
    for code, blocks in counts:
        column, row = west, south
        for level in range(base + 1, top + 1):
            # A sample stands for the four blocks that meet at it, and is at an even position. So
            # start at an odd one.
            pad = [(1 - at % 2, 0) for at in (row, column)]
            row, column = row - pad[0][0], column - pad[1][0]
            pad = [(first, (size + first) % 2)
                   for (first, _), size in zip(pad, blocks.shape, strict=True)]  # fmt: skip
            blocks = np.pad(blocks, pad)
            samples = _pairs(blocks)
            if level not in best:
                nothing = np.zeros_like(samples), np.zeros(samples.shape, dtype=np.uint8)
                best[level] = (*nothing, (column + 1) // 2, (row + 1) // 2)
            most, codes, _, _ = best[level]
            more = samples > most
            most[more], codes[more] = samples[more], code
            # Blocks twice the size start at even positions instead.
            blocks = _pairs(np.pad(blocks[1:, 1:], ((0, 1), (0, 1))))
            column, row = (column + 1) // 2, (row + 1) // 2
    return {level: Level(codes, x, y) for level, (_, codes, x, y) in best.items()}


def _pairs(blocks: Counts) -> Counts:
    """Add up two by two."""
    summed: Counts = blocks[::2, ::2] + blocks[1::2, ::2] + blocks[::2, 1::2] + blocks[1::2, 1::2]
    return summed


def by_priority() -> list[GroundClass]:
    return sorted(TABLE, key=lambda each: -each.priority)


def _votes_of(codes: Codes) -> Iterator[tuple[int, Counts]]:
    for each in by_priority():
        if (here := codes == each.code).any():
            yield each.code, here.astype(np.uint32)


# Bake.


def class_tile_key(build: Build, tile: TileId) -> str:
    return f"{build.prefix}/classes/{tile.level}/{tile.x}/{tile.y}{SUFFIX}"


def _write_tiles(
    context: TaskContext, build: Build, tiles: Iterable[TileId], levels: Mapping[int, Level]
) -> None:
    for tile in tiles:
        codes = levels[tile.level].cut(tile)
        if (codes[APRON:-APRON, APRON:-APRON] == NO_DATA).all():
            raise TaskError(f"{tile} has no class, although a source tile says that it covers it")
        context.output(class_tile_key(build, tile)).write_bytes(pack(codes))


def plan_classes(build: Build, covered: Mapping[Tile, Collection[TileId]]) -> dict[str, Task]:
    """The bake tasks by label, given what each source tile covers. The coarse one is last."""
    tiles = {tile for each in covered.values() for tile in each}
    fine = heights.group_by((tile for tile in tiles if tile.level <= BLOCK_LEVEL), BLOCK_LEVEL)
    tasks = {
        f"bake classes block {block.x},{block.y}": _block_task(build, block, members, covered)
        for block, members in fine.items()
    }
    if coarse := sorted(tile for tile in tiles if tile.level > BLOCK_LEVEL):
        label = f"bake classes levels {BLOCK_LEVEL + 1}-{LEVELS - 1}"
        tasks[label] = _coarse_task(build, coarse, sorted(covered))
    return tasks


def _block_task(
    build: Build, block: TileId, members: list[TileId], tiles: Collection[Tile]
) -> Task:
    # The apron of the coarsest level, and as far again as its samples stand for.
    margin = (APRON << block.level) + reach(block.level)
    west, south = block.start
    side = (INTERVALS << block.level) + 2 * margin
    box = Box(west - margin, south - margin, side, side)
    sources = {
        tile: tile.ea_name.lower() for tile in sorted(tiles) if box.overlap(rasters.tile_box(tile))
    }
    name = build.reconstruction.name

    def run(context: TaskContext) -> None:
        paths = {tile: context.input(each) for tile, each in sources.items()}
        with Mosaic(paths, "uint8", NO_DATA) as mosaic:
            codes = mosaic.read(box)
        levels = {
            0: Level(codes, box.west, box.south),
            **vote(_votes_of(codes), 0, box.west, box.south, block.level),
        }
        _write_tiles(context, build, members, levels)

    return Task(
        name="bake-classes",
        version="1",
        scope=build.scope,
        params={"block": [block.x, block.y]},
        inputs={each: class_keys(name, tile)["classes"] for tile, each in sources.items()},
        outputs=[class_tile_key(build, tile) for tile in members],
        run=run,
        modules=[heights, rasters, tile_grid],
    )


def _coarse_task(build: Build, members: list[TileId], tiles: list[Tile]) -> Task:
    name = build.reconstruction.name

    def run(context: TaskContext) -> None:
        def counts() -> Iterator[tuple[int, Counts]]:
            paths = {tile: context.input(tile.ea_name.lower()) for tile in tiles}
            for each in by_priority():
                if (found := _gather(paths, str(each.code))) is not None:
                    yield each.code, found

        _write_tiles(context, build, members, vote(counts(), COUNT_LEVEL, 0, 0, LEVELS - 1))

    return Task(
        name="bake-classes-coarse",
        version="1",
        scope=build.scope,
        inputs={tile.ea_name.lower(): class_keys(name, tile)["counts"] for tile in tiles},
        outputs=[class_tile_key(build, tile) for tile in members],
        run=run,
        modules=[heights, rasters, tile_grid],
    )


def _gather(paths: Mapping[Tile, Path], code: str) -> Counts | None:
    """The counts of one class over the whole area, or None if it is nowhere."""
    area: Counts | None = None
    for tile, path in paths.items():
        with np.load(path) as counts:
            if code not in counts:
                continue
            if area is None:
                size = (heights.HEIGHT >> COUNT_LEVEL, heights.WIDTH >> COUNT_LEVEL)
                area = np.zeros(size, dtype=np.uint32)
            column, row = (start >> COUNT_LEVEL for start in source_start(tile))
            area[row : row + COUNT_SIDE, column : column + COUNT_SIDE] = counts[code]
    return area


def read_coverage(path: Path) -> list[TileId]:
    return [TileId(*each) for each in json.loads(path.read_bytes())]
