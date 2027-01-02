from dataclasses import replace

import numpy as np
import pytest
import shapely
from test_barriers import CORNER, version
from test_power import flat, raster

from cursus_pipeline import power, tables, vectors, wires
from cursus_pipeline.observe_osm import attributes, observations, roles
from cursus_pipeline.power import LAYOUTS
from cursus_pipeline.tables import Held, Node, Notes, Version
from cursus_pipeline.thing_families import Around
from cursus_pipeline.things_power import place
from cursus_pipeline.tiles import parse_tile
from cursus_pipeline.way_widths import WIDTHS

TILE = parse_tile("SU14SW")
GROUND = raster(flat(100, (60, 600)))


def support(number: int, east: float, class_: str = "power_pole", **attrs: object) -> Version:
    return replace(
        version(f"thing.{class_}", [(east, 30)], **attrs),  # type: ignore[arg-type]
        feature=f"f_{number}",
        evidence=(f"osm:node/{number}",),
    )


def line(easts: list[float], **attrs: object) -> Version:
    nodes = tuple(
        Node(f"osm:node/{k}", CORNER[0] + east, CORNER[1] + 30) for k, east in enumerate(easts)
    )
    return replace(
        version("line.power", [(east, 30) for east in easts], **attrs),  # type: ignore[arg-type]
        nodes=nodes,
    )


def hung(one: Version, *standing: Version, canopy: np.ndarray | None = None):  # type: ignore[no-untyped-def]  # noqa: ANN201
    above = raster(flat(0.0, (60, 600)) if canopy is None else canopy)
    return wires.hung(TILE, [one], standing, GROUND, above)


def test_lines_and_supports_are_observed() -> None:
    tags = {"power": "minor_line", "voltage": "33000;11000", "cables": "6"}
    assert list(roles(tags)) == [("line", "line.power")]
    found = attributes("line", tags)
    assert found == {"voltage": "33000;11000", "cables": 6}
    tables.check_class("line", "line.power", "here")
    tables.check_attributes(found, "here")
    pole = {"power": "pole", "transformer": "distribution", "poles": "bipole"}
    assert [role for role, _ in roles(pole)] == ["structure", "thing"]
    tables.check_attributes(attributes("thing", pole), "here")


def test_a_line_keeps_its_nodes() -> None:
    way = {
        "type": "way", "id": 7, "version": 1, "nodes": [1, 2], "tags": {"power": "line"},
        "geometry": [{"lat": 51.17, "lon": -1.85}, {"lat": 51.171, "lon": -1.85}],
    }  # fmt: skip
    (found,) = observations({"way/7": way}, "2026-12-01", Notes())
    assert found.role == "line"
    assert [each.id for each in found.nodes] == ["osm:node/1", "osm:node/2"]


def test_a_line_goes_on_past_a_node_that_is_no_support() -> None:
    found, held = hung(
        line([10, 60, 110, 200], voltage="11000"), support(0, 10), support(2, 110), support(3, 200)
    )
    assert [each.span.part for each in found] == [0, 1]
    assert [each.refused for each in found] == [None, None]
    assert len(held) == 3


def test_a_pylon_stands_where_lidar_has_it_and_its_wires_with_it() -> None:
    canopy = flat(0.0, (60, 600))
    canopy[28:33, 104:109] = 25.5
    found, held = hung(
        line([10, 100, 190], voltage="132000", cables=6),
        support(0, 10, "pylon"), support(1, 100, "pylon"), support(2, 190, "pylon"),
        canopy=canopy,
    )  # fmt: skip
    _, seen = held["osm:node/1"]
    assert seen.easting == pytest.approx(CORNER[0] + 106.5)
    assert (seen.height, seen.height_source) == (25.5, "measured")
    assert found[0].span.end.easting == found[1].span.start.easting == seen.easting


def test_only_spans_with_their_middle_in_the_tile_are_its_own() -> None:
    corner = TILE.bounds[2] - CORNER[0]
    one = line([corner - 100, corner - 20, corner + 60, corner + 140], voltage="11000")
    standing = [
        support(k, east)
        for k, east in enumerate((corner - 100, corner - 20, corner + 60, corner + 140))
    ]
    ground = raster(flat(100, (60, 5_400)))
    found, _ = wires.hung(TILE, [one], standing, ground, None)
    # The middle of the second span is on the other side of the edge.
    assert [each.span.part for each in found] == [0]


def test_wires_are_published_in_runs() -> None:
    one = line([10, 100, 190, 280], voltage="11000")
    found, _ = hung(one, *(support(k, east) for k, east in enumerate((10, 100, 190, 280))))
    rows = [wires._wire(each, one, TILE) for each in found]
    ((_, record),) = vectors.wire_records(rows)
    assert record["layout"] == "11"
    assert len(record["ends"]) == 4
    assert len(record["sags"]) == 3
    assert record["ends"][0][3:] == [900, 1, 920]
    assert [end[4] for end in record["ends"]] == [1, 0, 0, 1]
    # One that is left out parts those on each side of it.
    gap = [rows[0], replace(rows[1], refused="a support is missing"), rows[2]]
    assert [each["part"] for _, each in vectors.wire_records(gap)] == [0, 2]


def around(*things: Version, held: Held | None = None, **more: object) -> Around:
    known: dict[str, object] = {
        "ways": (), "lines": (), "stretches": (), "buildings": (), "mapped": (), "widths": WIDTHS,
        "ground": lambda *_: 100.0, "above": lambda *_: None, "terrain": GROUND,
        "canopy": raster(flat(0.0, (60, 600))),
    }  # fmt: skip
    return Around(
        things=things,
        held={held.feature: held} if held else {},
        **{**known, **more},  # type: ignore[arg-type]
    )


def test_a_pole_is_placed_as_its_wires_have_it() -> None:
    held = Held(
        "f_1", 9.7, "inferred", 0.0,
        {"carries": "11", "facing": 90.0, "stay": 269.96, "strain": True, "branch": 180.0},
        shapely.Point(CORNER[0] + 100, CORNER[1] + 30), "SU1040",
    )  # fmt: skip
    pole = support(1, 100)
    found = place(pole, around(held=held))
    assert found is not None
    assert (found.height, found.facing) == (9.7, 90)
    assert found.attrs == {"carries": "11", "stay": 2700, "strain": True, "branch": 1800}
    # There is no room for the foot of its stay in a building.
    shed = version("building", [(90, 20)])
    shed = replace(
        shed,
        geometry=shapely.box(*(CORNER[0] + 92, CORNER[1] + 25), *(CORNER[0] + 98, CORNER[1] + 35)),
    )
    cramped = place(pole, around(held=held, buildings=(shed,)))
    assert cramped is not None
    assert "stay" not in cramped.attrs


def test_a_mast_is_as_high_as_lidar_shows() -> None:
    canopy = flat(0.0, (60, 600))
    canopy[30, 101] = 39.5
    mast = support(1, 100, "tower", height=65, variant="lattice")
    found = place(mast, around(canopy=raster(canopy)))
    assert found is not None
    assert (found.height, found.height_source) == (39.5, "measured")
    unseen = place(mast, around())
    assert unseen is not None
    assert (unseen.height, unseen.height_source) == (65, "mapped")


def test_aerials_on_a_pylon_are_no_mast() -> None:
    assert place(support(1, 100, "mast"), around(support(2, 104, "pylon"))) is None
    assert place(support(1, 100, "mast"), around(support(2, 120, "pylon"))) is not None


def test_every_layout_has_its_supports_higher_than_its_lowest_wire() -> None:
    for name, layout in LAYOUTS.items():
        lowest = max(below for _, below in layout.tips) + max(layout.string, 0)
        assert layout.height - lowest > layout.clearance, name
        assert layout.height < layout.highest
    assert power.ORDER[0] == "400"
