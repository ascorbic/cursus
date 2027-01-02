"""The families of things there are. To add one, add its module here."""

from collections.abc import Mapping

from cursus_pipeline import things_paths, things_power, things_ranges
from cursus_pipeline.tables import Attributes
from cursus_pipeline.thing_families import Family

MODULES = (things_paths, things_power, things_ranges)
FAMILIES: tuple[Family, ...] = tuple(each.FAMILY for each in MODULES)
BY_CLASS: Mapping[str, Family] = {name: each for each in FAMILIES for name in each.classes}


def thing_of(tags: Mapping[str, str]) -> tuple[str, Attributes] | None:
    """The class and the attributes of the thing that an element is, if it is one."""
    return next((found for each in FAMILIES if (found := each.observe(tags))), None)
