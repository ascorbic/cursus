"""Way profiles, on small invented surfaces."""

from collections.abc import Callable, Iterator, Sequence
from dataclasses import replace
from typing import Any

import numpy as np
import pytest
import shapely
from numpy.typing import NDArray

from cursus_pipeline import tables
from cursus_pipeline.rasters import Box, Mosaic, tile_box
from cursus_pipeline.tables import Centreline, GraphEdge, Node
from cursus_pipeline.tiles import parse_tile
from cursus_pipeline.way_profiles import (
    PROFILES,
    Smoothed,
    along_ways,
    centreline,
    patches,
    smooth,
    too_steep,
)

type Metres = NDArray[np.float64]
type Shape = Callable[[Metres, Metres], Metres]
type Point = tuple[float, float]

# The corner that four source tiles share. Every position here is in metres from it.
CORNER = (415_000, 145_000)
TILES = [parse_tile(name) for name in ("SU14SW", "SU14SE", "SU14NW", "SU14NE")]
AREA = Box.around((CORNER[0] - 60, CORNER[1] - 50, CORNER[0] + 60, CORNER[1] + 50))
xs, ys = (each - corner for each, corner in zip(AREA.positions(), CORNER, strict=True))
TRACK = PROFILES.widths["way.track"] / 2
MAJOR = PROFILES.widths["way.road.major"] / 2


class Terrain(Mosaic):
    """Terrain from a formula."""

    def __init__(self, shape: Shape) -> None:
        super().__init__({})
        self._shape = shape

    def read(self, box: Box) -> Metres:
        x, y = np.meshgrid(*box.positions())
        return self._shape(x - CORNER[0], y - CORNER[1])


def flat(x: Metres, y: Metres) -> Metres:
    return np.full_like(x, 100)


def rough(x: Metres, y: Metres) -> Metres:
    """A slope to the north-east, with ruts and lumps. Only plain arithmetic."""
    lumps = np.mod(np.floor(x) * 7 + np.floor(y) * 3, 11) * 0.02 + np.abs(np.mod(x, 9) - 4) * 0.05
    return 100 + 0.03 * x + 0.05 * y + lumps


def edge(
    *points: Point,
    class_: str = "way.track",
    names: Sequence[str] = (),
    **rest: Any,  # noqa: ANN401
) -> GraphEdge:
    """An edge. Ends at the same place are the same node, unless they are given other names."""
    places = [(CORNER[0] + x, CORNER[1] + y) for x, y in points]
    names = names or [f"{x},{y}" for x, y in points]
    nodes = tuple(Node(name, *place) for name, place in zip(names, places, strict=True))
    line = shapely.LineString(places)
    values: dict[str, Any] = {
        "bridge": False, "tunnel": False, "layer": 0, "width": PROFILES.widths[class_], **rest
    }  # fmt: skip
    return GraphEdge(
        way=f"f_{points}",
        part=0,
        from_node=nodes[0].id,
        to_node=nodes[-1].id,
        class_=class_,
        one_way="no",
        access=None,
        surface=None,
        length=line.length,
        nodes=nodes,
        geometry=line,
        owner_tile="SU1040",
        **values,
    )


def lines_of(edges: Sequence[GraphEdge], shape: Shape) -> list[Centreline]:
    found = [centreline(each, Terrain(shape), PROFILES) for each in edges]
    return sorted(found, key=lambda line: (line.way, line.part))


def box_of(west: float, south: float, east: float, north: float) -> shapely.Polygon:
    return shapely.box(CORNER[0] + west, CORNER[1] + south, CORNER[0] + east, CORNER[1] + north)


def change(
    edges: Sequence[GraphEdge], shape: Shape, sites: Sequence[shapely.Polygon] = ()
) -> tuple[Metres, Smoothed]:
    """How much the ground changes."""
    found, before = Smoothed(), Terrain(shape).read(AREA)
    lines = lines_of(edges, shape)
    read = Terrain(shape).read
    return along_ways(before, AREA, lines, sites, PROFILES, found, read=read) - before, found


def near(x: float, y: float, distance: float) -> NDArray[np.bool_]:
    """The samples of the area within a distance of a place."""
    away: NDArray[np.bool_] = (xs[None, :] - x) ** 2 + (ys[:, None] - y) ** 2 <= distance**2
    return away


def steepest(metres: Metres, where: NDArray[np.bool_] | None = None) -> float:
    """The largest difference between samples that are side by side."""
    if where is not None:
        metres = np.where(where, metres, np.nan)
    return max(float(np.nanmax(np.abs(np.diff(metres, axis=axis)))) for axis in (0, 1))


# Along a way.


def test_smoothing_takes_out_ruts_and_leaves_hills() -> None:
    along = np.arange(0, 401.0)
    wanted = np.arange(100, 301.0)

    def left(length: float) -> float:
        wave = 0.05 * np.sin(2 * np.pi * along / length)
        return float(np.abs(smooth(along, wave, wanted, PROFILES)).max()) / 0.05

    assert left(5) < 0.01 and left(12) < 0.03
    assert left(100) > 0.9 and left(200) > 0.97


def test_smoothing_leaves_the_ends_and_a_steady_gradient() -> None:
    along = np.linspace(0, 80, 81)
    wanted = np.array([0, 0.4, 3, 11, 40, 79.9, 80])
    assert np.allclose(smooth(along, along * 0.1, wanted, PROFILES), wanted * 0.1, atol=1e-12)
    bumpy = np.mod(along * 7, 5)
    ends = smooth(along, bumpy, along[[0, -1]], PROFILES)
    assert np.allclose(ends, bumpy[[0, -1]], atol=1e-12)


def test_smoothing_reaches_no_further_than_its_window() -> None:
    along = np.arange(0, 201.0)
    bumpy = np.mod(along * 7, 5) / 50
    other = bumpy.copy()
    other[120:] += 0.2
    wanted = np.arange(0, 201.0)
    before, after = (smooth(along, each, wanted, PROFILES) for each in (bumpy, other))
    same = int(119 - PROFILES.window)
    assert np.array_equal(before[: same + 1], after[: same + 1])
    assert before[same + 3] != after[same + 3]


def test_heights_do_not_depend_on_how_many_vertices_a_way_has() -> None:
    few = edge((-50, 0), (50, 0))
    many = edge(*((x, 0) for x in range(-50, 51, 2)))
    sparse, dense = (lines_of([each], rough)[0].stations for each in (few, many))
    heights = {each.easting: each.height for each in dense}
    shared = [each for each in sparse if each.easting in heights]
    assert len(shared) > 8
    for each in shared:
        assert each.height == pytest.approx(heights[each.easting], abs=1e-9)


def test_a_node_has_one_height_whichever_edge_is_asked() -> None:
    first, second, third = lines_of(
        [edge((-30.2, 4), (0.3, 0.7)), edge((0.3, 0.7), (11, 45)), edge((40, 9), (0.3, 0.7))],
        rough,
    )
    ends = {
        station.height
        for line in (first, second, third)
        for station in (line.stations[0], line.stations[-1])
        if station.node == "0.3,0.7"
    }
    assert len(ends) == 1


def test_a_gap_in_the_terrain_is_an_end() -> None:
    def missing(x: Metres, y: Metres) -> Metres:
        return np.where(np.abs(x) < 8, np.nan, rough(x, y))

    (line,) = lines_of([edge((-50, 0), (50, 0))], missing)
    heights = {each.easting - CORNER[0]: each.height for each in line.stations}
    assert heights[0] is None and heights[-5] is None
    assert all(height is not None for x, height in heights.items() if abs(x) >= 10)
    moved, _ = change([edge((-50, 0), (50, 0))], missing)
    before = Terrain(missing).read(AREA)
    assert np.array_equal(np.isnan(moved), np.isnan(before))
    assert np.nanmax(np.abs(moved)) > 0


def test_a_missing_bridge_does_not_pull_the_road_down() -> None:
    """A survey takes the deck away, and the map does not say that it is a bridge."""

    def trench(x: Metres, y: Metres) -> Metres:
        return np.where(np.abs(x) < 4, 94.0, 100.0)

    road = edge((-50, 0), (50, 0), class_="way.road.major")
    moved, _ = change([road], trench)
    beyond = np.abs(xs) > 4 + PROFILES.radius + PROFILES.spacing + MAJOR + PROFILES.shoulder
    assert np.abs(moved[:, beyond]).max() < 1e-9
    assert np.abs(moved).max() <= PROFILES.most
    lines = lines_of([road], trench)
    (places,) = too_steep(lines, PROFILES).values()
    assert isinstance(places, list) and len(places) >= 2
    assert not too_steep(lines_of([road], rough), PROFILES)


# Across it.


def test_a_way_is_level_across_and_follows_the_slope_along() -> None:
    def tilted(x: Metres, y: Metres) -> Metres:
        return 100 + 0.08 * x + 0.06 * y

    moved, found = change([edge((-50, 0), (50, 0))], tilted)
    after = (Terrain(tilted).read(AREA) + moved)[:, np.abs(xs) < 40]
    across = np.abs(ys) < TRACK
    assert np.allclose(np.diff(after[across], axis=0), 0, atol=1e-5)
    assert np.allclose(np.diff(after[across], axis=1), 0.08, atol=1e-5)
    outside = np.abs(ys) > TRACK + PROFILES.shoulder
    assert not moved[outside].any() and not found.capped


@pytest.mark.parametrize("end", [-20, 20])
def test_a_dead_end_on_a_slope_is_not_levelled(end: float) -> None:
    def rising(x: Metres, y: Metres) -> Metres:
        return 100 + 0.1 * x

    moved, _ = change([edge((-end, 0), (end, 0))], rising)
    assert np.abs(moved).max() < 1e-5


@pytest.mark.parametrize("degrees", [0, 35])
def test_what_the_survey_left_of_a_car_is_taken_off_a_road(degrees: float) -> None:
    """All of it, and not only as much as the ground may change by. The road is on a slope."""
    u, v = np.cos(np.radians(degrees)), np.sin(np.radians(degrees))

    def road(x: Metres, y: Metres) -> Metres:
        return 100 - 0.03 * (x * u + y * v)

    def with_car(x: Metres, y: Metres) -> Metres:
        along, aside = x * u + y * v, y * u - x * v
        car = (np.abs(along - 10) < 1.6) & (aside > 0) & (aside < 2)
        return road(x, y) + np.where(car, 0.7, 0)

    ends = ((-48 * u, -48 * v), (48 * u, 48 * v))
    moved, found = change([edge(*ends, class_="way.road.major")], with_car)
    x, y = np.meshgrid(xs, ys)
    after = Terrain(with_car).read(AREA) + moved - road(x, y)
    assert np.abs(after).max() < 0.1
    assert found.lumps and not found.capped
    # A track has real lumps, and keeps them but for what it may change by.
    moved, found = change([edge(*ends)], with_car)
    assert np.abs(moved).max() == pytest.approx(PROFILES.most) and not found.lumps


def test_a_bank_is_not_taken_for_something_on_the_road() -> None:
    """The road is mapped partly in the side of a cutting, which is long."""

    def cutting(x: Metres, y: Metres) -> Metres:
        return np.where(y > 2.1, 101.0, 100.0)

    moved, found = change([edge((-50, 0), (50, 0), class_="way.road.major")], cutting)
    assert np.abs(moved).max() == pytest.approx(PROFILES.most)
    assert not found.lumps and found.capped


def test_the_cap_and_the_limit_on_shoulders() -> None:
    def ledge(x: Metres, y: Metres) -> Metres:
        return np.where(y > 0.9, 101.0, 100.0)

    moved, found = change([edge((-50, 0), (50, 0))], ledge)
    assert np.abs(moved).max() == pytest.approx(PROFILES.most)
    ((_, limited),) = found.capped.items()
    assert limited.width and limited.shoulder and limited.at
    assert limited.most > PROFILES.cap
    # What the shoulder adds, apart from the ledge itself.
    beyond = ys > 2
    assert steepest(moved[beyond]) <= PROFILES.gradient + 1e-9

    tight = replace(PROFILES, gradient=0.05)
    # At its steepest the blend is half as steep again as a straight line over the 2.5 m shoulder.
    assert tight.most == pytest.approx(0.25 / 3)
    before = Terrain(ledge).read(AREA)
    lines = lines_of([edge((-50, 0), (50, 0))], ledge)
    gentle = along_ways(before, AREA, lines, [], tight, Smoothed()) - before
    assert np.abs(gentle).max() == pytest.approx(tight.most)
    assert steepest(gentle[beyond]) <= 0.05 + 1e-9


@pytest.mark.parametrize(
    "points",
    [
        [(-40, 0), (0, 0), (0, 40)],
        # A hairpin, whose two sides are within reach of each other.
        [(-40, 0), (20, 0), (20, 5), (-40, 5)],
        [(-40, 0), (0, 0), (-30, 12)],
    ],
)
def test_there_is_no_step_on_the_inside_of_a_bend(points: list[Point]) -> None:
    def tilted(x: Metres, y: Metres) -> Metres:
        return 100 + 0.05 * x + 0.05 * y

    moved, _ = change([edge(*points)], tilted)
    assert 0 < steepest(moved) <= PROFILES.gradient


# Where ways meet.


def junction(x: float, y: float) -> list[GraphEdge]:
    """A road with a track that joins it at an angle, and another that crosses there."""
    return [
        edge((x - 50, y - 6), (x, y), class_="way.road.minor"),
        edge((x, y), (x + 48, y + 9), class_="way.road.minor"),
        edge((x, y), (x + 20, y + 40)),
        edge((x - 17, y - 37), (x, y)),
    ]


def test_a_junction_has_no_step_and_no_pit() -> None:
    edges = junction(3, 2)
    moved, _ = change(edges, rough)
    before = Terrain(rough).read(AREA)
    after = before + moved
    (patch,) = patches(lines_of(edges, rough), PROFILES)
    assert patch.half == PROFILES.widths["way.road.minor"] / 2 + PROFILES.corner
    plane = patch.height + (xs[None, :] - 3) * patch.slope[0] + (ys[:, None] - 2) * patch.slope[1]
    middle = near(3, 2, patch.half)
    assert np.abs(after - plane)[middle].max() < 0.1
    assert steepest(after, middle) < 0.1 < steepest(before, middle)


def test_a_patch_slopes_as_the_ways_do() -> None:
    def tilted(x: Metres, y: Metres) -> Metres:
        return 100 + 0.08 * x + 0.02 * y

    crossing = [edge((-40, 0), (0, 0)), edge((0, 0), (40, 0)), edge((0, 0), (0, 40))]
    (patch,) = patches(lines_of(crossing, tilted), PROFILES)
    assert patch.slope == pytest.approx((0.08, 0.02), rel=0.2)
    moved, _ = change(crossing, tilted)
    assert np.abs(moved)[near(0, 0, 1.5)].max() < 0.04
    # Two ends make no junction, and nor does a path.
    assert not patches(lines_of(crossing[:2], tilted), PROFILES)
    path = edge((0, 0), (0, 40), class_="way.path")
    assert not patches(lines_of([*crossing[:2], path], tilted), PROFILES)


def test_a_way_that_meets_itself_makes_a_junction() -> None:
    stem = edge((-40, 0), (0, 0))
    loop = edge((0, 0), (15, 10), (30, 0), (15, -10), (0, 0))
    assert len(patches(lines_of([stem, loop], rough), PROFILES)) == 1
    moved, _ = change([stem, loop], rough)
    assert np.isfinite(moved).all() and np.abs(moved).max() <= PROFILES.most


def test_ways_that_run_together_are_averaged_by_distance() -> None:
    """Two tracks, one on a bank and one below it, closer than their shoulders reach."""

    def bank(x: Metres, y: Metres) -> Metres:
        return 100 + 0.1 * np.clip(y, -3, 3)

    beside = [edge((-50, -2.5), (50, -2.5)), edge((-50, 2.5), (50, 2.5))]
    both, _ = change(beside, bank)
    after = (Terrain(bank).read(AREA) + both)[:, 60]
    low, high = (float(np.interp(y, ys, after)) for y in (-2.5, 2.5))
    between = after[np.abs(ys) < 2.5]
    assert low < high and (np.diff(between) >= 0).all()
    assert np.interp(0, ys, after) == pytest.approx((low + high) / 2, abs=0.01)
    again, _ = change(beside[::-1], bank)
    assert np.array_equal(both, again)


# What is left alone.


def test_a_bank_and_ditch_survive_a_track_across_them() -> None:
    """Nothing changes inside a site, and the change fades out before its edge."""

    def earthwork(x: Metres, y: Metres) -> Metres:
        bank, ditch = (np.clip(3 - np.abs(x + middle), 0, 1) for middle in (8, 1))
        raised: Metres = rough(x, y) + bank - ditch
        return raised

    site = box_of(-11, -30, 30, 30)
    crossing = [edge((-50, 0), (50, 0))]
    without, _ = change(crossing, earthwork)
    within, found = change(crossing, earthwork, [site])
    inside = (xs > -11) & (xs < 30)
    assert np.abs(without[:, inside]).max() > 0.2 and not within[:, inside].any()
    beyond = (xs < -11 - PROFILES.site_fade) | (xs > 30 + PROFILES.site_fade)
    assert np.array_equal(within[:, beyond], without[:, beyond])
    assert within[:, beyond].any()
    beside = (xs > -11 - PROFILES.site_fade) & (xs < -11)
    assert (np.abs(within[:, beside]) <= np.abs(without[:, beside])).all()
    # What is not done is not reported.
    assert all(each.at is None or each.at[0] < CORNER[0] - 11 for each in found.capped.values())


@pytest.mark.parametrize(
    "rest", [{"bridge": True}, {"tunnel": True}, {"layer": 1}, {"class_": "way.path"}]
)
def test_what_is_not_profiled(rest: dict[str, Any]) -> None:
    moved, _ = change([edge((-50, 0), (50, 0), **rest)], rough)
    assert not moved.any()


def test_the_ground_under_a_bridge_is_that_of_the_way_below() -> None:
    below = edge((0, -45), (0, 45))
    over = edge((-20, 0), (20, 0), class_="way.road.major", bridge=True, layer=1)
    approach = edge((-50, 0), (-20, 0), class_="way.road.major")
    alone, _ = change([below], rough)
    together, _ = change([below, over, approach], rough)
    under = xs > -20 + MAJOR + PROFILES.shoulder
    assert np.array_equal(alone[:, under], together[:, under])


def test_a_bridge_goes_straight_across() -> None:
    (line,) = lines_of([edge((-20, 0), (3, 0), (20, 0), bridge=True)], rough)
    metres = [each.height for each in line.stations if each.height is not None]
    places = [each.easting for each in line.stations]
    assert np.allclose(np.diff(np.diff(metres) / np.diff(places)), 0, atol=1e-9)


# Seams.


def pieces(name: str) -> Iterator[Box]:
    """Ways to cut the area up."""
    if name == "tiles":
        for tile in TILES:
            box = AREA.overlap(tile_box(tile))
            assert box
            yield box
        return
    width, height = {"columns": (1, AREA.rows), "odd": (17, 13)}[name]
    for row in range(0, AREA.rows, height):
        for column in range(0, AREA.columns, width):
            box = AREA.overlap(Box(AREA.west + column, AREA.south + row, width, height))
            assert box
            yield box


@pytest.mark.parametrize("cut", ["tiles", "columns", "odd"])
@pytest.mark.parametrize(
    "edges",
    [
        # Almost along the edge between tiles, and over it at a slant.
        [edge((-0.6, -48), (0.7, 48)), edge((-48, -41), (48, 43), class_="way.road.major")],
        # Junctions on the corner, just off it, and with the edge between two arms.
        junction(0, 0),
        junction(-0.3, 0.4),
        junction(4.9, -5.1),
        # Side by side, with the edge between them.
        [edge((-2, -48), (-1.5, 48)), edge((1.5, -48), (2, 48), class_="way.road.service")],
        # It comes near the next tile and turns back.
        [edge((-40, 20), (-1, 1), (-40, -20))],
    ],
    ids=["slant", "corner", "off-corner", "near-corner", "beside", "turns-back"],
)
def test_any_part_is_the_same_as_in_the_whole(edges: list[GraphEdge], cut: str) -> None:
    site = box_of(-25, 8, -4, 30)
    terrain = Terrain(rough)
    before = terrain.read(AREA)
    lines = lines_of(edges, rough)
    whole = along_ways(before, AREA, lines, [site], PROFILES, Smoothed(), read=terrain.read)
    assert (whole != before).any()
    for box in pieces(cut):
        chosen = lines
        if cut == "tiles":
            (tile,) = (each for each in TILES if tile_box(each).overlap(box))
            chosen = [line for line in lines if tables.touches(line.geometry, tile)]
        part = box.within(AREA)
        alone = along_ways(
            before[part], box, chosen, [site], PROFILES, Smoothed(), read=terrain.read
        )
        assert np.array_equal(alone, whole[part])


@pytest.mark.parametrize("cut", ["tiles", "columns", "odd"])
def test_a_car_goes_from_every_part_alike(cut: str) -> None:
    def with_car(x: Metres, y: Metres) -> Metres:
        return rough(x, y) + np.where((np.abs(x) < 2) & (np.abs(y) < 2), 0.8, 0)

    terrain, found = Terrain(with_car), Smoothed()
    before = terrain.read(AREA)
    lines = lines_of([edge((-48, -6), (48, 5), class_="way.road.major")], with_car)
    whole = along_ways(before, AREA, lines, [], PROFILES, found, read=terrain.read)
    assert found.lumps
    for box in pieces(cut):
        part = box.within(AREA)
        alone = along_ways(before[part], box, lines, [], PROFILES, Smoothed(), read=terrain.read)
        assert np.array_equal(alone, whole[part])
