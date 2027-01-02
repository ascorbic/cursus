"""Which tile owns a geometry, and what the ledger says of it, fixed to literal values.

These are the same on every machine, or the work of one cannot be used with that of another.
"""

import pytest
import shapely
from shapely.geometry.base import BaseGeometry

from cursus_pipeline.identity import fingerprint
from cursus_pipeline.tables import by_size, middle, owner_of

# A corner that four tiles share, SU1540 to the north-east of it.
X, Y = 415_000, 140_000
# About what two maths libraries can differ by in a converted position.
NOISE = 2e-10


@pytest.mark.parametrize(
    ("shape", "owner", "at", "size"),
    [
        pytest.param(shapely.Point(X, Y), "SU1540", (X, Y), 0, id="a point on a corner"),
        pytest.param(shapely.Point(X - 0.001, Y), "SU1040", (X, Y), 0, id="a point just west"),
        pytest.param(
            shapely.LineString([(X, Y + 10), (X, Y + 30)]),
            "SU1540",
            (X, Y + 10),
            20,
            id="along an edge",
        ),
        pytest.param(
            shapely.LineString([(X - 50, Y + 7), (X + 50, Y + 7)]),
            "SU1540",
            (X - 50, Y + 7),
            100,
            id="half on each side of an edge",
        ),
        pytest.param(
            shapely.box(X - 10, Y - 10, X + 10, Y + 10), "SU1540", (X, Y), 400, id="on a corner"
        ),
        pytest.param(
            shapely.box(X - 12, Y - 12, X + 10, Y + 10),
            "SU1035",
            (X - 1, Y - 1),
            484,
            id="mostly south-west of a corner",
        ),
        pytest.param(
            shapely.LineString([(X - 3000, Y - 2000), (X + 2990, Y + 2010)]),
            "SU1040",
            (X - 3000, Y - 2000),
            7208,
            id="a long thin diagonal",
        ),
        pytest.param(
            # Its middle is in its hole, in a tile that it only just reaches.
            shapely.Polygon(
                shapely.box(X - 60, Y + 100, X + 64, Y + 224).exterior,
                [shapely.box(X - 58, Y + 102, X + 62, Y + 222).exterior],
            ),
            "SU1540",
            (X - 58, Y + 102),
            976,
            id="a ring",
        ),
        pytest.param(
            shapely.LineString([(X - 90, Y + 5), (X - 80, Y + 95), (X + 20, Y + 95)]),
            "SU1040",
            (X - 80, Y + 95),
            191,
            id="a bend that its middle is not on",
        ),
        pytest.param(
            shapely.MultiPolygon(
                [shapely.box(X + 30, Y, X + 40, Y + 10), shapely.box(X - 40, Y, X - 30, Y + 10)]
            ),
            "SU1540",
            (X - 30, Y),
            200,
            id="two pieces, one on each side",
        ),
    ],
)
@pytest.mark.parametrize("noise", [0, NOISE, -NOISE])
def test_the_owner_of_awkward_shapes(
    shape: BaseGeometry, owner: str, at: tuple[int, int], size: int, noise: float
) -> None:
    moved = shapely.transform(shape, lambda points: points + noise)
    assert owner_of(moved).ea_name == owner
    assert fingerprint(moved) == (at, size)
    # Nor does it matter which way round it is drawn.
    assert owner_of(shapely.reverse(moved)).ea_name == owner
    assert fingerprint(shapely.reverse(moved)) == (at, size)


def test_the_middle_is_of_the_bounding_box() -> None:
    assert middle(shapely.LineString([(0, 0), (10, 0), (10.001, 4)])) == (5.0005, 2)


def test_shapes_of_one_size_have_an_order() -> None:
    east, west = shapely.box(10, 0, 12, 2), shapely.box(0, 0, 2, 2 + 1e-9)
    large = shapely.box(20, 0, 25, 5)
    for shapes in ([east, west, large], [large, west, east]):
        assert by_size(shapes) == [large, west, east]
