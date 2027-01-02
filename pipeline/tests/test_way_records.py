"""What the published record of a way says."""

import shapely
from test_derived import TILE, version

from cursus_pipeline.tables import Centreline, Station
from cursus_pipeline.vectors import way_records

# Across an edge between chunks, which are 1,024 m wide and start half a metre in.
EDGE = 385_000.5 + 25 * 1024
NORTH = 142_000.0


def test_what_is_painted_goes_with_the_node_that_it_is_at() -> None:
    """A way that is cut has each end in a record of its own."""
    ends = [(EDGE - 40, NORTH), (EDGE + 60, NORTH)]
    line = shapely.LineString(ends)
    way = version("way.road.minor", line, {"mark_end": "kerb", "centre_line": "none"})
    stations = tuple(
        Station(x, y, 100.0, node) for (x, y), node in zip(ends, ("n_1", "n_2"), strict=True)
    )
    whole = Centreline(way.feature, 0, way.class_, 5.5, True, stations, line, TILE.ea_name)
    first, second = (record for _, record in way_records(way, [whole], {"n_1", "n_2"}))
    assert (first["marks"], second["marks"]) == ({}, {"n_2": "kerb"})
    assert first["centreLine"] == second["centreLine"] == "none"
    (plain,) = {
        str((each["marks"], each["centreLine"]))
        for _, each in way_records(version(way.class_, line), [whole], {"n_1"})
    }
    assert plain == str(({}, None))


def test_a_mini_roundabout_goes_with_the_piece_that_it_is_on() -> None:
    ends = [(EDGE - 40, NORTH), (EDGE + 60, NORTH)]
    line = shapely.LineString(ends)
    way = version("way.road.minor", line, {"mini_roundabouts": "n_2 n_9"})
    stations = tuple(
        Station(x, y, 100.0, node) for (x, y), node in zip(ends, ("n_1", "n_2"), strict=True)
    )
    whole = Centreline(way.feature, 0, way.class_, 5.5, True, stations, line, TILE.ea_name)
    first, second = (record for _, record in way_records(way, [whole], {"n_1", "n_2"}))
    assert "miniRoundabouts" not in first
    assert second["miniRoundabouts"] == ["n_2"]


def test_a_band_of_red_surfacing_goes_with_the_piece_that_it_is_on() -> None:
    ends = [(EDGE - 40, NORTH), (EDGE + 60, NORTH)]
    line = shapely.LineString(ends)
    bands = f"{EDGE + 20},{NORTH + 1.7} {EDGE + 30},{NORTH + 400}"
    way = version("way.road.major", line, {"red_bands": bands})
    stations = tuple(
        Station(x, y, 100.0, node) for (x, y), node in zip(ends, ("n_1", "n_2"), strict=True)
    )
    whole = Centreline(way.feature, 0, way.class_, 6.8, True, stations, line, TILE.ea_name)
    first, second = (record for _, record in way_records(way, [whole], {"n_1", "n_2"}))
    assert "redBands" not in first
    # The other is not on the road at all.
    assert [each[0] for each in second["redBands"]] == [2000]
