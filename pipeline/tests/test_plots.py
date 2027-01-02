from collections.abc import Sequence
from dataclasses import replace

import numpy as np
import pytest
import shapely
from test_hedges import Canopy

from cursus_pipeline import classes, plots, tables
from cursus_pipeline.authored import AuthoredError
from cursus_pipeline.gardens import raised, without_strays
from cursus_pipeline.hardstanding import hard_ground
from cursus_pipeline.plots import chance, dividing_line, homes_of, lay_out
from cursus_pipeline.rasters import Mosaic
from cursus_pipeline.tables import Barrier, Observation, TableError, Version, polygons
from cursus_pipeline.tiles import AREA_EAST, AREA_NORTH, Tile
from cursus_pipeline.vectors import chunk_records
from cursus_pipeline.versions import UNKNOWN
from cursus_pipeline.way_widths import width_of

TILE = Tile(410_000, 140_000)
EAST, NORTH = 412_000, 142_000


def version(
    kind: str, class_: str, geometry: shapely.Geometry, feature: str, **attrs: object
) -> Version:
    return Version(
        feature=feature, version="observed", revision="", basis="observed", valid_from=UNKNOWN,
        valid_to=UNKNOWN, observed_from=None, observed_to=None, kind=kind, class_=class_,
        state="intact", attrs=attrs, nodes=(), geometry=geometry,  # type: ignore[arg-type]
        evidence=(), confidence="mapped", patched_by=(), owner_tile=TILE.ea_name,
    )  # fmt: skip


def building(
    west: float, south: float, name: str, use: str = "house", wide: float = 9, **attrs: object
) -> Version:
    east, north = EAST + west, NORTH + south
    shape = shapely.box(east, north, east + wide, north + 7)
    return version("building", "building", shape, name, use_mapped=use, **attrs)


def road(name: str = "f_road", value: str = "highway=residential", **attrs: object) -> Version:
    line = shapely.LineString([(EAST - 100, NORTH), (EAST + 200, NORTH)])
    return version("way", "way.road.minor", line, name, value=value, name=name, **attrs)


def observed(role: str, class_: str, shape: shapely.Geometry, **attrs: object) -> Observation:
    return Observation(
        obs_id=f"test:{class_}", role=role, source="test", source_version="1", retrieved=None,
        observed_from=None, observed_to=None, observed_basis="unknown", class_=class_,
        attrs=attrs, tags={}, nodes=(), geometry=shape,  # type: ignore[arg-type]
        owner_tile=TILE.ea_name,
    )  # fmt: skip


# Ten homes in a row on one side of a street, and ten behind them that face another.
STREET = [
    *(building(k * 16.0, 12 + (k % 3), f"f_{k:02}") for k in range(10)),
    *(building(k * 16.0 + 3, 52, f"f_{k + 10:02}") for k in range(10)),
]
SECOND = version(
    "way", "way.road.minor",
    shapely.LineString([(EAST - 100, NORTH + 72), (EAST + 200, NORTH + 72)]),
    "f_second", value="highway=unclassified", name="f_second",
)  # fmt: skip
WAYS = [road(), SECOND]
GROUND = Canopy(
    np.full((400, 400), 90, dtype=np.float32), EAST - 100 - AREA_EAST[0], NORTH - 50 - AREA_NORTH[0]
)


def laid(
    buildings: Sequence[Version] = STREET, hard: Sequence[Observation] = (), **more: object
) -> plots.Laid:
    return lay_out(TILE, buildings, WAYS, more.get("barriers", []), more.get("land", []), hard)  # type: ignore[arg-type]


def stood(found: plots.Laid, buildings: Sequence[Version] = STREET) -> list[Barrier]:
    return list(raised(found.hems, WAYS, buildings, found.yards, [], GROUND))


def test_every_home_in_a_street_has_land_of_its_own() -> None:
    found = [each for each in laid().yards if each.class_ == "plot.garden"]
    assert {each.building for each in found} == {each.feature for each in STREET}
    for k, one in enumerate(found):
        home = next(each for each in STREET if each.feature == one.building)
        assert one.geometry.buffer(0.2).contains(home.geometry)
        for other in found[k + 1 :]:
            assert one.geometry.intersection(other.geometry).area < 0.1
        for way in WAYS:
            assert not one.geometry.intersects(way.geometry.buffer(width_of(way) / 2))


def test_two_neighbours_agree_on_the_line_between_them() -> None:
    homes, _ = homes_of(STREET, WAYS, [])
    for one in homes:
        for other in homes:
            if one.id != other.id:
                (way, at), (back, behind) = dividing_line(one, other), dividing_line(other, one)
                assert back == (-way[0], -way[1]) and behind == -at
    # Between two side by side it is half way.
    first, second = (next(each for each in homes if each.id == name) for name in ("f_00", "f_01"))
    way, at = dividing_line(first, second)
    assert way == pytest.approx((1, 0)) and at == pytest.approx(EAST + 12.5)


def test_it_is_the_same_whatever_else_is_known_far_away() -> None:
    """The next tile sees other things around the same homes, in another order."""
    far = [building(900 + k * 16.0, 12, f"f_far{k}") for k in range(3)]
    one, other = laid(), laid([*far, *reversed(STREET)])
    mine = {each.feature: each.geometry.wkb for each in one.yards}
    theirs = {each.feature: each.geometry.wkb for each in other.yards}
    assert mine.items() <= theirs.items()
    assert {each.feature for each in one.hems} <= {each.feature for each in other.hems}


def test_boundaries_cross_nothing() -> None:
    found = laid()
    barriers = stood(found)
    assert {"barrier.fence", "barrier.wall"} <= {each.class_ for each in barriers}
    hard = [each for each in found.yards if each.class_[5:] in tables.YARDS[:-1]]
    assert hard
    for each in barriers:
        assert each.kind == "garden" and each.confidence == "inferred"
        body = each.geometry.buffer(min(each.widths) / 2, cap_style="flat")
        assert not any(body.intersects(home.geometry) for home in STREET)
        for way in WAYS:
            assert each.geometry.distance(way.geometry) > width_of(way) / 2
        if each.class_ != "barrier.gate":
            assert not any(each.geometry.intersects(yard.geometry) for yard in hard)
    # None of one home's crosses another's.
    for k, one in enumerate(found.hems):
        for other in found.hems[k + 1 :]:
            if one.building != other.building:
                crossing = one.geometry.intersection(other.geometry)
                assert crossing.length < 0.5
    assert all(len(each.geometry.coords) == len(each.heights) for each in barriers)


def test_a_scrap_of_fence_does_not_stand_alone() -> None:
    (whole, *_) = [each for each in stood(laid()) if each.class_ == "barrier.fence"]
    scrap = replace(
        whole, geometry=shapely.LineString([(EAST, NORTH + 90), (EAST + 2, NORTH + 90)])
    )
    beside = replace(
        scrap, geometry=shapely.LineString([(EAST + 2, NORTH + 91), (EAST + 9, NORTH + 91)])
    )
    assert without_strays([scrap], STREET) == []
    assert without_strays([scrap, beside], STREET) == [scrap, beside]


def test_what_is_there_already_is_not_made_again() -> None:
    hedge = shapely.LineString([(EAST - 20, NORTH + 6.2), (EAST + 180, NORTH + 6.2)])
    found = laid(barriers=[version("barrier", "barrier.hedge", hedge, "f_hedge")])
    for each in found.hems:
        assert each.geometry.intersection(hedge.buffer(0.8)).length < 2


def test_a_hedge_is_where_lidar_shows_one() -> None:
    """Otherwise every home has the plainest boundary, as nothing else tells which it has."""
    plain = laid()
    assert {each.class_ for each in plain.hems} == {
        "barrier.wall", "barrier.fence", "barrier.gate",
    }  # fmt: skip
    assert {each.form for each in plain.hems if each.class_ == "barrier.fence"} == {"boards"}
    samples = np.zeros((400, 400), dtype=np.float32)
    # Along the front of the first homes of the first street.
    samples[54:57, 80:160] = 1.6
    canopy = Canopy(samples, EAST - 100 - AREA_EAST[0], NORTH - 50 - AREA_NORTH[0])
    found = lay_out(TILE, STREET, WAYS, [], [], [], canopy=canopy)
    hedges = {each.building for each in found.hems if each.class_ == "barrier.hedge"}
    assert {"f_00", "f_01", "f_02"} <= hedges and not hedges & {"f_06", "f_07", "f_08"}


def test_where_cars_stand_before_a_house_it_is_open() -> None:
    before = shapely.box(EAST + 64, NORTH + 3, EAST + 73, NORTH + 13)
    found = laid(hard=[observed("cover", "cover.hard", before, reflects=0.3)])
    fronts = {each.building for each in found.hems if each.class_ == "barrier.wall"}
    assert "f_04" not in fronts and "f_05" in fronts


def test_an_override_says_what_the_front_is() -> None:
    seen: tables.Attributes = {
        "front": "wall", "front_material": "flint", "front_form": "banded", "front_height": 1.2,
        "drive": "gravel",
    }  # fmt: skip
    tables.check_attributes(seen, "test")
    homes = [
        replace(each, attrs={**each.attrs, **seen}) if each.feature == "f_04" else each
        for each in STREET
    ]
    found = laid(homes)
    front = [
        each for each in found.hems
        if each.building == "f_04" and each.class_ == "barrier.wall" and each.source == "seen"
    ]  # fmt: skip
    assert front
    assert {(each.form, each.material, each.height) for each in front} == {("banded", "flint", 1.2)}
    drive = [each for each in found.yards if each.building == "f_04" and each.source == "seen"]
    assert [each.class_ for each in drive] == ["yard.gravel"]
    assert all(each.confidence == "surveyed" for each in drive)
    # An open front has nothing along it.
    opened = [replace(each, attrs={**each.attrs, "front": "open"}) for each in STREET]
    assert not [each for each in laid(opened).hems if "barrier.gate" in each.class_]


@pytest.mark.parametrize(
    "attrs",
    [{"front": "moat"}, {"front": "hedge", "front_form": "wire"}, {"drive": "grass"},
     {"front": "wall", "front_material": "glass"}, {"front_over": "ivy"}],
)  # fmt: skip
def test_what_an_override_cannot_say(attrs: dict[str, object]) -> None:
    with pytest.raises((TableError, AuthoredError)):
        tables.check_attributes(attrs, "test")


def test_a_lone_barn_has_no_plot() -> None:
    lone = [building(20, 12, "f_barn", "barn"), building(60, 12, "f_plain", "")]
    lone[1] = replace(lone[1], attrs={})
    found = laid(lone)
    assert not found.hems and not [each for each in found.yards if "plot" in each.class_]


def test_hard_ground_that_lidar_shows_is_the_drive() -> None:
    # Beside the house, as far as the front of the plot.
    patch = shapely.box(EAST + 57.5, NORTH + 4.9, EAST + 60.5, NORTH + 18)
    hard = [observed("cover", "cover.hard", patch, reflects=0.3)]
    found = laid(hard=hard)
    yards = [each for each in found.yards if each.source == "measured"]
    assert {each.class_ for each in yards} == {"yard.tarmac"}
    assert found.counts["drives measured"] >= 1
    for each in stood(found):
        if each.class_ != "barrier.gate":
            assert not each.geometry.intersects(patch)


def test_hard_ground_is_darker_than_grass_and_beside_a_building() -> None:
    side = 5000
    level = np.full((side, side), 120, dtype=np.float32)
    canopy = np.zeros((side, side), dtype=np.float32)
    # A yard by a house with a car on it, and the same in a field.
    level[2000:2012, 2015:2030] = 40
    canopy[2004:2006, 2020:2024] = 1.5
    level[2004:2006, 2020:2024] = 200
    level[3000:3012, 3000:3012] = 40
    rows = [
        observed("building", "building", shapely.box(412_000, 142_000, 412_012, 142_010)),
    ]
    ((shape, share),) = hard_ground(TILE, level, canopy, rows)
    assert shape.symmetric_difference(shapely.box(412_015, 142_000, 412_030, 142_012)).area < 22
    assert share == pytest.approx(0.33, abs=0.01)


def test_churches_stand_in_churchyards() -> None:
    church = building(60, 30, "f_church", "church", 20)
    found = laid([church])
    (yard,) = [each for each in found.yards if each.class_ == "plot.churchyard"]
    assert yard.geometry.area > 1000
    assert {each.class_ for each in found.hems} == {"barrier.wall", "barrier.gate"}


def test_gardens_are_painted_over_what_covers_the_ground() -> None:
    found = laid()
    codes = np.full((5000, 5000), classes.code_of("grassland"), dtype=np.uint8)
    painted = classes.paint_yards(codes, TILE, found.yards)
    names = {each.name for each in classes.TABLE if (painted == each.code).any()}
    assert {"garden", "grassland"} <= names
    assert names & {"yard_tarmac", "yard_paving", "yard_concrete", "yard_gravel"}
    # A client that has not heard of them goes by what they are a sort of.
    for each in classes.TABLE[20:]:
        assert each.record["name"] == "built_up" and each.record["variant"] == each.name


def test_records() -> None:
    found = laid()
    chunks = chunk_records([], [], [], [], stood(found), found.yards)
    yards = [each for kinds in chunks.values() for each in kinds.get("yards", [])]
    hard = [each for each in found.yards if each.class_.startswith("yard.")]
    assert {each["id"] for each in yards} == {each.feature for each in hard}
    assert all(each["outline"]["outer"] and each["source"] == "inferred" for each in yards)
    barriers = [each for kinds in chunks.values() for each in kinds.get("barriers", [])]
    assert barriers and {each["kind"] for each in barriers} == {"garden"}
    # Without them a chunk is as it was.
    assert all("yards" not in kinds for kinds in chunk_records([], [], [], [], []).values())


def test_chance_is_even_and_repeatable() -> None:
    numbers = [chance(f"f_{k}", "front") for k in range(2000)]
    assert 0.47 < float(np.mean(numbers)) < 0.53 and chance("f_1", "a") == chance("f_1", "a")


def test_a_hedge_stops_at_a_building() -> None:
    from cursus_pipeline import barriers

    line = shapely.LineString([(EAST - 20, NORTH + 15), (EAST + 40, NORTH + 15)])
    hedge = replace(
        version("barrier", "barrier.hedge", line, "f_hedge", width=2.0), confidence="inferred"
    )
    ground: Mosaic = GROUND
    found = list(barriers.raised(hedge, [], [], ground, None, buildings=STREET[:1]))
    (house,) = polygons(STREET[0].geometry)
    assert len(found) == 2
    for each in found:
        body = each.geometry.buffer(max(each.widths) / 2, cap_style="flat")
        assert body.distance(house) > 0.4
