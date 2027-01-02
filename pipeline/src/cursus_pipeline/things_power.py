"""Things that carry electricity and signals: pylons, poles, masts, towers and substations.

Where a pylon or a pole stands and how high it is come with the wires that it holds, from
`wires.py`. What holds no wire is placed here.
"""

import math

import shapely

from cursus_pipeline.power import LAYOUTS, OPTIONS, SUPPORTS, see_mast, thing_of
from cursus_pipeline.tables import Version
from cursus_pipeline.thing_families import Around, Family, Placed, heading
from cursus_pipeline.way_widths import width_of

CLASSES = {
    "pylon": ("carries", "strain"),
    "power_pole": ("branch", "carries", "stay", "strain", "transformer", "variant"),
    "telephone_pole": ("stay",),
    "mast": ("variant",),
    "tower": ("variant",),
    "substation_kit": ("variant",),
}
# How high each is if nothing says, in metres.
HEIGHTS = {"telephone_pole": 7.4, "mast": OPTIONS.mast, "tower": 25.0}
# A mast this near to a pylon is the aerials on it.
ON_PYLON = 9.0


def place(version: Version, around: Around) -> Placed | None:
    class_ = version.class_.removeprefix("thing.")
    here = version.geometry.x, version.geometry.y
    variant = version.attrs.get("variant")
    if version.class_ in SUPPORTS:
        held = around.held.get(version.feature)
        if held is None:
            usual = LAYOUTS["132" if class_ == "pylon" else "11"].height
            return Placed(
                *here, height=_mapped(version) or usual, attrs={"variant": variant} if variant else {},
                height_source="mapped" if _mapped(version) else "inferred",
            )  # fmt: skip
        attrs = {name: held.attrs[name] for name in CLASSES[class_] if name in held.attrs}
        for name in ("branch", "stay"):
            if name in attrs:
                attrs[name] = round(float(attrs[name]) * 10) % 3600
        if "stay" in attrs and not _room_for_stay(
            held.place, float(held.attrs["stay"]), held.height, around
        ):
            del attrs["stay"]
        facing = held.attrs.get("facing")
        return Placed(
            *held.place,
            facing=None if facing is None else float(facing),
            facing_source=None if facing is None else "inferred",
            height=held.height,
            height_source=held.height_source,
            attrs=attrs,
        )
    if class_ == "substation_kit":
        return Placed(*here, facing=_beside(version, around), attrs={"variant": variant})
    if class_ in ("mast", "tower"):
        if any(
            each.class_ == "thing.pylon" and each.geometry.distance(version.geometry) <= ON_PYLON
            for each in around.things
        ):
            return None
        seen = see_mast(around.canopy, here) if around.canopy else None
        if seen and variant != "water":
            return Placed(
                seen.easting, seen.northing, height=seen.top, height_source="measured",
                attrs={"variant": variant},
            )  # fmt: skip
    mapped = _mapped(version)
    return Placed(
        *here,
        height=mapped or HEIGHTS[class_],
        height_source="mapped" if mapped else "inferred",
        attrs={"variant": variant} if class_ != "telephone_pole" else {},
    )


def _mapped(version: Version) -> float | None:
    height = version.attrs.get("height")
    return float(height) if isinstance(height, int | float) else None


def _room_for_stay(
    place: tuple[float, float], bearing: float, height: float, around: Around
) -> bool:
    """Whether the foot of a stay is clear of roads and buildings."""
    out, way = (height - 1.05) * 0.52, math.radians(bearing)
    line = shapely.LineString(
        [place, (place[0] + out * math.sin(way), place[1] + out * math.cos(way))]
    )
    if any(each.geometry.intersects(line) for each in around.buildings):
        return False
    return not any(
        each.geometry.distance(line) < width_of(each, around.widths) / 2 for each in around.ways
    )


def _beside(version: Version, around: Around) -> float | None:
    """The line of the fence or the wall that is nearest to it, if there is one."""
    near = [
        (round(each.geometry.distance(version.geometry), 3), each.feature, each.geometry)
        for each in around.lines
    ]
    if not near:
        return None
    _, _, line = min(near, key=lambda each: each[:2])
    return heading(line, line.project(version.geometry))


FAMILY = Family(name="power", classes=CLASSES, observe=thing_of, place=place)
