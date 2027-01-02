"""Buildings and blocks of stone: a footprint, where it stands, how high it is and its roof."""

import re
from collections import Counter
from collections.abc import Collection, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from typing import Any

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import decks as decking
from cursus_pipeline import rasters, tables, uses
from cursus_pipeline import roofs as roofing
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.decks import Fill, decks_key, fills
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.errors import CursusError
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.roofs import FITTING, Fitting, roofs_of
from cursus_pipeline.tables import SHAPE, Attributes, Deck, Roof, Solid, Version, polygons
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key

# The classes of site that stand up, and are baked as a block of their own.
STANDING = ("site.stone",)
# The state of a stone that does not show above the ground, which has no block.
BURIED = "buried"


@dataclass(frozen=True)
class Heights:
    """How heights are chosen, in metres. All provisional."""

    # Of the canopy height model within the footprint.
    percentile: float = 95.0
    # A measured height below this is not believed. A building may be newer than the survey.
    lowest: Mapping[str, float] = field(
        default_factory=lambda: {"building": 2.0, "site.stone": 0.5}
    )
    # Buildings with a footprint below `small`, in square metres, are often under trees. One whose
    # height is over `overhang` times the median within it has part of a tree above it, and is
    # taken to be `ridge` times the median, which is what houses in the open measure. One that is
    # still over `highest` is hidden by the tree, so its height is not believed.
    small: float = 200.0
    overhang: float = 1.6
    ridge: float = 1.25
    highest: float = 12.0
    # A larger one is taken to be under a tree if it is also this far over the median. Less than
    # that is a wing that is higher than the rest.
    canopy: float = 8.0
    # Kinds of building that may be high for their size.
    towers: tuple[str, ...] = (
        "amenity=place_of_worship",
        "building=church",
        "building=silo",
        "building=tower",
        "building=water_tower",
        "man_made=silo",
        "man_made=tower",
        "man_made=water_tower",
    )
    # Where nothing else says, by kind of building. Those of houses, garages, huts, bunkers, farm
    # buildings and hangars are near the medians measured on the first tile.
    kinds: Mapping[str, float] = field(
        default_factory=lambda: {
            "amenity=place_of_worship": 12.0,
            "building=barn": 6.5,
            "building=bungalow": 5.0,
            "building=bunker": 4.0,
            "building=church": 12.0,
            "building=detached": 7.5,
            "building=farm_auxiliary": 6.5,
            "building=garage": 4.0,
            "building=garages": 3.0,
            "building=greenhouse": 3.0,
            "building=hangar": 7.5,
            "building=house": 7.5,
            "building=hut": 3.5,
            "building=residential": 7.5,
            "building=roof": 4.0,
            "building=semidetached_house": 7.5,
            "building=shed": 3.0,
            "building=static_caravan": 3.0,
            "building=terrace": 7.5,
            "man_made=clarifier": 1.0,
        }
    )
    # Of any other kind: one that is smaller than `shed`, in square metres, and the rest.
    shed: float = 30.0
    shed_height: float = 3.0
    other: float = 6.0
    storey: float = 3.0
    # A stone that covers this much ground, in square metres, is lying down.
    fallen: float = 5.0
    fallen_height: float = 0.5
    standing_height: float = 1.5

    def default(self, version: Version, area: float) -> float:
        if version.class_ == "site.stone":
            return self.fallen_height if area >= self.fallen else self.standing_height
        shed = self.shed_height if area < self.shed else self.other
        return self.kinds.get(str(version.attrs.get("value")), shed)


HEIGHTS = Heights()


class Undecked(Mosaic):
    """The canopy height model without the decks of bridges, which are no part of a building."""

    def __init__(self, canopy: Mosaic, closed: Sequence[Fill]) -> None:
        super().__init__({})
        self._canopy, self._fills = canopy, closed

    def read(self, box: Box) -> NDArray[Any]:
        samples = self._canopy.read(box)
        for fill in self._fills:
            if shared := box.overlap(fill.box):
                samples[shared.within(box)][fill.covers[shared.within(fill.box)]] = np.nan
        return samples


def within(mosaic: Mosaic, polygon: shapely.Polygon) -> NDArray[Any]:
    """The samples under a polygon that have data, or the nearest one if it is between samples."""
    box = Box.around(polygon.bounds, 1)
    samples = mosaic.read(box)
    eastings, northings = np.meshgrid(*box.positions())
    inside = shapely.contains_xy(polygon, eastings, northings)
    if not inside.any():
        east, north = tables.middle(polygon)
        inside.flat[((eastings - east) ** 2 + (northings - north) ** 2).argmin()] = True
    found: NDArray[Any] = samples[inside & np.isfinite(samples)]
    return found


def measure(version: Version, area: float, above: NDArray[Any], options: Heights) -> float | None:
    """The height that the canopy height model shows, or None if it cannot be the thing itself."""
    kind = str(version.attrs.get("value"))
    # These stand no higher than the ground around them, which is not a fault.
    if kind == "man_made=clarifier":
        return None
    height = float(np.percentile(above, options.percentile))
    middle = float(np.median(above))
    hidden = area < options.small or height > middle + options.canopy
    if version.kind == "building" and hidden and kind not in options.towers:
        if middle >= options.lowest["building"] and height > options.overhang * middle:
            height = options.ridge * middle
        if area < options.small and height > options.highest:
            return None
    return height if height >= options.lowest[version.class_] else None


def type_of(value: object) -> str | None:
    """What a building is, out of the source's own word for it. `yes` says no more than that."""
    _, _, kind = str(value or "").partition("=")
    return kind if kind not in ("", "yes") else None


def fabric(attrs: Attributes, name: str) -> tuple[str | None, str | None]:
    """What a building's wall or cover is, and how that is known. What was seen goes first."""
    for key, source in ((name, "seen"), (f"{name}_mapped", "mapped")):
        if (made := attrs.get(key)) is not None:
            return str(made), source
    return None, None


def details_of(attrs: Attributes) -> tuple[str, ...]:
    """What somebody saw on a building, in an order of its own."""
    return tuple(sorted({each for each in str(attrs.get("details") or "").split(",") if each}))


def use_of(attrs: Attributes, flat: bool) -> tuple[str | None, str | None]:
    """What a building is used for, and how that is known. What was seen goes first."""
    if (seen := attrs.get("use")) is not None:
        return str(seen), "seen"
    if (mapped := attrs.get("use_mapped")) is not None:
        return uses.settle(str(mapped), flat), str(attrs["use_from"])
    # The map can have a church as only a building, when the list of historic ones has its name.
    if re.match(r"(Parish )?Church of ", str(attrs.get("listed_name") or "")):
        return "church", "mapped"
    return None, None


# In metres: how thick the roof of a canopy is drawn, and the least room that is left beneath it.
CANOPY = 0.45
HEADROOM = 2.1


def solid_of(
    version: Version,
    part: int,
    polygon: shapely.Polygon,
    ground: Mosaic,
    canopy: Mosaic | None,
    options: Heights,
    fitting: Fitting = FITTING,
) -> Solid | None:
    """A solid on the reconstructed ground, or None if there is no ground.

    Its height is what an authored version says. Otherwise it is measured, if there is a canopy
    height model to measure it from, and failing that is what the source says. Only a building
    whose height is measured has a roof.
    """
    under = within(ground, polygon)
    if not under.size:
        return None
    attrs, base = version.attrs, float(under.min())
    height, low, source = attrs.get("height"), float(attrs.get("min_height") or 0), "inferred"
    if (top := attrs.get("top_level")) is not None:
        # In whole centimetres, as it is published, so that what shares a level meets exactly.
        base = round(base, 2)
        height = float(top) - base
        if (underside := attrs.get("underside_level")) is not None:
            low = float(underside) - base
        if height <= 0 or low < 0:
            raise CursusError(
                f"{version.feature}: its levels are below the ground, which is at {base:.2f} m"
            )
    authored = height is not None and version.basis == "asserted"
    if authored:
        source = "authored"
    if height is None and (levels := attrs.get("levels")):
        height = float(levels) * options.storey
    if canopy and not authored and (above := within(canopy, polygon)).size:
        measured = measure(version, polygon.area, above, options)
        if measured is not None:
            height, source = measured, "measured"
    block = version.kind == "site"
    roofs: tuple[Roof, ...] = ()
    if canopy and not block and source == "measured" and low == 0:
        known, _ = use_of(attrs, flat=False)
        levels = attrs.get("levels")
        roofs = roofs_of(
            polygon,
            ground,
            canopy,
            base,
            float(height or 0),
            fitting,
            use=known,
            storeys=None if levels is None else float(levels),
        )
    name, material = attrs.get("name"), attrs.get("material")
    wall, wall_source = (None, None) if block else fabric(attrs, "wall")
    cover, cover_source = (None, None) if block else fabric(attrs, "cover")
    flat = all(each.form == "flat" for each in roofs)
    use, use_source = (None, None) if block else use_of(attrs, flat)
    is_open = False if block else bool(attrs.get("open", use == "canopy"))
    height = float(height if height is not None else options.default(version, polygon.area))
    if is_open and low == 0:
        eaves = min((each.eaves for each in roofs), default=height)
        # One that is too low to walk under is left as it is.
        low = max(eaves - CANOPY, HEADROOM)
        is_open = eaves > low
        low = low if is_open else 0
    solid = Solid(
        record="block" if block else "building",
        feature=version.feature,
        part=part,
        base=base,
        height=height,
        min_height=low,
        height_source=source,
        material=str(material) if block and material is not None else None,
        **{each: float(attrs.get(each) or 0) if block else 0.0 for each in SHAPE},
        roofs=roofs,
        type=None if block else type_of(attrs.get("value")),
        use=use,
        use_source=use_source,
        storeys=None if block or not (levels := attrs.get("levels")) else float(levels),
        open=is_open,
        wall=wall,
        wall_source=wall_source,
        wall_colour=None if block or (colour := attrs.get("wall_colour")) is None else str(colour),
        cover=cover,
        cover_source=cover_source,
        details=() if block else details_of(attrs),
        class_=version.class_,
        name=None if name is None else str(name),
        list_entry=_text(attrs.get("list_entry")) if not block else None,
        listed_name=_text(attrs.get("listed_name")) if not block else None,
        listed_grade=_text(attrs.get("listed_grade")) if not block else None,
        state=version.state,
        version=version.version,
        # A source's outline of a stone says nothing of its shape.
        confidence="conjectural" if block and version.basis == "observed" else version.confidence,
        geometry=polygon,
        owner_tile=version.owner_tile,
    )
    if solid.drop and solid.height - solid.drop <= solid.min_height:
        raise CursusError(
            f"{version.feature}: its top slopes down by {solid.drop:.2f} m, which is below its foot"
        )
    return solid


def _text(value: object) -> str | None:
    return None if value is None else str(value)


def solids_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/solids"
    return f"{within}/tile={tile.ea_name}/solids.parquet"


def solids_task(
    reconstruction: str,
    tile: Tile,
    sources: Collection[Tile],
    canopies: Mapping[Tile, Survey],
    options: Heights = HEIGHTS,
    fitting: Fitting = FITTING,
) -> Task:
    """Raise the buildings and stones that a tile owns.

    `sources` are the tiles that they reach. `canopies` are the surveys of those with a canopy
    height model, or nothing if the reconstruction does not measure heights.
    """
    edited = Reconstruction(reconstruction, edited=True)
    grounds = {each: f"ground_{each.ea_name.lower()}" for each in sorted(sources)}
    decks = {each: f"decks_{each.ea_name.lower()}" for each in sorted(sources)}
    above = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}

    def run(context: TaskContext) -> dict[str, Json]:
        found, lost = [], 0
        closed = fills(tables.read_all(map(context.input, decks.values()), Deck))
        with (
            Mosaic({each: context.input(name) for each, name in grounds.items()}) as ground,
            Mosaic({each: context.input(name) for each, name in above.items()}) as measured,
        ):
            canopy = Undecked(measured, closed) if above else None
            for version in tables.read_all(map(context.input, ("building", "site")), Version):
                if version.kind == "site" and (
                    version.class_ not in STANDING or version.state == BURIED
                ):
                    continue
                for part, polygon in enumerate(polygons(version.geometry)):
                    solid = solid_of(version, part, polygon, ground, canopy, options, fitting)
                    if solid:
                        found.append(solid)
                    else:
                        lost += 1
        tables.write(context.output(solids_key(reconstruction, tile)), Solid, found)
        sources = Counter(f"{each.record} {each.height_source}" for each in found)
        buildings = [each for each in found if each.record == "building"]
        forms = Counter(
            f"{each.roofs[0].source} {each.roofs[0].form}" if each.roofs else "unknown"
            for each in buildings
        )
        parts = Counter(roof.source for each in buildings for roof in each.roofs)
        return {
            "solids": len(found),
            "inferred": sum(each.height_source == "inferred" for each in found),
            "sources": dict(sorted(sources.items())),
            # Of the largest part of each building, and then how many parts were measured.
            "roofs": dict(sorted(forms.items())),
            "roof_parts": dict(sorted(parts.items())),
            "uses": dict(
                sorted(Counter(f"{each.use} {each.use_source}" for each in buildings).items())
            ),
            "open": sum(each.open for each in buildings),
            "without_ground": lost,
        }

    return Task(
        name="reconstruct-solids",
        version="6",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={**asdict(options), "roofs": asdict(fitting)},
        inputs={
            **{
                kind: feature_key(reconstruction, kind, tile, "features")
                for kind in ("building", "site")
            },
            **{name: ground_key(edited, each) for each, name in grounds.items()},
            **{name: decks_key(reconstruction, each) for each, name in decks.items()},
            **{name: canopy_key(canopies[each]) for each, name in above.items()},
        },
        outputs=[solids_key(reconstruction, tile)],
        run=run,
        modules=[decking, rasters, roofing, tables, tile_grid, uses],
    )
