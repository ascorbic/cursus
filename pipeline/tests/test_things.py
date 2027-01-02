from dataclasses import replace

import numpy as np
import pytest
import shapely
from test_barriers import CORNER, GROUND, LINE, raster, stretches, version

from cursus_pipeline import tables, thing_registry, vectors
from cursus_pipeline.observe_osm import attributes, observations, roles
from cursus_pipeline.tables import Node, Notes, Observation, Thing, Version
from cursus_pipeline.thing_families import bearing
from cursus_pipeline.things import placed
from cursus_pipeline.things_paths import GATEWAYS, opening_of
from cursus_pipeline.way_widths import WIDTHS

FENCE = version("barrier.fence", LINE)


def gate(at: tuple[float, float] = (70, 51), value: str = "gate", **attrs: object) -> Version:
    return replace(
        version("barrier.gate", [at], value=f"barrier={value}", **attrs),  # type: ignore[arg-type]
        evidence=("osm:node/1",),
    )


def thing(class_: str, at: tuple[float, float], **attrs: object) -> Version:
    return version(f"thing.{class_}", [at], **attrs)  # type: ignore[arg-type]


def stand(one: Version, *others: Version, ground: object = GROUND, above: object = None) -> Thing:
    """Where a thing stands among others, with the barriers opened for it."""
    gates = [each for each in (one, *others) if each.class_ == "barrier.gate"]
    ways = [each for each in others if each.kind == "way"]
    lines = [each for each in others if each.kind == "barrier" and each not in gates]
    near = {
        "barrier": [*lines, *gates],
        "way": ways,
        "building": [each for each in others if each.kind == "building"],
        "thing": [each for each in (one, *others) if each.kind == "thing"],
    }
    left = [part for each in lines for part in stretches(each, *ways, *gates)]
    (found,) = placed([one], near, left, ground, above)  # type: ignore[arg-type]
    return found


def at(found: Thing) -> tuple[float, float]:
    return round(found.geometry.x - CORNER[0], 2), round(found.geometry.y - CORNER[1], 2)


def test_every_class_of_every_family_is_known() -> None:
    names = [name for each in thing_registry.FAMILIES for name in each.classes]
    assert len(names) == len(set(names))
    for name in tables.CLASSES["thing"]:
        assert name.removeprefix("thing.") in names


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"barrier": "bollard", "bollard": "rising"}, "bollard"),
        ({"barrier": "cycle_barrier", "cycle_barrier": "double"}, "cycle_barrier"),
        ({"tourism": "information", "information": "guidepost"}, "guidepost"),
        ({"tourism": "information", "information": "map"}, "board"),
        ({"tourism": "information", "information": "office"}, None),
        ({"amenity": "bench", "direction": "NE"}, "bench"),
        ({"leisure": "picnic_table"}, "picnic_table"),
        # Gates are barriers.
        ({"barrier": "gate"}, None),
    ],
)
def test_what_is_a_thing(tags: dict[str, str], expected: str | None) -> None:
    found = [class_ for role, class_ in roles(tags) if role == "thing"]
    assert found == ([] if expected is None else [f"thing.{expected}"])
    if expected:
        tables.check_class("thing", found[0], "here")
        tables.check_attributes(attributes("thing", tags), "here")


def test_bearings() -> None:
    assert [bearing(each) for each in ("NE", "sw", "270", "370", "up", None, "nan")] == [
        45, 225, 270, 10, None, None, None,
    ]  # fmt: skip


def test_a_gate_stands_in_the_gap_that_it_closes() -> None:
    found = stand(gate(), FENCE)
    assert found.class_ == "gate"
    assert at(found) == (70, 50)
    assert found.facing == pytest.approx(90) and found.facing_source == "inferred"
    assert found.attrs["width"] == 360
    assert "through" not in found.attrs and "gap" not in found.attrs
    # The ground rises by 0.1 m in each metre to the east, which is the way that the line goes.
    assert found.attrs["rise"] == 36
    assert found.ground == pytest.approx(80 + 0.1 * 69.5, abs=1e-3)


@pytest.mark.parametrize(
    ("class_", "value", "width", "through"),
    [
        ("way.path", "highway=footway", 120, "path"),
        ("way.path", "highway=bridleway", 160, "path"),
        ("way.track", "highway=track", 360, "track"),
        # Too wide for one gate.
        ("way.road.minor", "highway=residential", 620, "road"),
    ],
)
def test_its_width_is_for_what_goes_through_it(
    class_: str, value: str, width: int, through: str
) -> None:
    way = version(class_, [(70, 0), (70, 90)], value=value)
    found = stand(gate(), FENCE, way)
    assert (found.attrs["width"], found.attrs["through"]) == (width, through)
    # The barrier is open by just as much, so that there is nothing to walk around.
    (_, west), (east, _) = (
        (each.geometry.bounds[0], each.geometry.bounds[2]) for each in stretches(FENCE, way, gate())
    )
    assert (east - west) * 100 == pytest.approx(width, abs=3)


def test_a_mapped_width_counts() -> None:
    assert opening_of(gate(width=2.5), [], WIDTHS) == 2.5
    assert opening_of(gate(width=250), [], WIDTHS) == GATEWAYS.field
    assert opening_of(gate(value="stile"), [], WIDTHS) == GATEWAYS.foot


def test_a_gate_that_is_drawn_as_a_line() -> None:
    """Two fences end at its posts, so neither may lose anything to it."""
    west = replace(version("barrier.fence", [(20, 50), (68, 50)]), feature="f_west")
    east = replace(version("barrier.fence", [(72, 50), (120, 50)]), feature="f_east")
    one = gate((70, 50), width=4.0, facing=90.0)
    for each in (west, east):
        (left,) = stretches(each, one)
        assert left.geometry.length == pytest.approx(47.5, abs=0.55)
    found = stand(one, west, east)
    assert found.attrs["width"] == 400
    assert at(found) == pytest.approx((70, 50), abs=0.01)
    assert found.facing == pytest.approx(90)


def test_a_gate_with_no_barrier_stands_across_its_way() -> None:
    way = version("way.track", [(20, 20), (120, 20)])
    found = stand(gate((70, 20.5)), way)
    assert at(found) == (70, 20.5)
    assert found.facing == pytest.approx(0, abs=1e-6)
    alone = stand(gate((70, 20)))
    assert alone.facing is None and "rise" not in alone.attrs


def test_a_gate_is_on_the_way_that_it_is_a_node_of() -> None:
    nodes = (Node("osm:node/1", CORNER[0] + 70, CORNER[1] + 55),)
    way = replace(version("way.track", [(70, 55), (70, 90)]), nodes=nodes)
    assert stand(gate((70, 51.9)), FENCE, way).attrs["through"] == "track"
    other = version("way.track", [(70, 55), (70, 90)])
    assert "through" not in stand(gate((70, 51.9)), FENCE, other).attrs


def test_an_entrance_is_open() -> None:
    near = {"barrier": [FENCE, one := gate(value="entrance")]}
    assert placed([one], near, [], GROUND) == []


def test_a_bench_has_its_back_to_a_fence_and_else_looks_at_the_way() -> None:
    way = version("way.path", [(20, 40), (120, 40)])
    bench = thing("bench", (70, 47))
    assert stand(bench, FENCE, way).facing == pytest.approx(180)
    assert stand(thing("bench", (70, 36)), way).facing == pytest.approx(0, abs=1e-6)
    assert stand(thing("bench", (70, 47), facing=45.0), FENCE).facing_source == "mapped"
    # A board is for who comes by, whatever is behind it.
    assert stand(thing("board", (70, 43)), FENCE, way).facing == pytest.approx(180)
    # With nothing near, it looks down the slope, and on the level nobody knows.
    assert stand(bench).facing == 270
    assert stand(bench, ground=raster()).facing is None


def test_a_bollard_is_across_its_path() -> None:
    way = version("way.path", [(20, 40), (120, 40)])
    found = stand(thing("bollard", (70, 40)), way)
    assert found.facing == pytest.approx(0, abs=1e-6) and found.attrs["width"] == 150


def test_fingers_point_along_the_ways_that_meet() -> None:
    path = version("way.path", [(70, 40), (70, 90)], designation="public_footpath")
    byway = replace(
        version("way.track", [(20, 40), (70, 40), (120, 40)],
                designation="byway_open_to_all_traffic"), feature="f_byway",
    )  # fmt: skip
    road = version("way.road.minor", [(68, 0), (68, 90)])
    post = thing("guidepost", (71, 41))
    assert stand(post, path, byway, road).attrs["fingers"] == [
        [0, "footpath"], [90, "byway"], [270, "byway"],
    ]  # fmt: skip
    # Nothing is said of a way that nobody has recorded a right on, unless there is no other.
    plain = replace(path, attrs={})
    assert [turn for turn, _ in stand(post, plain, byway).attrs["fingers"]] == [90, 270]
    assert stand(post, plain).attrs["fingers"] == [[0, None]]
    assert "fingers" not in stand(post, road).attrs


def test_what_is_published() -> None:
    found = stand(gate(material="metal"), FENCE)
    chunk = vectors.chunk_at(found.geometry.x, found.geometry.y)
    record = vectors.thing_record(chunk, found)
    assert record == {
        "id": "f_barrier.gate", "class": "gate",
        **dict(zip("en", chunk.place(found.geometry.x, found.geometry.y), strict=True)),
        "ground": 8695, "facing": 900,
        "attrs": {"width": 360, "material": "metal", "rise": 36},
    }  # fmt: skip
    (kept,) = vectors.chunk_records([], [], [], [], things=[found])[chunk]["things"]
    assert kept == record


def test_the_table(tmp_path: object) -> None:
    found = stand(thing("guidepost", (70, 41)), version("way.path", [(70, 40), (70, 90)]))
    path = tmp_path / "things.parquet"  # type: ignore[operator]
    tables.write(path, Thing, [found])
    assert tables.read(path, Thing) == [found]


def test_how_high_the_lidar_saw() -> None:
    from cursus_pipeline.thing_families import Around, Family, Placed

    seen: list[float | None] = []

    def place(each: Version, around: Around) -> Placed:
        seen.append(around.above(each.geometry.x, each.geometry.y, 2))
        return Placed(each.geometry.x, each.geometry.y)

    samples = raster(height=3)
    family = Family("test", {"bench": ()}, lambda _: None, place)
    with pytest.MonkeyPatch.context() as patch:
        patch.setitem(thing_registry.BY_CLASS, "bench", family)
        stand(thing("bench", (70, 51)), above=samples)
        stand(thing("bench", (70, 60)), above=samples)
        stand(thing("bench", (70, 60)))
    assert seen == [3, 0, None]


def _node(number: int, x: float, y: float, **tags: str) -> dict[str, object]:
    return {
        "type": "node", "id": number, "version": 1, "tags": tags,
        "lat": 51.18 + y * 1e-5, "lon": -1.83 + x * 1e-5,
    }  # fmt: skip


def test_gates_and_things_out_of_the_map() -> None:
    line = [_node(k, x, 0) for k, x in ((1, 0), (2, 5))]
    way = {
        "type": "way", "id": 9, "version": 1, "tags": {"barrier": "gate"}, "nodes": [1, 2],
        "geometry": [{"lat": each["lat"], "lon": each["lon"]} for each in line],
    }  # fmt: skip
    elements = {
        "way/9": way,
        "node/3": _node(3, 0, 9, barrier="stile", stile="ladder", material="wood"),
        "node/4": _node(4, 0, 20, amenity="bench", backrest="no"),
    }
    found = {each.obs_id: each for each in observations(elements, "2026-12-31", Notes())}
    drawn = found["osm:way/9"]
    assert drawn.class_ == "barrier.gate" and isinstance(drawn.geometry, shapely.Point)
    assert drawn.attrs["width"] == pytest.approx(3.5, abs=0.1)
    assert np.isclose(float(str(drawn.attrs["facing"])), 90, atol=3)
    assert found["osm:node/3"].attrs["variant"] == "ladder"
    bench = found["osm:node/4"]
    assert (bench.role, bench.attrs) == ("thing", {"variant": "backless"})


def test_a_signpost_at_a_junction_points_along_the_roads() -> None:
    lane = version("way.road.minor", [(20, 40), (70, 40), (120, 40)])
    other = replace(version("way.road.minor", [(70, 40), (70, 90)]), feature="f_other")
    path = version("way.path", [(70, 40), (70, 0)], designation="public_footpath")
    found = stand(thing("guidepost", (72, 42)), lane, other, path)
    assert found.attrs == {"variant": "road", "fingers": [[0, None], [90, None], [270, None]]}
    # One beside a road that only goes past it is for the path.
    assert stand(thing("guidepost", (72, 42)), lane, path).attrs["fingers"] == [[180, "footpath"]]
    marker = stand(thing("guidepost", (72, 42), variant="marker"), lane, other, path)
    assert marker.attrs["variant"] == "marker"


def test_where_a_gate_is() -> None:
    barn = [(75.0, 60.0), (85.0, 60.0), (85.0, 70.0), (75.0, 70.0)]
    house = replace(
        version("building", barn),
        geometry=shapely.Polygon([(CORNER[0] + x, CORNER[1] + y) for x, y in barn]),
    )
    assert stand(gate(), FENCE, house).attrs["setting"] == "home"
    assert "setting" not in stand(gate((30, 51)), FENCE, house).attrs
    west, south = CORNER[0] + 60, CORNER[1] + 60
    land = Observation(
        obs_id="osm:way/5", role="landuse", source="osm", source_version="1", retrieved=None,
        observed_from=None, observed_to=None, observed_basis="unknown", class_="landuse",
        attrs={"value": "landuse=military"}, tags={}, nodes=(),
        geometry=shapely.box(west, south, west + 50, south + 50), owner_tile="SU1040",
    )  # fmt: skip
    one = gate()
    (found,) = placed([one], {"barrier": [FENCE, one]}, [], GROUND, mapped=[land])
    # The land begins nine metres north of it.
    assert "setting" not in found.attrs
    inside = replace(land, geometry=shapely.box(west, south - 20, west + 50, south + 50))
    (found,) = placed([one], {"barrier": [FENCE, one]}, [], GROUND, mapped=[inside])
    assert found.attrs["setting"] == "camp"


def test_a_gate_drawn_twice_is_one() -> None:
    line = [_node(1, 0, 0), _node(2, 2.5, 0, barrier="lift_gate"), _node(3, 5, 0)]
    way = {
        "type": "way", "id": 9, "version": 1, "tags": {"barrier": "lift_gate"},
        "nodes": [1, 2, 3], "geometry": [{"lat": e["lat"], "lon": e["lon"]} for e in line],
    }  # fmt: skip
    notes = Notes()
    elements = {"way/9": way, "node/2": line[1]}
    found = list(observations(elements, "2026-12-31", notes))
    assert [each.obs_id for each in found] == ["osm:node/2"]
    assert any("gates" in name for name in notes.counts)
