"""Terrain edits and way profiles, on small invented surfaces."""

import copy
import json
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import shapely
import synthetic
from numpy.typing import NDArray

from cursus_pipeline.authored import Applies, AuthoredError, TerrainEdit
from cursus_pipeline.errors import TaskError
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import GraphEdge, Node
from cursus_pipeline.terrain_edits import Shaper, edits_for
from cursus_pipeline.tiles import parse_tile
from cursus_pipeline.way_profiles import PROFILES, Smoothed, along_ways, centreline, smooth

EAST, NORTH = 412_000, 142_000
AREA = Box.around((EAST, NORTH, EAST + 80, NORTH + 60))
ALWAYS = Applies(("present",), None, None)


class Plane(Mosaic):
    """Terrain from a formula: it rises 2 cm a metre to the east, with bumps if asked for."""

    def __init__(self, bumps: float = 0, missing_from: float = np.inf) -> None:
        super().__init__({})
        self._bumps, self._missing_from = bumps, missing_from

    def read(self, box: Box) -> NDArray[np.float64]:
        x, _ = np.meshgrid(*box.positions())
        metres: NDArray[np.float64] = (
            100 + 0.02 * (x - EAST) + self._bumps * (np.mod(np.floor(x), 6) - 2.5)
        )
        metres[x - EAST >= self._missing_from] = np.nan
        return metres


def edit(
    operation: str, geometry: shapely.Geometry, samples_from: str = "edited", **params: float
) -> TerrainEdit:
    return TerrainEdit(
        operation, "restoration", operation, params, samples_from, 0, ALWAYS, geometry
    )


def spot(x: float, y: float) -> tuple[int, int]:
    """Row and column in `AREA` of a position in metres from the corner."""
    return int(NORTH + y - 135_000) - AREA.south, int(EAST + x - 385_000) - AREA.west


def test_fill_comes_level_with_the_ground_around_it() -> None:
    hole = shapely.box(EAST + 20, NORTH + 20, EAST + 30, NORTH + 30)
    terrain = Plane()
    before = terrain.read(AREA)
    after = Shaper(terrain, [edit("fill", hole, margin=3)]).surface(AREA)
    changed = after != before
    rows, columns = np.nonzero(changed)
    assert changed.sum() <= 100
    assert (int(rows.min()), int(columns.min())) >= spot(20, 20)
    # On a plane, what is around the hole is what is in it, near enough.
    assert np.abs(after - before).max() < 0.1

    with pytest.raises(TaskError, match="no ground around it"):
        Shaper(Plane(missing_from=0), [edit("fill", hole, margin=3)]).surface(AREA)


def test_edits_apply_in_order_and_each_says_what_it_starts_from() -> None:
    place = shapely.Point(EAST + 40.5, NORTH + 30.5)
    low = edit("mound", place, radius=10, height=1)
    for samples_from, height in (("edited", 3), ("measured", 2)):
        high = edit("mound", place, samples_from, radius=5, height=2)
        raised = Shaper(Plane(), [low, high]).surface(AREA) - Plane().read(AREA)
        assert raised[spot(40.5, 30.5)] == pytest.approx(height)
        assert raised[spot(48.5, 30.5)] == pytest.approx((1 - 0.64) ** 2)
        assert raised[spot(51.5, 30.5)] == 0


def test_any_part_of_an_edit_is_the_same_as_in_the_whole() -> None:
    edits = [
        edit("fill", shapely.box(EAST + 10, NORTH + 10, EAST + 50, NORTH + 40), margin=4),
        edit("mound", shapely.Point(EAST + 45, NORTH + 30), radius=12, height=2),
    ]
    whole = Shaper(Plane(0.1), edits).surface(AREA)
    left, right = (
        Box(AREA.west + start, AREA.south, 40, AREA.rows) for start in (0, AREA.columns - 40)
    )
    for part in (left, right):
        alone = Shaper(Plane(0.1), edits).surface(part)
        assert np.array_equal(alone, whole[part.within(AREA)])


def test_a_tile_gets_the_edits_that_its_own_depend_on() -> None:
    """The first does not reach the tile, but the second starts from what it leaves."""
    edge = 415_000
    far = edit("mound", shapely.Point(edge - 30, NORTH), radius=10, height=1)
    across = edit("mound", shapely.Point(edge - 15, NORTH), radius=20, height=1)
    unrelated = edit("mound", shapely.Point(edge - 500, NORTH), radius=10, height=1)
    assert edits_for(parse_tile("SU14SE"), [unrelated, far, across]) == [far, across]


@pytest.mark.parametrize("precedence", [0, 1])
def test_overlap_needs_a_precedence(tmp_path: Path, precedence: int) -> None:
    files = synthetic.authored(tmp_path / "authored")
    path = files.root / "terrain-edits" / "edits.geojson"
    edits = json.loads(path.read_text())
    second = copy.deepcopy(edits["features"][0])
    second["properties"] |= {"name": "again", "precedence": precedence}
    # First in the file, so that the order is not just that of the file.
    edits["features"].insert(0, second)
    path.write_text(json.dumps(edits))
    plan = files.plan("present")
    if precedence:
        assert [each.name for each in files.edits(plan)] == ["fill-ditch", "again"]
    else:
        with pytest.raises(AuthoredError, match="terrain edits again and fill-ditch overlap"):
            files.edits(plan)


# Ways.


def edge(*points: tuple[float, float], class_: str = "way.track", **rest: Any) -> GraphEdge:  # noqa: ANN401
    places = [(EAST + x, NORTH + y) for x, y in points]
    nodes = tuple(Node(f"n{index}", *place) for index, place in enumerate(places))
    line = shapely.LineString(places)
    values: dict[str, Any] = {"bridge": False, "tunnel": False, "layer": 0, **rest}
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


def after_ways(
    edges: Sequence[GraphEdge], bumps: float, sites: Sequence[shapely.Polygon] = ()
) -> tuple[NDArray[np.float64], Smoothed]:
    """How much the ground changes."""
    terrain, found = Plane(bumps), Smoothed()
    before = terrain.read(AREA)
    lines = [centreline(each, terrain, PROFILES) for each in edges]
    return along_ways(before, AREA, lines, sites, PROFILES, found) - before, found


def test_smoothing_leaves_the_ends() -> None:
    along = np.array([0.0, 5, 10, 14, 20])
    rough = np.array([1.0, 3, 0, 2, 1])
    smoothed = smooth(along, rough, 50)
    assert (smoothed[0], smoothed[-1]) == (1, 1)
    assert np.abs(np.diff(smoothed)).max() < 0.1
    # A straight slope is as smooth as it gets, however uneven the steps.
    assert np.allclose(smooth(along, along / 10, 50), along / 10)
    gap = np.array([1.0, 3, np.nan, 2, 1])
    assert np.array_equal(smooth(along, gap, 50), gap, equal_nan=True)


def test_a_node_has_one_height_whichever_edge_is_asked() -> None:
    terrain = Plane(0.3)
    one = centreline(edge((10, 30), (40, 30)), terrain, PROFILES)
    other = centreline(edge((40, 30), (41, 55)), terrain, PROFILES)
    assert one.stations[-1].height == other.stations[0].height


def test_change_is_capped_and_only_across_the_way() -> None:
    change, found = after_ways([edge((10, 30), (70, 30))], bumps=0.4)
    assert np.abs(change).max() == pytest.approx(PROFILES.cap)
    assert sum(found.capped.values()) > 0
    rows, _ = np.nonzero(change)
    half = PROFILES.widths["way.track"] / 2 + PROFILES.shoulder
    assert rows.min() >= spot(0, 30 - half)[0] and rows.max() <= spot(0, 30 + half)[0]
    gentle, found = after_ways([edge((10, 30), (70, 30))], bumps=0.05)
    assert 0 < np.abs(gentle).max() < PROFILES.cap and not found.capped


def test_sites_are_left_alone() -> None:
    site = shapely.box(EAST + 30, NORTH + 15, EAST + 60, NORTH + 45)
    crossing = [edge((10, 30), (70, 30))]
    without, _ = after_ways(crossing, 0.1)
    within, _ = after_ways(crossing, 0.1, [site])
    deep = (slice(None), slice(spot(36, 0)[1], spot(54, 0)[1]))
    outside = (slice(None), slice(0, spot(29, 0)[1]))
    assert np.abs(without[deep]).max() > 0.05 and not within[deep].any()
    assert np.array_equal(within[outside], without[outside])


@pytest.mark.parametrize(
    "rest", [{"bridge": True}, {"tunnel": True}, {"layer": 1}, {"class_": "way.path"}]
)
def test_what_is_not_smoothed(rest: dict[str, Any]) -> None:
    change, _ = after_ways([edge((10, 30), (70, 30), **rest)], bumps=0.2)
    assert not change.any()


def test_a_bridge_goes_straight_across() -> None:
    line = centreline(edge((10, 30), (40, 30), (70, 30), bridge=True), Plane(0.3), PROFILES)
    metres = [each.height for each in line.stations if each.height is not None]
    assert np.allclose(np.diff(metres, n=2), 0, atol=1e-9)


def test_ways_that_run_together_are_averaged() -> None:
    beside = edge((10, 30), (70, 30)), edge((10, 31), (70, 31))
    both, _ = after_ways(beside, 0.1)
    alone = [after_ways([each], 0.1)[0] for each in beside]
    assert (both <= np.maximum(*alone) + 1e-9).all() and (both >= np.minimum(*alone) - 1e-9).all()


def test_no_terrain_is_left_as_it_is() -> None:
    terrain, found = Plane(0.1, missing_from=40), Smoothed()
    before = terrain.read(AREA)
    line = centreline(edge((10, 30), (70, 30)), terrain, PROFILES)
    assert line.stations[-1].height is None
    after = along_ways(before, AREA, [line], [], PROFILES, found)
    assert np.array_equal(np.isnan(after), np.isnan(before))
    assert np.nanmax(np.abs(after - before)) > 0
