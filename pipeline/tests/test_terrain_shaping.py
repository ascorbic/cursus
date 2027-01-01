"""Terrain edits, on small invented surfaces."""

import copy
import json
from pathlib import Path

import numpy as np
import pytest
import shapely
import synthetic
from numpy.typing import NDArray

from cursus_pipeline.authored import Applies, AuthoredError, TerrainEdit
from cursus_pipeline.errors import TaskError
from cursus_pipeline.rasters import Box, Mosaic, tile_box
from cursus_pipeline.terrain_edits import Shaper, edits_for
from cursus_pipeline.tiles import parse_tile

EAST, NORTH = 412_000, 142_000
AREA = Box.around((EAST, NORTH, EAST + 80, NORTH + 60))
ALWAYS = Applies(("present",), None, None)


class Plane(Mosaic):
    """Terrain from a formula: it rises 2 cm a metre to the east, with bumps if asked for, and a
    pit 2 m deep."""

    def __init__(
        self,
        bumps: float = 0,
        missing_from: float = np.inf,
        pit: shapely.Geometry | None = None,
    ) -> None:
        super().__init__({})
        self._bumps, self._missing_from, self._pit = bumps, missing_from, pit

    def read(self, box: Box) -> NDArray[np.float64]:
        x, y = np.meshgrid(*box.positions())
        metres: NDArray[np.float64] = (
            100 + 0.02 * (x - EAST) + self._bumps * (np.mod(np.floor(x), 6) - 2.5)
        )
        metres[x - EAST >= self._missing_from] = np.nan
        if self._pit:
            metres[shapely.contains_xy(self._pit, x, y)] -= 2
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
    dug = Plane(pit=hole)
    before, level = dug.read(AREA), Plane().read(AREA)
    after = Shaper(dug, [edit("fill", hole, margin=3)]).surface(AREA)
    inside = np.zeros(before.shape, dtype=np.bool_)
    (south, west), (north, east) = spot(20, 20), spot(30, 30)
    inside[south:north, west:east] = True
    assert np.array_equal(after != before, inside)
    # Without the pit this is a plane, so that is what the fill should be, near enough.
    assert np.abs(after - level).max() < 0.1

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


def test_edits_agree_across_the_corner_of_four_tiles() -> None:
    """Each tile takes only the edits that matter to it, and works out only its own samples."""
    x, y = 415_000, 145_000
    edits = [
        edit("fill", shapely.box(x - 12, y - 9, x + 7, y + 11), "measured", margin=5),
        edit("mound", shapely.Point(x + 6.3, y - 4.1), radius=14, height=1.5),
        # It starts from the mound, though only what it reads is there.
        edit("fill", shapely.box(x - 30, y - 14, x - 14, y - 2), margin=8),
        edit("mound", shapely.Point(x + 300, y), radius=10, height=1),
    ]
    area = Box.around((x - 40, y - 40, x + 40, y + 40))
    whole = Shaper(Plane(0.1), edits).surface(area)
    for name in ("SU14SW", "SU14SE", "SU14NW", "SU14NE"):
        tile = parse_tile(name)
        chosen = edits_for(tile, edits)
        assert edits[3] not in chosen or name in ("SU14SE", "SU14NE")
        mine = area.overlap(tile_box(tile))
        assert mine
        alone = Shaper(Plane(0.1), chosen).surface(mine)
        assert np.array_equal(alone, whole[mine.within(area)])


def test_a_fill_reads_what_went_before_only_if_it_says_so() -> None:
    """The mound is beside the hole, in the margin that the fill reads."""
    mound = edit("mound", shapely.Point(EAST + 36, NORTH + 25), radius=5, height=3)
    hole = shapely.box(EAST + 20, NORTH + 20, EAST + 30, NORTH + 30)
    inside = spot(28.5, 25.5)
    bare = Shaper(Plane(), [edit("fill", hole, margin=8)]).surface(AREA)[inside]
    for samples_from, higher in (("measured", False), ("edited", True)):
        fill = edit("fill", hole, samples_from, margin=8)
        after = Shaper(Plane(), [mound, fill]).surface(AREA)[inside]
        assert (after > bare + 0.1) == higher
        # What comes later is never read.
        before = Shaper(Plane(), [fill, mound]).surface(AREA)[inside]
        assert before == bare


def test_a_later_edit_replaces_or_adds_to_an_earlier_one() -> None:
    hole = shapely.box(EAST + 20, NORTH + 20, EAST + 40, NORTH + 40)
    fill = edit("fill", hole, "measured", margin=3)
    mound = edit("mound", shapely.Point(EAST + 30.5, NORTH + 30.5), radius=6, height=1)
    middle, filled = spot(30.5, 30.5), Shaper(Plane(), [fill]).surface(AREA)
    on_top = Shaper(Plane(), [fill, mound]).surface(AREA)
    assert on_top[middle] == pytest.approx(filled[middle] + 1)
    under = Shaper(Plane(), [mound, fill]).surface(AREA)
    assert np.array_equal(under, filled)


def test_a_fill_meets_the_ground_all_round_however_long_its_edge() -> None:
    hole = shapely.box(EAST + 5, NORTH + 5, EAST + 75, NORTH + 55)
    terrain = Plane(0.02)
    before = terrain.read(AREA)
    after = Shaper(terrain, [edit("fill", hole, margin=12)]).surface(AREA)
    steps = max(float(np.abs(np.diff(after, axis=axis)).max()) for axis in (0, 1))
    assert steps <= np.abs(np.diff(before, axis=1)).max() + 0.05


def test_edits_and_missing_terrain() -> None:
    """A fill closes a hole in the survey. A mound has nothing to stand on there."""
    terrain = Plane(missing_from=40)
    across = shapely.box(EAST + 30, NORTH + 20, EAST + 50, NORTH + 40)
    filled = Shaper(terrain, [edit("fill", across, margin=4)]).surface(AREA)
    assert np.isfinite(filled[spot(45.5, 30.5)]) and np.isnan(filled[spot(51.5, 30.5)])
    place = shapely.Point(EAST + 40, NORTH + 30)
    raised = Shaper(terrain, [edit("mound", place, radius=8, height=1)]).surface(AREA)
    assert np.array_equal(np.isnan(raised), np.isnan(terrain.read(AREA)))


@pytest.mark.parametrize("gap", [3, 5])
def test_edits_overlap_if_one_reads_what_the_other_changes(tmp_path: Path, gap: float) -> None:
    """The fixture's fill reads 4 m around it. Landforms come after it with no precedence."""
    files = synthetic.authored(tmp_path / "authored")
    path = files.root / "terrain-edits" / "edits.geojson"
    edits = json.loads(path.read_text())
    mound = copy.deepcopy(edits["features"][1])
    mound["properties"] |= {"name": "beside", "class": "restoration"}
    mound["geometry"]["coordinates"] = [415_017 + 12 + gap, 142_230]
    path.write_text(json.dumps({**edits, "features": [edits["features"][0], mound]}))
    plan = files.plan("past")
    if gap == 5:
        assert [each.name for each in files.edits(plan)] == ["beside", "fill-ditch"]
        return
    with pytest.raises(AuthoredError, match="terrain edits fill-ditch and beside overlap"):
        files.edits(plan)
    mound["properties"]["class"] = "landform"
    path.write_text(json.dumps({**edits, "features": [mound, edits["features"][0]]}))
    assert [each.name for each in files.edits(plan)] == ["fill-ditch", "beside"]
