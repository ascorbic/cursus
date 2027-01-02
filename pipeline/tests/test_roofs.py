"""Roofs fitted to invented surfaces: each form, each way round, and what is refused."""

from collections.abc import Callable
from typing import Any

import numpy as np
import pytest
import shapely
from numpy.typing import NDArray

from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.roofs import (
    FITTING,
    _directions,
    _largest,
    is_round,
    main_angle,
    roofs_of,
    wings,
)
from cursus_pipeline.tables import Roof
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH

type Metres = NDArray[np.float64]
type Shape = Callable[[Metres, Metres], Metres]

# The middle of everything below, and the ground, which slopes.
EAST, NORTH = AREA_EAST[0] + 1000.0, AREA_NORTH[0] + 1000.0
BASE = 100.0


class Painted(Mosaic):
    """A raster that is worked out from where its samples are."""

    def __init__(self, shape: Shape) -> None:
        super().__init__({})
        self._shape = shape

    def read(self, box: Box) -> NDArray[Any]:
        samples: Metres = self._shape(*np.meshgrid(*box.positions()))
        return samples


def ground(x: Metres, y: Metres) -> Metres:
    heights: Metres = BASE + 0.03 * x + 0.02 * y
    return heights


def rectangle(length: float, width: float, bearing: float = 90) -> shapely.Polygon:
    """A footprint around the middle, whose length runs along a bearing."""
    turn = np.radians(90 - bearing)
    corners = [(-length, -width), (length, -width), (length, width), (-length, width)]
    return shapely.Polygon(
        [
            (
                EAST + (x * np.cos(turn) - y * np.sin(turn)) / 2,
                NORTH + (x * np.sin(turn) + y * np.cos(turn)) / 2,
            )
            for x, y in corners
        ]
    )


def pitched(
    eaves: float, ridge: float, length: float, width: float, bearing: float, *hips: int
) -> Shape:
    """Two slopes either side of a ridge, and hips at its start (-1) or its end (1)."""
    turn = np.radians(90 - bearing)

    def height(x: Metres, y: Metres) -> Metres:
        along = x * np.cos(turn) + y * np.sin(turn)
        across = y * np.cos(turn) - x * np.sin(turn)
        up = 1 - np.abs(across) / (width / 2)
        for end in hips:
            up = np.minimum(up, (length / 2 - end * along) / (width / 2))
        return eaves + (ridge - eaves) * up

    return height


def roofs(
    footprint: shapely.Polygon,
    shape: Shape,
    over: shapely.Polygon | None = None,
    trees: Shape | None = None,
    height: float = 9,
    use: str | None = None,
    storeys: float | None = None,
) -> tuple[Roof, ...]:
    """What is made of a building whose roof, above its base, is some shape `over` somewhere."""
    roof = over or footprint
    noise = np.random.default_rng(1)

    def above(easting: Metres, northing: Metres) -> Metres:
        x, y = easting - EAST, northing - NORTH
        inside = shapely.contains_xy(roof, easting, northing)
        heights = np.where(inside, BASE + shape(x, y) - ground(x, y), 0)
        if trees:
            heights = np.maximum(heights, trees(x, y))
        rough: Metres = np.maximum(heights + noise.normal(0, 0.04, x.shape), 0)
        return rough

    def under(easting: Metres, northing: Metres) -> Metres:
        return ground(easting - EAST, northing - NORTH)

    return roofs_of(
        footprint, Painted(under), Painted(above), BASE, height, use=use, storeys=storeys
    )


def only(found: tuple[Roof, ...]) -> Roof:
    assert len(found) == 1
    assert found[0].source == "measured"
    assert found[0].error is not None and found[0].error < 0.15
    return found[0]


@pytest.mark.parametrize("bearing", [0, 30, 90, 145])
@pytest.mark.parametrize("sideways", [False, True])
def test_a_gable_has_its_ridge_the_way_that_it_runs(bearing: float, sideways: bool) -> None:
    # Most ridges run the length of a house, but not all.
    size = (8.0, 12.0) if sideways else (12.0, 8.0)
    roof = only(roofs(rectangle(*size, bearing), pitched(5, 8, *size, bearing)))
    assert (roof.form, roof.hip_start, roof.hip_end) == ("gabled", False, False)
    assert roof.direction % 180 == pytest.approx(bearing % 180, abs=0.1)
    assert (roof.eaves, roof.ridge) == pytest.approx((5, 8), abs=0.25)


@pytest.mark.parametrize("hips", [(-1,), (1,), (-1, 1)])
def test_a_hip_is_found_at_its_own_end(hips: tuple[int, ...]) -> None:
    roof = only(roofs(rectangle(14, 9, 70), pitched(5, 8.5, 14, 9, 70, *hips)))
    assert roof.form == "hipped"
    # The ridge may be told from either end.
    ends = (roof.hip_start, roof.hip_end)
    if abs(roof.direction - 70) > 90:
        ends = ends[::-1]
    assert ends == (-1 in hips, 1 in hips)
    assert (roof.eaves, roof.ridge) == pytest.approx((5, 8.5), abs=0.35)


def test_a_footprint_that_goes_on_past_a_gable_does_not_make_a_hip() -> None:
    def shape(x: Metres, y: Metres) -> Metres:
        return np.where(x < 5, pitched(5, 8, 14, 9, 90)(x, y), 0)

    roof = only(roofs(rectangle(14, 9), shape))
    assert roof.form == "gabled"
    assert (roof.eaves, roof.ridge) == pytest.approx((5, 8), abs=0.3)


def test_a_level_roof_on_sloping_ground_is_flat() -> None:
    roof = only(roofs(rectangle(20, 14, 20), lambda x, y: np.full_like(x, 4.0)))
    assert roof.form == "flat"
    assert roof.eaves == roof.ridge == pytest.approx(4, abs=0.05)


@pytest.mark.parametrize("bearing", [0, 90, 200, 290])
def test_one_slope_points_up_it(bearing: float) -> None:
    turn = np.radians(bearing)

    def slope(x: Metres, y: Metres) -> Metres:
        return 4 + 0.2 * (x * np.sin(turn) + y * np.cos(turn))

    roof = only(roofs(rectangle(10, 10, 20 if bearing > 100 else 0), slope))
    assert roof.form == "mono-pitch"
    assert roof.direction == pytest.approx(bearing, abs=0.1)
    assert (roof.eaves, roof.ridge) == pytest.approx((3, 5), abs=0.1)


def test_a_roof_half_under_a_tree_is_a_guess() -> None:
    def tree(x: Metres, y: Metres) -> Metres:
        bumps = 2.5 * np.sin(x * 2.1) * np.cos(y * 1.7)
        boughs: Metres = np.where(x > -1, 10 - 0.15 * x**2 + bumps, 0)
        return boughs

    house = rectangle(12, 8)
    (roof,) = roofs(house, pitched(5, 8, 12, 8, 90), trees=tree, height=8)
    assert (roof.form, roof.source, roof.error) == ("gabled", "inferred", None)
    assert roof.direction % 180 == pytest.approx(90)
    # Hardly higher than the building is taken to be, whatever the tree is.
    assert FITTING.eaves <= roof.eaves < roof.ridge <= 8 * FITTING.over


def test_what_is_too_small_or_not_there_is_not_known() -> None:
    assert roofs(rectangle(3, 3), lambda x, y: np.full_like(x, 3.0)) == ()
    assert roofs(rectangle(12, 8), lambda x, y: np.zeros_like(x)) == ()


def test_a_roof_is_found_beside_a_footprint_that_misses_it() -> None:
    footprint = rectangle(14, 9)
    aside = shapely.transform(footprint, lambda points: points + np.array([1.5, 2.0]))

    def shape(x: Metres, y: Metres) -> Metres:
        return pitched(5, 8, 14, 9, 90)(x - 1.5, y - 2.0)

    roof = only(roofs(footprint, shape, over=aside))
    assert roof.form == "gabled"
    assert (roof.eaves, roof.ridge) == pytest.approx((5, 8), abs=0.3)
    # It is drawn on the footprint all the same.
    assert roof.outline.equals(footprint)


def test_a_shed_with_two_ridges_has_two_roofs() -> None:
    def spans(x: Metres, y: Metres) -> Metres:
        return 4 + 3 * (1 - np.abs(np.abs(y) - 5) / 5)

    found = roofs(rectangle(30, 20), spans)
    assert [each.form for each in found] == ["gabled", "gabled"]
    assert all(each.direction % 180 == pytest.approx(90) for each in found)
    assert sum(each.outline.area for each in found) == pytest.approx(600, rel=0.01)


def l_shape() -> shapely.Polygon:
    points = [(-8, -4), (8, -4), (8, 4), (0, 4), (0, 11), (-8, 11), (-8, -4)]
    return shapely.Polygon([(EAST + x, NORTH + y) for x, y in points])


def test_wings_cover_a_footprint_without_overlapping() -> None:
    footprint = l_shape()
    parts = wings(footprint)
    assert len(parts) == 2
    assert parts[0].area >= parts[1].area
    assert shapely.union_all(parts).symmetric_difference(footprint).area < 0.1
    assert parts[0].intersection(parts[1]).area < 0.1
    assert wings(rectangle(12, 8, 33)) == [rectangle(12, 8, 33)]


def test_each_wing_has_a_ridge_of_its_own() -> None:
    def shape(x: Metres, y: Metres) -> Metres:
        main = 5 + 3 * (1 - np.abs(y) / 4)
        wing = 4 + 3 * (1 - np.abs(x + 4) / 4)
        return np.where(y < 4, main, wing)

    found = roofs(l_shape(), shape)
    assert [each.form for each in found] == ["gabled", "gabled"]
    directions = [each.direction % 180 for each in found]
    assert abs(directions[0] - directions[1]) == pytest.approx(90)
    assert found[0].ridge == pytest.approx(8, abs=0.3)


def test_a_wing_that_cannot_be_read_is_a_guess_from_the_house() -> None:
    house = rectangle(14, 8)
    porch = shapely.box(EAST - 2, NORTH + 3.9, EAST + 2, NORTH + 6.6)

    def shape(x: Metres, y: Metres) -> Metres:
        return np.where(y > 4, 2.5, pitched(5, 8, 14, 8, 90)(x, y))

    found = roofs(house.union(porch), shape)
    assert [each.source for each in found] == ["measured", "inferred"]
    assert found[1].error is None
    # About as high as what is over it, and not as high as the house.
    assert FITTING.eaves <= found[1].eaves <= found[1].ridge < 3.5


def test_wings_that_are_not_square_to_each_other_each_have_a_roof() -> None:
    """As at Tilshead's petrol station, whose two ranges are 33 degrees apart."""
    front, back = rectangle(26, 11, 60), rectangle(16, 8, 27)
    back = shapely.transform(back, lambda points: points + np.array([2.0, 15.0]))
    whole = front.union(back)
    assert whole.geom_type == "Polygon"

    def shape(x: Metres, y: Metres) -> Metres:
        over = shapely.contains_xy(front, x + EAST, y + NORTH)
        return np.where(
            over, pitched(4.5, 8, 26, 11, 60)(x, y), pitched(3, 6, 16, 8, 27)(x - 2, y - 15)
        )

    found = roofs(whole, shape)
    assert len(found) >= 2
    assert shapely.union_all([each.outline for each in found]).area == pytest.approx(
        whole.area, rel=0.01
    )
    directions = sorted(each.direction % 180 for each in found[:2])
    assert directions == pytest.approx([27, 60], abs=1)
    assert {each.source for each in found[:2]} == {"measured"}


def test_a_guess_at_a_wing_is_no_higher_than_what_is_over_it() -> None:
    house, wing = rectangle(20, 8), shapely.box(EAST - 4, NORTH + 3.9, EAST + 4, NORTH + 13)

    def shape(x: Metres, y: Metres) -> Metres:
        # Two ridges and a dip between them, which no one roof fits.
        rough = 3.2 + 0.9 * np.cos(x * 2.4) * np.cos(y * 1.3)
        return np.where(y > 4, rough, pitched(5, 9, 20, 8, 90)(x, y))

    found = roofs(house.union(wing), shape)
    assert [each.source for each in found] == ["measured", "inferred"]
    assert found[1].ridge <= 4.2


def test_a_courtyard_is_left_alone() -> None:
    whole: Any = rectangle(30, 30)
    yard = whole.difference(rectangle(10, 10))
    assert wings(yard) != [yard]
    for part in wings(yard):
        assert not part.interiors


@pytest.mark.parametrize("noise", [0, 1e-12, -1e-12])
def test_ties_do_not_go_by_the_last_digits(noise: float) -> None:
    """Two maths libraries can differ there, and have to cut a footprint the same way."""
    edges = np.arange(6.0)
    inside = np.ones((5, 5), dtype=np.bool_)
    inside[2, 2] = False
    nudged = edges + noise * np.arange(6)
    assert _largest(inside, nudged, edges)[1] == _largest(inside, edges, edges)[1]
    # Level, or a hair off it either way, and not a right angle.
    level = shapely.Polygon([(0, 0), (10, noise), (10, 5), (0, 5)])
    assert main_angle(level) == pytest.approx(0, abs=1e-8)
    assert _directions(level, FITTING) == [0]


def test_a_church_has_a_tower_of_its_own() -> None:
    """A square at the west end stands over the nave, whose ridge it does not raise."""
    nave = shapely.box(EAST - 6, NORTH - 4, EAST + 12, NORTH + 4)
    tower = shapely.box(EAST - 12, NORTH - 3, EAST - 6, NORTH + 3)

    def shape(x: Metres, y: Metres) -> Metres:
        return np.where(x < -6, 14.0, 5 + 4 * (1 - np.abs(y) / 4))

    church = nave.union(tower)
    found = roofs(church, shape, height=14, use="church")
    assert [each.form for each in found] == ["gabled", "flat"]
    assert found[1].eaves == pytest.approx(14, abs=0.1)
    assert found[1].outline.area == pytest.approx(36, rel=0.05)
    assert found[0].ridge == pytest.approx(9, abs=0.4)
    assert shapely.union_all([each.outline for each in found]).area == pytest.approx(
        church.area, rel=0.01
    )
    # It is only looked for in a church.
    assert "flat" not in [each.form for each in roofs(nave, shape, height=9, use="house")]


def test_what_is_round_has_a_cone() -> None:
    silo = shapely.Point(EAST, NORTH).buffer(7)

    def cone(x: Metres, y: Metres) -> Metres:
        return 14 + 4 * (1 - np.hypot(x, y) / 7)

    roof = only(roofs(silo, cone, height=18))
    assert roof.form == "conical"
    assert (roof.eaves, roof.ridge) == pytest.approx((14, 18), abs=0.4)
    level = only(roofs(silo, lambda x, y: np.full_like(x, 9.0), height=9))
    assert level.form == "flat"
    # A house is not round, however many corners it has.
    assert not is_round(l_shape())


def test_a_great_house_that_no_form_fits_has_a_rough_one() -> None:
    """Two ridges side by side with a valley between them, which is not what one roof comes to."""
    house = rectangle(22, 15)

    def shape(x: Metres, y: Metres) -> Metres:
        return 6 + 2.6 * (1 - np.abs(np.abs(y) - 3.75) / 3.75) + 0.5 * np.cos(x)

    (roof, *_) = roofs(house, shape, height=8.6)
    assert roof.ridge <= 8.6 * FITTING.over
    assert roof.form != "mono-pitch"


def test_what_is_guessed_is_no_higher_than_its_storeys() -> None:
    def tree(x: Metres, y: Metres) -> Metres:
        bumps = 2.5 * np.sin(x * 2.1) * np.cos(y * 1.7)
        boughs: Metres = np.where(x > -3, 10 - 0.15 * x**2 + bumps, 0)
        return boughs

    hall = rectangle(14, 7)
    (roof,) = roofs(hall, pitched(3, 5, 14, 7, 90), trees=tree, height=9, storeys=1)
    assert roof.source == "inferred"
    assert roof.eaves <= FITTING.storey + FITTING.plinth + 1e-6


def test_a_footprint_that_goes_on_past_its_roof_has_a_gable() -> None:
    """As an area's shift leaves many: the house is two metres short of the end of it."""

    def shape(x: Metres, y: Metres) -> Metres:
        return np.where(x < 5, pitched(5, 8, 10, 8, 90)(x, y), 0)

    roof = only(
        roofs(rectangle(14, 8), shape, over=shapely.box(EAST - 7, NORTH - 4, EAST + 5, NORTH + 4))
    )
    assert roof.form == "gabled"


def test_a_guess_at_a_home_has_room_for_its_storeys() -> None:
    """A lean-to along the back of a terrace, which reads as one long slope down to three metres."""
    terrace = rectangle(18, 11)

    def shape(x: Metres, y: Metres) -> Metres:
        rough = 0.5 * np.cos(x * 1.9) * np.cos(y * 1.7)
        heights: Metres = np.where(y > 1, 2.9, 5 + 3 * (1 - np.abs(y + 2.2) / 3.3)) + rough
        return heights

    for storeys in (None, 2):
        (roof, *_) = roofs(terrace, shape, height=7.8, use="terrace", storeys=storeys)
        if roof.source == "inferred" and roof.form != "flat":
            assert roof.ridge - roof.eaves <= 0.8 * 5.5 + 1e-6
        if storeys:
            assert roof.eaves >= 2 * FITTING.lowest - 1e-6
