"""Hang the overhead lines of a tile on their pylons and poles: see `power.py` for how.

The wires and what holds them up are worked out together, as how high a pole is depends on what its
wires have to clear. What stands in the tile is then placed by `things.py`, from the table of
supports that this writes.
"""

import math
from collections import Counter
from collections.abc import Collection, Mapping, Sequence
from dataclasses import asdict

import numpy as np
import shapely

from cursus_pipeline import power, rasters, tables
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.barriers import samples_of
from cursus_pipeline.canopy import canopy_key
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.power import LAYOUTS, OPTIONS, SUPPORTS, Hung, Options, Support
from cursus_pipeline.rasters import Mosaic
from cursus_pipeline.tables import Held, Version, Wire
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key

# How far beyond a tile the supports are that say how its own wires hang: two spans of the longest.
REACH = 1_100.0


def wires_key(reconstruction: str, tile: Tile, table: str) -> str:
    within = f"work/reconstruct/reconstruction={reconstruction}/wires"
    return f"{within}/tile={tile.ea_name}/{table}.parquet"


def around(tile: Tile, reach: float = REACH) -> shapely.Polygon:
    west, south, east, north = tile.bounds
    return shapely.box(west - reach, south - reach, east + reach, north + reach)


def near_part(line: Version, tile: Tile) -> shapely.Geometry:
    """The part of a line that says how its wires hang in a tile."""
    return line.geometry.intersection(around(tile))


def node_of(support: Version) -> str:
    """The node of a line that a support is, which is the element that it was observed from."""
    return next((each for each in support.evidence if each.startswith("osm:node/")), "")


def hung(
    tile: Tile,
    lines: Sequence[Version],
    standing: Sequence[Version],
    ground: Mosaic,
    canopy: Mosaic | None,
    options: Options = OPTIONS,
) -> tuple[list[Hung], dict[str, tuple[Version, Support]]]:
    """The spans whose middle is in a tile, and the supports that are mapped in and around it.

    A line has the layout that all of it says, wherever it goes, but only its supports near the
    tile are looked at. What has no ground under it is left out, and the line stops there.
    """
    by_node = {node_of(each): each for each in standing if each.class_ in SUPPORTS}
    zone = around(tile)
    found, kinds = [], dict[str, str]()
    for version in sorted(lines, key=lambda each: each.feature):
        nodes = [(each.id, (each.easting, each.northing)) for each in version.nodes]
        tags = {
            name: str(version.attrs[name])
            for name in ("voltage", "cables")
            if version.attrs.get(name) is not None
        }
        whole = power.line_from(version.feature, tags, nodes, by_node, options)
        if whole is None:
            continue
        found.append(whole)
        for name in whole.supports:
            if name not in kinds or _rank(whole.layout) < _rank(kinds[name]):
                kinds[name] = whole.layout
    supports: dict[str, Support] = {}
    for name, version in sorted(by_node.items()):
        place = version.geometry.x, version.geometry.y
        if not zone.contains(version.geometry):
            continue
        pylon = version.class_ == "thing.pylon"
        seen = power.see_pylon(canopy, place, options) if pylon and canopy else None
        if seen:
            place = seen.easting, seen.northing
        layout = LAYOUTS[kinds.get(name, "132" if pylon else "11")]
        level = float(samples_of(ground, np.array([place]))[0])
        if not math.isfinite(level):
            continue
        mapped = version.attrs.get("height")
        height, source = power.height_of(
            layout, float(mapped) if isinstance(mapped, int | float) else None,
            seen.top if seen else None, options,
        )  # fmt: skip
        supports[name] = Support(
            name, version.class_, *place, round(level, 4), height, source,
            {each: version.attrs[each] for each in ("variant", "transformer", "strain", "stayed")
             if version.attrs.get(each) is not None},
        )  # fmt: skip
    local = [part for line in found for part in _runs(line, supports)]
    if canopy is None:
        spans, carried = power.hang(local, supports, options)
        clear = power.Clearance(math.inf, math.inf, (0.0, 0.0))
        judged = [Hung(each, clear, None, ()) for each in spans]
    else:
        judged, carried = power.raised(local, supports, ground, canopy, options)
    west, south, east, north = tile.bounds
    mine = [
        each
        for each in judged
        if west <= each.span.middle[0] < east and south <= each.span.middle[1] < north
    ]
    return mine, {name: (by_node[name], each) for name, each in carried.items()}


def _rank(layout: str) -> int:
    return power.ORDER.index(layout)


def _runs(line: power.Line, supports: Mapping[str, Support]) -> list[power.Line]:
    """The stretches of a line between supports that are known here. Each keeps the count of its
    spans along the whole line in its name, so that they can be told apart."""
    runs: list[tuple[int, int]] = []
    for index, name in enumerate(line.supports):
        if name not in supports:
            continue
        if runs and runs[-1][1] == index:
            runs[-1] = runs[-1][0], index + 1
        else:
            runs.append((index, index + 1))
    return [
        power.Line(
            f"{line.id}@{start}",
            line.layout,
            line.supports[start:end],
            line.astray[start : end - 1],
        )
        for start, end in runs
        if end - start > 1
    ]


def _wire(each: Hung, version: Version, tile: Tile) -> Wire:
    span = each.span
    return Wire(
        feature=version.feature,
        part=int(span.line.rpartition("@")[2]) + span.part,
        class_="wire.cable" if span.layout == "low" else "wire.bare",
        name=None if version.attrs.get("name") is None else str(version.attrs["name"]),
        state=version.state,
        version=version.version,
        confidence=version.confidence,
        layout=span.layout,
        ends=tuple(
            value
            for end in (span.start, span.end)
            for value in (end.easting, end.northing, end.level, end.facing, float(end.strain))
        ),
        rises=(span.start.height, span.end.height),
        sag=span.sag,
        clear=min(each.clearance.ground, 99.0),
        above=min(each.clearance.above, 99.0),
        refused=each.refused,
        notes=each.notes,
        geometry=shapely.LineString(
            [(end.easting, end.northing) for end in (span.start, span.end)]
        ),
        owner_tile=tile.ea_name,
    )


def wires_task(
    reconstruction: str,
    tile: Tile,
    sources: Collection[Tile],
    passing: Collection[Tile],
    canopies: Mapping[Tile, Survey],
    options: Options = OPTIONS,
) -> Task:
    """Hang the wires of a tile.

    `sources` are the tiles whose ground its lines are on, near it, and `canopies` the surveys of
    those with a canopy height model. `passing` are all the tiles that its lines go through, whose
    things are needed to say what sort of line each is.
    """
    edited = Reconstruction(reconstruction, edited=True)
    grounds = {each: f"ground_{each.ea_name.lower()}" for each in sorted(sources)}
    above = {each: f"canopy_{each.ea_name.lower()}" for each in sorted(canopies)}
    standing = {each: f"things_{each.ea_name.lower()}" for each in sorted({*passing, *sources})}
    outputs = {name: wires_key(reconstruction, tile, name) for name in ("wires", "supports")}

    def run(context: TaskContext) -> dict[str, Json]:
        lines = {each.feature: each for each in tables.read(context.input("lines"), Version)}
        with (
            Mosaic({each: context.input(name) for each, name in grounds.items()}) as ground,
            Mosaic({each: context.input(name) for each, name in above.items()}) as canopy,
        ):
            found, supports = hung(
                tile,
                list(lines.values()),
                tables.read_all(map(context.input, standing.values()), Version),
                ground,
                canopy if above else None,
                options,
            )
        wires = [_wire(each, lines[each.span.line.rpartition("@")[0]], tile) for each in found]
        tables.write(context.output(outputs["wires"]), Wire, wires)
        held = [
            Held(
                feature=version.feature,
                height=each.height,
                height_source=each.height_source,
                moved=math.dist(each.place, (version.geometry.x, version.geometry.y)),
                attrs=each.attrs,
                geometry=shapely.Point(each.place),
                owner_tile=version.owner_tile,
            )
            for version, each in supports.values()
            if version.owner_tile == tile.ea_name
        ]
        tables.write(context.output(outputs["supports"]), Held, held)
        metres: Counter[str] = Counter()
        for wire in wires:
            metres[wire.layout if wire.refused is None else "refused"] += round(
                wire.geometry.length
            )
        return {
            "spans": dict(sorted(Counter(each.layout for each in wires).items())),
            "metres": dict(sorted(metres.items())),
            "refused": [
                {"line": each.feature, "part": each.part, "why": each.refused}
                for each in wires
                if each.refused
            ],
            "look_at": [
                {"line": each.feature, "part": each.part, "notes": list(each.notes)}
                for each in wires
                if each.notes and not each.refused
            ],
            "heights": dict(
                sorted(
                    Counter(
                        f"{version.class_} {each.height_source}"
                        for version, each in supports.values()
                        if version.owner_tile == tile.ea_name
                    ).items()
                )
            ),
            "moved": sum(each.moved > 3 for each in held),
        }

    return Task(
        name="reconstruct-wires",
        version="1",
        scope={"reconstruction": reconstruction, "tile": tile.ea_name},
        params={"options": asdict(options), "reach": REACH},
        inputs={
            "lines": feature_key(reconstruction, "line", tile, "touches"),
            **{
                name: feature_key(reconstruction, "thing", each, "features")
                for each, name in standing.items()
            },
            **{name: ground_key(edited, each) for each, name in grounds.items()},
            **{name: canopy_key(canopies[each]) for each, name in above.items()},
        },
        outputs=list(outputs.values()),
        run=run,
        modules=[power, rasters, tables, tile_grid],
    )
