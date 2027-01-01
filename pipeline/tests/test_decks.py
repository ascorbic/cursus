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

from cursus_pipeline import heights as published
from cursus_pipeline import tables
from cursus_pipeline.classes import CODES, paint_beneath, paint_ways
from cursus_pipeline.decks import (
    FINDING,
    Joined,
    Lidar,
    Water,
    Ways,
    decks_near,
    fills,
    neighbours,
)
from cursus_pipeline.rasters import Box, Mosaic, burn, tile_box
from cursus_pipeline.slabs import deck_groups, slab_of
from cursus_pipeline.solids import HEIGHTS, Undecked, solid_of
from cursus_pipeline.tables import Deck, Node, Observation, Slab, Version
from cursus_pipeline.tiles import Tile, parse_tile
from cursus_pipeline.trees import DETECTION, blocked_by, detect
from cursus_pipeline.vectors import chunks_of, deck_record
from cursus_pipeline.way_profiles import (
    PROFILES,
    Shaping,
    Smoothed,
    box_of,
    centreline,
    grounded_by,
    too_steep,
)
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
    water: Water | None = None,
) -> list[Deck]:
    """What is found from a tile, or from all four together."""
    lidar = Lidar(Formula(ground), Formula(above) if above else None)
    tiles = [tile] if tile else TILES
    found = {
        (each.way, each.start): each
        for near in tiles
        for each in decks_near(near, Ways(ways), lidar, WIDTHS, FINDING, water)
    }
    return [found[name] for name in sorted(found)]


def filled(decks: Sequence[Deck], ground: Shape = cut) -> Metres:
    return Joined(Formula(ground), fills(decks)).read(AREA)


def shaping(ways: Sequence[Version], decks: Sequence[Deck], ground: Shape = cut) -> Shaping:
    closed = fills(decks)
    terrain, grounded = Joined(Formula(ground), closed), grounded_by(decks)
    _, edges = build(ways)
    lines = [
        centreline(edge, terrain.for_way(edge.way), PROFILES, grounded)
        for edge in sorted(edges, key=lambda edge: (edge.way, edge.part))
    ]
    return Shaping(Formula(ground), closed, lines, [], PROFILES)


def finish(ways: Sequence[Version], decks: Sequence[Deck], ground: Shape = cut) -> Metres:
    """The surface that the ways run on: the finished ground, and the decks."""
    return shaping(ways, decks, ground).joined(AREA, Smoothed())


def slabs_of(ways: Sequence[Version], decks: Sequence[Deck], ground: Shape = cut) -> list[Slab]:
    place, by_name = shaping(ways, decks, ground), {each.feature: each for each in ways}
    return [slab_of(group, by_name, place, FINDING.below, WIDTHS) for group in deck_groups(decks)]


def beneath(
    ways: Sequence[Version], decks: Sequence[Deck], slabs: Sequence[Slab], ground: Shape = cut
) -> Metres:
    """The finished ground."""
    return shaping(ways, decks, ground).finished(AREA, slabs, Smoothed())


def laid_over(slab: Slab, name: str) -> tuple[Box, NDArray[Any]]:
    box = box_of(slab)
    return box, np.array(getattr(slab, name)).reshape(box.rows, box.columns)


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
    assert found.treatment == "deck" and lane in found.under and lane not in found.carries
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
    terrain = Joined(Formula(cut), fills(decks)).for_way(edge.way)
    line = centreline(edge, terrain, PROFILES, grounded_by(decks))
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
    assert found.treatment == "deck"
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
    assert found.treatment == "deck" and found.start == pytest.approx(58 - 5, abs=1.5)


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
    # Without what the lane itself does to the ground there.
    after, before = finish(drive[:1], decks), Formula(cut).read(AREA)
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
def test_a_fill_has_the_class_of_its_road(bridge: bool) -> None:
    ways = [moved(each) for each in ([OPEN_LANE, *SPLIT] if bridge else [LANE, ROAD])]
    lidar = Lidar(Formula(inside_tile(cut)), Formula(inside_tile(over)))
    found = decks_near(TILE, Ways(ways), lidar, WIDTHS)
    decks = [replace(each, treatment="fill") for each in found]
    water = np.full((5000, 5000), CODES["water"], dtype=np.uint8)
    codes = paint_ways(water, TILE, ways, WIDTHS, 0.5, decks)
    row, column = CORNER[1] - 200 - TILE.northing, CORNER[0] + 200 - TILE.easting
    across = codes[row - 11 : row + 11, column]
    assert (across == CODES["tarmac"]).all()
    assert codes[row - 25, column - 2] == (CODES["chalk_track"] if bridge else CODES["water"])


# What becomes a deck.


def narrow_cut(half: float, deep: float = 3) -> Shape:
    """Ground with an upright-sided ditch across the road, of some width."""
    return lambda x, y: hill(x, y) - np.where((np.abs(x) < half) & (np.abs(y) < 40), deep, 0)


def narrow_over(half: float, deep: float = 3) -> Shape:
    return lambda x, y: hill(x, y) - narrow_cut(half, deep)(x, y)


def stream(class_: str = "water.line", **tags: str) -> Water:
    """A stream along the bottom of the ditch."""
    line = shapely.LineString([(CORNER[0] + 0.3, CORNER[1] - 40), (CORNER[0], CORNER[1] + 40)])
    shape = line.buffer(1) if class_ == "water.area" else line
    row = Observation(
        obs_id="osm:way/90",
        role="water",
        source="osm",
        source_version="2026-12-01",
        retrieved="2026-12-01",
        observed_from=None,
        observed_to=None,
        observed_basis="unknown",
        class_=class_,
        attrs={},
        tags={"waterway": "stream", **tags},
        nodes=(),
        geometry=shape,
        owner_tile="SU1040",
    )
    return Water([row])


@pytest.mark.parametrize(
    ("half", "deep", "water", "treatment"),
    [
        # Short, with nothing beneath: a culvert or a ditch that nobody mapped.
        (2, 3, None, "fill"),
        (2, 3, stream(), "deck"),
        (2, 3, stream("water.area"), "deck"),
        (2, 3, stream(waterway="ditch"), "fill"),
        (4, 3, None, "deck"),
        # A pipe is no opening, however long the gap is.
        (4, 3, stream(tunnel="culvert"), "fill"),
        # Nor is one that is no deeper than a deck is thick.
        (4, 0.8, None, "fill"),
        (4, 0.8, stream(), "deck"),
    ],
)
def test_what_is_a_deck_and_what_is_filled(
    half: float, deep: float, water: Water | None, treatment: str
) -> None:
    ground = narrow_cut(half, deep)
    decks = find([ROAD], ground, narrow_over(half, deep), water=water)
    (found,) = decks
    assert found.treatment == treatment
    slabs = slabs_of([ROAD], decks, ground)
    assert len(slabs) == (treatment == "deck")
    after = beneath([ROAD], decks, slabs, ground)
    row, column = 45, int(np.argmin(np.abs(xs)))
    dropped = hill(*np.meshgrid(xs, ys))[row, column] - after[row, column]
    assert dropped == pytest.approx(deep if treatment == "deck" else 0, abs=0.15)


def test_a_way_across_the_gap_makes_a_short_one_a_deck() -> None:
    ground, above = narrow_cut(2), narrow_over(2)
    path = way(1, (0, -40), (0, 40), class_="way.path")
    bridge = replace(ROAD, attrs={"bridge": True, "layer": 1})
    (found,) = find([path, bridge], ground, above)
    assert (found.treatment, found.under) == ("deck", (path.feature,))


PAIR = [LANE, way(2, (-58, 6), (58, 6)), way(3, (58, -6), (-58, -6))]
CASES = {"tunnel": [LANE, ROAD], "bridge": [OPEN_LANE, *SPLIT], "two": PAIR}


@pytest.mark.parametrize("ways", CASES.values(), ids=CASES)
def test_a_deck_and_the_ground_are_the_same_where_they_meet(ways: list[Version]) -> None:
    decks = find(ways)
    (slab,) = slabs_of(ways, decks)
    box, surface = laid_over(slab, "heights")
    _, lower = laid_over(slab, "open")
    _, gap = laid_over(slab, "gap")
    shared = AREA.overlap(box)
    assert shared == box
    ground = beneath(ways, decks, [slab])[box.within(AREA)]
    codes = [published.encode(each.astype(np.float32)) for each in (surface, ground)]
    assert np.array_equal(codes[0] != codes[1], lower)
    eastings, northings = box.positions()
    inside = shapely.contains_xy(slab.geometry, *np.meshgrid(eastings, northings))
    # It laps on to the road at both ends.
    for end in (eastings < CORNER[0] - 8, eastings > CORNER[0] + 8):
        assert (inside & ~lower & end).sum() > 20
    # Across the joints it is no rougher than the road is.
    steps = np.abs(np.diff(surface, axis=1))[:, :][(inside[:, 1:] & inside[:, :-1])]
    assert steps.max() < 0.12
    # Beneath, the ground is as it was surveyed, but for what the lane does there.
    before = Formula(cut).read(box)
    assert np.abs(ground - before)[gap].max() <= PROFILES.cap + 1e-4
    alone = [each for each in ways if each.feature != ways[0].feature]
    unshaped = beneath(alone, decks, [slab])[box.within(AREA)]
    assert np.array_equal(unshaped[gap], before[gap])
    assert gap.sum() > 50 and not np.array_equal(ground[gap], before[gap])


def test_the_lane_does_not_pull_down_the_ends_of_the_road() -> None:
    """It is mapped to one side of its cutting, where its shoulder reaches past the abutment."""
    for shift in (-4, 4):
        astray = way(1, (-4 + shift, -40), (4 + shift, 40), class_="way.track", tunnel=True)
        decks = find([astray, ROAD])
        together, alone = finish([astray, ROAD], decks), finish([ROAD], decks)
        road = on(WIDTHS["way.road.major"] / 2)
        assert np.array_equal(together[road], alone[road])


def test_two_roads_share_a_deck_with_a_verge_between_them() -> None:
    decks = find(PAIR)
    (slab,) = slabs_of(PAIR, decks)
    assert set(slab.carries) == {each.feature for each in PAIR[1:]}
    assert slab.under == (LANE.feature,)
    _, south, _, north = slab.geometry.bounds
    assert north - south == pytest.approx(24, abs=2)
    box, codes = laid_over(slab, "classes")
    column = CORNER[0] - int(box.positions()[0][0])
    across = codes[:, column]
    y = box.positions()[1] - CORNER[1]
    assert (across[np.abs(np.abs(y) - 6) < 3.7] == CODES["tarmac"]).all()
    assert (across[np.abs(y) < 2] == 0).all()
    # Published, what is between them is what is beside them where the deck meets the road.
    field = np.full((AREA.rows, AREA.columns), CODES["arable"], dtype=np.uint8)
    record = deck_record(next(chunks_of(slab.geometry)), slab, Painted(field))
    shown = np.array(record["classes"]).reshape(codes.shape)[:, column]
    assert set(shown[np.abs(y) < 2]) == {CODES["arable"]}


class Painted(Mosaic):
    """Classes of the ground over the whole place."""

    def __init__(self, codes: NDArray[np.uint8]) -> None:
        super().__init__({})
        self._codes = codes

    def read(self, box: Box) -> NDArray[Any]:
        found = np.zeros((box.rows, box.columns), dtype=np.uint8)
        if shared := box.overlap(AREA):
            found[shared.within(box)] = self._codes[shared.within(AREA)]
        return found


def test_the_record_gives_the_surface_back() -> None:
    ways = CASES["tunnel"]
    (slab,) = slabs_of(ways, find(ways))
    chunk = next(chunks_of(slab.geometry))
    record = deck_record(chunk, slab, Painted(np.full((AREA.rows, AREA.columns), 9, np.uint8)))
    assert record["origin"] == [slab.west, slab.south]
    box, surface = laid_over(slab, "heights")
    codes = np.cumsum(record["heights"]).reshape(box.rows, record["columns"])
    assert np.abs(codes * 0.005 - surface).max() <= 0.00251
    assert np.array_equal(
        np.array(record["open"]).reshape(surface.shape), np.array(slab.open).reshape(surface.shape)
    )
    assert len(record["classes"]) == len(record["open"]) == surface.size


def test_what_passes_beneath_keeps_its_class_and_nothing_grows_there() -> None:
    ways = [moved(each) for each in (LANE, ROAD)]
    lidar = Lidar(Formula(inside_tile(cut)), Formula(inside_tile(over)))
    decks = decks_near(TILE, Ways(ways), lidar, WIDTHS)
    (slab,) = slabs_of(ways, decks, inside_tile(cut))
    grass = np.full((5000, 5000), CODES["grassland"], dtype=np.uint8)
    codes = paint_ways(grass, TILE, ways, WIDTHS, 0.5, decks)
    below = paint_ways(grass, TILE, ways[:1], WIDTHS, 0.5, decks)
    codes = paint_beneath(codes, below, TILE, slab)
    row, column = CORNER[1] - 200 - TILE.northing, CORNER[0] + 200 - TILE.easting
    assert codes[row, column] == CODES["chalk_track"]
    assert codes[row, column + 3] == CODES["bare_ground"]
    assert codes[row, column + 12] == CODES["tarmac"]
    # Out in the open on both sides the lane goes on through the grass.
    assert codes[row + 25, column + 2] == CODES["chalk_track"]
    assert codes[row + 25, column + 7] == CODES["grassland"]
    # A road goes on beneath whichever its grade.
    worn = np.full((5000, 5000), CODES["worn_tarmac"], dtype=np.uint8)
    assert paint_beneath(codes, worn, TILE, slab)[row, column] == CODES["worn_tarmac"]


# Seams.


@pytest.mark.parametrize("ways", CASES.values(), ids=CASES)
def test_each_tile_finds_the_same(ways: list[Version]) -> None:
    """The gap is on the corner of four tiles."""
    whole = find(ways)
    together, slabs = finish(ways, whole), slabs_of(ways, whole)
    ground = beneath(ways, whole, slabs)
    assert len(slabs) == 1 and not np.array_equal(ground, together)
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
        # A tile knows the whole of every deck that touches it.
        for slab in (mine_slabs := slabs_of(ways, own)):
            assert repr(slab) in map(repr, slabs)
        assert np.array_equal(beneath(ways, own, mine_slabs)[part], ground[part])


def test_a_table_gives_back_what_was_written(tmp_path: Any) -> None:  # noqa: ANN401
    found = find([LANE, ROAD])
    tables.write(tmp_path / "decks.parquet", Deck, found)
    (again,) = tables.read(tmp_path / "decks.parquet", Deck)
    assert np.array_equal(fills([again])[0].metres, fills(found)[0].metres, equal_nan=True)
    # NaN is not equal to itself.
    assert replace(again, heights=(), overhang=()) == replace(found[0], heights=(), overhang=())
    (slab,) = slabs_of([LANE, ROAD], found)
    tables.write(tmp_path / "slabs.parquet", Slab, [slab])
    assert repr(tables.read(tmp_path / "slabs.parquet", Slab)) == repr([slab])


def test_neighbours() -> None:
    assert neighbours(TILES[0], [*TILES, parse_tile("SU04NW")]) == sorted(TILES)
