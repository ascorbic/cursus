"""Where ways join, and where they only cross."""

from typing import Any

import shapely
from test_versions import observed

from cursus_pipeline.tables import Node, Version
from cursus_pipeline.waygraph import build

PLACES = {
    "a": (414_900, 142_000),
    "b": (415_000, 142_000),
    "c": (415_100, 142_000),
    "d": (415_050, 142_100),
    "e": (415_050, 141_900),
}


def way(number: int, names: str, **attrs: Any) -> Version:  # noqa: ANN401
    nodes = tuple(Node(name, *PLACES[name]) for name in names)
    line = shapely.LineString([PLACES[name] for name in names])
    return observed(number, role="way", class_="way.track", geometry=line, nodes=nodes, attrs=attrs)


def test_ways_join_only_where_they_share_a_node() -> None:
    along, joining, over = way(1, "abc"), way(2, "bd"), way(3, "de", bridge=True, layer=1)
    nodes, edges = build([along, joining, over])
    assert {node.node: node.degree for node in nodes} == {"a": 1, "b": 3, "c": 1, "d": 2, "e": 1}
    ends = {(edge.way, edge.part): (edge.from_node, edge.to_node) for edge in edges}
    assert ends == {
        (along.feature, 0): ("a", "b"),
        (along.feature, 1): ("b", "c"),
        (joining.feature, 0): ("b", "d"),
        # It crosses the first way between b and c, and nothing joins there.
        (over.feature, 0): ("d", "e"),
    }
    (bridge,) = (edge for edge in edges if edge.way == over.feature)
    assert (bridge.bridge, bridge.layer, bridge.one_way) == (True, 1, "no")


def test_a_way_that_meets_itself() -> None:
    nodes, edges = build([way(1, "abcb")])
    assert [(edge.from_node, edge.to_node) for edge in edges] == [("a", "b"), ("b", "b")]
    assert {node.node: node.degree for node in nodes} == {"a": 1, "b": 3}
