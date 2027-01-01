"""Bare ground seen from above, on small invented rasters."""

from collections.abc import Callable
from itertools import pairwise
from pathlib import Path

import numpy as np
import pytest
import shapely
from test_derived import observation, version

from cursus_pipeline import worn
from cursus_pipeline.bareness import BARENESS, bare_share, hidden_by, vegetation
from cursus_pipeline.classes import CODES, PAINTING, review_list, track_outlines, track_widths
from cursus_pipeline.rasters import Box, Mosaic, write_raster
from cursus_pipeline.sentinel2 import NO_DATA
from cursus_pipeline.tables import Attributes
from cursus_pipeline.tiles import TILE_SIZE, Tile, parse_tile
from cursus_pipeline.way_profiles import PROFILES
from cursus_pipeline.worn import (
    MARGIN,
    SPACING,
    UNKNOWN,
    WEAR,
    Floats,
    Mask,
    Shares,
    drawn_width,
    outlines,
    track_pieces,
    worn_ground,
    worn_shares,
)

WEST, EAST = parse_tile("SU14SW"), parse_tile("SU14SE")
X, Y = EAST.easting, EAST.northing + 1000


# From images to shares.


def spring(index: float, patch: float | None = None) -> Floats:
    """An image of one index, with a square of another in the middle."""
    found = np.full((60, 60), index)
    if patch is not None:
        found[25:35, 25:35] = patch
    return found


def test_a_field_that_is_green_in_any_spring_is_not_bare() -> None:
    field = [spring(0.85, 0.2), spring(0.85, 0.2), spring(0.85, 0.8)]
    always = [spring(0.85, 0.2)] * 3
    assert bare_share(field, BARENESS).max() < 0.1
    share = bare_share(always, BARENESS)
    assert share.shape == (40, 40)
    assert share[20, 20] == 1 and share[0, 0] == 0


def test_a_spring_without_an_image_leaves_it_unknown() -> None:
    red, nir = np.full((60, 60), 400, np.int16), np.full((60, 60), 4600, np.int16)
    red[30, 30] = NO_DATA
    missing = vegetation(red, nir)
    share = bare_share([spring(0.85, 0.2), spring(0.85, 0.2), missing], BARENESS)
    assert np.isnan(share[20, 20])
    assert np.isfinite(share).sum() == 40 * 40 - 1


def test_half_bare_ground_is_half() -> None:
    """Mixed as light is, and not as indexes are."""
    red, nir = (np.full((60, 60), value, np.int16) for value in (400, 4600))
    red[30, 30], nir[30, 30] = (400 + 2200) // 2, (4600 + 3300) // 2
    share = bare_share([vegetation(red, nir)] * 3, BARENESS)
    assert share[20, 20] == pytest.approx(0.5, abs=0.05)


def test_what_can_look_bare_and_is_not() -> None:
    line = shapely.LineString([(X, Y), (X + 50, Y)])
    area = line.buffer(20)
    hidden = [
        observation("way.road.minor", line),
        observation("way.track", line, surface="concrete"),
        observation("building", area),
        observation("water.area", area),
    ]
    shown = [
        observation("way.track", line),
        observation("way.track", line, surface="gravel"),
        observation("way.path", line),
        observation("landuse", area),
    ]
    assert len(list(hidden_by(hidden, PAINTING))) == len(hidden)
    assert list(hidden_by(shown, PAINTING)) == []
    camp = observation("landuse", area)
    camp.tags["military"] = "barracks"
    assert list(hidden_by([camp], PAINTING)) == [area]


# Invented shares. Each is a function of the position alone, so any tile sees the same.

type Shape = Callable[[Floats, Floats], Floats]


def shares_of(tile: Tile, shape: Shape) -> Shares:
    west, south = tile.easting - MARGIN, tile.northing - MARGIN
    size = worn.SIDE + 2 * MARGIN // SPACING
    along = (np.arange(size) + 0.5) * SPACING
    percent = np.rint(shape(*np.meshgrid(west + along, south + along)) * 100).astype(np.uint8)
    return Shares(percent, west, south)


def seen(bare: Callable[[Floats, Floats], Mask]) -> Shape:
    """Shares of ground that is bare in places, as blurred as a satellite sees it."""

    def shape(x: Floats, y: Floats) -> Floats:
        steps = np.arange(-7.5, 8, 2.5)
        weights = [1 - abs(step) / 10 for step in steps]
        total = np.zeros_like(x)
        for a, dx in zip(weights, steps, strict=True):
            for b, dy in zip(weights, steps, strict=True):
                total += a * b * bare(x + dx, y + dy)
        found: Floats = total / sum(weights) ** 2
        return found

    return shape


def round_patch(x: float, y: float, across: float) -> Shape:
    return seen(lambda e, n: (e - x) ** 2 + (n - y) ** 2 < (across / 2) ** 2)


def strip(y: float, across: float) -> Shape:
    """Bare ground along the track, blurred across it finely enough that its width is right."""

    def shape(e: Floats, n: Floats) -> Floats:
        total = np.zeros_like(n)
        steps = np.arange(-9.75, 10, 0.5)
        weights = 1 - np.abs(steps) / 10
        for weight, step in zip(weights.tolist(), steps.tolist(), strict=True):
            total += weight * (np.abs(n + step - y) < across / 2)
        found: Floats = np.where(np.abs(e - X) < 400, total / weights.sum(), 0)
        return found

    return shape


TRACK = shapely.LineString([(X - 300, Y), (X + 300, Y)])


@pytest.mark.parametrize("across", [4, 6, 8, 10])
def test_a_track_is_as_wide_as_its_bare_ground(across: int) -> None:
    pieces = track_pieces(TRACK, 3.0, [], shares_of(EAST, strip(Y, across)), WEAR)
    known = [piece for piece in pieces if piece.bare is not None]
    assert len(pieces) == 12 and len(known) >= 8
    assert {piece.width for piece in known} == {across}
    assert sum(piece.line.length for piece in pieces) == pytest.approx(600)


def test_widths_stay_within_limits() -> None:
    assert [drawn_width(each, 3.0, WEAR) for each in (None, 0, 2.9, 3, 4.9, 5, 11, 12.9, 40)] == [
        3, 3, 3, 4, 4, 6, 12, 12, 12,
    ]  # fmt: skip
    # All bare on both sides, as in a field that no spring saw green: there is no width to find.
    for shape in (strip(Y, 200), strip(Y, 0)):
        for piece in track_pieces(TRACK, 3.0, [], shares_of(EAST, shape), WEAR):
            assert piece.width == 3


def test_a_track_keeps_its_width_where_nothing_can_be_told() -> None:
    shares = shares_of(EAST, strip(Y, 10))
    shares.percent[:] = UNKNOWN
    assert {each.width for each in track_pieces(TRACK, 3.0, [], shares, WEAR)} == {3}


def test_bare_ground_belongs_to_the_nearer_of_two_ways() -> None:
    """A grassy track 14 m from a wide one does not take its width."""
    beside = shapely.LineString([(X - 300, Y + 14), (X + 300, Y + 14)])
    shares = shares_of(EAST, strip(Y, 8))
    alone = track_pieces(beside, 3.0, [], shares, WEAR)[-3]
    shared = track_pieces(beside, 3.0, [TRACK], shares, WEAR)[-3]
    assert alone.width >= 6 and shared.width == 3


def test_which_tracks_are_measured() -> None:
    tags: dict[str, Attributes] = {
        "f_plain": {},
        "f_wheels": {"grade": 4},
        "f_grass": {"surface": "grass"},
        "f_sealed": {"surface": "asphalt"},
        "f_bridge": {"bridge": True},
    }
    ways = [version("way.track", TRACK, attrs, feature=name) for name, attrs in tags.items()]
    ways += [version("way.path", TRACK, feature="f_path")]
    found = track_widths(EAST, ways, shares_of(EAST, strip(Y, 8)), PROFILES.widths, WEAR)
    assert found.keys() == {"f_plain", "f_wheels"}


def test_a_wide_piece_tapers() -> None:
    line = [shapely.LineString([(each, 0), (each + 50, 0)]) for each in (0, 50, 100)]
    pieces = [worn.Piece(each, width, width) for each, width in zip(line, (3, 11, 3), strict=True)]
    whole = shapely.union_all(outlines(pieces, WEAR))

    def across(x: float) -> float:
        cut: float = whole.intersection(shapely.LineString([(x, -20), (x, 20)])).length
        return cut

    assert [round(across(x)) for x in (40, 75, 110)] == [3, 11, 3]
    assert 4 < across(56) < 10 and 4 < across(94) < 10


@pytest.mark.parametrize("split", [False, True])
def test_a_wide_track_does_not_come_out_across_the_road_it_joins(split: bool) -> None:
    """Its end is round, and 12 m wide, where the road is 5.5 m."""
    track = shapely.LineString([(X - 50, Y - 20), (X, Y)])
    pieces = {"f_track": [worn.Piece(track, 12.0, 12.0)]}
    ends = [Y - 60, Y, Y + 60] if split else [Y - 60, Y + 60]
    roads = [
        version(
            "way.road.minor", shapely.LineString([(X, south), (X, north)]), feature=f"f_{south}"
        )
        for south, north in pairwise(ends)
    ]
    far, near = shapely.Point(X + 4, Y), shapely.Point(X - 4, Y)
    [alone] = track_outlines(pieces, [], WEAR)["f_track"]
    assert alone.contains(far) and alone.contains(near)
    joined = shapely.union_all(track_outlines(pieces, roads, WEAR)["f_track"])
    assert not joined.intersects(far) and joined.contains(near)
    # One that goes on across the road is on both sides of it.
    over = shapely.LineString([(X - 50, Y), (X + 50, Y)])
    crossing = track_outlines({"f_track": [worn.Piece(over, 12.0, 12.0)]}, roads, WEAR)["f_track"]
    assert shapely.union_all(crossing).contains(shapely.MultiPoint([near, far]))
    # Nor is anything cut where a track joins another.
    other = [version("way.track", roads[0].geometry)]
    assert track_outlines(pieces, other, WEAR)["f_track"] == [alone]


# Worn ground.


@pytest.mark.parametrize(
    ("shape", "expected"),
    [
        (round_patch(X + 100, Y + 20, 15), False),
        (round_patch(X + 100, Y + 20, 28), True),
        (strip(Y, 10), False),
        (strip(Y, 20), True),
        # Too far from the track to be of it.
        (round_patch(X + 100, Y + 100, 28), False),
    ],
)
def test_only_large_patches_by_a_track_are_worn(shape: Shape, expected: bool) -> None:
    assert worn_shares(shares_of(EAST, shape), [TRACK], WEAR).any() == expected


def test_hidden_ground_is_not_worn() -> None:
    shares = shares_of(EAST, round_patch(X + 100, Y, 40))
    road = shapely.LineString([(X + 100, Y - 50), (X + 100, Y + 50)]).buffer(2.75 + BARENESS.clear)
    hidden = shares.burn([road])
    shares.percent[hidden] = UNKNOWN
    assert not worn_shares(shares, [TRACK], WEAR)[hidden].any()
    shares.percent[shares.burn([shapely.Point(X + 100, Y).buffer(60)])] = UNKNOWN
    assert not worn_shares(shares, [TRACK], WEAR).any()


@pytest.fixture(scope="module")
def terrain(tmp_path_factory: pytest.TempPathFactory) -> dict[Tile, Path]:
    """Two tiles of ground with ruts, near where the tests look."""
    paths = {}
    for tile in (WEST, EAST):
        path = tmp_path_factory.mktemp("terrain") / f"{tile.ea_name}.tif"

        def ground(box: Box) -> Floats:
            eastings, northings = box.positions()
            ruts = 0.1 * (np.mod(northings, 9) < 3)
            found: Floats = 100 + 0.01 * (eastings[None, :] - X) - ruts[:, None]
            return found

        write_raster(path, tile, "float32", np.nan, ground)
        paths[tile] = path
    return paths


def test_worn_ground_has_as_much_bare_as_was_seen(terrain: dict[Tile, Path]) -> None:
    shares = shares_of(EAST, lambda e, n: 0.6 * (np.hypot(e - X - 200, n - Y) < 60))
    with Mosaic(terrain) as mosaic:
        bare, _ = worn_ground(EAST, shares, [TRACK], mosaic, WEAR)
    inner = bare[970:1030, 170:230]
    assert inner.mean() == pytest.approx(0.6, abs=0.03)
    # It is broken up at the scale of metres, and not in squares of the image's pixels.
    changes = (inner[:, 1:] != inner[:, :-1]).sum(axis=0) / 60
    assert changes.mean() > 0.1
    assert changes.max() < 3 * changes.mean()
    # Ruts before the ground between them.
    rows = np.mod(np.arange(970, 1030) + 0.5 + EAST.northing, 9) < 3
    assert inner[rows].mean() > inner[~rows].mean() + 0.05


def test_worn_ground_is_the_same_from_either_tile(terrain: dict[Tile, Path]) -> None:
    """It crosses the edge, and so does the ground that is looked at to place it."""
    shape = round_patch(X + 3, Y, 70)
    with Mosaic(terrain) as mosaic:
        west, east = (
            worn_ground(tile, shares_of(tile, shape), [TRACK], mosaic, WEAR)
            for tile in (WEST, EAST)
        )
        # The same place as if the tile began somewhere else.
        middle = Tile.__new__(Tile)
        object.__setattr__(middle, "easting", EAST.easting - 2500)
        object.__setattr__(middle, "northing", EAST.northing)
        whole, _ = worn_ground(middle, shares_of(middle, shape), [TRACK], mosaic, WEAR)
    joined = np.concatenate([west[0][:, 2500:], east[0][:, :2500]], axis=1)
    assert whole.sum() > 2000
    assert west[0].any() and east[0].any()
    assert np.array_equal(whole, joined)
    edge = 2 * MARGIN // SPACING
    assert np.array_equal(west[1][:, -edge:], east[1][:, :edge])


def test_widths_are_the_same_from_either_tile() -> None:
    bend = shapely.LineString([(X - 430, Y - 37.3), (X - 11.1, Y + 3.7), (X + 390, Y + 61.9)])
    shape = seen(lambda e, n: abs(n - Y - 0.1 * (e - X)) < 3 + 0.01 * abs(e - X))
    found = [track_pieces(bend, 3.0, [], shares_of(tile, shape), WEAR) for tile in (WEST, EAST)]
    near = [
        [(each.width, each.bare) for each in pieces if each.line.distance(shapely.Point(X, Y)) < 60]
        for pieces in found
    ]
    assert near[0] == near[1] and len(near[0]) >= 3


# What is listed.


def test_what_the_map_does_not_explain_is_listed() -> None:
    line, patch = strip(Y, 8), round_patch(X + 300, Y + 300, 40)
    shares = shares_of(EAST, lambda e, n: np.maximum(line(e, n), patch(e, n)))
    nothing = np.zeros(shares.percent.shape, dtype=np.int64)
    found = worn.unexplained(EAST, shares, [], nothing, WEAR)
    assert [each.kind for each in found] == ["line", "patch"]
    assert found[0].length == pytest.approx(650, abs=30)
    known = worn.unexplained(EAST, shares, [TRACK.buffer(150)], nothing, WEAR)
    assert [each.kind for each in known] == ["patch"]
    for under, count in (("grassland", 2), ("winter_cereal", 0)):
        codes = np.full((TILE_SIZE, TILE_SIZE), CODES[under], dtype=np.uint8)
        assert len(review_list(EAST, found, codes)["features"]) == count
