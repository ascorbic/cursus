"""Ground classes, trees and chunks: the rules that have to hold at every edge."""

from dataclasses import replace
from itertools import pairwise
from pathlib import Path

import brotli
import numpy as np
import pytest
import shapely
from numpy.typing import NDArray

from cursus_pipeline import tables, vectors
from cursus_pipeline.authored import Applies, Cover, Trees
from cursus_pipeline.classes import (
    CODES,
    CROPS,
    LAND_COVER,
    NO_DATA,
    PAINTING,
    TABLE,
    WOODS,
    Laid,
    by_priority,
    clean_crops,
    coverage,
    ground_of,
    laid,
    observed_cover,
    paint_ways,
    reach,
    soften,
    vote,
)  # fmt: skip
from cursus_pipeline.heights import INTERVALS, TileId, source_start
from cursus_pipeline.observe_osm import attributes, roles
from cursus_pipeline.rasters import Mosaic, tile_box, write_raster
from cursus_pipeline.solids import HEIGHTS, measure
from cursus_pipeline.tables import (
    Attributes,
    Bound,
    Centreline,
    Observation,
    Station,
    TreeColumns,
    Version,
)  # fmt: skip
from cursus_pipeline.tiles import TILE_SIZE, parse_tile
from cursus_pipeline.trees import (
    DETECTION,
    detect,
    maxima,
    not_trees,
    scatter,
    stand_aside,
    types_at,
)
from cursus_pipeline.vectors import Chunk, chunk_at, chunks_of, cut, pack_trees, unpack_trees
from cursus_pipeline.way_profiles import PROFILES
from cursus_pipeline.way_widths import WIDTHS

PRIORITY = {0: -1, **{each.code: each.priority for each in TABLE}}


def test_class_table_only_grows() -> None:
    """Published files have these codes, so add to the end and change nothing."""
    published = [
        "building", "tarmac", "chalk_track", "path", "water", "woodland", "chalk_grassland",
        "arable", "grassland", "scrub", "bare_ground", "built_up", "winter_cereal",
        "spring_cereal", "oilseed_rape", "temporary_grass", "rough_grassland", "worn_tarmac",
    ]  # fmt: skip
    assert [each.name for each in TABLE][: len(published)] == published
    assert [each.code for each in TABLE] == list(range(1, len(TABLE) + 1))
    assert len(set(PRIORITY.values())) == len(PRIORITY)
    # A client that has not heard of a sort of some class is told the class.
    assert next(each.record for each in TABLE if each.name == "worn_tarmac") == {
        "name": "tarmac",
        "variant": "worn_tarmac",
        "priority": 105,
    }
    assert all(each.sort_of in {None, *published} for each in TABLE)


def by_hand(codes: NDArray[np.uint8], west: int, south: int, level: int, i: int, j: int) -> int:
    """What the specification says for one coarse sample, without any cleverness."""
    half = reach(level)
    rows, columns = (slice(max(0, at - half), max(0, at + half)) for at in (j - south, i - west))
    found = np.bincount(codes[rows, columns].ravel(), minlength=13)
    found[0] = 0
    if not found.any():
        return 0
    return max(np.flatnonzero(found == found.max()).tolist(), key=PRIORITY.__getitem__)


@pytest.mark.parametrize(("west", "south"), [(0, 0), (40, 24), (-24, 1000)])
def test_coarse_classes_go_by_area(west: int, south: int) -> None:
    """Few classes, so that there are many ties, and a good share of no data."""
    random = np.random.default_rng(7)
    codes = random.choice([0, 0, 2, 3, 9], size=(96, 96)).astype(np.uint8)
    codes[40:60, 30:70] = 0
    counts = (
        (each.code, (codes == each.code).astype(np.uint32))
        for each in by_priority()
        if (codes == each.code).any()
    )
    levels = vote(counts, 0, west, south, 4)
    assert levels.keys() == {1, 2, 3, 4}
    for level, found in levels.items():
        step = 1 << level
        rows, columns = found.codes.shape
        assert rows * step >= 96
        for row in range(rows):
            for column in range(columns):
                i, j = (found.west + column) * step, (found.south + row) * step
                expected = by_hand(codes, west, south, level, i, j)
                assert found.codes[row, column] == expected, (level, i, j)


def test_votes_from_counts_agree_with_votes_from_samples() -> None:
    random = np.random.default_rng(8)
    codes = random.choice([0, 2, 3, 9], size=(128, 128), p=[0.1, 0.3, 0.3, 0.3]).astype(np.uint8)
    samples = {each.code: (codes == each.code).astype(np.uint32) for each in by_priority()}
    blocks = {
        code: each.reshape(16, 8, 16, 8).sum(axis=(1, 3), dtype=np.uint32)
        for code, each in samples.items()
    }
    fine = vote(samples.items(), 0, 0, 0, 6)
    for level, found in vote(blocks.items(), 3, 0, 0, 6).items():
        assert np.array_equal(found.codes, fine[level].codes)


@pytest.mark.parametrize("east_of_edge", [-1, 0, 1, 7, 8, -8, -9])
def test_class_coverage_is_every_tile_with_a_sample(east_of_edge: int) -> None:
    """One sample, beside an edge that five levels have: a coarse sample on the edge stands for what
    is near it on both sides, and is in the tiles on both sides."""
    tile = parse_tile("SU14SW")
    west, south = source_start(tile)
    i, j = 112 * INTERVALS + east_of_edge, 30 * INTERVALS + 100
    valid = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.bool_)
    valid[j - south, i - west] = True
    expected = set()
    for level in range(9):
        # The one coarse sample that stands for it, and each tile that has that sample.
        column, row = ((at + reach(level)) // (1 << level) for at in (i, j))
        expected |= {
            TileId(level, x, y)
            for x in {column // INTERVALS, (column - 1) // INTERVALS}
            for y in {row // INTERVALS, (row - 1) // INTERVALS}
            if x >= 0 and y >= 0
        }
    assert set(coverage(valid, tile)) == expected


# What covers the ground.

TILE = parse_tile("SU14SW")
X, Y = TILE.easting, TILE.northing


def version(
    class_: str, geometry: shapely.Geometry, attrs: Attributes | None = None, feature: str = "f_x"
) -> Version:
    return Version(
        feature=feature,
        version="observed",
        revision="",
        basis="observed",
        valid_from=Bound("unknown"),
        valid_to=Bound("unknown"),
        observed_from=None,
        observed_to=None,
        kind=class_.split(".")[0],
        class_=class_,
        state="intact",
        attrs=attrs or {},
        nodes=(),
        geometry=geometry,
        evidence=(),
        confidence="mapped",
        patched_by=(),
        owner_tile=TILE.ea_name,
    )


def observation(class_: str, geometry: shapely.Geometry, **attrs: str) -> Observation:
    return Observation(
        obs_id=f"x:{class_}",
        role=class_.split(".")[0],
        source="x",
        source_version="1",
        retrieved=None,
        observed_from=None,
        observed_to=None,
        observed_basis="unknown",
        class_=class_,
        attrs=dict(attrs),
        tags={},
        nodes=(),
        geometry=geometry,
        owner_tile=TILE.ea_name,
    )


@pytest.mark.parametrize(
    ("class_", "attrs", "expected"),
    [
        ("way.road.minor", {}, Laid.TARMAC),
        ("way.road.service", {"surface": "compacted"}, Laid.CHALK),
        ("way.road.service", {"grade": 2}, Laid.CHALK),
        ("way.track", {}, Laid.CHALK),
        ("way.track", {"grade": 1}, Laid.WORN),
        ("way.track", {"grade": 1, "surface": "gravel"}, Laid.CHALK),
        ("way.track", {"grade": 3}, Laid.CHALK),
        ("way.track", {"grade": 4}, Laid.WHEELS),
        ("way.track", {"grade": 4, "surface": "dirt"}, Laid.WHEELS),
        ("way.track", {"grade": 4, "surface": "grass"}, Laid.GRASS),
        ("way.track", {"grade": 5}, Laid.GRASS),
        ("way.track", {"grade": 5, "surface": "asphalt"}, Laid.WORN),
        ("way.path", {}, Laid.PATH),
        ("way.path", {"surface": "gravel"}, Laid.CHALK),
        ("way.path", {"surface": "woodchips"}, Laid.PATH),
    ],
)
def test_the_surface_of_a_way(class_: str, attrs: Attributes, expected: Laid) -> None:
    line = shapely.LineString([(X, Y), (X + 10, Y)])
    assert laid(version(class_, line, attrs)) is expected


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"highway": "primary"}, "tarmac"),
        ({"highway": "trunk", "access": "no"}, "dark_tarmac"),
        ({"highway": "trunk", "smoothness": "bad"}, "worn_tarmac"),
        ({"highway": "tertiary"}, "tarmac"),
        ({"highway": "unclassified"}, "tarmac"),
        ({"highway": "unclassified", "access": "permissive"}, "tarmac"),
        ({"highway": "unclassified", "access": "private"}, "worn_tarmac"),
        ({"highway": "tertiary", "access": "military", "surface": "asphalt"}, "worn_tarmac"),
        ({"highway": "residential"}, "tarmac"),
        ({"highway": "residential", "access": "private"}, "tarmac"),
        ({"highway": "living_street"}, "tarmac"),
        ({"highway": "service"}, "worn_tarmac"),
        ({"highway": "service", "surface": "asphalt"}, "worn_tarmac"),
        ({"highway": "service", "surface": "concrete", "access": "private"}, "worn_tarmac"),
        ({"highway": "service", "service": "parking_aisle"}, "worn_tarmac"),
        ({"highway": "service", "smoothness": "good"}, "tarmac"),
        ({"highway": "track", "tracktype": "grade1"}, "worn_tarmac"),
        ({"highway": "track", "surface": "asphalt"}, "worn_tarmac"),
        ({"highway": "footway", "surface": "asphalt"}, "worn_tarmac"),
        ({"highway": "residential", "smoothness": "bad"}, "worn_tarmac"),
        ({"highway": "unclassified", "smoothness": "intermediate"}, "tarmac"),
        # How smooth it is does not make a sealed way of a loose one.
        ({"highway": "residential", "surface": "gravel", "smoothness": "good"}, "chalk_track"),
        ({"highway": "track", "smoothness": "bad"}, "chalk_track"),
        ({"highway": "track", "tracktype": "grade4"}, "grassy_track"),
    ],
)
def test_the_grade_of_tarmac(tags: dict[str, str], expected: str) -> None:
    """From the map's own tags, through the attributes that features keep."""
    [(_, class_)] = roles(tags)
    line = shapely.LineString([(X, Y), (X + 10, Y)])
    way = version(class_, line, attributes("way", tags))
    assert laid(way).value == expected
    # A client goes by this for whether a way is in good repair, which a dark road is.
    assert ground_of(way) == expected.replace("dark_", "")


@pytest.mark.parametrize("order", [("f_a", "f_b"), ("f_b", "f_a")])
def test_the_better_road_wins_at_a_junction(order: tuple[str, str]) -> None:
    street = version("way.road.minor", shapely.LineString([(X + 10, Y + 50.5), (X + 90, Y + 50.5)]),
                     feature=order[0])  # fmt: skip
    yard, track = (
        version(class_, shapely.LineString([(X + x, Y + 10), (X + x, Y + 90)]), feature=name)
        for class_, x, name in (
            ("way.road.service", 50.5, order[1]), ("way.track", 52.5, "f_0"),
        )
    )  # fmt: skip
    codes = painted("arable", yard, street, track)
    assert (codes[48:53, 20:80] == CODES["tarmac"]).all()
    assert (codes[20:40, 49:52] == CODES["worn_tarmac"]).all()
    assert (codes[20:40, 53] == CODES["chalk_track"]).all()


def painted(under: str, *ways: Version) -> NDArray[np.uint8]:
    codes = np.full((TILE_SIZE, TILE_SIZE), CODES[under], dtype=np.uint8)
    return paint_ways(codes, TILE, ways, PROFILES.widths)


@pytest.mark.parametrize("degrees", [0, 17, 30, 40, 45, 50, 63, 90, 128, 155])
@pytest.mark.parametrize("grade", [3, 4])
def test_a_track_goes_on_without_a_break_at_any_angle(grade: int, degrees: float) -> None:
    """Whatever draws it blends each sample with those around it. Where wheels run, more than half
    of that has to be track all along, or it looks like a row of patches."""
    along = np.array([np.cos(np.radians(degrees)), np.sin(np.radians(degrees))])
    middle = np.array([X + 100.3, Y + 100.8])
    first, second = (
        version("way.track", shapely.LineString([middle + along * a, middle + along * b]),
                {"grade": grade}, feature=f"f_{a}")
        for a, b in ((-80, 0), (0, 80))
    )  # fmt: skip
    name = "grassy_track" if grade == 4 else "chalk_track"
    codes = painted("winter_cereal", first, second)
    assert set(np.unique(codes).tolist()) == {CODES["winter_cereal"], CODES[name]}
    track = (codes[:220, :220] == CODES[name]).astype(float)
    for axis in (0, 1):
        track = (np.roll(track, 1, axis) + 2 * track + np.roll(track, -1, axis)) / 4
    places = np.arange(-78, 78, 0.25)[:, None] * along + middle - [X, Y]
    for side in (-0.85, 0, 0.85):
        spots = places + side * np.array([-along[1], along[0]])
        assert between(track, spots).min() > 0.5, side
    # It is as wide everywhere, as near as samples can say.
    slices = [
        painted_length(codes == CODES[name], middle - [X, Y], along, start)
        for start in range(-70, 70, 10)
    ]
    assert min(slices) > 2.5 and max(slices) < 3.5


def between(values: NDArray[np.float64], spots: NDArray[np.float64]) -> NDArray[np.float64]:
    """What is at some places, from the four samples around each."""
    (column, row), (across, up) = np.floor(spots - 0.5).astype(int).T, np.mod(spots - 0.5, 1).T
    below, above = (
        values[each, column] * (1 - across) + values[each, column + 1] * across
        for each in (row, row + 1)
    )
    found: NDArray[np.float64] = below * (1 - up) + above * up
    return found


def painted_length(
    mask: NDArray[np.bool_], middle: NDArray[np.float64], along: NDArray[np.float64], start: float
) -> float:
    """The mean width of what is in a mask over 10 m of a line."""
    rows, columns = np.nonzero(mask[:220, :220])
    at = (columns + 0.5 - middle[0]) * along[0] + (rows + 0.5 - middle[1]) * along[1]
    return float(((at >= start) & (at < start + 10)).sum()) / 10


def test_grass_ways_leave_grass_and_water_alone() -> None:
    way = version("way.path", shapely.LineString([(X + 10, Y + 20.5), (X + 50, Y + 20.5)]),
                  {"surface": "grass"})  # fmt: skip
    for under, expected in (
        ("winter_cereal", "grassland"),
        ("temporary_grass", "temporary_grass"),
        ("water", "water"),
    ):
        assert painted(under, way)[20, 30] == CODES[expected]
    bridge = version("way.road.minor", way.geometry, {"bridge": True})
    assert painted("water", bridge)[20, 30] == CODES["water"]


@pytest.mark.parametrize(
    ("class_", "attrs", "verge"),
    [
        ("way.road.major", {}, 5),
        ("way.road.minor", {}, 2.5),
        ("way.road.service", {}, 1.5),
        # A road that is not sealed has none.
        ("way.road.minor", {"surface": "gravel"}, 0),
    ],
)
def test_farmed_land_stops_short_of_a_sealed_road(
    class_: str, attrs: tables.Attributes, verge: float
) -> None:
    road = version(class_, shapely.LineString([(X + 10, Y + 50), (X + 90, Y + 50)]), attrs)
    half = PROFILES.widths[class_] / 2
    for under in ("winter_cereal", "chalk_grassland"):
        codes = np.full((TILE_SIZE, TILE_SIZE), CODES[under], dtype=np.uint8)
        beside = paint_ways(codes, TILE, [road], PROFILES.widths, verges=PAINTING.verges)[50:, 50]
        count = sum(half < n + 0.5 <= half + verge for n in range(50))
        farmed = under == "winter_cereal"
        assert (beside == CODES["grassland"]).sum() == (count if farmed else 0)
        assert beside[20] == CODES[under]


def test_the_island_of_a_roundabout_is_all_grass() -> None:
    middle = shapely.Point(X + 60, Y + 60)
    ring = np.array(middle.buffer(20).exterior.coords)
    halves = [
        version("way.road.major", shapely.LineString(part), {"roundabout": True}, feature=name)
        for name, part in (("f_a", ring[: len(ring) // 2 + 1]), ("f_b", ring[len(ring) // 2 :]))
    ]
    codes = np.full((TILE_SIZE, TILE_SIZE), CODES["chalk_grassland"], dtype=np.uint8)
    codes[:, :60] = CODES["arable"]
    found = paint_ways(codes, TILE, halves, PROFILES.widths)
    assert (found[50:70, 50:70] == CODES["grassland"]).all()
    assert (found[:30] == codes[:30]).all()
    # A road that only bends round on itself is no roundabout, and nor is half of one.
    bend = version("way.road.major", shapely.LineString(ring))
    for ways in ([bend], halves[:1]):
        found = paint_ways(codes, TILE, ways, PROFILES.widths)
        assert (found[50:70, 50:59] == CODES["arable"]).all()


@pytest.mark.parametrize(
    ("radius", "limit", "under"),
    [
        (6.8, 30, "tarmac"),
        (7.9, 20, "tarmac"),
        # One of this size on a faster road has been seen to have a kerb round it.
        (6.8, 40, "grassland"),
        (6.8, None, "grassland"),
        (8.5, 30, "grassland"),
    ],
)
def test_a_ring_that_is_a_mini_roundabout_has_no_island(
    radius: float, limit: int | None, under: str
) -> None:
    attrs: Attributes = {"roundabout": True, "speed_limit": limit}
    ring = shapely.Point(X + 60, Y + 60).buffer(radius, quad_segs=24).exterior
    codes = np.full((TILE_SIZE, TILE_SIZE), CODES["built_up"], dtype=np.uint8)
    found = paint_ways(codes, TILE, [version("way.road.major", ring, attrs)], PROFILES.widths)
    assert (found[59:61, 59:61] == CODES[under]).all()
    assert (found[:45] == CODES["built_up"]).all()


def cells(codes: dict[tuple[int, int], str]) -> list[Observation]:
    """Cells of the crop map, by column and row."""
    return [
        observation(
            class_,
            shapely.Point(
                X + 500 + column * 60, Y + 500 + row * 69.28 + (34.64 if column % 2 else 0)
            ).buffer(40, quad_segs=1),
        )
        for (column, row), class_ in codes.items()
    ]


def test_odd_cells_of_the_crop_map_are_cleaned() -> None:
    field = {(column, row): "crop.wheat.winter" for column in range(6) for row in range(6)}
    field |= {(2, 2): "crop.maize", (4, 3): "crop.grass.permanent", (0, 5): "crop.none"}
    lone = {(20, 0): "crop.cover", (30, 0): "crop.barley.spring"}
    found = [name for _, name in clean_crops(cells(field | lone))]
    assert found == ["winter_cereal"] * 35 + ["spring_cereal"]
    # Two neighbours of a kind are enough to be believed.
    pair = field | {(4, 2): "crop.grass.permanent", (3, 2): "crop.grass.permanent"}
    assert sum(name == "grassland" for _, name in clean_crops(cells(pair))) == 3


def test_softened_edges_do_not_depend_on_where_the_array_starts() -> None:
    random = np.random.default_rng(10)
    codes = random.integers(0, 4, size=(40, 40), dtype=np.uint8).repeat(20, 0).repeat(20, 1)
    whole = soften(codes, 5)
    assert whole.shape == (780, 780)
    assert np.array_equal(soften(codes[100:600, 30:400], 5), whole[100:580, 30:380])


def test_softening_keeps_straight_edges_and_can_fill_gaps() -> None:
    codes = np.full((60, 60), 8, dtype=np.uint8)
    codes[:, 30:] = 9
    assert np.array_equal(soften(codes, 4), codes[8:-8, 8:-8])
    codes[28:31] = NO_DATA
    assert (soften(codes, 1)[26:29] == NO_DATA).all()
    assert (soften(codes, 1, fill=True) != NO_DATA).all()


def test_what_covers_what() -> None:
    """Each layer over the one before it, at its own end of the same strip."""

    def strip(start: float) -> shapely.Polygon:
        return shapely.box(X + start, Y + 1000, X + 1500, Y + 1300)

    rows = {
        "landcover": [
            observation("cover.arable", strip(600), reliability="Medium"),
            observation("cover.scrub", strip(0), reliability="Low"),
            observation("cover.built_up", strip(800), reliability="High"),
        ],
        "crops": [observation("crop.grass.temporary", strip(700))],
        "habitat": [
            observation("cover.grassland.chalk", strip(900)),
            observation("cover.wood.broadleaved", strip(0)),
        ],
        "woods_nfi": [observation("cover.wood.felled", strip(1100))],
        "osm": [observation("water.area", strip(1200))],
    }
    house = version("building", shapely.box(X + 820, Y + 1100, X + 840, Y + 1200))
    codes = observed_cover(TILE, rows, [version("wood", strip(1000))], PAINTING, [house])
    names = [None, *(each.name for each in TABLE)]
    assert [names[codes[1150, column]] for column in range(550, 1300, 100)] == [
        None, "arable", "temporary_grass", "built_up", "chalk_grassland", "woodland",
        # Water is not put down with the rest: see `waters`.
        "rough_grassland", "rough_grassland",
    ]  # fmt: skip
    # Land that is built up has a building near it, or it is no more than a patch beside a road.
    bare = observed_cover(TILE, rows, [], PAINTING, [])
    assert names[bare[1150, 850]] == "temporary_grass"


def test_a_path_that_is_only_trodden_is_in_the_classes_of_a_village_alone() -> None:
    codes = np.full((TILE_SIZE, TILE_SIZE), CODES["grassland"], dtype=np.uint8)
    codes[:, 60:] = CODES["built_up"]
    line = shapely.LineString([(X + 10, Y + 50), (X + 110, Y + 50)])
    for surface, there in ((None, "path"), ("dirt", "chalk_track")):
        found = paint_ways(codes, TILE, [version("way.path", line, {"surface": surface})], WIDTHS)
        assert (found[:, :60] == CODES["grassland"]).all()
        assert (found[50, 65:105] == CODES[there]).all()
    made = paint_ways(codes, TILE, [version("way.path", line, {"surface": "gravel"})], WIDTHS)
    assert (made[50, 15:105] == CODES["chalk_track"]).all()


def test_rules_name_classes_that_exist() -> None:
    for role, rules in (("crop", CROPS), ("cover", LAND_COVER), ("cover", WOODS)):
        assert rules.keys() <= set(tables.CLASSES[role])
        assert {name for name in rules.values() if name} <= CODES.keys()
    # Smoothing must not look further than the `touches` tables reach.
    assert 2 * max(PAINTING.crop_edge, PAINTING.land_cover_edge) <= tables.MARGIN


# Buildings and stones.


def measured(class_: str, samples: list[float], area: float, kind: str = "") -> float | None:
    shape = shapely.box(X, Y, X + 1, Y + area)
    attrs: Attributes = {"value": kind} if kind else {}
    return measure(version(class_, shape, attrs), area, np.array(samples), HEIGHTS)


def test_heights_are_measured_where_they_can_be_believed() -> None:
    assert measured("building", [6.0] * 5 + [8.0] * 5, 70) == 8
    # Built since the survey.
    assert measured("building", [0.1] * 10, 70) is None
    # A tree over part of a house, over all of it, and a tower that is not under one.
    assert measured("building", [6.0] * 8 + [15.0] * 2, 70) == 7.5
    assert measured("building", [14.0] * 10, 70) is None
    assert measured("building", [14.0] * 10, 70, "building=tower") == 14
    assert measured("building", [14.0] * 10, 500) == 14
    # Part of a large building is often lower than the rest.
    assert measured("building", [3.0] * 8 + [9.0] * 2, 500) == 9
    assert measured("building", [3.0] * 10, 400, "man_made=clarifier") is None
    assert measured("site.stone", [0.0, 6.4, 6.4], 4) == 6.4
    assert measured("site.stone", [0.2] * 3, 4) is None


def test_default_heights() -> None:
    shape = shapely.box(X, Y, X + 1, Y + 1)
    for kind, area, expected in (
        ("building=house", 70, 7.5),
        ("man_made=clarifier", 400, 1.0),
        ("building=yes", 20, 3.0),
        ("building=yes", 70, 6.0),
    ):
        assert HEIGHTS.default(version("building", shape, {"value": kind}), area) == expected
    stone = version("site.stone", shape)
    assert (HEIGHTS.default(stone, 2), HEIGHTS.default(stone, 9)) == (1.5, 0.5)


# Trees.


def found_in(
    path: Path, samples: NDArray[np.float32], blocked: NDArray[np.uint8] | None = None
) -> list[tuple[float, float, float, float]]:
    """Trees in a tile that is bare but for some samples from its south-west corner."""
    canopy = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.float32)
    canopy[: samples.shape[0], : samples.shape[1]] = samples
    whole = tile_box(TILE)
    write_raster(path, TILE, "float32", np.nan, lambda box: canopy[box.within(whole)])
    if blocked is None:
        blocked = np.zeros(canopy.shape, dtype=np.uint8)
    with Mosaic({TILE: path}) as mosaic:
        (x, y, tall), radii, _ = detect(TILE, mosaic, blocked, DETECTION)
    return list(zip((x - X).tolist(), (y - Y).tolist(), tall.tolist(), radii.tolist(), strict=True))


def structure(class_: str, x: float, y: float) -> Observation:
    row = observation(class_, shapely.Point(X + x, Y + y))
    return replace(row, obs_id=f"osm:node/{x:.0f}", role="structure")


def test_a_pylon_is_not_a_tree() -> None:
    """By the map, if it is thin, and by its shape alone if it is tall and in the open."""
    eastings = X + np.array([10.5, 30.5, 50.5, 70.5, 90.5, 110.5])
    points = eastings, np.full(6, Y + 10.5), np.array([12.0, 12.0, 25.0, 25.0, 25.0, 9.0])
    radii = np.array([1.7, 4.5, 1.9, 1.9, 4.0, 1.5])
    closed = np.array([0.5, 0.5, 0.0, 0.2, 0.0, 0.0])
    mapped = [
        structure("structure.pylon", 17, 10),
        # The tree is too wide to be it, and the last is too far from what the map has.
        structure("structure.mast", 31, 11),
        structure("structure.pole", 114, 10),
    ]
    found = not_trees(points, radii, closed, mapped, DETECTION)
    assert list(found) == [0, 2]
    assert [each.mapped for each in found.values()] == [mapped[0].obs_id, None]
    assert found[2].height == 25


def test_a_tree_over_water_stands_on_the_bank() -> None:
    free = np.ones((40, 40), dtype=np.bool_)
    free[:, 10:30] = False
    rows, columns = np.array([5, 20, 20, 30, 39]), np.array([5, 11, 11, 20, 29])
    radii = np.array([2.0, 2.0, 2.0, 3.0, 1.0])
    at_rows, at_columns, stands = stand_aside(rows, columns, radii, free, DETECTION)
    # Two that lean the same way do not stand in one place, and one in midstream stands nowhere.
    assert stands.tolist() == [True, True, True, False, True]
    assert list(zip(at_rows.tolist(), at_columns.tolist(), strict=True)) == [
        (5, 5), (20, 9), (19, 9), (30, 20), (39, 30),
    ]  # fmt: skip


def cone(samples: NDArray[np.float32], x: int, y: int, height: float, radius: float) -> None:
    rows, columns = np.indices(samples.shape)
    away = np.hypot(rows - y, columns - x) / radius
    np.maximum(samples, np.where(away < 1, height * (1 - 0.4 * away), 0), out=samples)


def test_trees_are_found_with_their_crowns(tmp_path: Path) -> None:
    """One at the edge of the tile, and one over the edge of a strip of rows."""
    samples = np.zeros((1100, 200), dtype=np.float32)
    cone(samples, 50, 50, 12, 5)
    cone(samples, 1, 100, 8, 3)
    cone(samples, 120, 903, 18, 7)
    found = sorted(found_in(tmp_path / "canopy.tif", samples), key=lambda each: each[1])
    assert [each[:2] for each in found] == [(50.5, 50.5), (1.5, 100.5), (120.5, 903.5)]
    assert [each[2] for each in found] == pytest.approx([12, 8, 18])
    for each, radius in zip(found, (5, 3, 7), strict=True):
        assert each[3] == pytest.approx(radius, abs=1.5)


def test_a_wide_crown_is_one_tree_and_a_row_of_crowns_is_many(tmp_path: Path) -> None:
    samples = np.zeros((60, 120), dtype=np.float32)
    cone(samples, 20, 20, 20, 7)
    # A branch nearly as high as the top.
    samples[20, 23] = 19
    for x in range(60, 100, 8):
        cone(samples, x, 20, 9, 4)
    assert len(found_in(tmp_path / "canopy.tif", samples)) == 6


def test_what_is_not_a_tree(tmp_path: Path) -> None:
    samples = np.zeros((100, 200), dtype=np.float32)
    # A pole, a flat roof that no map has, a mast, a shrub and a tree that is blocked.
    samples[20, 20] = 10
    samples[40:60, 20:50] = 9
    cone(samples, 100, 20, 60, 6)
    cone(samples, 100, 60, 2.5, 3)
    cone(samples, 150, 20, 10, 4)
    blocked = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.uint8)
    blocked[10:30, 140:160] = 1
    assert found_in(tmp_path / "canopy.tif", samples, blocked) == []


def test_trees_take_the_type_of_the_wood_they_stand_in() -> None:
    points = np.array([5.0, 15.0, 25.0, 35.0]), np.full(4, 5.0), np.full(4, 9.0)
    woods = [
        observation("cover.wood.conifer", shapely.box(0, 0, 10, 10)),
        observation("cover.wood.mixed", shapely.box(10, 0, 20, 10)),
        observation("cover.wood.young", shapely.box(20, 0, 30, 10)),
    ]
    assert [tables.TREE_TYPES[kind] for kind in types_at(points, woods)] == [
        "conifer", "mixed", "unknown", "unknown",
    ]  # fmt: skip


def test_one_tree_from_a_flat_top_whatever_the_window() -> None:
    random = np.random.default_rng(9)
    canopy = random.integers(0, 6, size=(60, 60)).astype(np.float32)
    canopy[20:24, 20:24] = 9
    whole = maxima(canopy, 3.5, 3)
    assert whole[17:21, 17:21].sum() == 1
    part = maxima(canopy[10:50, 5:45], 3.5, 3)
    assert np.array_equal(part, whole[10:44, 5:39])


def test_scattered_trees_do_not_depend_on_the_tile() -> None:
    west, east = parse_tile("SU14SW"), parse_tile("SU14SE")
    wood = shapely.box(414_900, 142_000, 415_100, 142_100)
    always = Applies(("past",), None, None)
    cover = Cover("wood", "woodland", Trees(200, 5, 15, "mixed"), 0, always, wood)
    left, right = scatter(west, cover), scatter(east, cover)
    assert left[0].max() < 415_000 <= right[0].min()
    assert left[2].min() >= 5 and left[2].max() <= 15
    # One tree for every 50 square metres. The cells along the edge between the tiles have one each
    # too, which they would not if the tiles disagreed about where it stands.
    side = 50**0.5
    cells = [
        (int(x // side), int(y // side))
        for points in (left, right)
        for x, y in zip(points[0], points[1], strict=True)
    ]
    whole = {
        (column, row)
        for column in range(int(414_900 // side) + 1, int(415_100 // side))
        for row in range(int(142_000 // side) + 1, int(142_100 // side))
    }
    assert len(cells) == len(set(cells))
    assert whole <= set(cells)


# Chunks.

EDGE_EAST, EDGE_NORTH = Chunk(29, 7).corner


def test_chunks_hold_their_west_and_south_edges() -> None:
    assert chunk_at(EDGE_EAST, EDGE_NORTH) == Chunk(29, 7)
    assert chunk_at(EDGE_EAST - 0.01, EDGE_NORTH) == Chunk(28, 7)
    touching = shapely.box(EDGE_EAST - 10, EDGE_NORTH + 5, EDGE_EAST, EDGE_NORTH + 9)
    assert list(chunks_of(touching)) == [Chunk(28, 7)]
    across = shapely.box(EDGE_EAST - 10, EDGE_NORTH - 5, EDGE_EAST + 1, EDGE_NORTH + 9)
    assert list(chunks_of(across)) == [Chunk(28, 6), Chunk(29, 6), Chunk(28, 7), Chunk(29, 7)]


def trees(*positions: tuple[float, float]) -> TreeColumns:
    count = len(positions)
    return {
        "easting": np.array([each[0] for each in positions]),
        "northing": np.array([each[1] for each in positions]),
        "ground": np.full(count, 101.234),
        "height": np.full(count, 12.0),
        "crown": np.zeros(count),
        "type": np.full(count, 2, dtype=np.uint8),
        "kind": np.full(count, 15, dtype=np.uint8),
    }


def test_trees_are_packed_as_specified() -> None:
    found = trees(
        (EDGE_EAST, EDGE_NORTH), (EDGE_EAST + 5, EDGE_NORTH + 1), (EDGE_EAST + 3.004, EDGE_NORTH)
    )
    assert vectors.tree_chunks(found).keys() == {Chunk(29, 7)}
    content = pack_trees(Chunk(29, 7), found)
    raw = brotli.decompress(content)
    assert raw[:16] == bytes(8) + (10123).to_bytes(2, "little") + bytes([0xB0, 4, 0, 0, 2, 15])
    assert len(raw) == 48
    records = unpack_trees(content)
    assert [(int(each["east"]), int(each["north"])) for each in records] == [
        (0, 0),
        (300, 0),
        (500, 100),
    ]
    with pytest.raises(vectors.ChunkError, match="height does not fit"):
        pack_trees(Chunk(29, 7), found | {"height": np.full(3, 700.0)})


def line(*points: tuple[float, float, float | None, str | None]) -> Centreline:
    stations = tuple(Station(*each) for each in points)
    shape = shapely.LineString([each[:2] for each in points])
    return Centreline("f_x", 0, "way.track", 3.0, True, stations, shape, "SU1040")


def test_ways_are_cut_at_every_edge_and_join_up_again() -> None:
    """Diagonally over a corner, so it crosses two edges, close together."""
    west, south = EDGE_EAST, EDGE_NORTH
    pieces = cut(
        [line((west - 10, south - 8, 100.0, "a"), (west - 5, south - 3, 101.0, None),
              (west + 10, south + 12, 104.0, "b"))]
    )  # fmt: skip
    assert [chunk for chunk, _ in pieces] == [Chunk(28, 6), Chunk(28, 7), Chunk(29, 7)]
    for (_, before), (_, after) in pairwise(pieces):
        assert before[-1] == after[0]
        assert before[-1].node is None
    # Points between vertices are gone, and the cuts are exactly on the edges.
    first, second = (piece[-1] for _, piece in pieces[:2])
    assert [len(piece) for _, piece in pieces] == [2, 2, 2]
    assert (first.northing, second.easting) == (south, west)
    assert first.height == pytest.approx(101.6) and second.height == pytest.approx(102.0)
    assert Chunk(28, 7).place(second.easting, second.northing)[0] == 102_400
    assert Chunk(29, 7).place(second.easting, second.northing)[0] == 0


def test_a_way_with_a_vertex_on_an_edge_keeps_its_node_there() -> None:
    west, north = EDGE_EAST, EDGE_NORTH + 50
    pieces = cut(
        [line((west - 10, north, None, "a"), (west, north, 1.0, "b"), (west + 10, north, 2.0, "c"))]
    )
    assert [[each.node for each in piece] for _, piece in pieces] == [["a", "b"], ["b", "c"]]


def test_only_chunks_that_start_on_the_lattice_are_published() -> None:
    """The client refuses a manifest with any other, and so would the store for a negative one."""
    assert all(chunk.published for chunk in (Chunk(0, 0), Chunk(43, 0), Chunk(0, 24)))
    outside = (Chunk(-1, 0), Chunk(0, -1), Chunk(44, 0), Chunk(0, 25))
    assert not any(chunk.published for chunk in outside)


def test_a_way_along_an_edge_is_in_one_chunk() -> None:
    pieces = cut(
        [line((EDGE_EAST, EDGE_NORTH + 5, 1.0, "a"), (EDGE_EAST, EDGE_NORTH + 50, 1.0, "b"))]
    )
    assert [chunk for chunk, _ in pieces] == [Chunk(29, 7)]


def test_rings_are_written_one_way_round() -> None:
    ring = [(0, 0), (0, 10), (10, 10), (10, 0)]
    hole = [(2, 2), (4, 2), (4, 4), (2, 4)]
    outer, inner = ([(EDGE_EAST + x, EDGE_NORTH + y) for x, y in each] for each in (ring, hole))
    polygon = shapely.Polygon(outer, [inner])
    written = vectors._polygon(Chunk(29, 7), polygon)
    assert shapely.LinearRing(written["outer"]).is_ccw
    assert not shapely.LinearRing(written["holes"][0]).is_ccw
    assert len(written["outer"]) == 4
