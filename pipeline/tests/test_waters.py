"""Water: level across, falling all the way down, in a channel, and under every way that crosses."""

from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
import shapely
from numpy.typing import NDArray
from test_decks import CORNER, Formula, way
from test_derived import observation

from cursus_pipeline import heights, slabs, vectors, waters
from cursus_pipeline.rasters import Box, tile_box
from cursus_pipeline.tables import Observation, Slab, Version
from cursus_pipeline.tiles import Tile
from cursus_pipeline.water_courses import (
    FLOW,
    SEASONAL,
    STEADY,
    STILL,
    Channels,
    Waters,
    fall,
    find_waters,
)
from cursus_pipeline.way_profiles import PROFILES, Shaping
from cursus_pipeline.way_widths import WIDTHS

type Metres = NDArray[np.float64]

# The source tile to the north-east of the corner that `test_decks` measures from.
TILE = Tile(*CORNER)
WHOLE = tile_box(TILE)


def line(
    number: int, *points: tuple[float, float], kind: str = "stream", **tags: str
) -> Observation:
    """Water on the map, by places in metres from the corner."""
    shape = shapely.LineString([(CORNER[0] + x, CORNER[1] + y) for x, y in points])
    found = observation("water.line", shape)
    return replace(found, obs_id=f"osm:way/{number}", tags={"waterway": kind, **tags})


def pool(number: int, west: float, south: float, east: float, north: float) -> Observation:
    shape = shapely.box(CORNER[0] + west, CORNER[1] + south, CORNER[0] + east, CORNER[1] + north)
    found = observation("water.area", shape)
    return replace(found, obs_id=f"osm:way/{number}", tags={"natural": "water", "water": "pond"})


def valley(x: Metres, y: Metres) -> Metres:
    """A stream that runs east along y = 100, with the channel 3 m wide, falling 4 mm a metre.

    A bridge 8 m wide is still in the terrain at x = 200, and there is a hole at x = 300."""
    bed = 80 - 0.004 * x + 0.03 * np.sin(x / 3)
    ground = bed + np.clip((np.abs(y - 100) - 1.5) * 0.8, 0, 0.9) + 0.01 * np.abs(y - 100)
    ground = np.where(np.abs(x - 200) < 4, 81.2, ground)
    found: Metres = np.where(np.hypot(x - 300, y - 100) < 2.5, ground - 1.7, ground)
    return found


STREAM = line(1, (20, 100), (420, 100))


def laid(rows: list[Observation], ground: Callable[[Metres, Metres], Metres] = valley,
         ways: list[Version] | None = None, decks: list[Slab] | None = None,
         ) -> tuple[Waters, waters.Cells, Metres]:  # fmt: skip
    """The water, its samples and the finished ground of a tile."""
    terrain = Formula(ground)
    found, _ = find_waters(rows, terrain)
    channels = Channels(found).near(shapely.box(*TILE.bounds))
    covered, fords, _ = waters.crossings(ways or [], [], decks or [], channels, WIDTHS)
    cells = waters.lay(TILE, channels, covered, fords)
    box = Box(WHOLE.west, WHOLE.south, 500, 250)
    return found, cells, waters.carve(terrain.read(box).astype(np.float64), box, TILE, cells)


def grid(cells: waters.Cells, name: str, where: int = waters.WATER) -> Metres:
    found = np.full((250, 500), np.nan)
    chosen = cells[cells["what"] == where]
    found[chosen["row"], chosen["column"]] = chosen[name]
    return found


def test_a_stream_falls_all_the_way_and_is_level_across() -> None:
    found, cells, _ = laid([STREAM])
    (course,) = found.courses
    levels = course.stations[:, 2]
    assert (np.diff(levels) <= 1e-9).all(), "it never rises"
    assert levels[0] - levels[-1] == pytest.approx(0.004 * 400, abs=0.15)
    # The bridge does not lift it, and the hole does not swallow it.
    expected = 80 - 0.004 * (course.stations[:, 0] - CORNER[0])
    assert np.abs(levels - expected).max() < 0.15
    surface = grid(cells, "level")
    surface = surface[:, 30:410]
    assert np.isfinite(surface).any(axis=0).all(), "there is no gap in it, even at the bridge"
    across = np.nanmax(surface, axis=0) - np.nanmin(surface, axis=0)
    assert across.max() < 0.005, "every sample of a section is at one height"


def test_the_channel_is_below_the_water_and_the_banks_above() -> None:
    _, cells, ground = laid([STREAM])
    surface, depth = grid(cells, "level"), grid(cells, "depth")
    wet = np.isfinite(surface)
    assert (ground[wet] <= surface[wet] - FLOW.edge + 1e-3).all()
    assert (depth[wet] >= FLOW.edge).all()
    bank = grid(cells, "level", waters.BANK)
    dry = np.isfinite(bank)
    assert (ground[dry] >= bank[dry] + FLOW.bank - 1e-3).all()
    # Where the survey has it deeper, it is kept.
    assert ground[100, 300] == pytest.approx(valley(np.array(300.5), np.array(100.5)), abs=1e-3)


def test_streams_agree_where_they_meet() -> None:
    def ground(x: Metres, y: Metres) -> Metres:
        # One comes down from the north to the middle of the other.
        side = 78.9 + 0.01 * (y - 100) + np.clip((np.abs(x - 250) - 1) * 0.8, 0, 2)
        return np.where(y > 101, np.minimum(valley(x, y) + 3, side), valley(x, y))

    side = line(2, (250, 200), (250, 100), name="River Till")
    found, _, _ = laid([line(1, (20, 100), (250, 100), (420, 100)), side], ground)
    assert len(found.courses) == 3
    meeting = (CORNER[0] + 250, CORNER[1] + 100)
    at = {
        course.id + str(round(course.stations[0, 0])): course.stations[index, 2]
        for course in found.courses
        for index in (0, -1)
        if np.hypot(*(course.stations[index, :2] - meeting)) < 0.01
    }
    assert len(at) == 3 and max(at.values()) - min(at.values()) < 1e-6
    for course in found.courses:
        assert (np.diff(course.stations[:, 2]) <= 1e-9).all()
    flows = {course.id: course.flow for course in found.courses}
    assert flows == {"osm:way/1": STEADY, "osm:way/2": SEASONAL}


def test_what_flows_into_a_winterbourne_is_one() -> None:
    upper, lower = (
        line(1, (20, 100), (200, 100)),
        line(2, (200, 100), (420, 100), name="River Till"),
    )
    other = line(3, (200, 180), (200, 100))
    found, _, _ = laid([upper, lower, other])
    assert {course.flow for course in found.courses} == {SEASONAL}


def test_a_side_channel_does_not_hold_back_the_river() -> None:
    """One that leaves a river and goes up hill on the map is cut down to the river, which stays
    where it is."""
    low = np.linspace(70, 69, 101)
    up = np.linspace(70.6, 70.9, 51)
    here, there, end, side = (0, 0), (1, 0), (2, 0), (1, 1)
    levels = fall([(here, there, low), (there, end, low - 1), (there, side, up)], FLOW)
    assert np.abs(levels[0] - low).max() < 0.1
    assert levels[2][0] == levels[1][0] == levels[0][-1] == pytest.approx(69, abs=0.1)
    assert (np.diff(levels[2]) <= 0).all()


@pytest.mark.parametrize("seed", range(5))
def test_water_never_rises_whatever_the_ground_does(seed: int) -> None:
    rng = np.random.default_rng(seed)
    lows = [np.cumsum(rng.normal(-0.01, 0.3, int(rng.integers(2, 90)))) + 80 for _ in range(6)]
    places = [(n, 0) for n in range(7)]
    # Two come together, go on, divide, and join again.
    joins = [(0, 2), (1, 2), (2, 3), (3, 4), (3, 4), (4, 5)]
    chains = [(places[a], places[b], low) for (a, b), low in zip(joins, lows, strict=True)]
    found = fall(chains, FLOW)
    at: dict[tuple[int, int], set[float]] = {}
    for (start, end, low), levels in zip(chains, found, strict=True):
        assert len(levels) == len(low) and (np.diff(levels) <= 1e-9).all()
        at.setdefault(start, set()).add(round(float(levels[0]), 9))
        at.setdefault(end, set()).add(round(float(levels[-1]), 9))
    assert all(len(each) == 1 for each in at.values()), "chains agree where they meet"


def test_a_drain_down_a_hill_holds_no_water() -> None:
    def ground(x: Metres, y: Metres) -> Metres:
        return 100 - 0.05 * x + 0 * y

    drain, stream = line(1, (20, 100), (420, 100), kind="drain"), line(2, (20, 50), (420, 50))
    found, _, _ = laid([drain, stream], ground)
    assert [course.id for course in found.courses] == ["osm:way/2"]


def test_a_pond_is_level_however_rough_its_ground_is() -> None:
    def ground(x: Metres, y: Metres) -> Metres:
        funnel = np.clip(1.7 - 0.5 * np.hypot(x - 50, y - 50), 0, None)
        return 70 + 0.05 * np.sin(x) - funnel + 0.01 * (x - 50)

    found, cells, finished = laid([pool(1, 30, 30, 70, 70)], ground)
    (body,) = found.bodies
    surface = grid(cells, "level")
    assert np.nanmin(surface) == np.nanmax(surface) == pytest.approx(body.level, abs=1e-3)
    assert np.isfinite(surface).sum() == 40 * 40
    wet = np.isfinite(surface)
    assert (finished[wet] < surface[wet] - 0.1).all()
    assert not np.isfinite(grid(cells, "level", waters.WATER)[:29]).any()
    ((channel, *_),) = [Channels(found).near(shapely.box(*TILE.bounds))]
    assert channel.flow == STILL


def test_an_outline_above_and_below_a_weir_has_the_level_of_each() -> None:
    """Two courses that meet in one outline each have their own part of it."""

    def ground(x: Metres, y: Metres) -> Metres:
        return np.where(x < 200, 70.0, 67.0) + 0 * y + np.where(np.abs(y - 100) > 8, 1.0, 0)

    rows = [
        line(1, (20, 100), (200, 100), kind="river"),
        line(2, (200, 100), (380, 100), kind="river"),
        line(3, (200, 180), (200, 100)),
        replace(pool(4, 30, 92, 370, 108), tags={"natural": "water", "water": "river"}),
    ]
    _, cells, _ = laid(rows, ground)
    surface = grid(cells, "level")[95:105]
    assert np.abs(surface[:, 40:170] - 70.03).max() < 0.05
    assert np.abs(surface[:, 230:360] - 67.03).max() < 0.05


# Crossings.

LANE = way(50, (200, 60), (200, 140), class_="way.road.service")


def test_a_way_without_a_bridge_is_on_a_pipe() -> None:
    _, cells, ground = laid([STREAM], ways=[LANE])
    wet = np.isfinite(grid(cells, "level"))
    assert not wet[:, 198:202].any()
    assert wet[100, 190] and wet[100, 210]
    before = Formula(valley).read(Box(WHOLE.west, WHOLE.south, 500, 250))
    assert np.array_equal(ground[95:106, 198:202], before[95:106, 198:202]), "its ground is left"


def test_water_goes_over_a_ford() -> None:
    lane = way(50, (200, 60), (200, 140), class_="way.road.service", ford=True)
    _, cells, _ = laid([STREAM], ways=[lane])
    depth = grid(cells, "depth")
    assert np.isfinite(depth[100, 198:202]).all()
    assert np.nanmax(depth[:, 199:201]) == pytest.approx(FLOW.ford)


def plank_over(bridge: Version, ground: Callable[[Metres, Metres], Metres]) -> tuple[Slab, Waters]:
    terrain = Formula(ground)
    found, _ = find_waters([STREAM], terrain)
    channels = Channels(found).near(shapely.box(*TILE.bounds))
    shaping = Shaping(terrain, [], [], [], PROFILES)
    (made,), left = slabs.planks(TILE, [bridge], set(), channels, shaping, WIDTHS)
    assert left == {}
    return made, found


@pytest.mark.parametrize("class_", ["way.path", "way.road.service"])
@pytest.mark.parametrize("has_bridge", [True, False])
def test_a_mapped_bridge_over_water_has_a_deck(class_: str, has_bridge: bool) -> None:
    def without(x: Metres, y: Metres) -> Metres:
        bed = 80 - 0.004 * x + np.clip((np.abs(y - 100) - 1.5) * 0.8, 0, 0.9)
        found: Metres = bed
        return found

    bridge = way(50, (200, 90), (200, 110), class_=class_, bridge=True)
    slab, found = plank_over(bridge, valley if has_bridge else without)
    assert slab.carries == (bridge.feature,)
    shape = (len(slab.heights) // slab.columns, slab.columns)
    surface, lower = (np.array(each).reshape(shape) for each in (slab.heights, slab.open))
    box = Box(slab.west, slab.south, shape[1], shape[0])
    inside = shapely.contains_xy(slab.geometry, *np.meshgrid(*box.positions()))
    water = found.courses[0].stations[90, 2]
    _, cells, ground = laid([STREAM], valley if has_bridge else without, [bridge], [slab])
    here = ground[box.south - WHOLE.south :, box.west - WHOLE.west :][: shape[0], : shape[1]]
    wet = np.isfinite(grid(cells, "level"))[box.south - WHOLE.south :, box.west - WHOLE.west :][
        : shape[0], : shape[1]
    ]
    assert (wet & inside).any(), "the water goes on beneath"
    assert (surface[wet & inside] > water + 0.4).all()
    assert (here[wet & inside] < water).all()
    assert lower[wet & inside].all(), "and it is open there"
    same = heights.encode(surface.astype(np.float32)) == heights.encode(here.astype(np.float32))
    assert (same | lower)[inside].all(), "anywhere else it is the ground itself"
    assert slab.height_source == ("measured" if has_bridge else "inferred")


def test_a_deck_is_open_wherever_the_channel_is_cut_beneath_it() -> None:
    """Or a player could fall through it, as it is only solid where it is open."""
    bridge = way(50, (200, 90), (200, 110), class_="way.road.service", bridge=True)
    slab, found = plank_over(bridge, valley)
    closed = replace(slab, open=(False,) * len(slab.open))
    channels = Channels(found).near(shapely.box(*TILE.bounds))
    lower = np.array(slabs.opened(closed, channels).open).reshape(-1, slab.columns)
    _, cells, _ = laid([STREAM], ways=[bridge], decks=[slab])
    wet = np.isfinite(grid(cells, "level"))
    south, west = slab.south - WHOLE.south, slab.west - WHOLE.west
    under = wet[south : south + lower.shape[0], west : west + lower.shape[1]]
    assert under.any() and lower[under].all()


def test_a_bridge_over_no_water_is_left() -> None:
    terrain = Formula(valley)
    bridge = way(50, (200, 10), (200, 30), class_="way.path", bridge=True)
    found, _ = find_waters([STREAM], terrain)
    channels = Channels(found).near(shapely.box(*TILE.bounds))
    shaping = Shaping(terrain, [], [], [], PROFILES)
    made, left = slabs.planks(TILE, [bridge], set(), channels, shaping, WIDTHS)
    assert made == [] and list(left) == [bridge.feature]


# Published.


def test_records_have_every_sample_once_and_agree_at_the_edges_of_chunks(tmp_path: Path) -> None:
    _, cells, _ = laid([line(1, (20, 100), (420, 100), name="A stream")])
    names = '[{"id": "osm:way/1", "name": "A stream", "kind": "stream", "flow": "steady"}]'
    path = tmp_path / "water.npz"
    np.savez_compressed(path, cells=cells, channels=np.array(names))
    chunks = vectors.water_chunks(TILE, path)
    levels: dict[tuple[int, int], int] = {}
    for chunk in chunks:
        (record,) = vectors.water_records(chunk, {TILE: path})
        assert record["class"] == "water.stream" and record["flow"] == "steady"
        count = sum(run[2] for run in record["runs"])
        assert len(record["levels"]) == len(record["depths"]) == len(record["headings"]) == count
        level = np.cumsum(record["levels"])
        heading = np.cumsum(record["headings"]) * 2
        assert set(heading.tolist()) <= {88, 90, 92}, "it runs east"
        k = 0
        for row, first, many in record["runs"]:
            for n in range(many):
                at = (chunk.x * vectors.CHUNK_SIZE + first + n, chunk.y * vectors.CHUNK_SIZE + row)
                assert levels.setdefault(at, int(level[k])) == level[k]
                k += 1
    assert len(levels) == len(cells)
    encoded = heights.encode(cells["level"])
    i, j = cells["column"] + WHOLE.west, cells["row"] + WHOLE.south
    assert levels == dict(
        zip(zip(i.tolist(), j.tolist(), strict=True), encoded.tolist(), strict=True)
    )


def test_water_is_written_and_read_back(tmp_path: Path) -> None:
    found, _, _ = laid([STREAM, pool(2, 30, 30, 70, 70)])
    found.write(tmp_path / "courses.json")
    again = Waters.read(tmp_path / "courses.json")
    assert [each.id for each in again.courses] == [each.id for each in found.courses]
    assert np.abs(again.courses[0].stations - found.courses[0].stations).max() < 1e-3
    assert again.bodies[0].level == found.bodies[0].level
    assert again.bodies[0].outline.equals_exact(found.bodies[0].outline, 0.01)
