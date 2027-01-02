"""Single objects that stand at a point, put on the finished ground: gates, pylons, tanks.

What each class of them is like is in the modules of its family, which `thing_registry.py` lists.
"""

import math
from collections import Counter
from collections.abc import Collection, Mapping, Sequence
from typing import Any

import numpy as np
import shapely

from cursus_pipeline import power, rasters, tables, thing_families, thing_registry, way_widths
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.barriers import LINES, barriers_key, samples_of
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Barrier, Held, Observation, TableError, Thing, Version
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.thing_families import REACH, Around
from cursus_pipeline.things_paths import GATE, thing_class
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_profiles import PROFILES
from cursus_pipeline.way_widths import Widths

# The kinds of feature that a thing can stand in or beside.
KINDS = ("barrier", "building", "thing", "way")


class _Index:
    """Rows by where they are, in an order of their own."""

    def __init__(self, rows: Sequence[Any]) -> None:
        unique = {_name(each): each for each in rows}
        self._rows = [unique[key] for key in sorted(unique)]
        self._tree: Any = shapely.STRtree(
            np.array([each.geometry for each in self._rows], dtype=object)
        )

    def near(self, geometry: shapely.Geometry) -> list[Any]:
        found = self._tree.query(geometry, predicate="dwithin", distance=REACH)
        return [self._rows[each] for each in sorted(found.tolist())]


def _name(row: Version | Barrier | Observation) -> tuple[str, str]:
    if isinstance(row, Observation):
        return row.obs_id, row.role
    return row.feature, f"{getattr(row, 'part', 0):06}"


def class_of(version: Version) -> str | None:
    """The class of thing that a feature is, as it is published, or None if it is none."""
    if version.class_ == GATE:
        return thing_class(version)
    return version.class_.removeprefix("thing.") if version.kind == "thing" else None


def placed(
    versions: Sequence[Version],
    near: Mapping[str, Sequence[Version]],
    stretches: Sequence[Barrier],
    ground: Mosaic,
    above: Mosaic | None = None,
    widths: Widths = PROFILES.widths,
    mapped: Sequence[Observation] = (),
    held: Mapping[str, Held] | None = None,
) -> list[Thing]:
    """Every thing among some features, where it stands. One with no ground under it is left out."""
    rows = {kind: _Index(near.get(kind, ())) for kind in KINDS}
    left, known = _Index(stretches), _Index(mapped)

    def ground_at(easting: float, northing: float) -> float:
        return round(float(samples_of(ground, np.array([[easting, northing]]))[0]), 4)

    def above_at(easting: float, northing: float, radius: float) -> float | None:
        if above is None:
            return None
        box = Box.around((easting, northing, easting, northing), math.ceil(radius) + 1)
        values = above.read(box)
        x = AREA_EAST[0] + 0.5 + box.west + np.arange(values.shape[1]) - easting
        y = AREA_NORTH[0] + 0.5 + box.south + np.arange(values.shape[0]) - northing
        inside = values[(np.hypot(x[None, :], y[:, None]) <= radius) & np.isfinite(values)]
        return float(inside.max()) if inside.size else None

    found = []
    for version in versions:
        if (class_ := class_of(version)) is None:
            continue
        family = thing_registry.BY_CLASS[class_]
        here = {kind: each.near(version.geometry) for kind, each in rows.items()}
        stands = family.place(
            version,
            Around(
                ways=here["way"],
                lines=[each for each in here["barrier"] if each.class_ in LINES],
                stretches=left.near(version.geometry),
                buildings=here["building"],
                things=[
                    each
                    for each in (*here["thing"], *here["barrier"])
                    if each.feature != version.feature and class_of(each)
                ],
                ground=ground_at,
                above=above_at,
                widths=widths,
                mapped=known.near(version.geometry),
                terrain=ground,
                canopy=above,
                held=held or {},
            ),
        )
        if stands is None:
            continue
        height = ground_at(stands.easting, stands.northing)
        if not math.isfinite(height):
            continue
        if unknown := stands.attrs.keys() - set(family.classes[class_]):
            raise TableError(f"{family.name} does not publish {', '.join(sorted(unknown))}")
        found.append(
            Thing(
                feature=version.feature,
                class_=class_,
                name=None if version.attrs.get("name") is None else str(version.attrs["name"]),
                state=version.state,
                version=version.version,
                confidence=version.confidence,
                ground=height,
                facing=stands.facing,
                facing_source=stands.facing_source,
                height=stands.height,
                height_source=stands.height_source,
                attrs={name: value for name, value in stands.attrs.items() if value is not None},
                geometry=shapely.Point(stands.easting, stands.northing),
                owner_tile=version.owner_tile,
            )
        )
    return found


def things_key(reconstruction: str, tile: Tile) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/things"
    return f"{within}/tile={tile.ea_name}/things.parquet"


def things_task(
    reconstruction: str,
    tile: Tile,
    sources: Collection[Tile],
    canopies: Mapping[Tile, Survey],
    osm: str | None = None,
    widths: Widths = PROFILES.widths,
    held: str | None = None,
) -> Task:
    """Place the things that a tile owns.

    `sources` are the tiles that they are in or near the edge of, and `canopies` the surveys of
    those with a canopy height model. `osm` is the table of what the map has near the tile,
    and `held` that of the pylons and poles that hold its wires.
    """
    edited = Reconstruction(reconstruction, edited=True)
    grounds = {each: f"ground_{each.ea_name.lower()}" for each in sorted(sources)}
    above = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}

    def run(context: TaskContext) -> dict[str, Json]:
        near = {kind: tables.read(context.input(f"near_{kind}"), Version) for kind in KINDS}
        mine = [
            each
            for kind in ("barrier", "thing")
            for each in near[kind]
            if each.owner_tile == tile.ea_name
        ]
        with (
            Mosaic({each: context.input(name) for each, name in grounds.items()}) as ground,
            Mosaic({each: context.input(name) for each, name in above.items()}) as surface,
        ):
            found = placed(
                mine,
                near,
                tables.read(context.input("stretches"), Barrier),
                ground,
                surface if above else None,
                widths,
                tables.read(context.input("osm"), Observation) if osm else (),
                {each.feature: each for each in tables.read(context.input("held"), Held)}
                if held
                else None,
            )
        tables.write(context.output(things_key(reconstruction, tile)), Thing, found)
        openings = [each for each in found if "through" in each.attrs or "rise" in each.attrs]
        return {
            "things": dict(sorted(Counter(each.class_ for each in found).items())),
            "left_out": sum(class_of(each) is not None for each in mine) - len(found),
            "facing": dict(sorted(Counter(str(each.facing_source) for each in found).items())),
            "through": dict(
                sorted(Counter(str(each.attrs.get("through")) for each in openings).items())
            ),
        }

    return Task(
        name="reconstruct-things",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={"class_widths": dict(widths)},
        inputs={
            "stretches": barriers_key(reconstruction, tile),
            **({"osm": osm} if osm else {}),
            **({"held": held} if held else {}),
            **{
                f"near_{kind}": feature_key(reconstruction, kind, tile, "touches") for kind in KINDS
            },
            **{name: ground_key(edited, each) for each, name in grounds.items()},
            **{name: canopy_key(canopies[each]) for each, name in above.items()},
        },
        outputs=[things_key(reconstruction, tile)],
        run=run,
        modules=[
            rasters,
            tables,
            tile_grid,
            way_widths,
            thing_families,
            thing_registry,
            *thing_registry.MODULES,
            power,
        ],
    )
