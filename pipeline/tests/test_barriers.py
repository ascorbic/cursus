from dataclasses import replace

import numpy as np
import pytest
import shapely
from test_hedges import Canopy

from cursus_pipeline import vectors
from cursus_pipeline.barriers import raised
from cursus_pipeline.heights import ORIGIN_EAST, ORIGIN_NORTH
from cursus_pipeline.rasters import Mosaic
from cursus_pipeline.tables import Barrier, Version
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH
from cursus_pipeline.trees import DETECTION, in_hedges
from cursus_pipeline.vectors import CHUNK_SIZE, barrier_records
from cursus_pipeline.versions import UNKNOWN

CORNER = (410_000, 140_000)
LINE = [(20.0, 50.0), (120.0, 50.0)]


def version(
    class_: str, points: list[tuple[float, float]], basis: str = "observed", **attrs: object
) -> Version:
    places = [(CORNER[0] + x, CORNER[1] + y) for x, y in points]
    return Version(
        feature=f"f_{class_}", version="observed", revision="", basis=basis, valid_from=UNKNOWN,
        valid_to=UNKNOWN, observed_from=None, observed_to=None, kind=class_.split(".")[0],
        class_=class_, state="intact", attrs=attrs, nodes=(),  # type: ignore[arg-type]
        geometry=shapely.Point(places[0]) if len(places) == 1 else shapely.LineString(places),
        evidence=(), confidence="mapped", patched_by=(), owner_tile="SU1040",
    )  # fmt: skip


def raster(rise: float = 0.0, height: float = 0.0) -> Canopy:
    """A slope from west to east, or a hedge along the line."""
    samples = np.zeros((100, 160), dtype=np.float32)
    samples += 80 + rise * np.arange(160) if rise else 0
    if height:
        samples[49:51, 20:120] = height
    return Canopy(samples, CORNER[0] - AREA_EAST[0], CORNER[1] - AREA_NORTH[0])


GROUND = raster(rise=0.1)


def stretches(barrier: Version, *others: Version, canopy: Mosaic | None = None) -> list[Barrier]:
    ways = [each for each in others if each.kind == "way"]
    gates = [each for each in others if each.kind == "barrier"]
    return list(raised(barrier, ways, gates, GROUND, canopy))


def spans(found: list[Barrier]) -> list[tuple[float, float]]:
    return [
        (round(west - CORNER[0], 1), round(east - CORNER[0], 1))
        for west, _, east, _ in (each.geometry.bounds for each in found)
    ]


def test_it_follows_the_ground() -> None:
    (fence,) = stretches(version("barrier.fence", LINE))
    points = shapely.get_coordinates(fence.geometry)
    assert np.hypot(*np.diff(points, axis=0).T).max() <= 4
    # A sample is at the middle of its square.
    expected = 80 + 0.1 * (points[:, 0] - CORNER[0] - 0.5)
    assert fence.grounds == pytest.approx(expected.tolist(), abs=1e-3)
    assert set(fence.heights) == {1.2} and fence.height_source == "inferred"


def test_openings() -> None:
    fence = version("barrier.fence", LINE)
    # A road is 5.5 m wide, and has half a metre on each side.
    road = version("way.road.minor", [(50, 0), (50, 90)])
    assert spans(stretches(fence, road)) == [(20, 46.8), (53.2, 120)]
    # One that crosses at an angle needs a wider gap.
    slanted = version("way.road.minor", [(10, 10), (90, 90)])
    ((_, start), (end, _)) = spans(stretches(fence, slanted))
    assert end - start == pytest.approx(6.5 * 2**0.5, abs=0.2)
    # A track that is drawn along it, on one side and then the other, does not take it away.
    along = version("way.track", [(0, 49.4), (60, 50.4), (100, 49.4), (160, 50)])
    ((start, end),) = spans(stretches(fence, along))
    assert (start, end) == pytest.approx((20, 120), abs=0.2)
    # What goes through a tunnel is under it.
    assert spans(stretches(fence, replace(road, attrs={"tunnel": True}))) == [(20, 120)]


def overlap(found: list[Barrier], way: Version, width: float) -> float:
    """Square metres of barrier on the surface of a way."""
    surface = way.geometry.buffer(width / 2, cap_style="flat")
    bodies = [
        shapely.LineString([a, b]).buffer(min(wide) / 2, cap_style="flat")
        for each in found
        for a, b, *wide in zip(
            each.geometry.coords,
            each.geometry.coords[1:],
            each.widths,
            each.widths[1:],
            strict=False,
        )
    ]
    return float(sum(body.intersection(surface).area for body in bodies))


def test_nothing_crosses_a_bridge() -> None:
    """Lidar takes the parapets of a bridge, and what grows beside it, for a hedge across it."""
    bridge = version("way.road.major", [(70, 42), (70, 58)], bridge=True)
    found = replace(version("barrier.hedge", LINE, width=2.0), confidence="inferred")
    hedge = stretches(found, bridge)
    ((_, start), (end, _)) = spans(hedge)
    # The road is 7.5 m wide, with 3 m beside it where nothing that was found is a hedge.
    assert start <= 70 - 3.75 - 3 and end >= 70 + 3.75 + 3
    assert end - start < 17
    # One that is mapped goes up to the edge of it.
    mapped = stretches(version("barrier.fence", LINE), bridge)
    ((_, start), (end, _)) = spans(mapped)
    assert (start, end) == pytest.approx((66.2, 73.8), abs=0.4)
    # And one that runs beside it, on the bank, goes too.
    along = version("way.road.major", [(40, 45), (100, 45)], bridge=True)
    assert all(east <= 41 or west >= 99 for west, east in spans(stretches(found, along)))


@pytest.mark.parametrize(
    ("class_", "width"), [("way.path", 1.5), ("way.track", 3), ("way.road.service", 4)]
)
def test_nothing_is_on_a_way_that_runs_into_it_at_a_sharp_angle(class_: str, width: float) -> None:
    """Too sharp to be let through as one that crosses, so what is on it has to be cut."""
    way = version(class_, [(0, 42), (70, 50), (150, 59)])
    for barrier in (version("barrier.hedge", LINE, width=3.0), version("barrier.fence", LINE)):
        found = stretches(barrier, way)
        assert overlap(found, way, width) < 0.3
        # Most of it is still there.
        assert sum(each.geometry.length for each in found) > 55
        for each in found:
            count = len(each.geometry.coords)
            assert len(each.widths) == len(each.heights) == len(each.grounds) == count
        assert [each.part for each in found] == list(range(len(found)))


def test_a_path_along_a_hedge_is_not_inside_it() -> None:
    hedge = version("barrier.hedge", LINE, width=4.0)
    path = version("way.path", [(0, 49.5), (160, 49.6)])
    (moved,) = stretches(hedge, path)
    assert overlap([moved], path, 1.5) < 0.1
    assert moved.geometry.length == pytest.approx(100, abs=1)


def test_nothing_stands_on_a_road() -> None:
    """Lidar shows the branches over a road, so the middle of a hedge is found too near to it."""
    hedge = version("barrier.hedge", LINE, width=2.0)
    road = version("way.road.minor", [(0, 46.5), (160, 46.5)])
    (moved,) = stretches(hedge, road)
    points = shapely.get_coordinates(moved.geometry)
    # The road reaches to 49.25, and there is 0.3 m of verge.
    assert points[:, 1] - CORNER[1] - np.array(moved.widths) / 2 == pytest.approx(49.55)
    assert moved.widths == pytest.approx([2.0] * len(points))
    # Nearer still, it is moved as far as it may be, and is then narrower.
    nearer = version("way.road.minor", [(0, 49), (160, 49)])
    (narrow,) = stretches(replace(hedge, attrs={"width": 3.0}), nearer)
    assert set(np.round(shapely.get_coordinates(narrow.geometry)[:, 1] - CORNER[1], 6)) == {53}
    assert narrow.widths == pytest.approx([2 * (53 - 49 - 2.75 - 0.3)] * len(narrow.widths))
    # In the middle of it there is no room.
    assert stretches(hedge, version("way.road.major", [(0, 49.9), (160, 49.9)])) == []
    # A fence has to be off it too, and off a path.
    fence = version("barrier.fence", LINE)
    assert shapely.get_coordinates(stretches(fence, nearer)[0].geometry)[:, 1].min() > 140_052
    path = version("way.path", [(0, 49.8), (160, 49.8)])
    beside = shapely.get_coordinates(stretches(fence, path)[0].geometry)[:, 1] - CORNER[1]
    assert beside == pytest.approx(49.8 + 0.75 + 0.3 + 0.05)


def test_a_hedge_is_kept_off_a_track_that_is_drawn_along_it() -> None:
    hedge = version("barrier.hedge", LINE, width=2.0)
    # Mostly to the south of it, in two ways that join, and for a while to the north.
    track = [
        version("way.track", [(0, 49), (70, 48.8)]),
        replace(version("way.track", [(70, 48.8), (90, 50.4), (160, 49.2)]), feature="f_2"),
    ]
    (moved,) = stretches(hedge, *track)
    surface = shapely.union_all([each.geometry for each in track]).buffer(1.5)
    body = shapely.LineString(moved.geometry).buffer(0.95, cap_style="flat")
    assert body.intersection(surface).area < 0.5
    # All of it is on one side, and none is left out.
    assert shapely.get_coordinates(moved.geometry)[:, 1].min() > CORNER[1] + 51
    assert moved.geometry.length == pytest.approx(100, abs=1)
    # One that is clear of it, or that only ends at it, leaves it alone.
    for other in ([(0.0, 46.0), (160.0, 46.0)], [(60.0, 20.0), (60.0, 49.9)]):
        (still,) = stretches(hedge, version("way.track", other))
        assert set(shapely.get_coordinates(still.geometry)[:, 1]) == {CORNER[1] + 50}


def test_gates() -> None:
    fence = version("barrier.fence", LINE)
    gate = version("barrier.gate", [(70, 51)], value="barrier=gate")
    assert spans(stretches(fence, gate)) == [(20, 68.2), (71.8, 120)]
    stile = version("barrier.gate", [(70, 50)], value="barrier=stile")
    assert spans(stretches(fence, stile)) == [(20, 69.4), (70.6, 120)]
    other = version("barrier.gate", [(70, 60)], value="barrier=gate")
    assert spans(stretches(fence, other)) == [(20, 120)]


def test_heights() -> None:
    hedge = version("barrier.hedge", LINE, height=3.0, width=2.0)
    (seen,) = stretches(hedge, canopy=raster(height=2.2))
    assert seen.height_source == "measured"
    assert np.median(seen.heights) == pytest.approx(2.2, abs=0.05)
    # Cut down since, or too low to be seen: the source is believed.
    (unseen,) = stretches(hedge, canopy=raster())
    assert (unseen.height_source, set(unseen.heights)) == ("mapped", {3.0})
    # Where nothing may be measured, nothing is. An authored height is never overruled.
    assert stretches(hedge)[0].height_source == "mapped"
    drawn = replace(hedge, basis="asserted")
    assert stretches(drawn, canopy=raster(height=2.2))[0].height_source == "authored"
    wall = version("barrier.wall", LINE)
    assert stretches(wall, canopy=raster(height=2.2))[0].height_source == "inferred"


def test_pieces_of_chunks_meet_exactly() -> None:
    edge = ORIGIN_EAST + 25 * CHUNK_SIZE
    north = ORIGIN_NORTH + 5 * CHUNK_SIZE + 300
    barrier = Barrier(
        feature="f_1", part=0, class_="barrier.hedge", name=None, state="intact",
        version="observed", confidence="inferred", form=None, material=None,
        height_source="measured", grounds=(100.0, 104.0), heights=(2.0, 3.0), widths=(1.5, 1.9),
        geometry=shapely.LineString([(edge - 1, north), (edge + 3, north + 4)]),
        owner_tile="SU1040",
    )  # fmt: skip
    (west, first), (east, second) = barrier_records(barrier)
    assert (west.x, east.x) == (24, 25)
    assert first["line"][-1] == [CHUNK_SIZE * 100, 30_100, 10_100]
    assert second["line"][0] == [0, 30_100, 10_100]
    assert first["heights"][-1] == second["heights"][0] == 225
    assert first["widths"][-1] == second["widths"][0] == 160
    records = vectors.chunk_records([], [], [], [], [barrier, replace(barrier, part=1)])
    parts = [each["part"] for chunk in sorted(records) for each in records[chunk]["barriers"]]
    assert sorted(parts) == [0, 1, 2, 3]


def test_the_top_of_a_hedge_is_no_tree() -> None:
    hedge = version("barrier.hedge", LINE, height=2.4, width=2.0)
    east = CORNER[0] + np.array([40.0, 60.0, 80.0, 90.0])
    north = CORNER[1] + np.array([50.5, 50.5, 54.0, 50.5])
    # One that stands well above it is a tree, and so is a low one beside it.
    tall = np.array([3.2, 7.0, 3.2, 3.5])
    assert in_hedges((east, north, tall), [hedge], DETECTION).tolist() == [True, False, False, True]
    fence = version("barrier.fence", LINE)
    assert not in_hedges((east, north, tall), [fence], DETECTION).any()


def test_it_goes_by_the_width_of_each_road_and_not_of_its_class() -> None:
    """A trunk road is wider than others of its class, and a width on the map comes before both."""
    fence = version("barrier.fence", LINE)
    for attrs, width in (({"value": "highway=trunk"}, 7.8), ({"width": 11.0}, 11.0)):
        beside = version("way.road.major", [(0, 47), (160, 47)], **attrs)
        (moved,) = stretches(fence, beside)
        off = shapely.get_coordinates(moved.geometry)[:, 1] - CORNER[1] - 47
        assert off.min() >= width / 2
        bridge = version("way.road.major", [(70, 42), (70, 58)], bridge=True, **attrs)
        ((_, start), (end, _)) = spans(stretches(fence, bridge))
        # It is looked at every 0.25 m, on each side.
        assert width - 0.1 <= end - start <= width + 0.7
        assert overlap(stretches(fence, bridge), bridge, width) < 0.05


def test_a_road_leaves_two_hedges_and_no_crumbs() -> None:
    found = replace(version("barrier.hedge", LINE), confidence="inferred")
    road = version("way.road.unclassified", [(112.0, 0.0), (112.0, 100.0)])
    across = version("way.road.unclassified", [(70.0, 0.0), (70.0, 100.0)])
    left = spans(stretches(found, road, across))
    assert len(left) == 2
    assert left[0][0] == 20
    assert all(east - west >= 10 for west, east in left)
    # What somebody mapped is there, however little of it is left.
    assert len(spans(stretches(version("barrier.hedge", LINE), road, across))) == 3
