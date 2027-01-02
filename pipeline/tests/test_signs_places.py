"""Where a sign can stand, where name plates are, and what is said of doubtful signs."""

import csv
import math
from collections.abc import Sequence
from dataclasses import asdict, replace
from pathlib import Path
from typing import Any, cast

import numpy as np
import pytest
import shapely

from cursus_pipeline import signs_fingers, signs_plates_survey, signs_survey
from cursus_pipeline import signs_plates as plates
from cursus_pipeline import signs_review as review
from cursus_pipeline.signs import Camera, Crop, Road, Sighting
from cursus_pipeline.signs_fingers import Right
from cursus_pipeline.signs_plates import Mouth, Seen
from cursus_pipeline.signs_survey import Face, SurveyError, Work
from cursus_pipeline.signs_verge import CLEAR, Array, Ground, edge_in
from cursus_pipeline.tables import Bound, Node, Version

NORTHWARD = Road("main", shapely.LineString([(0, 0), (0, 200)]), 6.0)


def test_the_edge_of_the_tarmac_is_where_it_turns_bright() -> None:
    out = np.arange(0, 9, 0.5)
    assert edge_in(out, np.where(out < 3.6, 20.0, 100.0), 3.0) == pytest.approx(3.75, abs=0.3)
    assert edge_in(out, np.full(len(out), 50.0), 3.0) is None
    assert edge_in(out, np.where(out < 7, 20.0, 100.0), 3.0) is None


def test_a_sign_in_the_road_goes_to_the_measured_edge_on_its_own_side() -> None:
    plain = Ground([NORTHWARD]).stand(1.0, 50.0)
    assert (plain.was_in, plain.measured) == ("the carriageway", False)
    assert plain.east == pytest.approx(3 + CLEAR, abs=0.3)

    def strength(points: Array) -> Array:
        return np.where(np.abs(points[:, 0]) < 4.0, 20.0, 100.0)

    wide = Ground([NORTHWARD], strength=strength).stand(-1.0, 50.0)
    assert wide.measured
    assert -4.0 - CLEAR - 0.8 < wide.east < -3.9 - CLEAR + 0.3


def test_a_sign_on_the_verge_or_on_an_island_stays() -> None:
    ground = Ground([NORTHWARD])
    assert ground.stand(6.0, 50.0).moved == 0
    assert ground.stand(0.0, 50.0, on_island=True).moved == 0


def test_a_sign_is_not_put_in_a_building_a_hedge_or_water() -> None:
    house, hedge = shapely.box(3, 40, 9, 51), shapely.box(3, 51, 4.2, 53)

    def classes(points: Array) -> Array:
        return np.where(points[:, 1] > 54, 5.0, 9.0)

    ground = Ground([NORTHWARD], buildings=[house], hedges=[hedge], classes=classes)
    found = ground.stand(5.0, 49.0)
    place = shapely.Point(found.east, found.north)
    assert found.was_in == "a building"
    assert found.free
    assert house.distance(place) >= 0.3
    assert hedge.distance(place) >= 0.3
    assert found.north <= 54
    assert found.east >= 3 + CLEAR


MOUTH = Mouth("Mill Lane", 0, 0, 0.0, 2.5, 3.0, "High Street", ("High Street", "Mill Lane"))


def test_plates_are_looked_for_at_both_corners_of_a_street() -> None:
    (left, north), (right, _) = MOUTH.corners()
    assert left == pytest.approx(-4)
    assert right == pytest.approx(4)
    assert north == pytest.approx(5)


@pytest.mark.parametrize(
    ("read", "kind", "name"),
    [
        ("MILL LANE", "match", "Mill Lane"),
        ("Mill Ln", "match", "Mill Lane"),
        ("MILLS LANE", "spelling", "Mill Lane"),
        ("... LANE", "unknown", ""),
        ("MILL...", "part", "Mill Lane"),
        ("CHURCH WALK", "unknown", ""),
    ],
)
def test_a_plate_is_checked_against_the_map(read: str, kind: str, name: str) -> None:
    assert plates.match(read, MOUTH.near) == plates.Match(kind, name)


def test_saint_and_street() -> None:
    assert plates.plain("St. John\u2019s St") == "saint johns street"


def test_a_plate_seen_from_two_mouths_is_one() -> None:
    def record(east: float, kind: str, photo: str) -> dict[str, object]:
        photographs = [{"id": photo}]
        return {
            "street": "Mill Lane", "match": kind, "views": 1, "at": [east, 0.0],
            "photographs": photographs,
        }  # fmt: skip

    found = plates.once([record(0, "part", "a"), record(9, "match", "b"), record(60, "match", "c")])
    assert [(each["at"][0], each["views"]) for each in found] == [(9, 2), (60, 1)]


def test_verdicts_are_put_into_a_survey(tmp_path: Path) -> None:
    signs = [
        {"type": "Feature", "geometry": None, "properties": {"id": name, "status": "check"}}
        for name in ("R1", "R2", "R3", "R4")
    ]
    table = tmp_path / "verdicts.csv"
    with table.open("w", newline="") as out:
        rows = csv.writer(out)
        rows.writerow(review.COLUMNS)
        for name, verdict, note in (("R1", "y", ""), ("R2", "r", ""), ("R3", "w", "a 40")):
            rows.writerow([1, 1, f"road/{name}", "", "", "", "", "", "", verdict, note])
    kept, counts = review.apply_verdicts(signs, table, "road")
    assert [(each["properties"]["id"], each["properties"]["status"]) for each in kept] == [
        ("R1", "accepted"),
        ("R3", "check"),
        ("R4", "check"),
    ]
    assert kept[1]["properties"]["note"] == "a 40"
    assert counts["right"] == 1
    assert math.isclose(sum(counts.values()), 3)


def survey_of_two_drives(folder: Path) -> Work:
    """A survey with three crops, `a1` and `a2` of one drive and `b1` of another."""
    work = Work(folder)
    cameras = [Camera(n, n[0], 0, 0, -20, 400, 400, (1, 0, 0), (0, 0, 0)) for n in "abc"]
    photos = [asdict(replace(each, sequence=s)) for each, s in zip(cameras, "xxy", strict=True)]
    work.write("photographs", {"cameras": photos})
    names = zip(("a1", "a2", "b1"), "abc", strict=True)
    work.write("crops", {n: asdict(Crop(photo, 0.4, 0.4, 0.5, 0.5, 40)) for n, photo in names})
    return work


def test_a_sheet_shows_each_face_first(tmp_path: Path) -> None:
    work = survey_of_two_drives(tmp_path)
    record = {"faces": [{"crops": ["a1", "a2"]}, {"crops": ["b1"]}]}
    assert review.best_crops(work, record, 2) == ["a1", "b1"]
    assert review.best_crops(work, record) == ["a1", "b1", "a2"]


def test_sheets_do_not_replace_verdicts(tmp_path: Path) -> None:
    Image = pytest.importorskip("PIL.Image")
    work = survey_of_two_drives(tmp_path)
    (tmp_path / "crops").mkdir()
    for name in ("a1", "a2", "b1"):
        Image.new("RGB", (40, 40)).save(tmp_path / "crops" / f"{name}.jpg")
    face = {"seen": "front", "facing": 0, "plates": [], "crops": ["a1", "b1"]}
    signs = [
        {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [3.0, 50.0]},
            "properties": {
                "id": name, "status": "check", "drives": 2, "faces": [face], "doubts": doubts,
            },
        }
        for name, doubts in (("R007", []), ("R009", ["may be R007 again"]))
    ]  # fmt: skip
    part = review.Part("road", work, signs, [NORTHWARD])
    assert review.sheets(tmp_path / "review", [part]) == (2, [2])
    table = tmp_path / "review" / "verdicts.csv"
    rows = list(csv.DictReader(table.read_text().splitlines()))
    assert [row["doubts"] for row in rows] == ["", "may be 1 again"]
    assert len(rows[0]["photographs"].split()) == 2
    table.write_text(table.read_text().replace(",,\n", ",y,\n"))
    with pytest.raises(SurveyError, match="has verdicts"):
        review.sheets(tmp_path / "review", [part])


def test_a_picture_says_which_side_of_the_car_the_sign_was() -> None:
    camera = Camera("a", "d", 0, 0, 0, 400, 400, None, (0, 0, 0), travel=math.pi)
    # A full sphere whose middle looks at the ground is no matter: only the side is looked at.
    crop = Crop("a", 0.2, 0.4, 0.3, 0.5, 40)
    looks = camera.ray(0.25, 0.45)[0]
    side = "left" if math.sin(looks - math.pi) < 0 else "right"
    assert review.label_for(camera, crop, "B").endswith(f"car goes S\nsign on the car's {side}")
    assert review.wider(crop, 400, 400) == (40, 120, 160, 240)


def road(name: str, class_: str, *points: tuple[float, float]) -> Version:
    nodes = tuple(Node(f"osm:node/{x:g},{y:g}", x, y) for x, y in points)
    return Version(
        feature=name,
        version="observed",
        revision="1",
        basis="observed",
        valid_from=Bound("unknown"),
        valid_to=Bound("unknown"),
        observed_from=None,
        observed_to=None,
        state="intact",
        confidence="mapped",
        patched_by=(),
        owner_tile="SU0045",
        kind="way",
        class_=class_,
        geometry=shapely.LineString(points),
        nodes=nodes,
        evidence=(f"osm:way/{name}",),
        attrs={"name": name},
    )


def right(name: str, kind: str, *points: tuple[float, float]) -> Right:
    return Right(f"osm:way/{name}", kind, tuple(f"osm:node/{x:g},{y:g}" for x, y in points), points)


MAIN = road("Main Road", "way.road.major", (0, -100), (0, 0), (0, 100))


def test_fingers_are_looked_for_where_a_right_of_way_leaves_a_road() -> None:
    ends = right("1", "footpath", (0, 0), (50, 0))
    crosses = right("2", "byway", (-50, 100), (0, 100), (50, 100))
    far = right("3", "footpath", (500, 0), (600, 0))
    found = signs_fingers.finger_places([ends, crosses, far], [MAIN])
    assert [(each.name, each.north, round(math.degrees(each.into))) for each in found] == [
        ("footpath", 0, 90),
        ("byway", 100, -90),
        ("byway", 100, 90),
    ]
    # A track that the map says no more of is looked at too.
    track = road("4", "way.track", (0, 0), (-50, 0))
    assert [each.name for each in signs_fingers.finger_places([], [MAIN, track])] == ["track"]
    # One that is the road itself leaves it nowhere.
    along = right("Main Road", "byway", (0, -100), (0, 0), (0, 100))
    assert signs_fingers.finger_places([along], [MAIN]) == []


def test_give_way_signs_are_looked_for_where_a_road_ends_on_another() -> None:
    lane = road("Lane", "way.road.minor", (0, 0), (-80, 0))
    [found] = signs_fingers.give_way_places([MAIN, lane])
    assert (found.east, found.north, found.other) == (0, 0, "Main Road")
    assert math.degrees(found.into) == pytest.approx(-90)


def test_a_finger_says_only_what_was_read_on_it() -> None:
    assert signs_fingers.kind_read({"kind": "byway", "text": "BYWAY"}) == "byway"
    assert signs_fingers.kind_read({"kind": "footpath", "text": "..."}) == "unreadable"


def test_rights_of_way_are_taken_from_the_map() -> None:
    line = [{"lon": -1.9, "lat": 51.2}, {"lon": -1.901, "lat": 51.2}]
    way = {"type": "way", "id": 7, "nodes": [1, 2], "geometry": line}
    path = way | {"tags": {"highway": "path", "designation": "restricted_byway"}}
    found = signs_fingers.rights_of([path, path, way | {"id": 8, "tags": {"highway": "path"}}])
    assert [(each.id, each.kind, each.nodes) for each in found] == [
        ("osm:way/7", "restricted byway", ("osm:node/1", "osm:node/2"))
    ]


def test_the_kind_of_a_finger_needs_two_views() -> None:
    def seen(photo: str, text: str) -> Seen:
        answer = {
            "kind": "byway", "text": text, "arms": 1, "material": "wood", "left": 0, "right": 9,
        }  # fmt: skip
        return Seen(photo, 0.0, 0.0, -20.0, answer)

    cameras = {
        name: Camera(name, "d", 0, 0, -20, 9, 9, (1, 0, 0), (0, 0, 0)) for name in ("a", "b")
    }
    records = signs_plates_survey.FINGERS.records
    [once] = records(MOUTH, [seen("a", "BYWAY"), seen("b", "...")], cameras, 2)
    assert (once["kind"], once["text"]) == ("unreadable", "")
    [twice] = records(MOUTH, [seen("a", "BYWAY"), seen("b", "BYWAY")], cameras, 2)
    assert (twice["kind"], twice["text"], twice["views"]) == ("byway", "BYWAY", 2)


class OneLook:
    """What drives read of a sign 1 m high at 3, 50, of which each took one photograph."""

    def __init__(self, looks: dict[str, tuple[str, float, str]]) -> None:
        self.kinds = {name: kind for name, (_, _, kind) in looks.items()}
        self.seen, self.bearings, self.sizes = {}, {}, {}
        for name, (drive, north, _) in looks.items():
            way, away = math.atan2(3, 50 - north), math.hypot(3, 50 - north)
            camera = Camera(name, drive, 0, 0, north, 1000, 500, (1, 0, 0), (0, 0, 0))
            self.seen[name] = Sighting(
                name, drive, 0, north, way, 0.0, 1 / away, (0.4, 0.4, 0.5, 0.5), name
            )
            self.bearings[name] = (camera, way)
            self.sizes[name] = signs_survey.resolution(camera) / away

    def likeness(self, one: Sequence[str], other: Sequence[str]) -> float:
        return float({self.kinds[name] for name in one} == {self.kinds[name] for name in other})


def test_single_photographs_of_two_drives_that_read_the_same_make_a_sign() -> None:
    looks = {"a": ("x", 30.0, "stop"), "b": ("y", 38.0, "stop"), "c": ("z", 34.0, "bend")}
    survey = cast(Any, OneLook(looks))
    [face] = signs_survey.crossed(survey, ["a", "b", "c"], survey.bearings)
    assert (sorted(face.names), face.drives) == (["a", "b"], ["x", "y"])
    # Two photographs of one drive were already tried, and are no second witness.
    twice = cast(Any, OneLook({"a": ("x", 30.0, "stop"), "b": ("x", 38.0, "stop")}))
    assert signs_survey.crossed(twice, ["a", "b"], twice.bearings) == []


def test_a_single_photograph_of_another_drive_bears_out_a_sign() -> None:
    looks = {"a": ("x", 30.0, "stop"), "b": ("x", 38.0, "stop"), "c": ("y", 34.0, "stop")}
    survey = cast(Any, OneLook(looks))
    face = Face(["a", "b"], ["x"], (3.0, 50.0, 1.0, 2))
    assert signs_survey.confirmed(survey, [face], ["c"], survey.bearings) == [face]
    assert (face.names, face.drives) == (["a", "b", "c"], ["x", "y"])
    # With two signs alike in that direction, there is no telling which one it was.
    pair = [Face(["a"], ["x"], (3.0, 50.0, 1.0, 1)), Face(["b"], ["x"], (3.0, 51.0, 1.0, 1))]
    assert signs_survey.confirmed(survey, pair, ["c"], survey.bearings) == []
