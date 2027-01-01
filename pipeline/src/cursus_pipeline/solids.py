"""Buildings and placeholder blocks: a footprint, where it stands and how high it is."""

from collections.abc import Collection, Mapping
from dataclasses import asdict, dataclass, field
from typing import Any

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import rasters, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Solid, Version, polygons
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key

# The classes of site that stand up, and are baked as a block of their own.
STANDING = ("site.stone",)


@dataclass(frozen=True)
class Heights:
    """How heights are chosen, in metres. All provisional."""

    # Of the canopy height model within the footprint.
    percentile: float = 95.0
    # A measured height below this is not believed.
    lowest: Mapping[str, float] = field(
        default_factory=lambda: {"building": 2.0, "site.stone": 0.5}
    )
    default: Mapping[str, float] = field(
        default_factory=lambda: {"building": 6.0, "site.stone": 2.0}
    )
    storey: float = 3.0


HEIGHTS = Heights()


def within(mosaic: Mosaic, polygon: shapely.Polygon) -> NDArray[Any]:
    """The samples under a polygon that have data, or the nearest one if it is between samples."""
    box = Box.around(polygon.bounds, 1)
    samples = mosaic.read(box)
    eastings, northings = np.meshgrid(*box.positions())
    inside = shapely.contains_xy(polygon, eastings, northings)
    if not inside.any():
        point = polygon.representative_point()
        inside.flat[((eastings - point.x) ** 2 + (northings - point.y) ** 2).argmin()] = True
    found: NDArray[Any] = samples[inside & np.isfinite(samples)]
    return found


def solid_of(
    version: Version,
    part: int,
    polygon: shapely.Polygon,
    ground: Mosaic,
    canopy: Mosaic | None,
    options: Heights,
) -> Solid | None:
    """A solid on the reconstructed ground, or None if there is no ground.

    Its height is measured if there is a canopy height model to measure it from, and otherwise is
    what the version says.
    """
    under = within(ground, polygon)
    if not under.size:
        return None
    attrs = version.attrs
    height, source = attrs.get("height"), "inferred"
    if height is not None and version.basis == "asserted":
        source = "authored"
    if height is None and (levels := attrs.get("levels")):
        height = float(levels) * options.storey
    if canopy and (above := within(canopy, polygon)).size:
        measured = float(np.percentile(above, options.percentile))
        if measured >= options.lowest[version.class_]:
            height, source = measured, "measured"
    block = version.kind == "site"
    name = attrs.get("name")
    return Solid(
        record="block" if block else "building",
        feature=version.feature,
        part=part,
        base=float(under.min()),
        height=float(height if height is not None else options.default[version.class_]),
        height_source=source,
        class_=version.class_,
        name=None if name is None else str(name),
        state=version.state,
        version=version.version,
        confidence="conjectural" if block else version.confidence,
        geometry=polygon,
        owner_tile=version.owner_tile,
    )


def solids_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/solids"
    return f"{within}/tile={tile.ea_name}/solids.parquet"


def solids_task(
    reconstruction: str,
    tile: Tile,
    sources: Collection[Tile],
    canopies: Mapping[Tile, Survey],
    options: Heights = HEIGHTS,
) -> Task:
    """Raise the buildings and stones that a tile owns.

    `sources` are the tiles that they reach. `canopies` are the surveys of those with a canopy
    height model, or nothing if the reconstruction does not measure heights.
    """
    edited = Reconstruction(reconstruction, edited=True)
    grounds = {each: f"ground_{each.ea_name.lower()}" for each in sorted(sources)}
    above = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}

    def run(context: TaskContext) -> dict[str, Json]:
        found, lost = [], 0
        with (
            Mosaic({each: context.input(name) for each, name in grounds.items()}) as ground,
            Mosaic({each: context.input(name) for each, name in above.items()}) as canopy,
        ):
            for version in tables.read_all(map(context.input, ("building", "site")), Version):
                if version.kind == "site" and version.class_ not in STANDING:
                    continue
                for part, polygon in enumerate(polygons(version.geometry)):
                    solid = solid_of(
                        version, part, polygon, ground, canopy if above else None, options
                    )
                    if solid:
                        found.append(solid)
                    else:
                        lost += 1
        tables.write(context.output(solids_key(reconstruction, tile)), Solid, found)
        inferred = sum(each.height_source == "inferred" for each in found)
        return {"solids": len(found), "inferred": inferred, "without_ground": lost}

    return Task(
        name="reconstruct-solids",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params=asdict(options),
        inputs={
            **{
                kind: feature_key(reconstruction, kind, tile, "features")
                for kind in ("building", "site")
            },
            **{name: ground_key(edited, each) for each, name in grounds.items()},
            **{name: canopy_key(canopies[each]) for each, name in above.items()},
        },
        outputs=[solids_key(reconstruction, tile)],
        run=run,
        modules=[rasters, tables, tile_grid],
    )
