"""What buildings are used for: which evidence wins, and what each sort of it can say."""

from dataclasses import replace
from typing import Any

import numpy as np
import pytest
import shapely

from cursus_pipeline import uses
from cursus_pipeline.observe_osm import roles
from cursus_pipeline.solids import use_of
from cursus_pipeline.tables import USES, Observation, owner_of
from cursus_pipeline.versions import with_uses

EAST, NORTH = 402_000.0, 147_000.0


def row(number: int, role: str, geometry: Any, tags: dict[str, str]) -> Observation:  # noqa: ANN401
    moved = shapely.transform(geometry, lambda points: points + np.array([EAST, NORTH]))
    return Observation(
        obs_id=f"osm:way/{number}",
        role=role,
        source="osm",
        source_version="s",
        retrieved=None,
        observed_from=None,
        observed_to=None,
        observed_basis="unknown",
        class_=role,
        attrs={},
        tags=tags,
        nodes=(),
        geometry=moved,
        owner_tile=owner_of(moved).ea_name,
    )


def building(
    west: float = 0, south: float = 0, size: float = 10, number: int = 1, **tags: str
) -> Observation:
    shape = shapely.box(west, south, west + size, south + size)
    return row(number, "building", shape, {"building": "yes", **tags})


def point(east: float, north: float, number: int = 50, **tags: str) -> Observation:
    return row(number, "place", shapely.Point(east, north), tags)


def land(number: int = 90, **tags: str) -> Observation:
    role = "landuse" if "landuse" in tags or "military" in tags else "place"
    return row(number, role, shapely.box(-100, -100, 100, 100), tags)


YARD = land(landuse="farmyard")
SHOP = point(5, 5, shop="convenience")


def use(each: Observation, *around: Observation) -> tuple[str, str] | None:
    return uses.uses_of([each], [each, *around])[0]


def test_nothing_is_guessed() -> None:
    assert use(building()) is None
    assert use(building(), land(landuse="residential"), land(landuse="military")) is None
    assert use(building(name="The Old Chapel")) is None
    assert use(building(), point(5, 5, amenity="bench"), point(5, 5, shop="vacant")) is None


def test_the_best_evidence_wins() -> None:
    assert use(building(), YARD) == ("farm_shed", "land")
    assert use(building(), YARD, SHOP) == ("shop", "point")
    assert use(building(building="barn"), YARD, SHOP) == ("barn", "mapped")
    assert use(building(amenity="pub"), YARD, SHOP) == ("pub", "mapped")
    # What is outside it says nothing, however near it is.
    assert use(building(), point(10.5, 5, shop="bakery")) is None


@pytest.mark.parametrize(
    ("tags", "inside", "expected"),
    [
        # These only say how it is used, so what is in it says more.
        ({"building": "retail"}, {"amenity": "pub"}, ("pub", "point")),
        ({"building": "commercial"}, {}, ("office", "mapped")),
        # A house with a hairdresser or an office is still a house, but a pub is not.
        ({"building": "house"}, {"shop": "hairdresser"}, ("house", "mapped")),
        ({"building": "house"}, {"office": "lawyer"}, ("house", "mapped")),
        ({"building": "house"}, {"amenity": "pub"}, ("pub", "point")),
        ({"building": "church"}, {"amenity": "cafe"}, ("church", "mapped")),
        ({"name": "The Made-up Arms"}, {}, ("pub", "mapped")),
        ({"building": "house", "name": "Invented School"}, {}, ("house", "mapped")),
        (
            {"amenity": "place_of_worship", "denomination": "methodist"}, {},
            ("chapel", "mapped"),
        ),
        ({"amenity": "place_of_worship"}, {}, ("church", "mapped")),
        ({"man_made": "silo"}, {}, ("tank", "mapped")),
        ({"building": "roof"}, {}, ("canopy", "mapped")),
        ({"ruins": "yes", "building": "barn"}, {}, ("ruin", "mapped")),
    ],
)  # fmt: skip
def test_tags_of_a_building_and_what_is_in_it(
    tags: dict[str, str], inside: dict[str, str], expected: tuple[str, str]
) -> None:
    each = replace(building(), tags={"building": "yes", **tags})
    within = replace(point(5, 5), tags=inside)
    assert use(each, within) == expected


def test_land_only_counts_for_buildings_that_are_no_sheds() -> None:
    school = land(amenity="school")
    assert use(building(size=10), school) == ("school", "land")
    assert use(building(size=5), school) is None
    # The smaller piece of land says more.
    corner = row(91, "landuse", shapely.box(-5, -5, 20, 20), {"landuse": "farmyard"})
    assert use(building(size=12), land(landuse="industrial"), corner) == ("farm_shed", "land")


def test_a_petrol_station_has_a_shop_and_a_canopy() -> None:
    """As that of Tilshead is mapped: two plain buildings, with a point in each."""
    shop, canopy, other = building(), building(0, -15), building(12, 0, number=3, shop="art")
    pumps, till = point(5, -10, amenity="fuel"), point(5, 5, 51, shop="convenience")
    found = uses.uses_of([shop, canopy, other], [pumps, till])
    assert found == [("fuel_shop", "point"), (uses.FUEL, "point"), ("shop", "mapped")]
    # The one that the pumps are in is the canopy if it is level, and otherwise the shop.
    attrs: dict[str, Any] = {"use_mapped": uses.FUEL, "use_from": "point"}
    assert use_of(attrs, flat=True) == ("canopy", "point")
    assert use_of(attrs, flat=False) == ("fuel_shop", "point")


def test_what_was_seen_goes_before_what_is_mapped() -> None:
    attrs: dict[str, Any] = {"use": "chapel", "use_mapped": "shop", "use_from": "land"}
    assert use_of(attrs, flat=False) == ("chapel", "seen")
    assert use_of({}, flat=False) == (None, None)


def test_only_buildings_are_given_a_use() -> None:
    first, second, yard = with_uses([building(), building(500, 500, number=2), YARD])
    assert first.attrs == {"use_mapped": "farm_shed", "use_from": "land"}
    assert second.attrs == {} and yard == YARD


def test_places_are_observed_if_they_say_something() -> None:
    assert list(roles({"shop": "bakery"})) == [("place", "place")]
    assert list(roles({"amenity": "waste_basket"})) == []
    # A bench is a thing, and says nothing of what goes on there.
    assert list(roles({"amenity": "bench"})) == [("thing", "thing.bench")]
    # Its own tags say it already.
    assert list(roles({"building": "yes", "shop": "bakery"})) == [("building", "building")]


def test_every_use_has_a_word_that_is_known() -> None:
    places = {use for known in uses.PLACES.values() for use in known.values()} - {uses.FUEL}
    grounds = {use for use, _ in uses.LAND.values()} - {uses.FUEL}
    assert places | grounds | set(uses.BUILDINGS.values()) <= set(USES)
    assert set(uses.BUILDINGS) >= uses.LOOSE


def test_land_goes_by_the_middle_of_a_building() -> None:
    """Any point inside an L will not do: which one a library picks can differ."""
    bend = shapely.Polygon([(0, 0), (30, 0), (30, 8), (8, 8), (8, 30), (0, 30)])
    barn = row(1, "building", bend, {"building": "yes"})
    for side, expected in ((16, ("farm_shed", "land")), (14, None)):
        yard = row(91, "landuse", shapely.box(-5, -5, side, side), {"landuse": "farmyard"})
        assert use(barn, yard) == expected


@pytest.mark.parametrize("noise", [0, 1e-10, -1e-10])
def test_of_two_shops_as_near_the_pumps_the_first_is_theirs(noise: float) -> None:
    shops = [building(-15 + noise, number=1, shop="art"), building(5, number=2, shop="art")]
    found = uses.uses_of(shops, [point(0, 5, amenity="fuel")])
    assert [each and each[0] for each in found] == ["fuel_shop", "shop"]
