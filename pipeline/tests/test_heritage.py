"""What Historic England's records do to sites and buildings, on small invented ones."""

from dataclasses import replace

import pytest
import shapely
from shapely.geometry.base import BaseGeometry

from cursus_pipeline import identity
from cursus_pipeline.authored import Plan
from cursus_pipeline.heritage import enrich, proposals, standing
from cursus_pipeline.identity import Ledger, append, known_features, mint
from cursus_pipeline.tables import Attributes, Observation, Version
from cursus_pipeline.versions import choose
from cursus_pipeline.way_profiles import site_polygons

EAST, NORTH = 412_000, 142_000
PLAN = Plan("present", "2027", "possible", ("osm", "monuments", "listed", "aerial"), {}, "")
MAPPED = {"SU1040"}


def disc(x: float, y: float, radius: float) -> BaseGeometry:
    return shapely.Point(EAST + x, NORTH + y).buffer(radius)


def row(
    obs_id: str,
    class_: str,
    geometry: BaseGeometry,
    owner: str = "SU1040",
    role: str | None = None,
    **attrs: str,
) -> Observation:
    source = obs_id.partition(":")[0]
    values: Attributes = dict(attrs)
    return Observation(
        obs_id, role or class_.partition(".")[0], source, "1", None, None, None, "unknown",
        class_, values, {}, (), geometry, owner,
    )  # fmt: skip


def point(number: int, x: float, y: float) -> Observation:
    """A barrow that the map has as a point."""
    return row(f"osm:node/{number}", "site.barrow", shapely.Point(EAST + x, NORTH + y))


def monument(number: int, name: str, shape: BaseGeometry, owner: str = "SU1040") -> Observation:
    class_ = "site.barrow" if name.startswith("Bowl barrow") else "site.monument"
    entry = str(number)
    return row(f"monuments:{number}", class_, shape, owner, name=name, list_entry=entry)


def trace(record: str, types: str, period: str, shape: BaseGeometry, number: int) -> Observation:
    terms = {"reference": record, "site_type": types, "period": period}
    return row(f"aerial:{number}", "trace.ditch", shape, **terms)


def ledger_of(*rows: Observation) -> Ledger:
    return append(Ledger(), known_features(rows, [], Ledger()))[0]


def selected(rows: list[Observation], ledger: Ledger) -> dict[str, Version]:
    found, _ = choose(PLAN, rows, [], [], ledger, MAPPED)
    return {each.feature: each for each in found}


def test_a_site_keeps_its_id_when_a_monument_is_the_same_thing() -> None:
    """And the barrow that was only a point gains the outline of the law."""
    site, outline = point(1, 0, 0), disc(3, 0, 20)
    law = monument(7, "Bowl barrow in a wood", outline)
    ledger = ledger_of(site)
    (match,) = proposals([site, law], ledger).matches
    assert match.row.feature == mint(site.founding)
    assert match.row.observations == (site.founding, law.founding)
    decided = ledger.with_rows([match.row])
    (version,) = selected([law, site], decided).values()
    assert version.feature == mint(site.founding)
    assert version.geometry == outline and version.class_ == "site.barrow"
    assert version.evidence[:2] == (site.obs_id, law.obs_id)
    assert version.attrs["list_entry"] == "7"
    # Nothing is left to append or to decide, and a second look proposes nothing.
    known = known_features([site, law], [], decided)
    assert append(decided, known)[1] == []
    assert identity.problems(decided, known, MAPPED, {"present"}) == []
    assert proposals([site, law], decided).matches == []


def test_what_the_map_says_of_a_site_counts_before_the_law() -> None:
    drawn = replace(row("osm:way/1", "site.monument", disc(0, 0, 50)), attrs={"name": "The Camp"})
    law = monument(7, "Earthwork on a hill", disc(0, 0, 60))
    ledger = ledger_of(drawn)
    (match,) = proposals([drawn, law], ledger).matches
    (version,) = selected([drawn, law], ledger.with_rows([match.row])).values()
    assert version.attrs["name"] == "The Camp" and version.geometry == drawn.geometry


def test_a_monument_that_is_nothing_else_founds_one_site() -> None:
    law = monument(7, "Field system on a down", disc(0, 0, 200))
    far = point(1, 1000, 0)
    ledger = ledger_of(far)
    assert proposals([far, law], ledger).matches == []
    after, added = append(ledger, known_features([far, law], [], ledger))
    assert added == [mint(law.founding)] and after.entries[added[0]].founding == law.founding
    # The tables of two tiles both have it.
    found = selected([far, law, law], after)
    assert found.keys() == {mint(far.founding), mint(law.founding)}
    assert found[mint(law.founding)].attrs["name"] == "Field system on a down"


@pytest.mark.parametrize(
    ("name", "sites"),
    [
        # Several barrows in one monument, one of several, and two sites in what is one barrow.
        ("Two bowl barrows on a down", [point(1, -10, 0), point(2, 10, 0)]),
        ("Two bowl barrows on a down", [point(1, -10, 0)]),
        ("Bowl barrow on a down", [point(1, -10, 0), point(2, 10, 0)]),
        # A barrow in an enclosure is not the enclosure.
        ("Enclosure on a down", [row("osm:way/1", "site.barrow", disc(0, 0, 35))]),
        # An outline around a group of barrows that reaches well past this one.
        ("Bowl barrow on a down", [row("osm:relation/1", "site.monument", disc(250, 0, 300))]),
    ],
)
def test_a_monument_that_only_has_sites_in_it_is_not_matched(
    name: str, sites: list[Observation]
) -> None:
    law = monument(7, name, disc(0, 0, 40))
    far = monument(8, "Bowl barrow elsewhere", disc(400, 0, 40))
    ledger = ledger_of(*sites)
    found = proposals([*sites, law, far], ledger)
    assert found.matches == []
    assert any("monuments:7" in line for line in found.others)
    after, _ = append(ledger, known_features([*sites, law], [], ledger))
    versions = selected([*sites, law], after)
    assert versions.keys() == {mint(each.founding) for each in (*sites, law)}
    for site in sites:
        if site.obs_id != "osm:relation/1":
            assert law.obs_id in versions[mint(site.founding)].evidence


def test_a_stone_is_never_a_monument() -> None:
    stone = row("osm:way/1", "site.stone", disc(0, 0, 2))
    law = monument(7, "Bowl barrow with a stone", disc(0, 0, 20))
    assert proposals([stone, law], ledger_of(stone)).matches == []


def test_a_monument_that_is_no_longer_on_the_list_has_to_be_decided() -> None:
    site, law = point(1, 0, 0), monument(7, "Bowl barrow in a wood", disc(0, 0, 20))
    ledger = ledger_of(site)
    decided = ledger.with_rows([proposals([site, law], ledger).matches[0].row])
    (problem,) = identity.undecided(decided, known_features([site], [], decided), MAPPED)
    assert "rests on less than it did" in problem and "monuments:7#site" in problem


def test_monuments_of_tiles_that_are_not_mirrored_are_left_out() -> None:
    away = monument(7, "Field system on a down", disc(0, 0, 200), owner="SU1540")
    assert standing([away], Ledger(), MAPPED) == []
    # Not if it stands for something of a tile that is.
    site, law = point(1, 0, 0), monument(8, "Bowl barrow", disc(0, 0, 20), owner="SU1540")
    ledger = ledger_of(site)
    (entry,) = ledger.entries.values()
    joined = ledger.with_rows([replace(entry, observations=(site.founding, law.founding))])
    assert standing([site, law], joined, MAPPED) == [site, law]


def test_periods_and_types_come_with_their_evidence() -> None:
    barrow, tank = point(1, 0, 0), row("osm:node/2", "site.monument", shapely.Point(EAST, NORTH))
    rows = [
        barrow,
        tank,
        trace("11", "bowl barrow; gunpost", "bronze age; 20th century", disc(1, 0, 12), 1),
        trace("12", "disc barrow", "neolithic", disc(20, 0, 7), 2),
    ]
    found = selected(rows, ledger_of(barrow, tank))
    version = found[mint(barrow.founding)]
    assert version.attrs == {"site_type": "bowl barrow", "period": "bronze age"}
    assert version.evidence == (
        "osm:node/1",
        "outline (mapped): aerial mapping, record 11",
        "site_type (mapped): aerial mapping, record 11",
        "period (mapped): aerial mapping, record 11",
    )
    assert version.geometry.equals(disc(1, 0, 12).convex_hull)
    # The tank that stands on the barrow is not prehistoric.
    assert found[mint(tank.founding)].attrs == {}


def test_an_outline_from_the_air_is_of_one_barrow_only() -> None:
    one, two = point(1, -8, 0), point(2, 8, 0)
    both = trace("11", "round barrow", "bronze age", disc(0, 0, 20), 1)
    found = selected([one, two, both], ledger_of(one, two))
    assert {each.geometry.geom_type for each in found.values()} == {"Point"}


def test_a_listing_goes_to_the_building_that_it_lies_on() -> None:
    house = row("osm:way/1", "building", shapely.box(EAST, NORTH, EAST + 10, NORTH + 10))
    named = row("osm:way/2", "building", shapely.box(EAST + 30, NORTH, EAST + 40, NORTH + 10))
    named = replace(named, attrs={"name": "St Mary's"})
    shed = row("osm:way/3", "building", shapely.box(EAST + 50, NORTH, EAST + 53, NORTH + 3))

    def listing(number: int, x: float, name: str, class_: str = "building") -> Observation:
        attrs = {"list_entry": str(number), "listed_name": name, "listed_grade": "II"}
        place = shapely.Point(EAST + x, NORTH + 2)
        return row(f"listed:{number}", f"listing.{class_}", place, **attrs)

    rows = [
        house,
        named,
        shed,
        listing(1, 5, "The Inn"),
        listing(2, 41, "Church of St Mary"),
        listing(3, 47, "Gone Farm"),
        listing(4, 51, "Wall to Gone Farm", "structure"),
    ]
    found = selected(rows, ledger_of(house, named, shed))
    inn, church = found[mint(house.founding)], found[mint(named.founding)]
    assert inn.attrs == {
        "name": "The Inn", "listed_name": "The Inn", "list_entry": "1", "listed_grade": "II",
    }  # fmt: skip
    assert inn.evidence == ("osm:way/1", "listed:1")
    assert (church.attrs["name"], church.attrs["list_entry"]) == ("St Mary's", "2")
    # It is 3 m from the one point, and the other is of the wall beside it.
    assert found[mint(shed.founding)].attrs == {}


def test_without_these_layers_nothing_changes() -> None:
    site = point(1, 0, 0)
    (version,) = selected([site], ledger_of(site)).values()
    assert enrich([version], [site]) == [version]


def test_scheduled_outlines_count_as_sites() -> None:
    """Each shape once, as a change that fades out twice would be another one."""
    here, there = shapely.box(0, 0, 10, 10), shapely.box(20, 0, 30, 10)
    site = replace(point(1, 0, 0), geometry=here)
    (version,) = selected([site], ledger_of(site)).values()
    assert site_polygons([version]) == [here]
    law = [monument(1, "A", here), monument(2, "B", there), monument(2, "B", there)]
    assert site_polygons([version, version], law) == [here, there]
