"""The work layer's tables, as `docs/formats/features.md` defines them.

This is the one place that fixes their columns. Each table has a row type and a schema, and is
written as GeoParquet in British National Grid. Rows are always in a fixed order, but the files
need not have the same bytes from one run to the next.
"""

import json
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field, fields
from pathlib import Path
from typing import Any, Literal

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import shapely
from numpy.typing import NDArray
from shapely.geometry.base import BaseGeometry

from cursus_pipeline.errors import CursusError
from cursus_pipeline.osgb import grid_definition
from cursus_pipeline.tiles import TILE_SIZE, Tile

type Attributes = dict[str, str | int | float | bool | None]
type BoundKind = Literal["known", "approximate", "unknown", "open"]

ROLES = (
    "way",
    "building",
    "wood",
    "site",
    "barrier",
    "water",
    "landuse",
    "cover",
    "crop",
    "listing",
    "trace",
    "place",
    "structure",
    "thing",
    "line",
)
# The roles that have persistent identity. Each is a kind of feature.
KINDS = ("barrier", "building", "line", "site", "thing", "way", "wood")
CONFIDENCES = ("surveyed", "mapped", "inferred", "conjectural")

# The fixed vocabulary of classes, by role. Extend it here and in the specification.
CLASSES: Mapping[str, tuple[str, ...]] = {
    "way": ("way.road.major", "way.road.minor", "way.road.service", "way.track", "way.path"),
    "building": ("building",),
    "wood": ("wood",),
    "site": ("site.barrow", "site.stone", "site.monument"),
    "barrier": ("barrier.fence", "barrier.gate", "barrier.hedge", "barrier.wall"),
    "water": ("water.area", "water.line"),
    "landuse": ("landuse",),
    "listing": ("listing.building", "listing.structure"),
    # Tall thin things, which are easily taken for trees.
    "structure": ("structure.mast", "structure.pole", "structure.pylon", "structure.tower"),
    # What hangs between pylons and poles.
    "line": ("line.power",),
    # Single objects at a point. Each belongs to a family: see `thing_registry.py`.
    "thing": (
        "thing.bench",
        "thing.board",
        "thing.bollard",
        "thing.bunker",
        "thing.cycle_barrier",
        "thing.flagpole",
        "thing.guidepost",
        "thing.hulk",
        "thing.marker_post",
        "thing.mast",
        "thing.picnic_table",
        "thing.power_pole",
        "thing.pylon",
        "thing.substation_kit",
        "thing.telephone_pole",
        "thing.tower",
    ),
    "trace": (
        "trace.bank",
        "trace.ditch",
        "trace.extent",
        "trace.other",
        "trace.ridge_and_furrow",
        "trace.slope",
        "trace.structure",
    ),
    "place": ("place",),
    "cover": (
        "cover.arable",
        "cover.bare_ground",
        "cover.built_up",
        "cover.fen",
        "cover.grassland.chalk",
        "cover.grassland.improved",
        "cover.grassland.meadow",
        "cover.grassland.rough",
        "cover.grassland.wet",
        "cover.hard",
        "cover.heath",
        "cover.orchard",
        "cover.other",
        "cover.scrub",
        "cover.water",
        "cover.wood",
        "cover.wood.broadleaved",
        "cover.wood.conifer",
        "cover.wood.felled",
        "cover.wood.mixed",
        "cover.wood.young",
    ),
    "crop": (
        "crop.barley.spring",
        "crop.barley.winter",
        "crop.beans.spring",
        "crop.beans.winter",
        "crop.cover",
        "crop.fallow",
        "crop.grass.permanent",
        "crop.grass.temporary",
        "crop.maize",
        "crop.none",
        "crop.oats.spring",
        "crop.oats.winter",
        "crop.oilseed.winter",
        "crop.other",
        "crop.peas.spring",
        "crop.potato",
        "crop.wheat.spring",
        "crop.wheat.winter",
    ),
}
# The names that `attrs` may have, with the type of each. Any may be absent.
ATTRIBUTES: Mapping[str, type | tuple[type, ...]] = {
    "name": str,
    "reference": str,
    "surface": str,
    "grade": int,
    "smoothness": str,
    "levels": (int, float),
    "height": (int, float),
    "min_height": (int, float),
    "top_level": (int, float),
    "underside_level": (int, float),
    "width": (int, float),
    "form": str,
    "material": str,
    "wall": str,
    "cover": str,
    "wall_colour": str,
    # Some of DETAILS, with commas between them.
    "details": str,
    "wall_mapped": str,
    "cover_mapped": str,
    "use": str,
    "use_mapped": str,
    "use_from": str,
    "open": bool,
    "taper": (int, float),
    "lean_east": (int, float),
    "lean_north": (int, float),
    "slope_east": (int, float),
    "slope_north": (int, float),
    "access": str,
    # The public's right to use a way, as the source has it, such as `public_footpath`.
    "designation": str,
    "one_way": str,
    "bridge": bool,
    "tunnel": bool,
    "layer": int,
    "lanes": int,
    "lane_markings": bool,
    "sidewalk": str,
    "speed_limit": int,
    "roundabout": bool,
    # Of a road: what is painted across each of its ends, and down its middle.
    "mark_start": str,
    "mark_end": str,
    "centre_line": str,
    # The nodes along it that are mini-roundabouts, which are only paint, with spaces between.
    "mini_roundabouts": str,
    # Middles of bands of red surfacing with bars across them, as at the gateway of a village: an
    # easting and a northing for each, `403600.5,147392`, with spaces between.
    "red_bands": str,
    "value": str,
    "reliability": str,
    "probability": (int, float),
    "list_entry": str,
    "listed_name": str,
    "listed_grade": str,
    "site_type": str,
    "period": str,
    # Of a thing: which way it looks, or the line that it is along, in degrees clockwise from north,
    # and what sort of its class it is.
    "facing": (int, float),
    "variant": str,
    # Of an overhead line: its voltages, with semicolons between, and how many wires it has.
    "voltage": str,
    "cables": int,
    # Of a pole: whether it has a transformer, whether it takes the pull of a line that ends or
    # turns there, and whether the map says that it is stayed.
    "transformer": bool,
    "strain": bool,
    "stayed": bool,
    # Of hard ground: how strongly it gives back the laser, as a share of what the grass does.
    "reflects": (int, float),
    # Of a building: what is along the front of its plot, and how one gets in. See FRONTS.
    "front": str,
    "front_form": str,
    "front_material": str,
    "front_height": (int, float),
    "front_over": str,
    "drive": str,
}

# What can be across the end of a road that gives way: two broken lines, one, a kerb laid flush and
# no paint, or nothing.
MARKS = ("double", "single", "kerb", "none")
# What can be down the middle of one: a broken line, two solid ones, a hatched strip, or nothing.
CENTRE_LINES = ("broken", "double", "hatched", "none")
PAINTED: Mapping[str, tuple[str, ...]] = {
    "mark_start": MARKS,
    "mark_end": MARKS,
    "centre_line": CENTRE_LINES,
}

# What a stone can be made of.
MATERIALS = ("sarsen", "bluestone", "sandstone")
# What the walls and the roof of a building can be made of. `tile` is for tiles of no known colour.
# `banded` is flint with courses of brick, `chequer` is squares of flint and stone, `daub` is chalk
# daub, and `panel` is the cladding of a caravan or a cabin.
WALLS = (
    "brick",
    "render",
    "banded",
    "weatherboard",
    "metal",
    "stone",
    "flint",
    "chequer",
    "daub",
    "panel",
)
# The colour of those walls, where it is not what goes without saying. The last few are of brick.
WALL_COLOURS = ("white", "cream", "yellow", "pink", "blue", "green", "red", "brown", "buff")
COVERS = ("tile", "red_tile", "brown_tile", "grey_tile", "slate", "thatch", "metal", "felt")
FABRIC: Mapping[str, tuple[str, ...]] = {"wall": WALLS, "cover": COVERS}
# What somebody saw on the front of a building, which its outline and its roof do not show. The
# ends of a thatched roof are too round for the lidar to tell, so `gabled`, `half_hipped` and
# `hipped` are of those, and so are `dark_thatch` and `new_thatch`.
DETAILS = (
    "bay_window",
    "central_chimney",
    "chimney",
    "dark_thatch",
    "dormers",
    "gable_chimney",
    "gabled",
    "garage",
    "gothic_windows",
    "half_hipped",
    "half_dormers",
    "hipped",
    "hood",
    "new_thatch",
    "no_chimney",
    "plinth",
    "porch",
    "quoins",
    "rooflights",
    "sash_windows",
    "solar_panels",
)
# What a building can be used for. Without one, a client goes by its size and shape.
USES = (
    "house",
    "terrace",
    "flats",
    "bungalow",
    "garage",
    "outbuilding",
    "barn",
    "farm_shed",
    "industrial_shed",
    "shop",
    "fuel_shop",
    "pub",
    "church",
    "chapel",
    "school",
    "hall",
    "office",
    "barracks",
    "hangar",
    "canopy",
    "shelter",
    "utility",
    "tank",
    "ruin",
    "caravan",
    "hut",
)
# What a roof can be. A ridge runs along the middle of one that is gabled or hipped. One that is
# conical rises from its edge to its middle, whatever its outline.
ROOFS = ("flat", "gabled", "hipped", "mono-pitch", "conical")
# What a wall or a fence can be made of.
BARRIER_MATERIALS = (
    "brick",
    "chalk",
    "cob",
    "concrete",
    "flint",
    "metal",
    "render",
    "stone",
    "wood",
)
# What else a thing can be made of.
THING_MATERIALS = ("plastic",)
# How a fence is made: strands of wire on posts, wire mesh, two or three rails, upright bars, or
# boards that hide what is behind.
FENCE_FORMS = ("wire", "mesh", "rails", "bars", "boards", "pickets")
# How a wall is built, if it is not plain: brick with bands of flint.
WALL_FORMS = ("banded",)
# What a garden's hedge is of.
HEDGE_FORMS = ("privet", "beech", "laurel", "conifer", "mixed")
# What gates there are: one for people, and one of five bars.
GATE_FORMS = ("garden", "field")
# What is along the front of a building's plot. `open` is a lawn or a yard that goes on to the road,
# and `none` is for a building that stands at the edge of the road itself.
FRONTS: Mapping[str, tuple[str, ...]] = {
    "wall": WALL_FORMS,
    "hedge": HEDGE_FORMS,
    "fence": FENCE_FORMS,
    "open": (),
    "none": (),
}
# What can stand on a wall, or right behind it.
OVER_WALLS = ("hedge", "boards", "pickets", "bars")
# What a yard, a drive or a path can be made of, and a bed for flowers.
YARDS = ("tarmac", "concrete", "gravel", "paving", "bed")
# The attributes that shape a stone. Without them it is its outline, raised straight up.
SHAPE = ("taper", "lean_east", "lean_north", "slope_east", "slope_north")


class TableError(CursusError):
    """A row does not fit its table."""


@dataclass(frozen=True)
class Node:
    """A vertex of a way. Ways join only where they share the identifier of a node."""

    id: str
    easting: float
    northing: float


@dataclass(frozen=True)
class Bound:
    """One end of a validity interval. Dates are ISO 8601, and may be just a year or a month."""

    kind: BoundKind
    value: str | None = None
    earliest: str | None = None
    latest: str | None = None


@dataclass(frozen=True)
class Observation:
    """One source element in one role."""

    obs_id: str
    role: str
    source: str
    source_version: str
    # None if the source does not say.
    retrieved: str | None
    observed_from: str | None
    observed_to: str | None
    observed_basis: str
    class_: str
    attrs: Attributes
    tags: dict[str, Any]
    nodes: tuple[Node, ...]
    geometry: BaseGeometry
    owner_tile: str

    @property
    def founding(self) -> str:
        """What an identity rests on: the element and the role."""
        return f"{self.obs_id}#{self.role}"


@dataclass(frozen=True)
class Version:
    """One version of a feature, as it is or was over some period."""

    feature: str
    version: str
    revision: str
    basis: str
    valid_from: Bound
    valid_to: Bound
    observed_from: str | None
    observed_to: str | None
    kind: str
    class_: str
    state: str
    attrs: Attributes
    nodes: tuple[Node, ...]
    geometry: BaseGeometry
    evidence: tuple[str, ...]
    confidence: str
    patched_by: tuple[str, ...]
    owner_tile: str


@dataclass(frozen=True)
class GraphNode:
    """A place where a way ends, or where ways join."""

    node: str
    easting: float
    northing: float
    # How many edges end here. An edge that is a loop counts twice.
    degree: int


@dataclass(frozen=True)
class GraphEdge:
    """A stretch of one way between two graph nodes, in the direction that the way is drawn."""

    way: str
    # Position of this edge along its way, from 0.
    part: int
    from_node: str
    to_node: str
    class_: str
    # Which way traffic may go: `no` restriction, `forward` or `backward`.
    one_way: str
    access: str | None
    surface: str | None
    bridge: bool
    tunnel: bool
    layer: int
    # In metres.
    width: float
    length: float
    nodes: tuple[Node, ...]
    geometry: BaseGeometry
    owner_tile: str


@dataclass(frozen=True)
class Station:
    """A point along a centreline. The height is None where there is no terrain."""

    easting: float
    northing: float
    height: float | None
    # Identifier of the way's vertex here, or None for a point put in between two.
    node: str | None


@dataclass(frozen=True)
class Centreline:
    """A graph edge in three dimensions."""

    way: str
    part: int
    class_: str
    width: float
    # Whether the terrain follows it. Tunnels, other layers and footpaths do not, nor do bridges
    # over a gap that is not filled.
    shapes_terrain: bool
    stations: tuple[Station, ...]
    geometry: BaseGeometry
    owner_tile: str


@dataclass(frozen=True)
class Roof:
    """The shape of the roof over a building, or over one of the parts that make it up."""

    # One of ROOFS.
    form: str
    # Degrees clockwise from north: the line of the ridge, or the way up a roof with one slope.
    direction: float
    # Whether a hipped roof slopes down to each end. The ridge runs from the start to the end.
    hip_start: bool
    hip_end: bool
    # Heights above the base of the building. They are the same if it is level.
    eaves: float
    ridge: float
    # `measured`, or `inferred` from the roof of the part that it is joined to.
    source: str
    # Root mean square of what the fit leaves of the samples it explains, in metres, if measured.
    error: float | None
    outline: shapely.Polygon


@dataclass(frozen=True)
class Solid:
    """A footprint with a height: a building, or a block for a stone."""

    record: str
    feature: str
    # Position among the polygons of its feature, from 0.
    part: int
    # The ground under it, and the heights above that of its top and its underside.
    base: float
    height: float
    min_height: float
    height_source: str
    # One of MATERIALS, or None if it is not known. Only blocks have one.
    material: str | None
    # How a stone's top differs from its footprint: see SHAPE and `top`. All 0 for a building.
    taper: float
    lean_east: float
    lean_north: float
    slope_east: float
    slope_north: float
    # Of a building, the largest part first. Empty if it is not known, and for a block.
    roofs: tuple[Roof, ...]
    # Of a building, the source's own word for what it is, such as `barn`, if it has one.
    type: str | None
    # Of a building, one of USES, or None if nothing says. Then how that is known: `seen`, which an
    # override or an authored file says, `mapped` on it, from a `point` in it, or from the `land`.
    use: str | None
    use_source: str | None
    # Of a building, how many storeys it has, if anybody has said. A half is rooms in the roof.
    storeys: float | None
    # Whether it is a roof on posts, with no walls. `min_height` is then the underside of the roof.
    open: bool
    # Of a building, what its walls and its roof are made of: see FABRIC. None if nobody has said.
    # Then how that is known: `seen`, which an override or an authored file says, or `mapped`.
    wall: str | None
    wall_source: str | None
    # One of WALL_COLOURS, or None if nobody has said.
    wall_colour: str | None
    cover: str | None
    cover_source: str | None
    # Of a building, some of DETAILS. Empty if nobody has looked, or there was nothing to see.
    details: tuple[str, ...]
    class_: str
    name: str | None
    # Of a listed building: its entry on the National Heritage List, and its name and grade there.
    list_entry: str | None
    listed_name: str | None
    listed_grade: str | None
    state: str
    version: str
    confidence: str
    geometry: shapely.Polygon
    owner_tile: str

    @property
    def top(self) -> shapely.Polygon:
        """The outline of its top: the footprint, shrunk about its centroid and then moved."""
        if not (self.taper or self.lean_east or self.lean_north):
            return self.geometry
        outline = shapely.Polygon(self.geometry.exterior)
        middle = np.array([outline.centroid.x, outline.centroid.y])
        moved = middle + np.array([self.lean_east, self.lean_north])
        top: shapely.Polygon = shapely.transform(
            self.geometry, lambda points: moved + (points - middle) * (1 - self.taper)
        )
        return top

    @property
    def drop(self) -> float:
        """How far the lowest corner of its top is below the highest, which is at its height."""
        points = shapely.get_coordinates(self.top)
        return float(np.ptp(points @ [self.slope_east, self.slope_north]))


@dataclass(frozen=True)
class Barrier:
    """A stretch of a hedge, a fence or a wall without a gap in it, on the finished ground."""

    feature: str
    # Position among the stretches of its feature, from 0.
    part: int
    class_: str
    name: str | None
    state: str
    version: str
    confidence: str
    # One of FENCE_FORMS and one of BARRIER_MATERIALS, where they are known.
    form: str | None
    material: str | None
    # `measured` in lidar, `mapped` by the source, `authored`, or `inferred` from what it is.
    height_source: str
    # For each vertex of its line: the ground, its height above that, and how wide it is.
    grounds: tuple[float, ...]
    heights: tuple[float, ...]
    widths: tuple[float, ...]
    geometry: BaseGeometry
    owner_tile: str
    # `garden` if it is at the edge of a building's plot and made up, or None.
    kind: str | None = None


@dataclass(frozen=True)
class Thing:
    """A single object that stands at a point, on the finished ground."""

    feature: str
    # As it is published, without the kind: `gate`, which is a feature of the kind `barrier`.
    class_: str
    name: str | None
    state: str
    version: str
    confidence: str
    ground: float
    # Degrees clockwise from north: the line of what it stands in, or the way that it looks. Then
    # whether that is `mapped` or `inferred`. None if nothing says.
    facing: float | None
    facing_source: str | None
    # Above the ground, and whether it is `mapped`, `measured` or `inferred`. None if nothing says.
    height: float | None
    height_source: str | None
    # What its family publishes of it, as JSON.
    attrs: dict[str, Any]
    geometry: shapely.Point
    owner_tile: str


@dataclass(frozen=True)
class Held:
    """A pylon or a pole, where it really stands and how high it is, with what it holds."""

    feature: str
    height: float
    height_source: str
    # Metres from where the map has it.
    moved: float
    # `carries`, `facing`, `strain`, `branch` and `stay`: see `power.py`.
    attrs: dict[str, Any]
    geometry: shapely.Point
    owner_tile: str

    @property
    def place(self) -> tuple[float, float]:
        return self.geometry.x, self.geometry.y


@dataclass(frozen=True)
class Wire:
    """The wires of one span of an overhead line, or why there are none."""

    feature: str
    # Position among the spans of its line, from 0.
    part: int
    class_: str
    name: str | None
    state: str
    version: str
    confidence: str
    # One of `power.LAYOUTS`.
    layout: str
    # For each end: an easting, a northing, the height above `ODN` that the wires are held below,
    # the way that the line goes there, and 1 if it pulls on its support.
    ends: tuple[float, ...]
    # How high the two supports hold it above the ground.
    rises: tuple[float, ...]
    sag: float
    # The least that the wires are above the ground, and above what lidar shows on it.
    clear: float
    above: float
    # Why it is left out, or None if it is drawn, and what someone who maps should look at.
    refused: str | None
    notes: tuple[str, ...]
    geometry: BaseGeometry
    owner_tile: str


@dataclass(frozen=True)
class Yard:
    """Ground that goes with a building: a drive, a yard, a bed of flowers, or its whole plot."""

    # Founded on the building, or on what maps or measures it.
    feature: str
    # `yard.` and one of YARDS, `plot.garden` or `plot.churchyard`.
    class_: str
    # The building that it goes with, if any.
    building: str | None
    # `seen`, `mapped`, `measured` in lidar or `inferred`.
    source: str
    confidence: str
    geometry: shapely.Polygon
    owner_tile: str


@dataclass(frozen=True)
class Hem:
    """A stretch of boundary around a plot, before it is put on the ground."""

    feature: str
    part: int
    # As a barrier has them, and `barrier.gate` for what closes a gap.
    class_: str
    form: str | None
    material: str | None
    height: float
    width: float
    # `seen` or `inferred`.
    source: str
    building: str
    geometry: BaseGeometry
    owner_tile: str


@dataclass(frozen=True)
class Deck:
    """A place where a way is carried over a gap in the terrain, or might be."""

    way: str
    # Distance along the way, from its start, to the gap. Below 0 if it starts before the way does.
    start: float
    length: float
    depth: float
    # How far the deck goes to the left of the way and to the right, which can be past its edges.
    left: float
    right: float
    # `deck` if a surface of its own spans the gap, `fill` if the ground is raised to close it,
    # `refused` if it is left, and `none` for a mapped bridge with no gap under it.
    treatment: str
    # What says that it is a deck, and why it is left all the same.
    why: tuple[str, ...]
    refused: str | None
    # The ways on it, this one among them, and those beneath.
    carries: tuple[str, ...]
    under: tuple[str, ...]
    # Observations of the water that crosses here: in the open, and in a culvert.
    water: tuple[str, ...]
    culverts: tuple[str, ...]
    # `measured` if first returns show the deck, and `inferred` if it is only a curve.
    height_source: str
    # What the curve through the road on both sides leaves over there, and the median height of the
    # first returns above it.
    misfit: float
    off: float | None
    # The heights that close the gap, on the lattice: where they start, how many there are in a row
    # and the rows from south to north. NaN where the ground stays as it is.
    west: int
    south: int
    columns: int
    heights: tuple[float, ...]
    # Which of the same samples lie in the gap beside the deck, where it stays open.
    beside: tuple[bool, ...]
    # The heights that the deck would have just past the samples that close the gap.
    overhang: tuple[float, ...]
    # The deck from side to side, and on along the road for a way at each end. None without a gap.
    outline: BaseGeometry | None
    # What is closed, between the ends of the gap: the deck, and a shoulder on each side.
    geometry: BaseGeometry
    owner_tile: str


@dataclass(frozen=True)
class Slab:
    """A deck with its finished surface, which is apart from the ground beneath."""

    # The first of the ways that it is found from, and whole metres along that to the gap.
    way: str
    part: int
    class_: str
    name: str | None
    state: str
    version: str
    confidence: str
    carries: tuple[str, ...]
    under: tuple[str, ...]
    thickness: float
    height_source: str
    # Its surface, on the lattice: where that starts, how many samples there are in a row, and the
    # rows from south to north. NaN where there is no terrain.
    west: int
    south: int
    columns: int
    heights: tuple[float, ...]
    # For each of the same samples: whether the ground is left as it was surveyed, whether it is
    # lower than the deck once finished, and the ground class of the way there, or 0 if none.
    gap: tuple[bool, ...]
    open: tuple[bool, ...]
    classes: tuple[int, ...]
    geometry: BaseGeometry
    owner_tile: str


_NODES = pa.list_(
    pa.struct([("id", pa.string()), ("easting", pa.float64()), ("northing", pa.float64())])
)
_STATIONS = pa.list_(
    pa.struct(
        [
            ("easting", pa.float64()),
            ("northing", pa.float64()),
            ("height", pa.float64()),
            ("node", pa.string()),
        ]
    )
)
_BOUND = pa.struct([(name, pa.string()) for name in ("kind", "value", "earliest", "latest")])
_JSON = pa.string()
_TEXTS = pa.list_(pa.string())

_ROOFS = pa.list_(
    pa.struct(
        {
            "form": pa.string(),
            "direction": pa.float64(),
            "hip_start": pa.bool_(),
            "hip_end": pa.bool_(),
            "eaves": pa.float64(),
            "ridge": pa.float64(),
            "source": pa.string(),
            "error": pa.float64(),
            "outline": pa.binary(),
        }
    )
)
# Columns whose type is not simply that of a string.
_COLUMNS: Mapping[type, Mapping[str, pa.DataType]] = {
    Observation: {"attrs": _JSON, "tags": _JSON, "nodes": _NODES},
    Version: {
        "valid_from": _BOUND,
        "valid_to": _BOUND,
        "attrs": _JSON,
        "nodes": _NODES,
        "evidence": _TEXTS,
        "patched_by": _TEXTS,
    },
    GraphNode: {"easting": pa.float64(), "northing": pa.float64(), "degree": pa.int32()},
    GraphEdge: {
        "part": pa.int32(),
        "bridge": pa.bool_(),
        "tunnel": pa.bool_(),
        "layer": pa.int32(),
        "width": pa.float64(),
        "length": pa.float64(),
        "nodes": _NODES,
    },
    Centreline: {
        "part": pa.int32(),
        "width": pa.float64(),
        "shapes_terrain": pa.bool_(),
        "stations": _STATIONS,
    },
    Deck: {
        "start": pa.float64(),
        "length": pa.float64(),
        "depth": pa.float64(),
        "left": pa.float64(),
        "right": pa.float64(),
        "why": _TEXTS,
        "carries": _TEXTS,
        "under": _TEXTS,
        "water": _TEXTS,
        "culverts": _TEXTS,
        "misfit": pa.float64(),
        "off": pa.float64(),
        "west": pa.int32(),
        "south": pa.int32(),
        "columns": pa.int32(),
        "heights": pa.list_(pa.float32()),
        "beside": pa.list_(pa.bool_()),
        "overhang": pa.list_(pa.float32()),
        "outline": pa.binary(),
    },
    Slab: {
        "part": pa.int32(),
        "carries": _TEXTS,
        "under": _TEXTS,
        "thickness": pa.float64(),
        "west": pa.int32(),
        "south": pa.int32(),
        "columns": pa.int32(),
        "heights": pa.list_(pa.float32()),
        "gap": pa.list_(pa.bool_()),
        "open": pa.list_(pa.bool_()),
        "classes": pa.list_(pa.uint8()),
    },
    Barrier: {
        "part": pa.int32(),
        "grounds": pa.list_(pa.float64()),
        "heights": pa.list_(pa.float64()),
        "widths": pa.list_(pa.float64()),
    },
    Thing: {
        "ground": pa.float64(),
        "facing": pa.float64(),
        "height": pa.float64(),
        "attrs": _JSON,
    },
    Held: {"height": pa.float64(), "moved": pa.float64(), "attrs": _JSON},
    Wire: {
        "part": pa.int32(),
        "ends": pa.list_(pa.float64()),
        "rises": pa.list_(pa.float64()),
        "sag": pa.float64(),
        "clear": pa.float64(),
        "above": pa.float64(),
        "notes": _TEXTS,
    },
    Yard: {},
    Hem: {"part": pa.int32(), "height": pa.float64(), "width": pa.float64()},
    Solid: {
        "part": pa.int32(),
        "base": pa.float64(),
        "height": pa.float64(),
        "min_height": pa.float64(),
        **{name: pa.float64() for name in SHAPE},
        "details": _TEXTS,
        "storeys": pa.float64(),
        "open": pa.bool_(),
        "roofs": _ROOFS,
    },
}
# The order that rows are written in.
_ORDER: Mapping[type, tuple[str, ...]] = {
    Observation: ("obs_id", "role"),
    Version: ("feature", "version"),
    GraphNode: ("node",),
    GraphEdge: ("way", "part"),
    Centreline: ("way", "part"),
    Deck: ("way", "start"),
    Slab: ("way", "part"),
    Barrier: ("feature", "part"),
    Thing: ("feature", "class_"),
    Held: ("feature",),
    Wire: ("feature", "part"),
    Yard: ("feature", "class_"),
    Hem: ("feature", "part"),
    Solid: ("record", "feature", "part"),
}


def schema(row: type) -> pa.Schema:
    """The columns of a table, in order, from its row type."""
    columns = []
    special = _COLUMNS[row]
    for each in fields(row):
        name = each.name.rstrip("_")
        kind = pa.binary() if name == "geometry" else special.get(name, pa.string())
        columns.append(pa.field(name, kind))
    return pa.schema(columns)


def write(path: Path, row: type, rows: Iterable[Any]) -> int:
    """Write a table in its fixed order. Returns how many rows it has."""
    ordered = sorted(rows, key=lambda each: [getattr(each, name) for name in _ORDER[row]])
    columns = schema(row)
    data = {name: [_cell(each, name) for each in ordered] for name in columns.names}
    metadata = {}
    if "geometry" in columns.names:
        kinds = {each.geometry.geom_type for each in ordered}
        metadata[b"geo"] = json.dumps(
            {
                "version": "1.1.0",
                "primary_column": "geometry",
                "columns": {
                    "geometry": {
                        "encoding": "WKB",
                        "geometry_types": sorted(kinds),
                        "crs": grid_definition(),
                    }
                },
            }
        ).encode()
    table = pa.table(data, schema=columns.with_metadata(metadata))
    pq.write_table(table, path, compression="zstd")
    return len(ordered)


def _cell(row: object, name: str) -> object:
    value = getattr(row, "class_" if name == "class" else name)
    if name in ("geometry", "outline"):
        return shapely.to_wkb(value)
    if name in ("attrs", "tags"):
        return json.dumps(value, sort_keys=True, ensure_ascii=False)
    if isinstance(value, Bound):
        return vars(value)
    if name in ("nodes", "stations"):
        return [vars(each) for each in value]
    if name == "roofs":
        return [{**vars(each), "outline": shapely.to_wkb(each.outline)} for each in value]
    return list(value) if isinstance(value, tuple) else value


def read[Row](path: Path, row: type[Row]) -> list[Row]:
    table = pq.read_table(path)
    if table.schema.names != schema(row).names:
        raise TableError(f"{path.name} does not have the columns of {row.__name__}")
    return [_row(row, each) for each in table.to_pylist()]


def _row[Row](row: type[Row], cells: dict[str, Any]) -> Row:
    values: dict[str, Any] = {}
    for name, value in cells.items():
        match name:
            case "geometry" | "outline":
                value = shapely.from_wkb(value)
            case "attrs" | "tags":
                value = json.loads(value)
            case "valid_from" | "valid_to":
                value = Bound(**value)
            case "nodes":
                value = tuple(Node(**each) for each in value)
            case "stations":
                value = tuple(Station(**each) for each in value)
            case "roofs":
                value = tuple(
                    Roof(**{**each, "outline": shapely.from_wkb(each["outline"])}) for each in value
                )
            case _ if isinstance(value, list):
                value = tuple(value)
            case "class":
                name = "class_"
        values[name] = value
    return row(**values)


def read_all[Row](paths: Iterable[Path], row: type[Row]) -> list[Row]:
    return [each for path in paths for each in read(path, row)]


# Trees have no identity and there are many of them, so their table is plain Parquet, by column.

TREE_TYPES = ("unknown", "broadleaved", "conifer", "mixed")

# Genera of trees by their common names, and whether each loses its leaves. Codes below are made
# from the order of these, so only add to the end.
EVERGREEN, DECIDUOUS = "evergreen", "deciduous"
# A tree of a broadleaved wood that stays green: it could be bare with ivy on it, or an evergreen.
MIXED = "mixed"
GENERA: Mapping[str, str] = {
    "alder": DECIDUOUS,
    "ash": DECIDUOUS,
    "beech": DECIDUOUS,
    "birch": DECIDUOUS,
    "blackthorn": DECIDUOUS,
    "chestnut": DECIDUOUS,
    "cypress": EVERGREEN,
    "douglas_fir": EVERGREEN,
    "fir": EVERGREEN,
    "hawthorn": DECIDUOUS,
    "hazel": DECIDUOUS,
    "hemlock": EVERGREEN,
    "holly": EVERGREEN,
    "hornbeam": DECIDUOUS,
    "larch": DECIDUOUS,
    "maple": DECIDUOUS,
    "oak": DECIDUOUS,
    "pine": EVERGREEN,
    "poplar": DECIDUOUS,
    "red_cedar": EVERGREEN,
    "redwood": EVERGREEN,
    "spruce": EVERGREEN,
    "yew": EVERGREEN,
}


@dataclass(frozen=True)
class TreeKind:
    """What is known of a tree: its habit, its genus if anything says, and how sure each is."""

    habit: str
    habit_confidence: str
    genus: str | None = None
    genus_confidence: str | None = None


# The confidences in a tree's habit and in its genus, out of those that go together.
TREE_CERTAINTIES = (
    ("conjectural", "conjectural"),
    ("inferred", "conjectural"),
    ("inferred", "inferred"),
    ("mapped", "mapped"),
)
# A tree's kind is a position in this table, and 0 is a tree of which nothing is known. Published
# worlds have these codes, so never change, move or remove one: only add to the end. A test has
# every code that has been used.
TREE_KINDS: tuple[TreeKind | None, ...] = (
    None,
    *(
        TreeKind(habit, confidence)
        for habit in (EVERGREEN, DECIDUOUS)
        for confidence in ("conjectural", "inferred")
    ),
    *(
        TreeKind(habit, habit_confidence, genus, genus_confidence)
        for genus, habit in GENERA.items()
        for habit_confidence, genus_confidence in TREE_CERTAINTIES
    ),
    TreeKind(MIXED, "conjectural"),
)
TREE_KIND_CODES: Mapping[TreeKind | None, int] = {
    kind: code for code, kind in enumerate(TREE_KINDS)
}

TREES = pa.schema(
    [
        ("easting", pa.float64()),
        ("northing", pa.float64()),
        # Height of the ground, and of the tree above it.
        ("ground", pa.float64()),
        ("height", pa.float64()),
        # Radius of the crown, or 0 if it is not known.
        ("crown", pa.float64()),
        # Position in `TREE_TYPES`.
        ("type", pa.uint8()),
        # Position in `TREE_KINDS`, and what that rests on: see `genera.py`.
        ("kind", pa.uint8()),
        ("decided", pa.uint8()),
        ("overruled", pa.uint8()),
    ]
)
type TreeColumns = dict[str, NDArray[Any]]


def write_trees(path: Path, columns: TreeColumns) -> int:
    """Write trees in order of northing and then easting. Returns how many there are."""
    order = np.lexsort((columns["easting"], columns["northing"]))
    data = {name: columns[name][order] for name in TREES.names}
    pq.write_table(pa.table(data, schema=TREES), path, compression="zstd")
    return len(order)


def read_trees(path: Path) -> TreeColumns:
    table = pq.read_table(path, schema=TREES)
    return {name: table[name].to_numpy() for name in TREES.names}


# Ownership and coverage, which observations and features share.

# A tile's `touches` table reaches this far beyond its edges, in metres.
MARGIN = 64


# Positions as the whole millimetres below are worked with. They are exact, and coarse enough that
# what a machine's maths library does to the last digits of a conversion cannot be seen.
MILLIMETRES = 1000


def millimetres(geometry: BaseGeometry) -> list[tuple[int, int]]:
    """Every vertex of a geometry, in whole millimetres."""
    return [
        (round(x * MILLIMETRES), round(y * MILLIMETRES))
        for x, y in shapely.get_coordinates(geometry).tolist()
    ]


def doubled_middle(geometry: BaseGeometry) -> tuple[int, int]:
    """Twice the middle of a geometry's bounding box, in millimetres, which is a whole number."""
    west, south, east, north = (round(edge * MILLIMETRES) for edge in geometry.bounds)
    return west + east, south + north


def middle(geometry: BaseGeometry) -> tuple[float, float]:
    """The middle of a geometry's bounding box, which need not be inside it.

    This is what says where a thing belongs. It is arithmetic on the geometry's own coordinates, in
    whole millimetres, so that every machine gives the same answer. A point that a library picks,
    such as a representative point or a centroid, can differ from one build of it to another.
    """
    east, north = doubled_middle(geometry)
    return east / (2 * MILLIMETRES), north / (2 * MILLIMETRES)


def owner_of(geometry: BaseGeometry) -> Tile:
    """The source tile that owns a geometry: the one that holds the middle of its bounding box.

    A tile includes its west and south edges, so a tie goes to the tile to the east or north.
    """
    east, north = doubled_middle(geometry)
    side = 2 * MILLIMETRES * TILE_SIZE
    return Tile(east // side * TILE_SIZE, north // side * TILE_SIZE)


def touches(geometry: BaseGeometry, tile: Tile, margin: float = MARGIN) -> bool:
    """Whether a geometry reaches a tile or the margin around it."""
    west, south, east, north = tile.bounds
    around = shapely.box(west - margin, south - margin, east + margin, north + margin)
    return bool(around.intersects(geometry))


def read_places(text: str) -> list[tuple[float, float]]:
    """Places that are written as an easting and a northing each, with spaces between."""
    return [
        (float(east), float(north)) for east, north in (each.split(",") for each in text.split())
    ]


def check_attributes(attrs: Mapping[str, object], where: str) -> None:
    for name, value in attrs.items():
        if name not in ATTRIBUTES:
            raise TableError(f"{where}: {name!r} is not an attribute: see tables.ATTRIBUTES")
        allowed = ATTRIBUTES[name]
        if value is not None and (
            not isinstance(value, allowed) or (isinstance(value, bool) and allowed is not bool)
        ):
            raise TableError(f"{where}: {name} cannot be {value!r}")
    if (material := attrs.get("material")) is not None and material not in (
        *MATERIALS,
        *BARRIER_MATERIALS,
        *THING_MATERIALS,
    ):
        raise TableError(f"{where}: {material!r} is not a material: see tables.MATERIALS")
    for name, known in FABRIC.items():
        for each in (name, f"{name}_mapped"):
            if (made := attrs.get(each)) is not None and made not in known:
                raise TableError(f"{where}: {made!r} is not a {name}: see tables.FABRIC")
    for name, known in PAINTED.items():
        if (mark := attrs.get(name)) is not None and mark not in known:
            raise TableError(f"{where}: {name} cannot be {mark!r}: see tables.PAINTED")
    if (bands := attrs.get("red_bands")) is not None:
        try:
            read_places(str(bands))
        except ValueError:
            raise TableError(f"{where}: red_bands cannot be {bands!r}") from None
    if (colour := attrs.get("wall_colour")) is not None and colour not in WALL_COLOURS:
        raise TableError(f"{where}: {colour!r} is not a colour: see tables.WALL_COLOURS")
    for each in str(attrs.get("details") or "").split(","):
        if each and each not in DETAILS:
            raise TableError(f"{where}: {each!r} is not a detail: see tables.DETAILS")
    if (use := attrs.get("use")) is not None and use not in USES:
        raise TableError(f"{where}: {use!r} is not a use: see tables.USES")
    if (form := attrs.get("form")) is not None and form not in FENCE_FORMS:
        raise TableError(f"{where}: {form!r} is not a form of fence: see tables.FENCE_FORMS")
    _check_front(attrs, where)


def _check_front(attrs: Mapping[str, object], where: str) -> None:
    """What an override can say of the edge of a building's plot."""
    front, form = attrs.get("front"), attrs.get("front_form")
    if front is not None and front not in FRONTS:
        raise TableError(f"{where}: {front!r} is not a front: see tables.FRONTS")
    # An override is checked a field at a time, so the form can come without what it is a form of.
    forms = [each for known in FRONTS.values() for each in known]
    if form is not None and form not in (forms if front is None else FRONTS.get(str(front), ())):
        raise TableError(f"{where}: {form!r} is not a form of {front}: see tables.FRONTS")
    for name, known in (
        ("front_material", BARRIER_MATERIALS),
        ("front_over", OVER_WALLS),
        ("drive", (*YARDS[:-1], "none")),
    ):
        if (value := attrs.get(name)) is not None and value not in known:
            raise TableError(f"{where}: {name} cannot be {value!r}")


def check_class(role: str, class_: str, where: str) -> None:
    if class_ not in CLASSES.get(role, ()):
        raise TableError(f"{where}: {class_!r} is not a class of {role}")


def polygons(geometry: BaseGeometry) -> Sequence[shapely.Polygon]:
    """The polygons of a geometry, in an order of their own. Lines and points have none."""
    found = [
        part
        for part in shapely.get_parts(geometry, return_index=False)
        if isinstance(part, shapely.Polygon) and not part.is_empty
    ]
    return sorted(found, key=lambda part: (part.bounds, part.wkb))


def by_size(shapes: Iterable[BaseGeometry]) -> list[BaseGeometry]:
    """Shapes from the largest to the smallest. Of any the same size to a square millimetre, the
    first from the west and then from the south comes first."""
    return sorted(shapes, key=lambda each: (-round(each.area, 6), millimetres(each.envelope)))


@dataclass
class Notes:
    """Things a task noticed that someone should know, for its record and the command line."""

    counts: dict[str, int] = field(default_factory=dict)

    def add(self, what: str, number: int = 1) -> None:
        self.counts[what] = self.counts.get(what, 0) + number
