"""How wide each way is: what the map says, and otherwise what ways of its kind here measure.

The widths of roads were measured on six tiles around Tilshead and Stonehenge. Tarmac is dark in
the intensity of the lidar, and the grass beside it is bright, so the width of the dark strip at
half the difference is that of the tarmac. Each side of the A303 where it is a dual carriageway
measures 7.3 m in this way, which is what the standard for one is.
"""

import re
from collections.abc import Mapping

from cursus_pipeline.tables import Observation, Version

type Widths = Mapping[str, float]

# By class, and for roads by the source's word for the type, which comes first. Those with
# ` lanes` are for a road that is mapped with two or more, and those with ` one way` for one that
# is so, which for other than a trunk road is an arm of a junction.
WIDTHS: Widths = {
    "way.road.major": 6.8,
    "way.road.minor": 5.5,
    "way.road.service": 4.0,
    "way.track": 3.0,
    "way.path": 1.5,
    "trunk": 7.8,
    "trunk one way": 7.3,
    "primary": 6.8,
    "primary one way": 4.5,
    "secondary": 6.5,
    "secondary one way": 4.5,
    "tertiary lanes": 6.8,
    # Of each lane, for a road that has three or more, or two that go the same way.
    "lane": 3.65,
}
# What a width on the map has to be between to be believed.
LEAST, MOST = 1.0, 20.0


def width_of(way: Version | Observation, widths: Widths = WIDTHS) -> float:
    """The width of a way, in metres."""
    attrs = way.attrs
    mapped = attrs.get("width")
    if isinstance(mapped, int | float) and LEAST <= mapped <= MOST:
        return float(mapped)
    usual = widths[way.class_]
    kind = re.fullmatch(r"highway=(\w+?)(?:_link)?", str(attrs.get("value") or ""))
    if kind is None or not way.class_.startswith("way.road."):
        return usual
    lanes, one_way = attrs.get("lanes"), bool(attrs.get("one_way"))
    count = lanes if isinstance(lanes, int) else 0
    if way.class_ == "way.road.major" and (count >= 3 or (one_way and count == 2)):
        return min(max(count * widths["lane"], usual), MOST)
    ring = bool(attrs.get("roundabout"))
    name = kind[1]
    if one_way and not ring and f"{name} one way" in widths:
        return widths[f"{name} one way"]
    if count >= 2 and f"{name} lanes" in widths:
        return widths[f"{name} lanes"]
    return widths.get(name, usual)


def widest() -> float:
    """The most that any way can be."""
    return MOST
