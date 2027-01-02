import math
from dataclasses import replace

import numpy as np
import pytest
import shapely

from cursus_pipeline import signs
from cursus_pipeline.signs import Camera, Group, Road, Sighting, Track

NORTHWARD = Road("main", shapely.LineString([(0, 0), (0, 200)]), 6.0)


def camera(
    east: float = 0.0,
    north: float = 0.0,
    heading: float = 0.0,
    name: str = "p",
    sequence: str = "drive",
    captured: int = 0,
    lens: tuple[float, float, float] | None = (0.5, 0.0, 0.0),
) -> Camera:
    """A level camera that looks along a heading, in degrees from north."""
    turn = math.radians(heading)
    # Rows are the camera's right, down and forward, in east, north and up.
    matrix = np.array(
        [
            [math.cos(turn), -math.sin(turn), 0],
            [0, 0, -1],
            [math.sin(turn), math.cos(turn), 0],
        ]
    )
    angle = math.acos((np.trace(matrix) - 1) / 2)
    axis = np.array(
        [
            matrix[2, 1] - matrix[1, 2],
            matrix[0, 2] - matrix[2, 0],
            matrix[1, 0] - matrix[0, 1],
        ]
    )
    vector = axis / (2 * math.sin(angle)) * angle
    return Camera(
        name,
        sequence,
        captured,
        east,
        north,
        1000,
        500,
        lens,
        (float(vector[0]), float(vector[1]), float(vector[2])),
    )


def sighting(photo: str, at: tuple[float, float], sign: tuple[float, float, float]) -> Sighting:
    """A sign 1 m high, whose middle is so far above the camera, seen from a place."""
    east, north, above = sign
    away = math.dist(at, (east, north))
    bearing = math.atan2(east - at[0], north - at[1]) % (2 * math.pi)
    return Sighting(
        photo, photo, *at, bearing, math.atan2(above, away), 1 / away, (0.4, 0.4, 0.5, 0.5)
    )


@pytest.mark.parametrize("heading", [20.0, 90.0, 250.0])
def test_bearing_of_a_point_in_a_photograph(heading: float) -> None:
    level = camera(heading=heading)
    bearing, elevation = level.ray(0.5, 0.5)
    assert math.degrees(bearing) == pytest.approx(heading)
    assert elevation == pytest.approx(0, abs=1e-9)
    # With a focal length of half the width, the edge of the picture is 45 degrees off.
    assert math.degrees(level.ray(1.0, 0.5)[0]) == pytest.approx((heading + 45) % 360)
    assert math.degrees(level.ray(0.5, 0.0)[1]) == pytest.approx(math.degrees(math.atan(0.5)))


def test_bearing_undoes_the_distortion_of_the_lens() -> None:
    bent = camera(heading=90, lens=(0.5, -0.2, 0.03))
    square = 0.6**2
    across = 0.5 + 0.6 * (1 - 0.2 * square + 0.03 * square**2) * 0.5
    expected = 90 + math.degrees(math.atan(0.6))
    assert math.degrees(bent.ray(across, 0.5)[0]) == pytest.approx(expected, abs=1e-4)


def test_bearing_in_a_photograph_that_looks_all_round() -> None:
    everywhere = camera(heading=90, lens=None)
    assert math.degrees(everywhere.ray(0.75, 0.5)[0]) == pytest.approx(180)


def test_bearing_is_from_grid_north() -> None:
    off = replace(camera(heading=90), convergence=math.radians(0.2))
    assert math.degrees(off.ray(0.5, 0.5)[0]) == pytest.approx(89.8)


def test_bearings_cross_at_the_sign_and_one_bad_one_hardly_moves_it() -> None:
    east = np.array([0.0, 0.0, 0.0, 0.0, 0.0])
    north = np.array([0.0, 10.0, 20.0, 30.0, 60.0])
    bearing = np.arctan2(5.0 - east, 40.0 - north)
    x, y, errors, spread = signs.cross(east, north, bearing)
    assert (x, y) == pytest.approx((5, 40), abs=1e-6)
    assert np.abs(errors).max() < 1e-6
    assert 0 < spread < 5
    bearing[1] += math.radians(20)
    x, y, _, _ = signs.cross(east, north, bearing)
    assert math.dist((x, y), (5, 40)) < 2


def test_cameras_are_put_in_the_lane_of_the_way_they_went() -> None:
    drive = [camera(9, 20 + 10 * i, name=str(i), captured=i, sequence="up") for i in range(4)] + [
        camera(-7, 80 - 10 * i, name=str(i), captured=i, sequence="down") for i in range(4)
    ]
    moved = signs.in_lane(drive, [NORTHWARD])
    lane = min(signs.LANE, NORTHWARD.width / 4)
    for each in moved:
        # The left of the road, which is west going north and east going south.
        assert each.east == pytest.approx(-lane if each.sequence == "up" else lane)
        assert math.cos(each.travel or 0.0) == pytest.approx(1 if each.sequence == "up" else -1)
    far = [replace(each, east=each.east + 100) for each in drive]
    assert signs.in_lane(far, [NORTHWARD]) == far


def test_boxes_on_one_post_are_joined_and_those_beside_are_not() -> None:
    sign, plate, beside = (0.4, 0.2, 0.5, 0.3), (0.41, 0.32, 0.49, 0.36), (0.6, 0.2, 0.7, 0.3)
    assert sorted(signs.assemblies([sign, plate, beside])) == [(0.4, 0.2, 0.5, 0.36), beside]


def test_sightings_of_two_signs_make_two_groups() -> None:
    near, far = (5.0, 40.0, 1.0), (-5.0, 48.0, 1.0)
    seen = [
        sighting(f"p{north}", (1.0, north), sign)
        for north in (0.0, 8.0, 16.0, 24.0)
        for sign in (near, far)
    ]
    groups, alone = signs.group(seen)
    assert not alone
    assert sorted((round(g.east), round(g.north), len(g.sightings)) for g in groups) == [
        (-5, 48, 4),
        (5, 40, 4),
    ]


def test_a_sighting_that_nothing_agrees_with_is_left_alone() -> None:
    seen = [sighting(f"p{north}", (1.0, north), (5.0, 40.0, 1.0)) for north in (0.0, 8.0, 16.0)]
    odd = sighting("odd", (1.0, 0.0), (-20.0, 10.0, 6.0))
    groups, alone = signs.group([*seen, odd])
    assert len(groups) == 1
    assert alone == [odd]


def test_a_crop_is_square_and_stays_in_the_photograph() -> None:
    crop = signs.crop_for("p", (0.9, 0.0, 1.0, 0.1), 2000, 1000, 336, room=2.0)
    assert (crop.right, crop.top) == (1.0, 0.0)
    assert (crop.right - crop.left) * 2000 == pytest.approx((crop.bottom - crop.top) * 1000)
    assert crop.across(0) == crop.left
    assert crop.across(336) == pytest.approx(1.0)
    small = signs.crop_for("p", (0.5, 0.5, 0.51, 0.51), 2000, 1000, 336, least=90)
    assert (small.right - small.left) * 2000 == pytest.approx(90)


def test_a_sign_faces_along_its_road() -> None:
    assert signs.faces(math.radians(170), [NORTHWARD], 5, 50) == 180
    assert signs.faces(math.radians(15), [NORTHWARD], 5, 50) == 0
    assert signs.faces(math.radians(270), [NORTHWARD], 5, 50) == 270


def test_signs_and_the_slip_of_each_drive_are_solved_together() -> None:
    truth = {0: (5.0, 40.0), 1: (-5.0, 55.0), 2: (6.0, 75.0), 3: (-6.0, 90.0)}
    rows = []
    for drive, slip, way in (
        ("up", 6.0, 1),
        ("down", 6.0, -1),
        ("good", 0.0, 1),
        ("back", 0.0, -1),
    ):
        for north in range(0, 130, 6):
            true = (-1.5 * way, float(north))
            at = camera(true[0], true[1] - slip * way, name=f"{drive}{north}", sequence=drive)
            at = replace(at, travel=0.0 if way > 0 else math.pi)
            for number, (x, y) in truth.items():
                if 5 < (y - true[1]) * way < 45:
                    rows.append((number, at, math.atan2(x - true[0], y - true[1])))
    found = signs.settle(rows)
    for number, place in truth.items():
        assert math.dist(found.places[number][:2], place) < 1.0
        assert found.places[number][2] >= signs.LEAST_ERROR
    lagging = next(each for _, each, _ in rows if each.sequence == "down")
    assert found.mended(lagging).north < lagging.north - 3


def test_one_bearing_gives_no_place() -> None:
    assert not signs.settle([(0, camera(), 0.5)]).places


def test_a_route_follows_the_roads() -> None:
    lines = [
        shapely.LineString([(0, 0), (0, 50), (0, 100)]),
        shapely.LineString([(0, 50), (80, 50)]),
        shapely.LineString([(0, 100), (80, 100), (80, 50)]),
    ]
    assert signs.route(lines, (1, 1), (81, 51)).length == pytest.approx(130)
    with pytest.raises(ValueError, match="no road joins"):
        signs.route([*lines, shapely.LineString([(500, 0), (600, 0)])], (0, 0), (600, 0))


def track(drive: str, east: float, north: float, looked: float = 0.0) -> Track:
    """Something beside a road that goes north."""
    return Track(drive, east, north, math.radians(looked), 0.0, (f"{drive}{east}{north}",))


def same(one: Track, other: Track) -> float:
    return 1.0


def test_what_two_drives_put_a_little_apart_is_one_sign() -> None:
    seen = [track("a", 5, 40), track("b", 5.5, 47), track("c", 4.5, 36)]
    assert [sorted(each) for each in signs.link(seen, same, 12)] == [[0, 1, 2]]
    assert len(signs.link(seen, lambda a, b: 0.0, 12)) == 3
    # It is not one if the drives put it on opposite sides of the road.
    assert len(signs.link([track("a", 5, 40), track("b", -5, 40)], same, 12)) == 2


def test_what_one_drive_saw_in_two_places_is_two_signs() -> None:
    seen = [track("a", 5, 40), track("a", 5, 49), track("b", 5, 42), track("b", 5, 51)]
    assert signs.link(seen, same, 12) == [[0, 2], [1, 3]]


def test_the_two_sides_of_a_post_are_one_record() -> None:
    sides = [track("a", 5, 40), track("b", 5, 52, looked=180), track("c", 5, 90, looked=180)]
    nothing = [False, False, False]
    assert signs.posts(sides, nothing, lambda i, j: False) == [[0], [1], [2]]
    assert signs.posts(sides, nothing, lambda i, j: True) == [[0, 1], [2]]


def test_views_are_the_largest_and_from_apart() -> None:
    sign = (5.0, 40.0, 1.0)
    views = [sighting(f"s{n}", (1.0, n), sign) for n in (10.0, 20.0, 29.0, 30.0)]
    chosen = signs.choose_views(Group(5, 40, views), {v.photo: 1000.0 for v in views}, most=2)
    assert chosen[0].photo == "s30.0"
    assert chosen[1].photo != "s29.0"


def test_few_good_drives_are_chosen_that_look_both_ways() -> None:
    def drive(name: str, way: int, captured: int, astray: float) -> list[Camera]:
        return [
            replace(
                camera(0, n, 1 if way > 0 else 181, f"{name}{n}", name, captured),
                travel=0.0 if way > 0 else math.pi,
                astray=astray,
                width=2000,
            )
            for n in range(0, 200, 10)
        ]

    now, year = 1_700_000_000_000, 31_560_000_000
    drives = [
        *drive("good", 1, now, 1),
        *drive("back", -1, now, 1),
        *[each for i in range(9) for each in drive(f"poor{i}", 1, now - 8 * year, 9)],
    ]
    assert set(signs.choose_drives(drives, [NORTHWARD.line])) == {"good", "back"}
