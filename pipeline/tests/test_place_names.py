"""The names of places, from a tiny extract to what a world is published with."""

import json
from dataclasses import replace
from io import BytesIO
from pathlib import Path

import brotli
import shapely
import synthetic
from extracts import Element, area, extract, line, place

from cursus_pipeline import geofabrik, place_names
from cursus_pipeline.authored import Authored
from cursus_pipeline.backdrop import Frame
from cursus_pipeline.observe_osm import observations
from cursus_pipeline.place_names import Place
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tables import Notes, Observation
from cursus_pipeline.world import World

BOUNDS = (375_000, 125_000, 455_000, 185_000)
# The world of one tile, SU14SW.
FRAME = Frame(25_000, 5_000, 4_999, 4_999)


def square(number: int, first: int, lon: float, **tags: str) -> Element:
    corners = [(lon, 51.17), (lon + 0.01, 51.17), (lon + 0.01, 51.18), (lon, 51.18), (lon, 51.17)]
    found = line(number, {first + k: corner for k, corner in enumerate(corners)}, **tags)
    found["nodes"][-1] = first
    return found


def test_names_are_read_from_nodes_and_from_the_middles_of_areas(tmp_path: Path) -> None:
    south = line(1, {11: (-1.80, 51.17), 12: (-1.79, 51.17), 13: (-1.79, 51.175)})
    north = line(2, {13: (-1.79, 51.175), 14: (-1.80, 51.175), 11: (-1.80, 51.17)})
    copse = line(3, {21: (-1.82, 51.17), 22: (-1.81, 51.17), 23: (-1.81, 51.18),
                     24: (-1.82, 51.17)}, landuse="forest", name="Made-up Copse")  # fmt: skip
    copse["nodes"][-1] = 21
    elements = [
        place(80, -1.826, 51.179, place="village", name="Inventon"),
        place(81, -1.826, 51.19, place="locality", name=" Fictional Down "),
        place(82, -1.83, 51.19, natural="peak", name="Nowhere Hill"),
        place(83, -1.83, 51.19, place="hamlet"),
        place(84, -1.83, 51.19, place="county", name="Countyshire"),
        place(85, -0.2, 51.5, place="city", name="Far Away"),
        place(86, -1.83, 51.19, place="plot", name="Plot 4"),
        south,
        north,
        area(9, {"outer": [south, north]}, natural="wood", name="Square Wood"),
        copse,
        square(5, 50, -1.84, military="barracks", landuse="military", name="Pretend Camp"),
        square(6, 60, -1.86, military="danger_area", landuse="military", name="Invented Range"),
        line(4, {31: (-1.9, 51.1), 32: (-1.89, 51.1)}, natural="wood", name="Not Closed"),
    ]
    path = tmp_path / "extract.osm.pbf"
    path.write_bytes(extract(elements))
    found = {each.name: each for each in place_names.cut(path, BOUNDS)}
    assert {name: each.kind for name, each in found.items()} == {
        "Inventon": "village",
        "Fictional Down": "locality",
        "Nowhere Hill": "hill",
        "Square Wood": "wood",
        "Made-up Copse": "wood",
        "Pretend Camp": "camp",
    }
    # The square is about 700 m by 556 m, from 414,060 m east.
    wood, village = found["Square Wood"], found["Inventon"]
    assert (round(wood.easting, -2), round(wood.northing, -2)) == (414_400, 141_500)
    assert (round(village.easting, -2), round(village.northing, -2)) == (412_300, 142_200)


def test_an_extract_without_any_gives_none(tmp_path: Path) -> None:
    path = tmp_path / "extract.osm.pbf"
    path.write_bytes(extract())
    assert place_names.cut(path, BOUNDS) == []


def test_only_villages_and_towns_are_named_far_from_the_world() -> None:
    inside = Place("wood", "In", 412_000, 142_000)
    beside = Place("hamlet", "Beside", 417_900, 142_000)
    beyond = Place("hamlet", "Beyond", 418_100, 142_000)
    town = Place("town", "Town", 430_000, 160_000)
    assert place_names.chosen([inside, beside, beyond, town], FRAME) == [inside, beside, town]


def danger(number: int, geometry: shapely.Geometry, **tags: str) -> Observation:
    element = {
        "type": "node", "id": number, "version": 1, "lat": 51.2, "lon": -1.9,
        "tags": {"historic": "monument", **tags},
    }  # fmt: skip
    (row,) = [
        each
        for each in observations({f"node/{number}": element}, "2026-12-01", Notes())
        if each.role == "site"
    ]
    return replace(row, role="landuse", geometry=geometry)


def test_danger_areas_have_their_outlines() -> None:
    hole = [(3.2, 3), (3.2, 6), (6, 6), (6, 3)]
    area = shapely.Polygon([(0.4, 0), (9, 0), (9, 9.3), (0.4, 9.3), (0.4, 9.4)], [hole])
    range_ = danger(2, area, military="danger_area", name="Invented Range")
    other = danger(1, shapely.box(20, 0, 30, 10), military="danger_area")
    camp = danger(3, shapely.box(40, 0, 50, 10), military="barracks")
    found = place_names.outlines([range_, camp, range_, other])
    assert [each["name"] for each in found] == [None, "Invented Range"]
    assert found[1]["rings"] == [
        [[0, 0], [0, 9], [9, 9], [9, 0], [0, 0]],
        [[3, 3], [3, 6], [6, 6], [6, 3], [3, 3]],
    ]
    # Where a ring starts, and which way it goes, are the geometry library's own affair.
    turned = shapely.Polygon([(9, 9.3), (9, 0), (0.4, 0), (0.4, 9.4)], [hole[::-1]])
    assert place_names.outlines([replace(range_, geometry=turned)])[0] == found[1]


def test_a_world_is_published_with_them_if_it_admits_the_map(tmp_path: Path) -> None:
    store = LayeredStore(LocalStore(tmp_path / "data"))
    synthetic.mirror(store.local)
    snapshot = "geofabrik-england-2026-12-31"
    village = place(80, -1.826, 51.179, place="village", name="Inventon")
    store.put(geofabrik.source_key(snapshot), BytesIO(extract([village])))

    def world(reconstruction: str) -> World:
        files = Authored(synthetic.FIXTURE / "authored")
        made = World(store, files, reconstruction, lambda *_: None, tiles=[synthetic.WEST])
        # The synthetic one is from Overpass, which is not asked for names.
        assert made.bake_places() == {}
        made.snapshot = snapshot
        return made

    ((key, _),) = world("present").bake_places().items()
    with store.open(key) as stream:
        found = json.loads(brotli.decompress(stream.read()))
    ((each,),) = found.values()
    assert list(found) == ["places"]
    assert (each["kind"], each["name"]) == ("village", "Inventon")
    assert [round(metres, -2) for metres in each["point"]] == [412_300, 142_200]
    assert world("past").bake_places() == {}
