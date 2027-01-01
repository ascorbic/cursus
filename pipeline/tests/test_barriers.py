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
    # Nor does what passes over it.
    assert spans(stretches(fence, replace(road, attrs={"bridge": True}))) == [(20, 120)]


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
    # A fence has to be off it too, but a path can go right beside one.
    fence = version("barrier.fence", LINE)
    assert shapely.get_coordinates(stretches(fence, nearer)[0].geometry)[:, 1].min() > 140_052
    path = version("way.path", [(0, 49.8), (160, 49.8)])
    assert set(shapely.get_coordinates(stretches(fence, path)[0].geometry)[:, 1]) == {140_050}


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
