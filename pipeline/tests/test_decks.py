"""Gaps under roads where the survey has taken the bridge away, on small invented surfaces."""

from collections.abc import Callable, Sequence
from dataclasses import replace
from typing import Any

import numpy as np
import pytest
import shapely
from numpy.typing import NDArray
from test_derived import version
from test_versions import observed

from cursus_pipeline import tables
from cursus_pipeline.classes import CODES, paint_ways
from cursus_pipeline.decks import (
    FINDING,
    Joined,
    Lidar,
    Ways,
    decks_near,
    fills,
    neighbours,
)
from cursus_pipeline.rasters import Box, Mosaic, burn, tile_box
from cursus_pipeline.solids import HEIGHTS, Undecked, solid_of
from cursus_pipeline.tables import Deck, Node, Version
from cursus_pipeline.tiles import Tile, parse_tile
from cursus_pipeline.trees import DETECTION, blocked_by, detect
from cursus_pipeline.way_profiles import PROFILES, Smoothed, along_ways, centreline, too_steep
from cursus_pipeline.waygraph import build

type Metres = NDArray[np.float64]
type Shape = Callable[[Metres, Metres], Metres]
type Point = tuple[float, float]

# The corner that four source tiles share. Every position here is in metres from it.
CORNER = (415_000, 145_000)
TILES = [parse_tile(name) for name in ("SU14SW", "SU14SE", "SU14NW", "SU14NE")]
AREA = Box.around((CORNER[0] - 60, CORNER[1] - 45, CORNER[0] + 60, CORNER[1] + 45))
xs, ys = (each - corner for each, corner in zip(AREA.positions(), CORNER, strict=True))
WIDTHS = PROFILES.widths


class Formula(Mosaic):
    """A raster from a formula."""

    def __init__(self, shape: Shape) -> None:
        super().__init__({})
        self._shape = shape

    def read(self, box: Box) -> Metres:
        x, y = np.meshgrid(*box.positions())
        return self._shape(x - CORNER[0], y - CORNER[1]).astype(np.float32)


def way(number: int, *points: Point, class_: str = "way.road.major", **attrs: Any) -> Version:  # noqa: ANN401
    """A way. Those that have a point in common share a node there."""
    places = [(CORNER[0] + x, CORNER[1] + y) for x, y in points]
    nodes = tuple(Node(f"{x},{y}", *place) for (x, y), place in zip(points, places, strict=True))
    line = shapely.LineString(places)
    return observed(number, role="way", class_=class_, geometry=line, nodes=nodes, attrs=attrs)


def hill(x: Metres, y: Metres) -> Metres:
    """Ground that a road can lie on: it slopes, and is a little rough."""
    rough: Metres = np.mod(np.floor(x) * 7 + np.floor(y) * 3, 11) * 0.004
    return 100 + 0.03 * x + 0.01 * y + rough


def slot(x: Metres, y: Metres) -> Metres:
    """How deep the trench of a lane is, which runs north at a slant, with sides like a V."""
    deep: Metres = np.maximum(6 * (1 - np.abs(x - 0.1 * y) / 5), 0)
    return np.where(np.abs(y) < 40, deep, 0)


def deck(x: Metres, y: Metres) -> NDArray[np.bool_]:
    return np.abs(y) < 12


def cut(x: Metres, y: Metres) -> Metres:
    return hill(x, y) - slot(x, y)


def over(x: Metres, y: Metres) -> Metres:
    """What stands above the ground: the deck, where the survey took it away."""
    return np.where(deck(x, y), slot(x, y), 0)


def nothing(x: Metres, y: Metres) -> Metres:
    return np.zeros_like(x)


LANE = way(1, (-4, -40), (4, 40), class_="way.track", tunnel=True, layer=-1)
ROAD = way(2, (-58, 0), (58, 1))
# The same place, mapped the other way round.
OPEN_LANE = way(1, (-4, -40), (4, 40), class_="way.track")
SPLIT = [
    way(2, (-58, 0), (-9, 0)),
    way(3, (-9, 0), (9, 0), bridge=True, layer=1),
    way(4, (9, 0), (58, 1)),
]


def find(
    ways: Sequence[Version],
    ground: Shape = cut,
    above: Shape | None = over,
    tile: Tile | None = None,
) -> list[Deck]:
    """What is found from a tile, or from all four together."""
    lidar = Lidar(Formula(ground), Formula(above) if above else None)
    tiles = [tile] if tile else TILES
    found = {
        (each.way, each.start): each
        for near in tiles
        for each in decks_near(near, Ways(ways), lidar, WIDTHS)
    }
    return [found[name] for name in sorted(found)]


def filled(decks: Sequence[Deck], ground: Shape = cut) -> Metres:
    return Joined(Formula(ground), fills(decks)).read(AREA)


def finish(ways: Sequence[Version], decks: Sequence[Deck], ground: Shape = cut) -> Metres:
    """The finished ground."""
    closed, terrain = fills(decks), Joined(Formula(ground), fills(decks))
    grounded = {deck.way for deck in decks}
    _, edges = build(ways)
    lines = [
        centreline(edge, terrain.for_way(edge.way), PROFILES, grounded)
        for edge in sorted(edges, key=lambda edge: (edge.way, edge.part))
    ]
    return along_ways(terrain.read(AREA), AREA, lines, [], PROFILES, Smoothed(), closed)


def on(half: float, reach: float = 50) -> NDArray[np.bool_]:
    """The samples near the line of the road."""
    return (np.abs(ys[:, None]) < half) & (np.abs(xs[None, :]) < reach)


# Finding it.


@pytest.mark.parametrize("ways", [[LANE, ROAD], [OPEN_LANE, *SPLIT]], ids=["tunnel", "bridge"])
@pytest.mark.parametrize("above", [over, None], ids=["seen", "unseen"])
def test_a_road_is_whole_whichever_way_it_is_mapped(
    ways: list[Version], above: Shape | None
) -> None:
    (found,) = find(ways, above=above)
    lane = ways[0].feature
    assert found.treatment == "fill" and lane in found.under and lane not in found.carries
    assert {each.feature for each in ways[1:]} == set(found.carries) | (
        set() if len(ways) == 2 else {ways[1].feature, ways[3].feature}
    )
    assert found.depth == pytest.approx(5.7, abs=0.4) and 8 < found.length < 11
    assert found.height_source == ("measured" if above else "inferred")
    after = finish(ways, [found])
    plane = hill(*np.meshgrid(xs, ys))
    assert np.abs(after - plane)[on(3.5)].max() < 0.12
    # The bridge and the roads up to it are smoothed as one.
    _, edges = build(ways)
    terrain = Joined(Formula(cut), fills([found]))
    lines = [
        centreline(edge, terrain.for_way(edge.way), PROFILES, {found.way})
        for edge in edges
        if edge.way != lane
    ]
    assert all(line.shapes_terrain for line in lines) and not too_steep(lines, PROFILES)


def test_the_roads_up_to_a_bridge_are_not_under_it() -> None:
    """The bridge is mapped shorter than the gap, so its deck covers the ends of the roads."""
    ways = [
        OPEN_LANE,
        way(2, (-58, 0), (-4, 0)),
        way(3, (-4, 0), (4, 0), bridge=True, layer=1),
        way(4, (4, 0), (58, 1)),
    ]
    (found,) = find(ways)
    assert set(found.carries) == {each.feature for each in ways[1:]}
    assert found.under == (OPEN_LANE.feature,)
    assert np.abs(finish(ways, [found]) - hill(*np.meshgrid(xs, ys)))[on(3.5)].max() < 0.12


def test_the_lane_beneath_neither_climbs_the_fill_nor_shapes_it() -> None:
    ways = [OPEN_LANE, *SPLIT]
    decks = find(ways)
    _, edges = build(ways)
    (edge,) = (each for each in edges if each.way == OPEN_LANE.feature)
    line = centreline(edge, Joined(Formula(cut), fills(decks)).for_way(edge.way), PROFILES)
    middle = [each.height for each in line.stations if abs(each.northing - CORNER[1]) < 10]
    assert middle and all(height is not None and height < 96 for height in middle)
    with_lane, without = finish(ways, decks), finish(ways[1:], decks)
    covers = fills(decks)[0]
    shared = AREA.overlap(covers.box)
    assert shared
    there = covers.covers[shared.within(covers.box)]
    here = shared.within(AREA)
    assert np.array_equal(with_lane[here][there], without[here][there])
    assert not np.array_equal(with_lane, without)


def test_first_returns_are_enough_without_a_map() -> None:
    (found,) = find([ROAD])
    assert found.treatment == "fill"
    assert found.why == ("first returns stay at the level of the road",)
    # With neither there is no reason to think of a bridge.
    assert not find([ROAD], above=None)
    assert not find([ROAD], above=nothing)


def test_a_deck_that_carries_two_roads_is_filled_from_side_to_side() -> None:
    """As on the A303: the gap between the carriageways is as deep as that under them."""
    north, south = way(2, (-58, 6), (58, 6)), way(3, (58, -6), (-58, -6))
    found = find([LANE, north, south])
    assert [each.way for each in found] == sorted([north.feature, south.feature])
    for each in found:
        assert set(each.carries) == {north.feature, south.feature}
        assert each.under == (LANE.feature,)
        assert each.left + each.right == pytest.approx(24, abs=2)
    before = hill(*np.meshgrid(xs, ys))
    assert np.abs(filled(found) - before)[on(11)].max() < 0.25
    # Past the deck the lane is open.
    beyond = (np.abs(ys) > 16) & (np.abs(ys) < 38)
    assert np.array_equal(filled(found)[beyond], cut(*np.meshgrid(xs, ys))[beyond].astype("f4"))


def test_the_map_need_not_be_exact() -> None:
    astray = way(1, (4, -40), (12, 40), class_="way.track", tunnel=True)
    (found,) = find([astray, ROAD], above=None)
    assert found.treatment == "fill" and found.start == pytest.approx(58 - 5, abs=1.5)


# What is left alone.


def valley(x: Metres, y: Metres) -> Metres:
    return hill(x, y) - 4 * np.maximum(1 - (x / 30) ** 2, 0) ** 2


def hollow(x: Metres, y: Metres) -> Metres:
    """A hollow with sides as steep as those of a gap."""
    return hill(x, y) - np.clip(8 - np.abs(x), 0, 3)


def wood(x: Metres, y: Metres) -> Metres:
    """Tree tops of every height, some of them level with the road."""
    return np.mod(np.floor(x) * 5 + np.floor(y) * 3, 13) * 1.0


@pytest.mark.parametrize("ground", [valley, hollow])
@pytest.mark.parametrize("above", [None, nothing, wood])
def test_a_road_that_goes_down_into_a_valley_is_left(ground: Shape, above: Shape | None) -> None:
    decks = find([ROAD], ground, above)
    assert not fills(decks)
    assert np.array_equal(filled(decks, ground), Formula(ground).read(AREA))


def test_a_tunnel_under_a_valley_is_no_reason_to_fill_it() -> None:
    """The first returns reach the ground all the way, so there is no deck."""
    (found,) = find([LANE, ROAD], hollow, nothing)
    assert found.treatment == "refused" and found.refused and "nothing spans it" in found.refused
    assert not found.heights


def test_a_road_that_dips_under_a_bridge_is_left() -> None:
    """The deck above it is level with the road on both sides, but only over part of the dip."""
    below = way(2, (-58, 0), (58, 1))
    rail = way(5, (0, -40), (0, 40), class_="way.road.minor", bridge=True, layer=1)

    def deck_above(x: Metres, y: Metres) -> Metres:
        return np.where(np.abs(x) < 3, hill(x, y) - hollow(x, y), 0)

    assert all(
        each.way != below.feature for each in fills_of(find([below, rail], hollow, deck_above))
    )


def fills_of(decks: Sequence[Deck]) -> list[Deck]:
    return [fill.deck for fill in fills(decks)]


@pytest.mark.parametrize(
    ("limits", "why"), [({"deepest": 5.0}, "deeper"), ({"longest": 8.0}, "longer")]
)
def test_what_is_too_big_is_refused_and_said(limits: dict[str, Any], why: str) -> None:
    options = replace(FINDING, **limits)
    lidar = Lidar(Formula(cut), Formula(over))
    (found,) = decks_near(TILES[0], Ways([LANE, ROAD]), lidar, WIDTHS, options)
    assert found.treatment == "refused" and found.refused and why in found.refused
    assert found.why and not fills([found])


def test_paths_and_tunnels_are_not_carried() -> None:
    path = way(2, (-58, 0), (58, 1), class_="way.path")
    assert not find([LANE, path])
    assert not find([way(2, (-58, 0), (58, 1), tunnel=True)])


def test_a_bridge_over_unbroken_ground_is_noted() -> None:
    (found,) = find([*SPLIT], hill, nothing)
    assert (found.way, found.treatment) == (SPLIT[1].feature, "none")
    after = finish(SPLIT, [found], hill)
    assert (after != Formula(hill).read(AREA))[on(3)].any()


def test_open_water_beside_a_narrow_deck_stays_open() -> None:
    """The deck is as wide as its drive, and the river is as it was at both sides."""

    def narrow(x: Metres, y: Metres) -> Metres:
        return np.where(np.abs(y) < 2.5, slot(x, y), 0)

    drive = [way(7, (-58, 0), (58, 0), class_="way.road.service"), LANE]
    decks = find(drive, above=narrow)
    after, before = finish(drive, decks), Formula(cut).read(AREA)
    river = slot(*np.meshgrid(xs, ys)) > 1
    beside = river & (np.abs(ys[:, None]) > 4)
    assert np.array_equal(after[beside], before[beside])
    assert np.abs(after - hill(*np.meshgrid(xs, ys)))[on(2)].max() < 0.15


# What else the gap put wrong.


TILE = TILES[1]


def inside_tile(shape: Shape) -> Shape:
    """The place again, well inside a tile, as what is made for a tile has no margin to show."""
    return lambda x, y: shape(x - 200, y - (-200))


def moved(each: Version) -> Version:
    shift = shapely.transform(each.geometry, lambda points: points + np.array([200, -200]))
    nodes = tuple(Node(n.id, n.easting + 200, n.northing - 200) for n in each.nodes)
    return replace(each, geometry=shift, nodes=nodes)


def test_nothing_on_a_deck_is_a_tree_or_part_of_a_building() -> None:
    # The lane is mapped to one side of the cutting, as the real one is.
    astray = way(1, (1, -40), (9, 40), class_="way.track", tunnel=True)
    ways = [moved(each) for each in (astray, ROAD)]

    def lumpy(x: Metres, y: Metres) -> Metres:
        """The floor of the lane is uneven, so what is measured above it has tops."""
        return np.where(over(x, y) > 0, over(x, y) + np.mod(np.floor(y) * 5, 7) * 0.1, 0)

    canopy = Formula(inside_tile(lumpy))
    lidar = Lidar(Formula(inside_tile(cut)), canopy)
    decks = decks_near(TILE, Ways(ways), lidar, WIDTHS)
    assert len(fills(decks)) == 1

    def trees(*closed: Deck) -> int:
        shapes = blocked_by([], ways, [], WIDTHS, DETECTION.clearance, closed)
        (eastings, _, _), _ = detect(TILE, canopy, burn(TILE, shapes), DETECTION)
        return len(eastings)

    assert trees() > 0 and trees(*decks) == 0

    x, y = CORNER[0] + 200, CORNER[1] - 200
    kiosk = version("building", shapely.box(x - 2, y - 8, x + 2, y - 4))
    terrain = Joined(Formula(inside_tile(cut)), fills(decks))
    heights = [
        solid_of(kiosk, 0, kiosk.geometry, terrain, each, HEIGHTS)
        for each in (canopy, Undecked(canopy, fills(decks)))
    ]
    assert [each and each.height_source for each in heights] == ["measured", "inferred"]


@pytest.mark.parametrize("bridge", [False, True])
def test_a_deck_has_the_class_of_its_road(bridge: bool) -> None:
    ways = [moved(each) for each in ([OPEN_LANE, *SPLIT] if bridge else [LANE, ROAD])]
    lidar = Lidar(Formula(inside_tile(cut)), Formula(inside_tile(over)))
    decks = decks_near(TILE, Ways(ways), lidar, WIDTHS)
    water = np.full((5000, 5000), CODES["water"], dtype=np.uint8)
    codes = paint_ways(water, TILE, ways, WIDTHS, 0.5, decks)
    row, column = CORNER[1] - 200 - TILE.northing, CORNER[0] + 200 - TILE.easting
    across = codes[row - 11 : row + 11, column]
    assert (across == CODES["tarmac"]).all()
    assert codes[row - 25, column - 2] == (CODES["chalk_track"] if bridge else CODES["water"])


# Seams.


@pytest.mark.parametrize(
    "ways",
    [
        [LANE, ROAD],
        [OPEN_LANE, *SPLIT],
        [LANE, way(2, (-58, 6), (58, 6)), way(3, (58, -6), (-58, -6))],
    ],
    ids=["tunnel", "bridge", "two"],
)
def test_each_tile_finds_the_same(ways: list[Version]) -> None:
    """The gap is on the corner of four tiles."""
    whole = find(ways)
    together = finish(ways, whole)
    for tile in TILES:
        own = find(ways, tile=tile)
        assert repr(own) == repr(
            [each for each in whole if each in own or repr(each) in map(repr, own)]
        )
        mine = AREA.overlap(tile_box(tile))
        assert mine
        part = mine.within(AREA)
        alone = Joined(Formula(cut), fills(own)).read(mine)
        assert np.array_equal(alone, filled(whole)[part])
        assert np.array_equal(finish(ways, own)[part], together[part])


def test_a_table_gives_back_what_was_written(tmp_path: Any) -> None:  # noqa: ANN401
    found = find([LANE, ROAD])
    tables.write(tmp_path / "decks.parquet", Deck, found)
    (again,) = tables.read(tmp_path / "decks.parquet", Deck)
    assert np.array_equal(fills([again])[0].metres, fills(found)[0].metres, equal_nan=True)
    assert replace(again, heights=()) == replace(found[0], heights=())


def test_neighbours() -> None:
    assert neighbours(TILES[0], [*TILES, parse_tile("SU04NW")]) == sorted(TILES)
