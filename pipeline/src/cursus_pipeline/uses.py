"""What buildings are used for, out of everything that the map says of them and around them.

The evidence, the best first:

1. what somebody saw, which an override says, and which never comes here;
2. `mapped`: the tags of the building itself;
3. `point`: a place such as a shop that is mapped as a point inside its footprint;
4. `land`: the grounds or the land that it stands in, such as a farmyard.

A building that nothing says anything of has no use, and is drawn by its size and shape. Land says
the least: it has many sorts of building on it, so only some land counts, and only for buildings
that are large enough not to be sheds.
"""

import re
from collections.abc import Iterable, Mapping, Sequence

import numpy as np
import shapely

from cursus_pipeline.tables import Observation, middle

type Tags = Mapping[str, str]

# A petrol station, until the shape of the building says whether it is the shop or the canopy over
# the pumps: see `settle`. It is never published.
FUEL = "fuel"

# `building=*`, where that says what it is.
BUILDINGS: Mapping[str, str] = {
    **dict.fromkeys(
        ("house", "detached", "semi", "semidetached_house", "cottage", "farm", "residential"),
        "house",
    ),
    "terrace": "terrace",
    "apartments": "flats",
    "bungalow": "bungalow",
    **dict.fromkeys(("garage", "garages"), "garage"),
    **dict.fromkeys(("shed", "hut", "outbuilding", "greenhouse", "bunker"), "outbuilding"),
    **dict.fromkeys(("barn", "stable"), "barn"),
    **dict.fromkeys(("farm_auxiliary", "cowshed", "sty"), "farm_shed"),
    **dict.fromkeys(("industrial", "warehouse", "manufacture", "factory"), "industrial_shed"),
    **dict.fromkeys(("retail", "shop", "supermarket", "kiosk"), "shop"),
    **dict.fromkeys(("pub", "hotel"), "pub"),
    **dict.fromkeys(("church", "cathedral"), "church"),
    "chapel": "chapel",
    **dict.fromkeys(("school", "kindergarten", "college", "university"), "school"),
    **dict.fromkeys(
        ("hall", "village_hall", "community_centre", "sports_hall", "sports_centre", "pavilion"),
        "hall",
    ),
    **dict.fromkeys(("office", "commercial", "government", "hospital"), "office"),
    **dict.fromkeys(("barracks", "dormitory"), "barracks"),
    "hangar": "hangar",
    **dict.fromkeys(("roof", "carport", "canopy"), "canopy"),
    "shelter": "shelter",
    **dict.fromkeys(("service", "transformer_tower", "substation"), "utility"),
    **dict.fromkeys(("silo", "storage_tank", "water_tower", "digester", "clarifier"), "tank"),
    "ruins": "ruin",
    **dict.fromkeys(("static_caravan", "caravan"), "caravan"),
}
# Of those, what says how it is used and little of what it looks like. What is inside it says more.
LOOSE = frozenset(
    ("residential", "retail", "commercial", "industrial", "service", "office", "government")
)
# Of those, homes. People cut hair and let rooms in a house, and it goes on being one.
HOMES = frozenset({"house", "terrace", "flats", "bungalow"})

# What goes on at a place, by the tag that says so. Anything else, such as a bench, says nothing.
PLACES: Mapping[str, Mapping[str, str]] = {
    "amenity": {
        "fuel": FUEL,
        "place_of_worship": "church",
        **dict.fromkeys(("school", "kindergarten", "college"), "school"),
        "pub": "pub",
        "bar": "pub",
        **dict.fromkeys(("village_hall", "community_centre", "social_centre"), "hall"),
        **dict.fromkeys(
            ("cafe", "restaurant", "fast_food", "post_office", "pharmacy", "bank"), "shop"
        ),
        **dict.fromkeys(("doctors", "dentist", "clinic", "veterinary", "townhall"), "office"),
        "shelter": "shelter",
        "fire_station": "utility",
    },
    "man_made": {
        "works": "industrial_shed",
        **dict.fromkeys(
            ("silo", "storage_tank", "water_tower", "clarifier", "wastewater_digester"), "tank"
        ),
        **dict.fromkeys(("pumping_station", "water_works"), "utility"),
    },
    "power": {"substation": "utility", "transformer": "utility"},
    "aeroway": {"hangar": "hangar"},
    "military": {"barracks": "barracks"},
    "leisure": {"sports_centre": "hall", "sports_hall": "hall"},
    "tourism": {"hotel": "pub"},
    "historic": {"ruins": "ruin"},
}
# These say nearly the same whatever their value is.
SHEDS = frozenset({"car_repair", "storage_rental", "trade", "car", "agrarian"})
WEAK = frozenset({"office", "craft", "healthcare"})

# What buildings are on some land, by its tag, and how large one has to be in square metres to
# count. What is smaller is a shed or a garage there. Retail land is left out: photographs show that
# what is on it, other than what is mapped as a shop, is mostly the yards and outhouses of pubs.
LAND: Mapping[tuple[str, str], tuple[str, float]] = {
    ("landuse", "farmyard"): ("farm_shed", 60),
    ("landuse", "industrial"): ("industrial_shed", 100),
    ("amenity", "school"): ("school", 60),
    ("amenity", "fuel"): (FUEL, 30),
    ("military", "barracks"): ("barracks", 150),
}
# Chapels are smaller and plainer than churches. These are who has them.
CHAPELS = re.compile(r"methodist|baptist|congregational|united_reformed|evangelical|quaker")
# What the end of a building's name says that it is, for one that has nothing better.
NAMES = (
    (re.compile(r"(?i)\bchapel$"), "chapel"),
    (re.compile(r"(?i)\bchurch$"), "church"),
    (re.compile(r"(?i)\b(inn|arms|hotel)$"), "pub"),
    (re.compile(r"(?i)\b(village|memorial|parish|community|church|scout) hall$"), "hall"),
    (re.compile(r"(?i)\bschool$"), "school"),
)
# How far a shop can be from the pumps, in metres.
FORECOURT = 30.0


def _worship(tags: Tags, found: str) -> str:
    said = tags.get("denomination", "").lower()
    if found == "church" and (
        CHAPELS.search(said) or re.search(r"(?i)chapel", tags.get("name", ""))
    ):
        return "chapel"
    return found


def place_use(tags: Tags) -> str | None:
    """What goes on at a place, or None if its tags do not say, or it says nothing of a building."""
    shop = tags.get("shop", "no")
    for key, known in PLACES.items():
        if found := known.get(tags.get(key, "")):
            # A shop with pumps is a shop, whichever tag is the first.
            return "fuel_shop" if found == FUEL and shop != "no" else _worship(tags, found)
    if shop in SHEDS:
        return "industrial_shed"
    if shop not in ("no", "vacant"):
        return "shop"
    if any(tags.get(key, "no") != "no" for key in WEAK):
        return "office"
    return None


def own_use(tags: Tags) -> tuple[str | None, bool]:
    """What a building's own tags say that it is, and whether what is inside it may say better."""
    if tags.get("ruins") == "yes":
        return "ruin", False
    kind = tags.get("building", "")
    built, within = BUILDINGS.get(kind), place_use(tags)
    if within is None and built not in HOMES:
        within = _by_name(tags.get("name", ""))
    if built is None:
        # That there is only an office in it says little.
        return within, within in (None, "office")
    if kind in LOOSE:
        return within or built, within is None or within == "office"
    if built in HOMES:
        return (within, False) if _takes_over(within) else (built, True)
    # What it was built as is what it looks like: a barn with a shop in it is a barn.
    return _worship(tags, built), False


def _by_name(name: str) -> str | None:
    # An old school or chapel is mostly a house now.
    if re.search(r"(?i)\bold\b", name):
        return None
    return next((use for pattern, use in NAMES if pattern.search(name)), None)


def _takes_over(use: str | None) -> bool:
    """Whether a house with this in it no longer looks like one."""
    return use not in (None, "office", "shop", "shelter", "industrial_shed")


def uses_of(
    buildings: Sequence[Observation], around: Iterable[Observation]
) -> list[tuple[str, str] | None]:
    """The use of each building, and the evidence for it: `mapped`, `point` or `land`.

    `around` has the places and the land. Everything is where its source has it, so this goes
    before any building is shifted.
    """
    rows = list(around)
    points = [
        (each, use)
        for each in rows
        if each.role == "place"
        and each.geometry.geom_type == "Point"
        and (use := place_use(each.tags))
    ]
    grounds = [
        (each, *found)
        for each in rows
        if each.role in ("place", "landuse") and each.geometry.area > 0
        if (found := _land_use(each.tags))
    ]
    shapes = np.array([each.geometry for each in buildings], dtype=object)
    tree = shapely.STRtree(shapes)
    inside: dict[int, list[str]] = {}
    for each, use in points:
        for k in tree.query(each.geometry, predicate="intersects").tolist():
            inside.setdefault(k, []).append(use)
    standing: dict[int, list[tuple[float, str]]] = {}
    middles = shapely.STRtree([shapely.Point(middle(each.geometry)) for each in buildings])
    for each, use, least in grounds:
        shapely.prepare(each.geometry)
        for k in middles.query(each.geometry, predicate="intersects").tolist():
            if shapes[k].area >= least and each.obs_id != buildings[k].obs_id:
                standing.setdefault(k, []).append((round(each.geometry.area, 3), use))
    known: list[tuple[str, str] | None] = []
    for k, building in enumerate(buildings):
        own, open_to_more = own_use(building.tags)
        within = _most(inside.get(k, []))
        if own and open_to_more and BUILDINGS.get(building.tags.get("building", "")) in HOMES:
            within = within if _takes_over(within) else None
        if within and (own is None or open_to_more):
            known.append((within, "point"))
        elif own:
            known.append((own, "mapped"))
        elif here := standing.get(k):
            # The smallest piece of land says the most.
            known.append((min(here)[1], "land"))
        else:
            known.append(None)
    # Of the shops by some pumps, the nearest is the one that they belong to.
    shops = [k for k, each in enumerate(known) if each and each[0] == "shop"]
    for each in (*rows, *buildings):
        if each.tags.get("amenity") != "fuel" or not shops:
            continue
        # To the millimetre, so that of two as near the first is the same one on any machine.
        away = np.round(shapely.distance(shapes[shops], each.geometry), 3)
        if away.min() <= FORECOURT:
            nearest = shops[int(away.argmin())]
            known[nearest] = "fuel_shop", (known[nearest] or ("", "mapped"))[1]
    return known


def _most(uses: Sequence[str]) -> str | None:
    """Which of the places in one building it goes by: the one that it has the most of, and never
    an office if there is something else."""
    better = [each for each in uses if each != "office"] or list(uses)
    if "shop" in better and FUEL in better:
        return "fuel_shop"
    return max(sorted(set(better)), key=better.count, default=None)


def _land_use(tags: Tags) -> tuple[str, float] | None:
    return next((found for (key, value), found in LAND.items() if tags.get(key) == value), None)


def settle(use: str, flat: bool) -> str:
    """The use to publish, given whether the building has a level top.

    A petrol station is mapped as one thing. The building in it with a level top is the canopy.
    """
    if use != FUEL:
        return use
    return "canopy" if flat else "fuel_shop"
