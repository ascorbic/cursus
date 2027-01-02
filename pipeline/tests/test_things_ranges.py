import math
from dataclasses import replace
from typing import Any

import numpy as np
import pytest
import shapely
from test_barriers import CORNER, GROUND, version
from test_hedges import Canopy

from cursus_pipeline import tables
from cursus_pipeline.observe_osm import attributes, observations, roles
from cursus_pipeline.tables import Notes, Observation, Thing, Version
from cursus_pipeline.things import placed
from cursus_pipeline.things_ranges import TIMBERS, rings_of
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH


def lidar(*blocks: tuple[slice, slice, float]) -> Canopy:
    """Blocks by their rows from the south, their columns from the west and their heights."""
    samples = np.zeros((100, 160), dtype=np.float32)
    for rows, columns, height in blocks:
        samples[rows, columns] = height
    return Canopy(samples, CORNER[0] - AREA_EAST[0], CORNER[1] - AREA_NORTH[0])


def thing(
    class_: str, at: tuple[float, float], feature: str = "f", **attrs: str | float
) -> Version:
    made = version(f"thing.{class_}", [at])
    return replace(made, feature=feature, attrs=dict(attrs))


def danger(west: float, east: float) -> Observation:
    notes = Notes()
    element: dict[str, Any] = {
        "type": "way",
        "id": 1,
        "version": 1,
        "tags": {"landuse": "military", "military": "danger_area"},
        "nodes": [1, 2, 3, 4, 1],
        "geometry": [{"lat": 51.2, "lon": lon} for lon in (-1.9, -1.89, -1.88, -1.87)]
        + [{"lat": 51.2, "lon": -1.9}],
    }
    element["geometry"][2]["lat"] = 51.21
    (row,) = [
        each
        for each in observations({"way/1": element}, "2026-12-01", notes)
        if each.role == "landuse"
    ]
    box = shapely.box(CORNER[0] + west, CORNER[1] - 50, CORNER[0] + east, CORNER[1] + 200)
    return replace(row, geometry=box)


RANGE = danger(-50, 200)


def stand(
    *things: Version, lidar: Canopy | None = None, mapped: tuple[Observation, ...] = (RANGE,)
) -> dict[str, Thing]:
    found = placed(
        things,
        {"thing": things},
        [],
        GROUND,
        lidar,
        mapped=mapped,
    )
    return {each.feature: each for each in found}


def at(found: Thing) -> tuple[float, float]:
    return round(found.geometry.x - CORNER[0], 2), round(found.geometry.y - CORNER[1], 2)


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"historic": "tank"}, "hulk"),
        ({"historic": "memorial", "memorial": "tank"}, None),
        ({"military": "bunker", "bunker_type": "pillbox"}, "bunker"),
        ({"man_made": "flagpole"}, "flagpole"),
        ({"historic": "marker", "marker": "post", "material": "concrete"}, "marker_post"),
        ({"historic": "marker"}, None),
        ({"man_made": "storage_tank"}, None),
    ],
)
def test_what_is_a_thing_of_the_ranges(tags: dict[str, str], expected: str | None) -> None:
    found = [class_ for role, class_ in roles(tags) if role == "thing"]
    assert found == ([] if expected is None else [f"thing.{expected}"])
    if expected:
        tables.check_class("thing", found[0], "here")
        tables.check_attributes(attributes("thing", tags), "here")


def test_a_bunker_that_is_drawn_around_is_only_a_building() -> None:
    corners = [(-1.9, 51.2), (-1.8999, 51.2), (-1.8999, 51.2001), (-1.9, 51.2001), (-1.9, 51.2)]
    way = {
        "type": "way",
        "id": 1,
        "version": 1,
        "tags": {"building": "bunker", "military": "bunker", "bunker_type": "munitions"},
        "nodes": [1, 2, 3, 4, 1],
        "geometry": [{"lon": lon, "lat": lat} for lon, lat in corners],
    }
    found = observations({"way/1": way}, "2026-12-01", Notes())
    assert {each.role for each in found} == {"building", "landuse"}


def test_a_hulk_is_where_the_lidar_has_it() -> None:
    # 8 m from west to east, 4 m from south to north and 2.4 m high, a metre off its point.
    found = stand(thing("hulk", (70, 50)), lidar=lidar((slice(49, 53), slice(67, 75), 2.4)))["f"]
    assert at(found) == (71, 51)
    assert found.facing == pytest.approx(90) and found.facing_source == "measured"
    assert found.height == pytest.approx(2.4) and found.height_source == "measured"
    assert found.attrs == {"variant": "large"}


def test_a_small_hulk_is_told_from_a_large_one() -> None:
    found = stand(thing("hulk", (70, 50)), lidar=lidar((slice(47, 53), slice(69, 72), 1.5)))["f"]
    assert found.attrs == {"variant": "small"}
    assert found.facing == pytest.approx(0)


@pytest.mark.parametrize(
    "above",
    [
        None,
        lidar(),
        # Long grass, something small, and a lump that is too far off.
        lidar((slice(45, 55), slice(65, 75), 0.6)),
        lidar((slice(50, 52), slice(70, 72), 1.5)),
        lidar((slice(49, 53), slice(74, 82), 2.4)),
    ],
)
def test_no_hulk_without_a_lump(above: Canopy | None) -> None:
    assert stand(thing("hulk", (70, 50)), lidar=above) == {}


def test_a_vehicle_outside_a_danger_area_is_no_hulk() -> None:
    above = lidar((slice(49, 53), slice(67, 75), 2.4))
    assert stand(thing("hulk", (70, 50)), lidar=above, mapped=()) == {}
    assert stand(thing("hulk", (70, 50)), lidar=above, mapped=(danger(90, 200),)) == {}


def test_points_on_one_lump_are_one_hulk() -> None:
    above = lidar((slice(49, 53), slice(67, 75), 2.4), (slice(49, 53), slice(80, 88), 2.4))
    points = [
        thing("hulk", (68, 50), "a"),
        thing("hulk", (70, 51), "b"),
        thing("hulk", (84, 51), "c"),
    ]
    assert list(stand(*points, lidar=above)) == ["b", "c"]
    assert list(stand(*points[::-1], lidar=above)) == ["c", "b"]


def test_a_pillbox_is_as_big_as_its_lump() -> None:
    above = lidar((slice(48, 53), slice(68, 73), 2.1))
    found = stand(thing("bunker", (70, 50), variant="pillbox"), lidar=above)["f"]
    assert at(found) == (70.5, 50.5)
    assert found.facing is None
    assert found.height == pytest.approx(2.1)
    assert found.attrs == {"variant": "pillbox", "width": 564}


def test_a_bunker_beneath_the_ground_is_where_it_is_mapped() -> None:
    tags = {"military": "bunker", "bunker_type": "observation", "location": "underground"}
    (found,) = [attributes(role, tags) for role, _ in roles(tags) if role == "thing"]
    assert found == {"variant": "underground"}
    # A bush near by is not taken for it.
    above = lidar((slice(52, 56), slice(71, 75), 2.4))
    placed = stand(thing("bunker", (70, 50), variant="underground"), lidar=above)["f"]
    assert at(placed) == (70, 50)
    assert placed.attrs == {"variant": "underground"}
    assert (placed.height, placed.facing) == (None, None)


def test_a_point_that_is_called_a_building_is_only_a_bunker() -> None:
    node = {
        "type": "node",
        "id": 1,
        "version": 1,
        "lon": -1.9,
        "lat": 51.2,
        "tags": {"building": "bunker", "military": "bunker", "location": "underground"},
    }
    (row,) = observations({"node/1": node}, "2026-12-01", Notes())
    assert (row.obs_id, row.role, row.class_) == ("osm:node/1", "thing", "thing.bunker")


def test_other_bunkers_are_left_out() -> None:
    above = lidar((slice(48, 53), slice(68, 73), 2.1))
    assert stand(thing("bunker", (70, 50), variant="observation"), lidar=above) == {}
    assert stand(thing("bunker", (70, 50)), lidar=above) == {}


@pytest.mark.parametrize(("west", "warns"), [(20, True), (130, True), (140, False)])
def test_a_flagpole_warns_of_the_danger_area_that_it_is_beside(west: float, warns: bool) -> None:
    found = stand(thing("flagpole", (70, 50)), mapped=(danger(west, 400),))["f"]
    assert found.attrs == ({"variant": "warning", "variantSource": "inferred"} if warns else {})
    assert found.height is None


def oval(rings: int = TIMBERS.rings) -> list[tuple[float, float]]:
    places = []
    for ring in range(rings):
        size = 24 - 3.5 * ring
        for k in range(12):
            turn = k * math.pi / 6
            along, across = size * math.cos(turn), size * math.sin(turn) / TIMBERS.longer
            sine, cosine = (f(math.radians(TIMBERS.axis)) for f in (math.sin, math.cos))
            places.append(
                (70 + along * sine + across * cosine, 50 + along * cosine - across * sine)
            )
    return places


def test_posts_are_in_rings() -> None:
    assert rings_of(oval()) == [1 + k // 12 for k in range(72)]
    assert rings_of(oval(4)) is None
    assert rings_of(oval()[:1]) is None


def test_a_post_knows_its_ring() -> None:
    posts = [
        thing("marker_post", place, f"p{k:02}", material="concrete", height=0.4)
        for k, place in enumerate(oval())
    ]
    found = stand(*posts, mapped=())
    assert found["p00"].attrs == {"material": "concrete", "ring": 1}
    assert found["p71"].attrs == {"material": "concrete", "ring": 6}
    assert found["p00"].height == pytest.approx(0.4) and found["p00"].height_source == "mapped"
    assert stand(posts[0], mapped=())["p00"].attrs == {"material": "concrete"}
