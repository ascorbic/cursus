import math
from dataclasses import replace

import numpy as np
import pytest
import shapely

from cursus_pipeline import signs
from cursus_pipeline.signs import Camera, Group, Plate, Reading, Road, Sighting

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


def reading(what: str = "road sign", *numbers: str, **other: str) -> Reading:
    values = {"side": "front", "confidence": "high"} | other
    plates = tuple(Plate(number, "a sign", "") for number in numbers)
    return Reading(what, values["side"], plates, 10, 20, values["confidence"])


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


def test_groups_that_are_almost_in_one_place_are_merged() -> None:
    some = [sighting(f"p{n}", (1.0, n), (5.0, 40.0, 1.0)) for n in (0.0, 8.0, 16.0)]
    found = signs.merged([Group(5, 40, some[:2]), Group(6, 41, some[2:]), Group(20, 40, [])], 2.5)
    assert [len(each.sightings) for each in found] == [3, 0]


def test_views_take_both_sides_of_a_sign() -> None:
    sign = (5.0, 40.0, 1.0)
    views = [sighting(f"s{n}", (1.0, n), sign) for n in (10.0, 20.0, 26.0, 30.0)]
    other = [sighting("north", (1.0, 52.0), sign)]
    chosen = signs.choose_views(Group(5, 40, views + other), defaultdict_of(1000.0), most=3)
    assert len({each.photo for each in chosen}) == 3
    assert chosen[0].photo == "s30.0"
    assert chosen[1].photo == "north"


def defaultdict_of(value: float) -> dict[str, float]:
    return {name: value for name in ("s10.0", "s20.0", "s26.0", "s30.0", "north")}


def test_a_crop_is_square_and_stays_in_the_photograph() -> None:
    crop = signs.crop_for("p", (0.9, 0.0, 1.0, 0.1), 2000, 1000, 336, room=2.0)
    assert (crop.right, crop.top) == (1.0, 0.0)
    assert (crop.right - crop.left) * 2000 == pytest.approx((crop.bottom - crop.top) * 1000)
    assert crop.across(0) == crop.left
    assert crop.across(336) == pytest.approx(1.0)
    small = signs.crop_for("p", (0.5, 0.5, 0.51, 0.51), 2000, 1000, 336, least=90)
    assert (small.right - small.left) * 2000 == pytest.approx(90)


def test_a_sign_in_the_carriageway_goes_to_the_verge_on_its_own_side() -> None:
    x, y, moved = signs.verge([NORTHWARD], 1.0, 50.0)
    assert (x, y) == pytest.approx((3 + signs.VERGE, 50))
    assert moved == pytest.approx(2 + signs.VERGE)
    assert signs.verge([NORTHWARD], -1.0, 50.0)[0] == pytest.approx(-3 - signs.VERGE)
    assert signs.verge([NORTHWARD], 6.0, 50.0) == (6.0, 50.0, 0.0)
    assert signs.verge([NORTHWARD], 1.0, 50.0, on_island=True) == (1.0, 50.0, 0.0)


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


def test_readings_that_cannot_be_one_sign() -> None:
    limit, stop = reading("road sign", "670"), reading("road sign", "601.1")
    assert signs.likeness(limit, limit, same_side=True) == 1
    assert signs.likeness(limit, stop, same_side=True) == 0
    # From the other side of the post another sign may be seen.
    assert signs.likeness(limit, stop, same_side=False) > 0


def test_a_route_follows_the_roads() -> None:
    lines = [
        shapely.LineString([(0, 0), (0, 50), (0, 100)]),
        shapely.LineString([(0, 50), (80, 50)]),
        shapely.LineString([(0, 100), (80, 100), (80, 50)]),
    ]
    assert signs.route(lines, (1, 1), (81, 51)).length == pytest.approx(130)
    with pytest.raises(ValueError, match="no road joins"):
        signs.route([*lines, shapely.LineString([(500, 0), (600, 0)])], (0, 0), (600, 0))


KNOWN = {"670", "671", "602"}.__contains__


@pytest.mark.parametrize(
    ("readings", "why"),
    [
        ([reading("road sign", "670"), reading("road sign", "670")], None),
        # One view missed the plate that the other has.
        ([reading("road sign", "670", "671"), reading("road sign", "670")], None),
        ([reading("road sign", "670"), reading("road sign", "602")], "disagree about the diagram"),
        ([reading("road sign", "670"), reading("notice")], "disagree about what it is"),
        ([reading("road sign", "9999")], "not in the list"),
        ([reading("road sign")], "without a diagram number"),
        ([reading("road sign", "670", confidence="low")], "low confidence"),
        ([reading("road sign", "602", side="back")], "only from behind"),
        ([reading("road sign", "670"), reading("not a sign")], "as many do not"),
        ([reading("not a sign"), reading("not a sign")], None),
        ([reading("not a sign", confidence="low")], "unsure that it is nothing"),
        ([reading("notice"), reading("notice")], None),
    ],
)
def test_what_a_larger_model_reads_again(readings: list[Reading], why: str | None) -> None:
    found = signs.uncertain(readings, KNOWN)
    assert found is None if why is None else found is not None and why in found


def test_a_larger_model_says_what_it_is_and_the_smaller_one_where() -> None:
    small = reading("road sign", confidence="low")
    larger = reading("road sign", "670")
    larger = replace(larger, left=50, right=60, confidence="medium")
    found = signs.corrected(small, [larger])
    assert found is not None
    assert (found.plates, found.left, found.right, found.own) == (larger.plates, 10, 20, False)
    assert signs.corrected(small, []) == small
    # A guess that does not fit is dropped, but one that it was sure of may be another sign.
    assert signs.corrected(reading("road sign", "602", confidence="low"), [larger]) is None
    sure = reading("road sign", "602")
    assert signs.corrected(sure, [larger]) == sure
