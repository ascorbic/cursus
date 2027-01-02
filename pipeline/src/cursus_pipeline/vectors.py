"""The published vector and tree chunks, as `docs/formats/world.md` defines them.

A chunk is a level 2 tile of the quadtree, 1024 m across. Positions in it are whole centimetres
from its south-west corner. They are rounded on a grid that all chunks share, so a point on an edge
is at exactly the same place in the chunks on both sides.
"""

from collections import defaultdict
from collections.abc import Collection, Iterable, Iterator, Mapping, Sequence
from itertools import pairwise
from pathlib import Path
from typing import Any, NamedTuple

import brotli
import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline import classes, heights, power, rasters, tables, waters
from cursus_pipeline.barriers import barriers_key
from cursus_pipeline.decks import slabs_key
from cursus_pipeline.errors import CursusError
from cursus_pipeline.gardens import gardens_key
from cursus_pipeline.heights import ORIGIN_EAST, ORIGIN_NORTH, canonical_json
from cursus_pipeline.plots import plots_key
from cursus_pipeline.rasters import Mosaic
from cursus_pipeline.solids import solids_key
from cursus_pipeline.tables import (
    Barrier,
    Centreline,
    Roof,
    Slab,
    Solid,
    Station,
    Thing,
    TreeColumns,
    Version,
    Wire,
    Yard,
    polygons,
)
from cursus_pipeline.tasks import Task, TaskContext
from cursus_pipeline.terrain import Build
from cursus_pipeline.things import things_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.trees import trees_key
from cursus_pipeline.versions import feature_key
from cursus_pipeline.water_courses import STILL
from cursus_pipeline.way_profiles import box_of, centreline_key
from cursus_pipeline.wires import wires_key

CHUNK_LEVEL = 2
CHUNK_SIZE = heights.INTERVALS << CHUNK_LEVEL
VECTOR_SUFFIX = ".json.br"
TREE_SUFFIX = ".trees.br"

# A tree, in centimetres. See the specification for what each field is.
TREE = np.dtype(
    [
        ("east", "<i4"),
        ("north", "<i4"),
        ("ground", "<u2"),
        ("height", "<u2"),
        ("crown", "<u2"),
        ("type", "u1"),
        ("kind", "u1"),
    ]
)
assert TREE.itemsize == 16

type Record = dict[str, Any]
# The kinds of record that every chunk has a list of, by its name. One with decks, barriers or water
# has those too.
RECORDS = ("blocks", "buildings", "sites", "ways")


class ChunkError(CursusError):
    """Something cannot be written in a chunk."""


class Chunk(NamedTuple):
    """A chunk, by its position counted from the south-west."""

    x: int
    y: int

    @property
    def corner(self) -> tuple[float, float]:
        """Easting and northing of its south-west corner."""
        return ORIGIN_EAST + self.x * CHUNK_SIZE, ORIGIN_NORTH + self.y * CHUNK_SIZE

    @property
    def outline(self) -> shapely.Polygon:
        east, north = self.corner
        return shapely.box(east, north, east + CHUNK_SIZE, north + CHUNK_SIZE)

    @property
    def published(self) -> bool:
        """Whether it starts on the lattice. Clients refuse a manifest with any other chunk."""
        return (
            0 <= self.x * CHUNK_SIZE < heights.WIDTH and 0 <= self.y * CHUNK_SIZE < heights.HEIGHT
        )

    def place(self, easting: float, northing: float) -> tuple[int, int]:
        """A position in whole centimetres from its corner."""
        return (
            centimetres(easting - ORIGIN_EAST) - self.x * CHUNK_SIZE * 100,
            centimetres(northing - ORIGIN_NORTH) - self.y * CHUNK_SIZE * 100,
        )


def centimetres(metres: float) -> int:
    """To the nearest whole centimetre, with ties going to the even one."""
    return round(metres * 100)


def chunk_at(easting: float, northing: float) -> Chunk:
    """The chunk that holds a position. One on an edge is in the chunk to the east or north."""
    return Chunk(
        int((easting - ORIGIN_EAST) // CHUNK_SIZE), int((northing - ORIGIN_NORTH) // CHUNK_SIZE)
    )


def chunks_of(geometry: shapely.Geometry) -> Iterator[Chunk]:
    """Every chunk that a point or a polygon is in. Only touching its edge does not count."""
    if geometry.geom_type == "Point":
        yield chunk_at(geometry.x, geometry.y)
        return
    west, south, east, north = geometry.bounds
    first, last = chunk_at(west, south), chunk_at(east, north)
    for y in range(first.y, last.y + 1):
        for x in range(first.x, last.x + 1):
            chunk = Chunk(x, y)
            if geometry.intersects(chunk.outline) and not geometry.touches(chunk.outline):
                yield chunk


# Records.


def _bounds(chunk: Chunk, geometry: shapely.Geometry) -> list[int]:
    west, south, east, north = geometry.bounds
    return [*chunk.place(west, south), *chunk.place(east, north)]


def _polygon(chunk: Chunk, polygon: shapely.Polygon) -> Record:
    """An outer ring, which runs anticlockwise, and its holes, which run clockwise.

    The first point of a ring is not repeated at its end.
    """
    turned = shapely.orient_polygons(polygon)

    def ring(line: shapely.LinearRing) -> list[list[int]]:
        return [list(chunk.place(x, y)) for x, y in line.coords[:-1]]

    return {"outer": ring(turned.exterior), "holes": [ring(each) for each in turned.interiors]}


def solid_record(chunk: Chunk, solid: Solid) -> Record:
    record: Record = {
        "id": solid.feature,
        "part": solid.part,
        "class": solid.class_,
        "name": solid.name,
        "state": solid.state,
        "version": solid.version,
        "confidence": solid.confidence,
        # Of all of it, so that what leans out beyond its footprint is found.
        "bounds": _bounds(chunk, shapely.union(solid.geometry.envelope, solid.top.envelope)),
        "footprint": _polygon(chunk, solid.geometry),
        "base": centimetres(solid.base),
        "height": centimetres(solid.height),
        "minHeight": centimetres(solid.min_height),
        "heightSource": solid.height_source,
    }
    if solid.record == "block":
        record["material"] = solid.material
        record["taper"] = round(solid.taper * 1000)
        record["lean"] = [centimetres(solid.lean_east), centimetres(solid.lean_north)]
        record["slope"] = [round(solid.slope_east * 1000), round(solid.slope_north * 1000)]
    else:
        alone = len(solid.roofs) == 1
        record["roofs"] = [roof_record(chunk, roof, alone) for roof in solid.roofs]
        record["type"] = solid.type
        record["use"], record["useSource"] = solid.use, solid.use_source
        # In tenths, as a half is rooms in the roof.
        record["storeys"] = None if solid.storeys is None else round(solid.storeys * 10)
        record["open"] = solid.open
        record["wall"], record["wallSource"] = solid.wall, solid.wall_source
        record["wallColour"] = solid.wall_colour
        record["cover"], record["coverSource"] = solid.cover, solid.cover_source
        if solid.details:
            record["details"] = list(solid.details)
        record["listing"] = solid.list_entry and {
            "entry": solid.list_entry,
            "grade": solid.listed_grade,
            "name": solid.listed_name,
        }
    return record


def roof_record(chunk: Chunk, roof: Roof, alone: bool) -> Record:
    """A roof. The only one of a building needs no outline, as it is over the whole footprint."""
    return {
        "form": roof.form,
        "direction": round(roof.direction * 10) % 3600,
        "hips": [roof.hip_start, roof.hip_end],
        "eaves": centimetres(roof.eaves),
        "ridge": centimetres(roof.ridge),
        "source": roof.source,
        "outline": None if alone else _polygon(chunk, roof.outline)["outer"],
    }


def site_records(version: Version) -> Iterator[tuple[Chunk, Record]]:
    """A site's records: one for each of its polygons, or one if it is a point."""
    shapes = polygons(version.geometry) or [version.geometry]
    for part, geometry in enumerate(shapes):
        for chunk in chunks_of(geometry):
            point = geometry.geom_type == "Point"
            yield (
                chunk,
                {
                    "id": version.feature,
                    "part": part,
                    "class": version.class_,
                    "name": version.attrs.get("name"),
                    "state": version.state,
                    "version": version.version,
                    "confidence": version.confidence,
                    "bounds": _bounds(chunk, geometry),
                    "point": list(chunk.place(geometry.x, geometry.y)) if point else None,
                    "outline": None if point else _polygon(chunk, geometry),
                },
            )


def _crossings(start: Station, end: Station) -> list[Station]:
    """Where the line between two stations crosses the edges of chunks, in order."""
    shares: dict[float, tuple[float | None, float | None]] = {}
    for axis, (first, last, origin) in enumerate(
        (
            (start.easting, end.easting, ORIGIN_EAST),
            (start.northing, end.northing, ORIGIN_NORTH),
        )
    ):
        low, high = sorted((first, last))
        for index in range(int((low - origin) // CHUNK_SIZE) + 1,
                           int(-(-(high - origin) // CHUNK_SIZE))):  # fmt: skip
            edge = origin + index * CHUNK_SIZE
            share = (edge - first) / (last - first)
            # Exactly on the edge, whatever the arithmetic below would give.
            east, north = shares.get(share, (None, None))
            shares[share] = (edge, north) if axis == 0 else (east, edge)
    found = []
    for share, (easting, northing) in sorted(shares.items()):
        height = None
        if start.height is not None and end.height is not None:
            height = start.height + share * (end.height - start.height)
        found.append(
            Station(
                start.easting + share * (end.easting - start.easting)
                if easting is None
                else easting,
                start.northing + share * (end.northing - start.northing)
                if northing is None
                else northing,
                height,
                None,
            )
        )
    return found


def cut(lines: Sequence[Centreline]) -> list[tuple[Chunk, list[Station]]]:
    """Cut one way, given its edges in order, exactly at the edges of chunks.

    What is left of each piece is the way's own vertices and the points where it was cut.
    """
    whole: list[Station] = []
    for line in lines:
        # Each edge begins with the station that the one before it ends with.
        whole.extend(line.stations if not whole else line.stations[1:])
    path: list[tuple[Station, bool]] = [(whole[0], True)]
    for start, end in pairwise(whole):
        path.extend((crossing, True) for crossing in _crossings(start, end))
        path.append((end, end.node is not None))
    pieces: list[tuple[Chunk, list[Station]]] = []
    for (start, _), (end, kept) in pairwise(path):
        if start.easting == end.easting and start.northing == end.northing:
            continue
        # No edge is crossed between the two, so the middle says which chunk this is in.
        chunk = chunk_at((start.easting + end.easting) / 2, (start.northing + end.northing) / 2)
        if not pieces or pieces[-1][0] != chunk:
            if pieces and pieces[-1][1][-1] != start:
                pieces[-1][1].append(start)
            pieces.append((chunk, [start]))
        if kept:
            pieces[-1][1].append(end)
    return pieces


def way_records(
    version: Version, lines: Sequence[Centreline], junctions: Collection[str]
) -> Iterator[tuple[Chunk, Record]]:
    """A way's records: one for each piece that the edges of chunks cut it into.

    `junctions` are the nodes of the way graph. Only those are named, so a name means that the way
    ends there or that it meets another.
    """
    attrs = version.attrs
    ends = (("mark_start", lines[0].stations[0]), ("mark_end", lines[-1].stations[-1]))
    marks = {end.node: attrs[name] for name, end in ends if attrs.get(name) and end.node}
    minis = frozenset(str(attrs.get("mini_roundabouts") or "").split())
    bands = tables.read_places(str(attrs.get("red_bands") or ""))
    for part, (chunk, stations) in enumerate(cut(lines)):
        line = shapely.LineString([(each.easting, each.northing) for each in stations])
        yield (
            chunk,
            {
                "id": version.feature,
                "part": part,
                "class": version.class_,
                "name": attrs.get("name"),
                "reference": attrs.get("reference"),
                "state": version.state,
                "version": version.version,
                "confidence": version.confidence,
                "bounds": _bounds(chunk, line),
                "line": [
                    [
                        *chunk.place(each.easting, each.northing),
                        None if each.height is None else centimetres(each.height),
                    ]
                    for each in stations
                ],
                "nodes": [each.node if each.node in junctions else None for each in stations],
                "width": centimetres(lines[0].width),
                "surface": attrs.get("surface"),
                "access": attrs.get("access"),
                "oneWay": attrs.get("one_way") or "no",
                "bridge": bool(attrs.get("bridge")),
                "tunnel": bool(attrs.get("tunnel")),
                "layer": int(attrs.get("layer") or 0),
                "ground": classes.ground_of(version),
                "highway": _highway(attrs.get("value")),
                "lanes": attrs.get("lanes"),
                "laneMarkings": attrs.get("lane_markings", True),
                "sidewalk": attrs.get("sidewalk"),
                "speedLimit": attrs.get("speed_limit"),
                "roundabout": bool(attrs.get("roundabout")),
                "centreLine": attrs.get("centre_line"),
                "marks": {each.node: marks[each.node] for each in stations if each.node in marks},
                **_minis(stations, minis),
                **_red_bands(chunk, line, bands),
            },
        )


def _minis(stations: Sequence[Station], minis: Collection[str]) -> Record:
    """The mini-roundabouts on a piece of a way, if there are any."""
    here = list(dict.fromkeys(each.node for each in stations if each.node in minis))
    return {"miniRoundabouts": here} if here else {}


def _red_bands(
    chunk: Chunk, line: shapely.Geometry, bands: Collection[tuple[float, float]]
) -> Record:
    """The bands of red surfacing on a piece of a way, if there are any. One is on the piece whose
    chunk it is in, and no further from it than the side of a road."""
    here = [
        list(chunk.place(*band))
        for band in bands
        if chunk.outline.covers(shapely.Point(band)) and line.dwithin(shapely.Point(band), 10)
    ]
    return {"redBands": here} if here else {}


def _highway(value: object) -> str | None:
    """The type of a road, out of the source's own word for the way."""
    key, _, kind = str(value or "").partition("=")
    return kind if key == "highway" and kind else None


def barrier_records(barrier: Barrier) -> Iterator[tuple[Chunk, Record]]:
    """The pieces that the edges of chunks cut a barrier into, in order, without their `part`."""
    points = np.column_stack(
        [
            shapely.get_coordinates(barrier.geometry),
            barrier.grounds,
            barrier.heights,
            barrier.widths,
        ]
    )
    for chunk, line in cut_points(points):
        yield (
            chunk,
            {
                "id": barrier.feature,
                "class": barrier.class_,
                "name": barrier.name,
                "state": barrier.state,
                "version": barrier.version,
                "confidence": barrier.confidence,
                "bounds": _bounds(chunk, shapely.LineString(line[:, :2])),
                "line": [
                    [*chunk.place(east, north), centimetres(ground)]
                    for east, north, ground, _, _ in line.tolist()
                ],
                "heights": [centimetres(height) for height in line[:, 3].tolist()],
                "widths": [centimetres(width) for width in line[:, 4].tolist()],
                "heightSource": barrier.height_source,
                "form": barrier.form,
                "material": barrier.material,
                **({"kind": barrier.kind} if barrier.kind else {}),
            },
        )


def yard_records(yard: Yard) -> Iterator[tuple[Chunk, Record]]:
    """A yard, a drive, a path or a bed, whole in each of the chunks that it is in."""
    for chunk in chunks_of(yard.geometry):
        yield (
            chunk,
            {
                "id": yard.feature,
                "part": 0,
                "class": yard.class_,
                "building": yard.building,
                "source": yard.source,
                "confidence": yard.confidence,
                "bounds": _bounds(chunk, yard.geometry),
                "outline": _polygon(chunk, yard.geometry),
            },
        )


def thing_record(chunk: Chunk, thing: Thing) -> Record:
    """A thing, without what goes without saying, as there are many of them."""
    east, north = chunk.place(thing.geometry.x, thing.geometry.y)
    plain = {"name": None, "state": "intact", "version": "observed", "confidence": "mapped"}
    return {
        "id": thing.feature,
        "class": thing.class_,
        "e": east,
        "n": north,
        "ground": centimetres(thing.ground),
        **{name: getattr(thing, name) for name in plain if getattr(thing, name) != plain[name]},
        **({} if thing.facing is None else {"facing": round(thing.facing * 10) % 3600}),
        **(
            {}
            if thing.height is None
            else {"height": centimetres(thing.height), "heightSource": thing.height_source}
        ),
        **({"attrs": thing.attrs} if thing.attrs else {}),
    }


def wire_records(wires: Iterable[Wire]) -> Iterator[tuple[Chunk, Record]]:
    """The wires of some lines. Spans one after the other are one record, in the chunk that the
    middle of each is in, as a wire cannot be cut where it hangs."""
    spans = sorted(
        (each for each in wires if each.refused is None), key=lambda each: (each.feature, each.part)
    )
    runs: list[tuple[Chunk, list[Wire]]] = []
    for span in spans:
        chunk = chunk_at(*tables.middle(span.geometry))
        if (
            runs
            and runs[-1][0] == chunk
            and (runs[-1][1][-1].feature, runs[-1][1][-1].part + 1) == (span.feature, span.part)
            and runs[-1][1][-1].ends[5:] == span.ends[:5]
        ):
            runs[-1][1].append(span)
        else:
            runs.append((chunk, [span]))
    for chunk, run in runs:
        first, layout = run[0], power.LAYOUTS[run[0].layout]
        ends = [
            (*first.ends[:5], first.rises[0]),
            *((*each.ends[5:], each.rises[1]) for each in run),
        ]
        yield (
            chunk,
            {
                "id": first.feature,
                "part": first.part,
                "class": first.class_,
                "name": first.name,
                "state": first.state,
                "version": first.version,
                "confidence": first.confidence,
                "bounds": _bounds(chunk, shapely.LineString([end[:2] for end in ends])),
                "layout": first.layout,
                "strands": [
                    [centimetres(across), centimetres(below)] for across, below in layout.tips
                ],
                "string": centimetres(layout.string),
                "bundle": layout.bundle,
                "radius": round(layout.radius * 1000),
                "ends": [
                    [
                        *chunk.place(east, north),
                        centimetres(level),
                        round(facing * 10) % 3600,
                        int(strain),
                        centimetres(rise),
                    ]
                    for east, north, level, facing, strain, rise in ends
                ],
                "sags": [centimetres(each.sag) for each in run],
            },
        )


def cut_points(points: NDArray[np.float64]) -> list[tuple[Chunk, NDArray[np.float64]]]:
    """Cut a line exactly at the edges of chunks. Each point is an easting, a northing and values
    that go evenly from one point to the next."""
    pieces: list[tuple[Chunk, list[NDArray[np.float64]]]] = []
    for start, end in pairwise(points):
        ends = [Station(float(each[0]), float(each[1]), None, None) for each in (start, end)]
        path = [start]
        for crossing in _crossings(*ends):
            place = np.array([crossing.easting, crossing.northing])
            share = np.hypot(*(place - start[:2])) / np.hypot(*(end[:2] - start[:2]))
            path.append(np.concatenate([place, start[2:] + share * (end[2:] - start[2:])]))
        for one, other in pairwise([*path, end]):
            if (one[:2] == other[:2]).all():
                continue
            chunk = chunk_at(*((one[:2] + other[:2]) / 2).tolist())
            if not pieces or pieces[-1][0] != chunk:
                pieces.append((chunk, [one]))
            pieces[-1][1].append(other)
    return [(chunk, np.array(line)) for chunk, line in pieces]


def chunk_records(
    solids: Iterable[Solid],
    sites: Iterable[Version],
    ways: Iterable[Version],
    centrelines: Iterable[Centreline],
    barriers: Iterable[Barrier] = (),
    yards: Iterable[Yard] = (),
    things: Iterable[Thing] = (),
    wires: Iterable[Wire] = (),
) -> dict[Chunk, dict[str, list[Record]]]:
    """Every record of some features, by chunk and kind, in the order that they are written."""
    chunks: dict[Chunk, dict[str, list[Record]]] = {}

    def add(chunk: Chunk, kind: str, record: Record) -> None:
        kinds = chunks.setdefault(chunk, {name: [] for name in RECORDS})
        kinds.setdefault(kind, []).append(record)

    for solid in solids:
        for chunk in chunks_of(solid.geometry):
            kind = "blocks" if solid.record == "block" else "buildings"
            add(chunk, kind, solid_record(chunk, solid))
    for site in sites:
        for chunk, record in site_records(site):
            add(chunk, "sites", record)
    lines: dict[str, list[Centreline]] = defaultdict(list)
    for line in sorted(centrelines, key=lambda each: each.part):
        lines[line.way].append(line)
    junctions = {
        node
        for parts in lines.values()
        for each in parts
        for node in (each.stations[0].node, each.stations[-1].node)
        if node
    }
    for way in ways:
        if way.feature in lines:
            for chunk, record in way_records(way, lines[way.feature], junctions):
                add(chunk, "ways", record)
    pieces: dict[str, int] = defaultdict(int)
    for barrier in sorted(barriers, key=lambda each: (each.feature, each.part)):
        for chunk, record in barrier_records(barrier):
            add(chunk, "barriers", {**record, "part": pieces[barrier.feature]})
            pieces[barrier.feature] += 1
    for yard in yards:
        # The ground classes say where the rest of a garden is.
        if yard.class_.startswith("yard."):
            for chunk, record in yard_records(yard):
                add(chunk, "yards", record)
    for thing in things:
        chunk = chunk_at(thing.geometry.x, thing.geometry.y)
        add(chunk, "things", thing_record(chunk, thing))
    for chunk, record in wire_records(wires):
        add(chunk, "wires", record)
    for kinds in chunks.values():
        for records in kinds.values():
            # A thing is never in parts.
            records.sort(key=lambda each: (each["id"], each.get("part", 0)))
    return chunks


def deck_record(chunk: Chunk, slab: Slab, ground: Mosaic) -> Record:
    """A deck, given the ground classes of the world that it is for.

    Where it lies on the road at each end it has the classes of the ground, so that the two look
    the same. Beside the ways on it, it goes on with what is beside the road there.
    """
    box = box_of(slab)
    shape = (box.rows, box.columns)
    lower, codes = np.array(slab.open).reshape(shape), np.array(slab.classes, dtype=np.uint8)
    codes, beneath = codes.reshape(shape), ground.read(box)
    inside = shapely.contains_xy(slab.geometry, *np.meshgrid(*box.positions()))
    verge = beneath[inside & ~lower & ~np.isin(beneath, [0, *map(classes.code_of, NOT_VERGES)])]
    beside = np.bincount(verge).argmax() if verge.size else classes.code_of("grassland")
    codes = np.where(codes == classes.NO_DATA, np.uint8(beside), codes)
    codes = np.where(~lower & (beneath != classes.NO_DATA), beneath, codes)
    encoded = heights.encode(np.array(slab.heights, dtype=np.float32)).astype(np.int64)
    return {
        "id": slab.way,
        "part": slab.part,
        "class": slab.class_,
        "name": slab.name,
        "state": slab.state,
        "version": slab.version,
        "confidence": slab.confidence,
        "bounds": _bounds(chunk, slab.geometry),
        "outline": _polygon(chunk, slab.geometry),
        "origin": [slab.west, slab.south],
        "columns": slab.columns,
        "heights": np.diff(encoded, prepend=0).tolist(),
        "open": lower.ravel().astype(int).tolist(),
        "classes": codes.ravel().tolist(),
        "thickness": centimetres(slab.thickness),
        "carries": list(slab.carries),
        "under": list(slab.under),
        "heightSource": slab.height_source,
    }


# Classes that do not go on across a deck beside its ways.
NOT_VERGES = (
    "building", "tarmac", "dark_tarmac", "worn_tarmac", "chalk_track", "grassy_track", "path",
    "water",
)  # fmt: skip


def pack_vectors(records: Mapping[str, list[Record]]) -> bytes:
    packed: bytes = brotli.compress(canonical_json(records), **heights.BROTLI)
    return packed


# Water.


def _samples_of(
    tile: Tile, path: Path
) -> tuple[Any, NDArray[np.int64], NDArray[np.int64], list[Any]]:
    """The water of a tile: its samples, where each is on the lattice, and what water it is of."""
    cells, channels = waters.read_cells(path)
    cells = cells[cells["what"] != waters.CROSSED]
    whole = rasters.tile_box(tile)
    i = cells["column"].astype(np.int64) + whole.west
    return cells, i, cells["row"].astype(np.int64) + whole.south, channels


def water_chunks(tile: Tile, path: Path) -> list[Chunk]:
    """The chunks that the water of a tile is in."""
    _, i, j, _ = _samples_of(tile, path)
    found: set[tuple[int, int]] = set()
    # A chunk has the samples on both of its edges.
    for east, north in ((0, 0), (1, 0), (0, 1), (1, 1)):
        xs, ys = (i - east) // CHUNK_SIZE, (j - north) // CHUNK_SIZE
        found |= set(zip(xs.tolist(), ys.tolist(), strict=True))
    return [Chunk(x, y) for x, y in sorted(found) if Chunk(x, y).published]


def water_records(chunk: Chunk, tiles: Mapping[Tile, Path]) -> list[Record]:
    """A chunk's water: a record for each stretch of it, with the samples that it has there."""
    first = chunk.x * CHUNK_SIZE, chunk.y * CHUNK_SIZE
    found: dict[str, tuple[Any, list[Any]]] = {}
    for tile in sorted(tiles):
        cells, i, j, channels = _samples_of(tile, tiles[tile])
        here = (i >= first[0]) & (i <= first[0] + CHUNK_SIZE)
        here &= (j >= first[1]) & (j <= first[1] + CHUNK_SIZE)
        cells, i, j = cells[here], i[here], j[here]
        for number in np.unique(cells["channel"]).tolist():
            mine = cells["channel"] == number
            what = channels[number]
            parts = found.setdefault(what["id"], (what, []))[1]
            parts.append((i[mine], j[mine], cells[mine]))
    records = []
    for name, (what, parts) in sorted(found.items()):
        i, j = (np.concatenate([part[axis] for part in parts]) for axis in (0, 1))
        cells = np.concatenate([part[2] for part in parts])
        order = np.lexsort((i, j))
        i, j, cells = i[order] - first[0], j[order] - first[1], cells[order]
        begins = np.flatnonzero(np.diff(j, prepend=-9) | (np.diff(i, prepend=-9) != 1))
        counts = np.diff(begins, append=len(i))
        level = heights.encode(cells["level"]).astype(np.int64)
        angle = np.degrees(np.arctan2(cells["east"], cells["north"])) % 360
        # In steps of 2 degrees.
        heading = np.rint(angle / 2).astype(np.int64) % 180
        records.append({
            "id": name,
            "part": 0,
            "class": f"water.{what['kind']}",
            "name": what["name"],
            "flow": what["flow"],
            "bounds": [int(each) * 100 for each in (i.min(), j.min(), i.max(), j.max())],
            "runs": [[int(j[at]), int(i[at]), int(count)]
                     for at, count in zip(begins, counts, strict=True)],
            "levels": np.diff(level, prepend=0).tolist(),
            "depths": np.rint(cells["depth"] * 100).astype(int).tolist(),
            "headings": [] if what["flow"] == STILL
                        else np.diff(heading, prepend=0).tolist(),
        })  # fmt: skip
    return records


# Trees.


def tree_chunks(trees: TreeColumns) -> dict[Chunk, NDArray[np.bool_]]:
    """Which trees are in each chunk."""
    xs, ys = (
        ((trees[name] - origin) // CHUNK_SIZE).astype(np.int64)
        for name, origin in (("easting", ORIGIN_EAST), ("northing", ORIGIN_NORTH))
    )
    return {
        Chunk(int(x), int(y)): (xs == x) & (ys == y)
        for x, y in np.unique(np.stack([xs, ys], axis=1), axis=0)
    }


def pack_trees(chunk: Chunk, trees: TreeColumns) -> bytes:
    """A chunk's trees in order of north, then east, then everything else."""
    records = np.zeros(len(trees["easting"]), dtype=TREE)
    for name, column, origin, corner in (
        ("east", "easting", ORIGIN_EAST, chunk.x),
        ("north", "northing", ORIGIN_NORTH, chunk.y),
    ):
        records[name] = np.rint((trees[column] - origin) * 100) - corner * CHUNK_SIZE * 100
    for name in ("ground", "height", "crown"):
        values = np.rint(trees[name] * 100)
        if ((values < 0) | (values > 65535)).any():
            raise ChunkError(f"a tree's {name} does not fit: {values.min()} to {values.max()} cm")
        records[name] = values
    records["type"], records["kind"] = trees["type"], trees["kind"]
    records.sort(order=["north", "east", "ground", "height", "crown", "type", "kind"])
    packed: bytes = brotli.compress(records.tobytes(), **heights.BROTLI)
    return packed


def tree_kinds() -> dict[str, dict[str, str]]:
    """What each code of a tree's kind means, for the manifest. 0 means nothing."""
    return {
        str(code): {
            "habit": kind.habit,
            "habitConfidence": kind.habit_confidence,
            **(
                {"genus": kind.genus, "genusConfidence": kind.genus_confidence}
                if kind.genus and kind.genus_confidence
                else {}
            ),
        }
        for code, kind in enumerate(tables.TREE_KINDS)
        if kind
    }


def unpack_trees(content: bytes) -> NDArray[Any]:
    return np.frombuffer(brotli.decompress(content), TREE)


# Bake. A chunk holds the features that the build's source tiles own, wherever the chunk is.


def vector_key(build: Build, chunk: Chunk) -> str:
    return f"{build.prefix}/vectors/{chunk.x}/{chunk.y}{VECTOR_SUFFIX}"


def tree_key(build: Build, chunk: Chunk) -> str:
    return f"{build.prefix}/trees/{chunk.x}/{chunk.y}{TREE_SUFFIX}"


def vector_sources(
    reconstruction: str, tile: Tile, plotted: bool = False, furnished: bool = False
) -> dict[str, str]:
    """The tables that a source tile's records come from. `plotted` is for a reconstruction that has
    plots around its buildings, and `furnished` for one that has things."""
    return {
        "solids": solids_key(reconstruction, tile),
        "sites": feature_key(reconstruction, "site", tile, "features"),
        "ways": feature_key(reconstruction, "way", tile, "features"),
        "centrelines": centreline_key(reconstruction, tile),
        "barriers": barriers_key(reconstruction, tile),
        **(
            {
                "gardens": gardens_key(reconstruction, tile),
                "yards": plots_key(reconstruction, tile, "yards"),
            }
            if plotted
            else {}
        ),
        **(
            {
                "things": things_key(reconstruction, tile),
                "wires": wires_key(reconstruction, tile, "wires"),
            }
            if furnished
            else {}
        ),
    }


def read_records(paths: Iterable[Mapping[str, Any]]) -> dict[Chunk, dict[str, list[Record]]]:
    """The records of some source tiles, given where the tables of each one are."""
    found = list(paths)
    return chunk_records(
        tables.read_all((each["solids"] for each in found), Solid),
        tables.read_all((each["sites"] for each in found), Version),
        tables.read_all((each["ways"] for each in found), Version),
        tables.read_all((each["centrelines"] for each in found), Centreline),
        tables.read_all(
            (each[name] for each in found for name in ("barriers", "gardens") if name in each),
            Barrier,
        ),
        tables.read_all((each["yards"] for each in found if "yards" in each), Yard),
        tables.read_all((each["things"] for each in found if "things" in each), Thing),
        tables.read_all((each["wires"] for each in found if "wires" in each), Wire),
    )


def vectors_task(
    build: Build,
    chunk: Chunk,
    tiles: Collection[Tile],
    decked: Collection[Tile] = (),
    wet: Collection[Tile] = (),
    plotted: bool = False,
    furnished: bool = False,
) -> Task:
    """Bake a chunk, given the source tiles that own something in it, and those of the world that
    its decks are on, and that its water is in. A chunk without decks or water has no list of
    them. One of a world with things has a list of them even if it is empty."""
    name = build.reconstruction.name
    sources = {
        tile: {f"{each}_{tile.ea_name.lower()}": key
               for each, key in vector_sources(name, tile, plotted, furnished).items()}
        for tile in sorted(tiles)
    }  # fmt: skip
    slabs = {tile: f"slabs_{tile.ea_name.lower()}" for tile in sorted(decked)}
    grounds = {tile: f"classes_{tile.ea_name.lower()}" for tile in sorted(decked)}
    pools = {tile: f"waters_{tile.ea_name.lower()}" for tile in sorted(wet)}

    def decks(context: TaskContext) -> list[Record]:
        # Every tile that a deck touches has it.
        found = {
            (slab.way, slab.part): slab
            for slab in tables.read_all(map(context.input, slabs.values()), Slab)
            if chunk in chunks_of(slab.geometry)
        }
        paths = {tile: context.input(name) for tile, name in grounds.items()}
        with Mosaic(paths, "uint8", classes.NO_DATA) as ground:
            return [deck_record(chunk, found[name], ground) for name in sorted(found)]

    def run(context: TaskContext) -> None:
        records = read_records(
            {each.split("_")[0]: context.input(each) for each in names}
            for names in sources.values()
        ).get(chunk, {name: [] for name in RECORDS})
        if furnished:
            records.setdefault("things", [])
        if slabs:
            records["decks"] = decks(context)
        if pools:
            paths = {tile: context.input(each) for tile, each in pools.items()}
            records["waters"] = water_records(chunk, paths)
        context.output(vector_key(build, chunk)).write_bytes(pack_vectors(records))

    return Task(
        name="bake-vectors",
        version="3",
        scope=build.scope,
        params={"chunk": list(chunk), "furnished": furnished},
        inputs={
            **{each: key for names in sources.values() for each, key in names.items()},
            **{each: slabs_key(name, tile) for tile, each in slabs.items()},
            **{each: classes.class_keys(name, tile)["classes"] for tile, each in grounds.items()},
            **{each: waters.waters_key(name, tile) for tile, each in pools.items()},
        },
        outputs=[vector_key(build, chunk)],
        run=run,
        modules=[
            classes,
            heights,
            tables,
            power,
            *([rasters] if slabs or pools else []),
            *([waters] if pools else []),
        ],
    )


def trees_chunk_task(build: Build, chunk: Chunk, tiles: Collection[Tile]) -> Task:
    """Bake a chunk's trees, given the source tiles that have some in it."""
    names = {tile.ea_name.lower(): tile for tile in sorted(tiles)}

    def run(context: TaskContext) -> None:
        found = [tables.read_trees(context.input(name)) for name in names]
        trees = {column: np.concatenate([each[column] for each in found]) for column in found[0]}
        here = tree_chunks(trees)[chunk]
        chosen = {column: values[here] for column, values in trees.items()}
        context.output(tree_key(build, chunk)).write_bytes(pack_trees(chunk, chosen))

    return Task(
        name="bake-trees",
        version="1",
        scope=build.scope,
        params={"chunk": list(chunk)},
        inputs={name: trees_key(build.reconstruction.name, tile) for name, tile in names.items()},
        outputs=[tree_key(build, chunk)],
        run=run,
        modules=[heights, tables],
    )
