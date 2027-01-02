"""Reading features and their roles out of Overpass responses."""

import json
from typing import Any

import pytest
import shapely
import synthetic

from cursus_pipeline import tables
from cursus_pipeline.observe_osm import (
    BUILDING_WALLS,
    ROOF_MATERIALS,
    attributes,
    giving_way,
    is_proposed,
    observations,
    observe_task,
    painted_at,
    roles,
    table_key,
)
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tables import Notes, Observation
from cursus_pipeline.tasks import run_task
from cursus_pipeline.tiles import Tile

EAST, WEST = synthetic.EAST, synthetic.WEST


@pytest.fixture
def observed(local: LocalStore) -> dict[tuple[Tile, str], list[Observation]]:
    """Both tables of both tiles of the synthetic world."""
    store = LayeredStore(local)
    for tile, body in synthetic.responses().items():
        synthetic.put(local, synthetic.osm_key(tile), json.dumps(body).encode())
    found = {}
    for tile in (WEST, EAST):
        run_task(observe_task(synthetic.SNAPSHOT, tile, [WEST, EAST]), store)
        for table in ("observations", "touches"):
            path = local.path(table_key("osm", synthetic.SNAPSHOT, tile, table))
            found[tile, table] = tables.read(path, Observation)
    return found


def test_committed_responses_are_what_the_layout_gives() -> None:
    for tile, body in synthetic.responses().items():
        committed = (synthetic.FIXTURE / synthetic.osm_key(tile)).read_text()
        assert json.loads(committed) == body, "run tests/synthetic.py"


def test_each_element_is_owned_once_and_has_a_row_for_each_role(
    observed: dict[tuple[Tile, str], list[Observation]],
) -> None:
    west, east = (
        [
            (row.obs_id.removeprefix("osm:").removeprefix("way/"), row.role)
            for row in observed[tile, "observations"]
        ]
        for tile in (WEST, EAST)
    )
    assert west == [
        ("node/800091", "structure"), ("node/800091", "thing"),
        ("node/800092", "structure"), ("node/800092", "thing"),
        ("node/9066", "thing"), ("node/9067", "thing"),
        ("9002", "way"), ("9005", "way"), ("9010", "building"), ("9030", "wood"),
        ("9071", "barrier"), ("9095", "line"),
    ]  # fmt: skip
    assert east == [
        ("node/800093", "structure"), ("node/800093", "thing"),
        ("node/9065", "barrier"), ("node/9068", "structure"), ("node/9068", "thing"),
        ("9001", "way"), ("9003", "way"), ("9004", "way"),
        ("9020", "landuse"), ("9020", "site"), ("9021", "site"), ("9022", "site"),
        ("9061", "barrier"), ("9080", "water"),
    ]  # fmt: skip


def test_touches_reach_into_the_margin_and_hold_whole_rows(
    observed: dict[tuple[Tile, str], list[Observation]],
) -> None:
    near = {row.obs_id: row for row in observed[EAST, "touches"]}
    # The tunnel is the west tile's. The footpath is 60 m away, and the cottage 118 m.
    assert {"osm:way/9001", "osm:way/9002", "osm:way/9005"} <= near.keys()
    assert "osm:way/9010" not in near
    (tunnel,) = (row for row in observed[WEST, "observations"] if row.obs_id == "osm:way/9005")
    assert near["osm:way/9005"] == tunnel
    assert tunnel.owner_tile == WEST.ea_name


def test_positions_and_nodes(observed: dict[tuple[Tile, str], list[Observation]]) -> None:
    (track,) = (row for row in observed[EAST, "observations"] if row.obs_id == "osm:way/9001")
    assert [node.id for node in track.nodes] == [f"osm:node/80000{end}" for end in range(1, 6)]
    for node, number in zip(track.nodes, range(1, 6), strict=True):
        x, y = synthetic.NODES[number]
        # The source gives seven decimal places of a degree.
        assert node.easting == pytest.approx(synthetic.CORNER[0] + x, abs=0.02)
        assert node.northing == pytest.approx(synthetic.CORNER[1] + y, abs=0.02)
    assert track.attrs == {"name": "Invented Track", "grade": 3, "value": "highway=track"}
    assert (track.observed_from, track.observed_basis) == (None, "unknown")


def element(number: int, tags: dict[str, str], **rest: Any) -> dict[str, Any]:  # noqa: ANN401
    return {"type": "way", "id": number, "version": 1, "tags": tags, **rest}


def path(*points: tuple[float, float]) -> list[dict[str, float]]:
    return [{"lat": 51.17 + y / 1000, "lon": -1.8 + x / 1000} for x, y in points]


def test_pylons_and_poles_are_observed_as_points() -> None:
    def at(number: int, tags: dict[str, str]) -> dict[str, Any]:
        place = {"lat": 51.17, "lon": -1.8 + number / 1000}
        return {"type": "node", "id": number, "version": 1, "tags": tags, **place}

    found = list(
        observations(
            {
                "node/1": at(1, {"power": "tower"}),
                "node/2": at(2, {"man_made": "mast", "height": "65"}),
                "node/3": at(3, {"power": "pole", "highway": "street_lamp"}),
                # Neither is tall and thin.
                "node/4": at(4, {"power": "transformer"}),
                "node/5": at(5, {"man_made": "silo"}),
            },
            "2026-12-01",
            Notes(),
        )
    )
    # Some of them are places too, which say what a building is used for.
    rows = [row for row in found if row.role == "structure"]
    assert [(row.role, row.class_, row.attrs.get("height")) for row in rows] == [
        ("structure", "structure.pylon", None),
        ("structure", "structure.mast", 65),
        ("structure", "structure.pole", None),
    ]
    assert rows[1].attrs["value"] == "man_made=mast"
    assert {row.geometry.geom_type for row in rows} == {"Point"}


def test_relations_become_polygons_with_holes() -> None:
    outer = path((0, 0), (4, 0), (4, 4)), path((4, 4), (0, 4), (0, 0))
    hole = path((1, 1), (2, 1), (2, 2), (1, 2), (1, 1))
    members = [
        *({"type": "way", "ref": 1, "role": "outer", "geometry": each} for each in outer),
        {"type": "way", "ref": 2, "role": "inner", "geometry": hole},
    ]
    relation = element(5, {"natural": "wood"}, members=members) | {"type": "relation"}
    (row,) = observations({"relation/5": relation}, "2026-12-01", Notes())
    assert isinstance(row.geometry, shapely.Polygon)
    assert len(row.geometry.interiors) == 1


def test_what_has_no_usable_shape_is_counted() -> None:
    line = {"geometry": path((0, 0), (1, 0), (1, 1)), "nodes": [1, 2, 3]}
    notes = Notes()
    found = observations({"way/1": element(1, {"building": "yes"}, **line)}, "2026-12-01", notes)
    assert not list(found)
    assert notes.counts["building without a usable shape"] == 1


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"building": "no", "highway": "track"}, [("way", "way.track")]),
        ({"natural": "stone"}, [("site", "site.stone")]),
        ({"historic": "memorial"}, [("site", "site.monument")]),
        ({"waterway": "river"}, [("water", "water.line")]),
        (
            {"building": "yes", "military": "bunker"},
            [("building", "building"), ("landuse", "landuse"), ("thing", "thing.bunker")],
        ),
        ({"barrier": "fence"}, [("barrier", "barrier.fence")]),
        (
            {"barrier": "hedge", "landuse": "farmland"},
            [("barrier", "barrier.hedge"), ("landuse", "landuse")],
        ),
        # A hedge drawn as an area has no middle line.
        ({"barrier": "hedge", "area": "yes"}, []),
        ({"barrier": "stile"}, [("barrier", "barrier.gate")]),
        ({"barrier": "bollard"}, [("thing", "thing.bollard")]),
    ],
)
def test_roles(tags: dict[str, str], expected: list[tuple[str, str]]) -> None:
    assert list(roles(tags)) == expected


def test_proposed() -> None:
    assert is_proposed({"highway": "proposed", "proposed": "trunk"})
    # The land is there, whatever is planned for it.
    assert not is_proposed({"landuse": "meadow", "proposed:building": "yes"})


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({}, {}),
        ({"lanes": "2", "maxspeed": "40 mph"}, {"lanes": 2, "speed_limit": 40}),
        # Kilometres an hour, and more than one number, are not guessed at.
        ({"lanes": "2;3", "maxspeed": "50"}, {}),
        ({"lane_markings": "no", "junction": "roundabout"},
         {"lane_markings": False, "roundabout": True}),
        ({"lane_markings": "yes"}, {}),
        ({"width": "3.7 m"}, {"width": 3.7}),
        ({"width": "12'6\""}, {}),
        ({"overtaking": "no"}, {"centre_line": "double"}),
        ({"overtaking": "yes"}, {}),
        ({"sidewalk": "both"}, {"sidewalk": "both"}),
        ({"sidewalk": "left"}, {"sidewalk": "left"}),
        ({"sidewalk": "no"}, {"sidewalk": "no"}),
        # One that is a way of its own is not a part of the road.
        ({"sidewalk": "separate"}, {"sidewalk": "no"}),
        ({"sidewalk:left": "separate", "sidewalk:right": "yes"}, {"sidewalk": "right"}),
        ({"sidewalk:both": "yes"}, {"sidewalk": "both"}),
    ],
)  # fmt: skip
def test_what_a_road_is_like(tags: dict[str, str], expected: dict[str, object]) -> None:
    found = attributes("way", {"highway": "tertiary", **tags})
    assert found == {"value": "highway=tertiary", **expected}


@pytest.mark.parametrize(
    ("at", "direction", "expected"),
    [
        (1, "backward", {"mark_start": "double"}),
        (3, "forward", {"mark_end": "double"}),
        (3, None, {"mark_end": "double"}),
        # It is for what comes up to the far end, which is too far away to be the junction.
        (1, "forward", {}),
        (2, None, {}),
    ],
)
def test_which_end_of_a_road_gives_way(
    at: int, direction: str | None, expected: dict[str, object]
) -> None:
    """Its nodes are at 0, 11, 111, 211 and 222 m along it, going north."""
    places = [{"lat": 51.2 + metres / 111_200, "lon": -1.9} for metres in (0, 11, 111, 211, 222)]
    way = {"nodes": [1, 2, 3, 4, 5], "geometry": places}
    tags = {"highway": "give_way"} | ({"direction": direction} if direction else {})
    elements = {f"node/{at + 1}": {"tags": tags}, "node/1": {"tags": {"highway": "crossing"}}}
    assert giving_way(way, elements) == expected


def test_the_mini_roundabouts_along_a_road() -> None:
    way = {"nodes": [1, 2, 3, 1], "geometry": [{"lat": 51.2, "lon": -1.9}] * 4}
    mini = {"tags": {"highway": "mini_roundabout", "direction": "clockwise"}}
    found = painted_at(way, {"node/1": mini, "node/2": {"tags": {}}, "node/3": mini})
    assert found == {"mini_roundabouts": "osm:node/1 osm:node/3"}
    assert painted_at(way, {}) == {}


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"building": "yes"}, {"value": "building=yes"}),
        ({"building": "yes", "amenity": "place_of_worship"}, {"value": "amenity=place_of_worship"}),
        ({"building": "church", "amenity": "place_of_worship"}, {"value": "building=church"}),
        ({"building": "house", "building:material": "brick;wood", "roof:material": "roof_tiles"},
         {"value": "building=house", "wall_mapped": "brick", "cover_mapped": "tile"}),
        # There is no word for these, so nothing is said.
        ({"building": "house", "building:material": "wattle", "roof:material": "eternit"},
         {"value": "building=house"}),
        ({"building": "house", "building:material": "limestone"},
         {"value": "building=house", "wall_mapped": "stone"}),
    ],
)  # fmt: skip
def test_what_a_building_is_like(tags: dict[str, str], expected: dict[str, object]) -> None:
    assert attributes("building", tags) == expected


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"wall": "dry_stone"}, "stone"),
        ({"material": "flint"}, "flint"),
        ({"wall": "gabion"}, None),
    ],
)
def test_what_a_wall_in_a_field_is_made_of(tags: dict[str, str], expected: str | None) -> None:
    """Its words are not those of the walls of buildings."""
    assert attributes("barrier", {"barrier": "wall", **tags}).get("material") == expected


def test_every_material_has_a_word_that_is_known() -> None:
    assert set(BUILDING_WALLS.values()) <= set(tables.WALLS)
    assert set(ROOF_MATERIALS.values()) <= set(tables.COVERS)
