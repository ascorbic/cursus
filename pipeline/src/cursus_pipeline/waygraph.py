"""The way graph of a reconstruction: where its ways join.

It is built once for the whole area, because whether a node is a junction depends on ways from any
tile, and then cut into a piece for each tile with the edges of the ways that the tile owns.
"""

from collections import Counter
from collections.abc import Iterable, Sequence
from itertools import pairwise

import shapely

from cursus_pipeline import tables, way_widths
from cursus_pipeline.tables import GraphEdge, GraphNode, Node, Version
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import Tile
from cursus_pipeline.versions import feature_key
from cursus_pipeline.way_widths import WIDTHS, Widths, width_of


def graph_key(reconstruction: str, table: str, tile: Tile | None = None) -> str:
    """Where the `nodes` or `edges` are, of the whole area or of one tile."""
    within = f"work/reconstruct/reconstruction={reconstruction}/graph"
    return f"{within}/{f'tile={tile.ea_name}' if tile else 'area'}/{table}.parquet"


def build(
    ways: Iterable[Version], widths: Widths = WIDTHS
) -> tuple[list[GraphNode], list[GraphEdge]]:
    """Cut ways at every node that they share, and at their ends.

    Two ways that cross without sharing a node do not join, whatever their shapes.
    """
    ordered = sorted(ways, key=lambda each: each.feature)
    uses = Counter(node.id for way in ordered for node in way.nodes)
    edges = []
    for way in ordered:
        last = len(way.nodes) - 1
        cuts = [
            index for index, node in enumerate(way.nodes) if index in (0, last) or uses[node.id] > 1
        ]
        for part, (start, end) in enumerate(pairwise(cuts)):
            edge = _edge(way, part, way.nodes[start : end + 1], widths)
            # A way that names the same node twice running goes nowhere between them.
            if edge.length > 0:
                edges.append(edge)
    degrees = Counter(name for edge in edges for name in (edge.from_node, edge.to_node))
    places = {node.id: node for edge in edges for node in (edge.nodes[0], edge.nodes[-1])}
    nodes = [
        GraphNode(name, places[name].easting, places[name].northing, degree)
        for name, degree in sorted(degrees.items())
    ]
    return nodes, edges


def _edge(way: Version, part: int, nodes: Sequence[Node], widths: Widths) -> GraphEdge:
    line = shapely.LineString([(node.easting, node.northing) for node in nodes])
    attrs = way.attrs

    def text(name: str) -> str | None:
        value = attrs.get(name)
        return None if value is None else str(value)

    return GraphEdge(
        way=way.feature,
        part=part,
        from_node=nodes[0].id,
        to_node=nodes[-1].id,
        class_=way.class_,
        one_way=text("one_way") or "no",
        access=text("access"),
        surface=text("surface"),
        bridge=bool(attrs.get("bridge")),
        tunnel=bool(attrs.get("tunnel")),
        layer=int(attrs.get("layer") or 0),
        width=width_of(way, widths),
        length=line.length,
        nodes=tuple(nodes),
        geometry=line,
        owner_tile=way.owner_tile,
    )


def graph_task(reconstruction: str, tiles: Sequence[Tile], widths: Widths = WIDTHS) -> Task:
    def run(context: TaskContext) -> dict[str, Json]:
        ways = tables.read_all((context.input(tile.ea_name.lower()) for tile in tiles), Version)
        nodes, edges = build(ways, widths)
        _write(context, None, nodes, edges)
        for tile in tiles:
            owned = [edge for edge in edges if edge.owner_tile == tile.ea_name]
            ends = {name for edge in owned for name in (edge.from_node, edge.to_node)}
            _write(context, tile, [node for node in nodes if node.node in ends], owned)
        return {"nodes": len(nodes), "edges": len(edges)}

    def _write(
        context: TaskContext, tile: Tile | None, nodes: list[GraphNode], edges: list[GraphEdge]
    ) -> None:
        tables.write(context.output(graph_key(reconstruction, "nodes", tile)), GraphNode, nodes)
        tables.write(context.output(graph_key(reconstruction, "edges", tile)), GraphEdge, edges)

    return Task(
        name="reconstruct-graph",
        version="1",
        scope={"reconstruction": reconstruction},
        params={"widths": dict(widths)},
        inputs={
            tile.ea_name.lower(): feature_key(reconstruction, "way", tile, "features")
            for tile in tiles
        },
        outputs=[
            graph_key(reconstruction, table, tile)
            for tile in (None, *tiles)
            for table in ("nodes", "edges")
        ],
        run=run,
        modules=[tables, way_widths],
    )
