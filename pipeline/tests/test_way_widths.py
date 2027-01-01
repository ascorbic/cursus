"""How wide ways are."""

import pytest
import shapely
from test_derived import X, Y, version

from cursus_pipeline.tables import Attributes
from cursus_pipeline.way_widths import width_of

LINE = shapely.LineString([(X, Y), (X + 50, Y)])


@pytest.mark.parametrize(
    ("class_", "attrs", "width"),
    [
        ("way.road.major", {"value": "highway=trunk", "lanes": 2}, 7.8),
        ("way.road.major", {"value": "highway=trunk", "lanes": 2, "one_way": "forward"}, 7.3),
        # One lane of it that is open, with the other hatched.
        ("way.road.major", {"value": "highway=trunk", "lanes": 1, "one_way": "forward"}, 7.3),
        ("way.road.major", {"value": "highway=primary", "lanes": 2}, 6.8),
        ("way.road.major", {"value": "highway=primary"}, 6.8),
        ("way.road.major", {"value": "highway=secondary", "lanes": 2}, 6.5),
        # An arm of a roundabout, and the ring, which has the same tags but for one.
        ("way.road.major", {"value": "highway=primary", "one_way": "forward"}, 4.5),
        (
            "way.road.major",
            {"value": "highway=primary", "one_way": "forward", "roundabout": True},
            6.8,
        ),
        (
            "way.road.major",
            {"value": "highway=trunk", "lanes": 3, "one_way": "forward", "roundabout": True},
            10.95,
        ),
        ("way.road.minor", {"value": "highway=tertiary", "lanes": 2}, 6.8),
        ("way.road.minor", {"value": "highway=tertiary"}, 5.5),
        ("way.road.minor", {"value": "highway=residential", "lanes": 2}, 5.5),
        # What the map says counts, unless it cannot be so.
        ("way.road.minor", {"value": "highway=unclassified", "width": 3.7}, 3.7),
        ("way.road.major", {"value": "highway=primary", "width": 68}, 6.8),
        ("way.road.major", {}, 6.8),
        ("way.track", {"value": "highway=track", "lanes": 3}, 3),
    ],
)
def test_width_of(class_: str, attrs: Attributes, width: float) -> None:
    assert width_of(version(class_, LINE, attrs)) == pytest.approx(width)
