"""Shifting buildings to fit the lidar: how areas are proposed, and how they are applied."""

import json
import random
from collections.abc import Callable, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import shapely
import synthetic
from shapely.affinity import translate
from shapely.geometry import mapping
from test_versions import OPEN, asserted, observed, patch

from cursus_pipeline import registration
from cursus_pipeline.authored import (
    Authored,
    AuthoredError,
    BuildingShift,
    ShiftArea,
    check_shift_areas,
    read_building_shifts,
    read_shift_areas,
)
from cursus_pipeline.cli import main
from cursus_pipeline.rasters import Box, Mosaic, tile_box, write_raster
from cursus_pipeline.registration import Fit, fit_buildings, fit_single, propose
from cursus_pipeline.store import LayeredStore, LocalStore
from cursus_pipeline.tables import Observation, Solid, Version, read
from cursus_pipeline.tiles import TILE_SIZE, parse_tile
from cursus_pipeline.versions import Report, VersionTable, shift_buildings, version_table
from cursus_pipeline.world import World

TILE = parse_tile("SU14SW")
X, Y = TILE.easting, TILE.northing


def area(
    name: str, east: float, north: float, bounds: tuple[float, float, float, float]
) -> ShiftArea:
    west, south, right, top = bounds
    shape = shapely.box(X + west, Y + south, X + right, Y + top)
    return ShiftArea(name, "osm", east, north, f"authored/registration/t.geojson#{name}", shape)


LEFT, RIGHT = area("left", -1, 0.5, (0, 0, 500, 500)), area("right", 1, 0, (500, 0, 1000, 500))


def house(number: int, west: float, south: float, width: float = 10, depth: float = 8) -> Version:
    shape = shapely.box(X + west, Y + south, X + west + width, Y + south + depth)
    return observed(number, geometry=shape)


def shifted(
    versions: Sequence[Version], drawn: Sequence[Version] = ()
) -> tuple[VersionTable, Report]:
    report = Report()
    names = [(each.feature, each.version) for each in drawn]
    return shift_buildings(version_table(versions), [LEFT, RIGHT], names, report), report


def moved(before: Version, table: VersionTable) -> tuple[float, float]:
    after = table[before.feature, before.version].geometry
    east, north = np.subtract(after.bounds[:2], before.geometry.bounds[:2]).round(6).tolist()
    assert after.equals_exact(translate(before.geometry, east, north), 1e-6)
    return east, north


# Applying areas.


def test_a_building_is_moved_by_its_area_and_says_so() -> None:
    inside, outside = house(1, 100, 100), house(2, 100, 800)
    table, report = shifted([inside, outside])
    assert moved(inside, table) == (-1, 0.5)
    after = table[inside.feature, "observed"]
    assert after.evidence == ("osm:way/1", LEFT.source)
    assert after.revision != inside.revision
    assert table[outside.feature, "observed"] == outside
    assert report.shifted == {"left": 1}


def test_only_observed_buildings_are_moved() -> None:
    by_hand = asserted(OPEN, OPEN)
    by_hand = replace(by_hand, geometry=house(1, 100, 100).geometry)
    stone = observed(2, role="site", class_="site.stone", geometry=house(2, 100, 200).geometry)
    other = observed(3, obs_id="os:3", geometry=house(3, 100, 300).geometry)
    table, report = shifted([by_hand, stone, other])
    assert table == version_table([by_hand, stone, other]) and not report.shifted


def test_an_edge_between_areas_does_not_part_buildings_that_touch() -> None:
    """A pair that share a wall on the edge, the larger on the right, and one on its own that the
    edge runs through."""
    small, large = house(1, 492, 100, 8), house(2, 500, 100, 12)
    alone = house(3, 493, 300)
    table, report = shifted([small, large, alone])
    assert moved(small, table) == moved(large, table) == (1, 0)
    # Its reference point is at 498.
    assert moved(alone, table) == (-1, 0.5)
    assert report.shifted == {"right": 2, "left": 1}
    # One whose reference point is on the edge itself is in the first area by name.
    on_edge = house(4, 495, 400)
    assert on_edge.geometry.representative_point().x == X + 500
    assert moved(on_edge, shifted([on_edge])[0]) == (-1, 0.5)


def test_moving_over_the_edge_of_a_tile_changes_the_owner() -> None:
    near = house(1, -6, 100)
    assert near.owner_tile == "SU0540"
    edge = area("edge", 2, 0, (-500, 0, 0, 500))
    table = shift_buildings(version_table([near]), [edge], [], Report())
    assert table[near.feature, "observed"].owner_tile == "SU1040"


# The synthetic world.

COTTAGE = shapely.Polygon(
    [(synthetic.CORNER[0] + x, synthetic.CORNER[1] + y) for x, y in synthetic.COTTAGE]
)
SHIFT = (2.0, -1.0)


def surface(x: synthetic.Metres, y: synthetic.Metres) -> synthetic.Metres:
    """The ground with the cottage alone on it, which is not where the map has it."""
    (west, south), (east, north) = synthetic.COTTAGE[0], synthetic.COTTAGE[2]
    inside = (x > west + SHIFT[0]) & (x < east + SHIFT[0])
    inside &= (y > south + SHIFT[1]) & (y < north + SHIFT[1])
    return synthetic.ground(x, y) + np.where(inside, 6.5, 0)


def collection(*areas: ShiftArea) -> dict[str, Any]:
    return {
        "type": "FeatureCollection",
        "crs": {"type": "name", "properties": {"name": "urn:ogc:def:crs:EPSG::27700"}},
        "features": [
            {
                "type": "Feature",
                "properties": {
                    "name": each.name,
                    "layer": each.layer,
                    "east": each.east,
                    "north": each.north,
                    "fit": {
                        "buildings": 12,
                        "spread": [0.3, 0.3],
                        "snapshot": "2026-12-01",
                        "survey": 2021,
                    },
                },
                "geometry": mapping(each.geometry),
            }
            for each in areas
        ],
    }


def put(files: Authored, name: str, body: dict[str, Any]) -> None:
    path = files.root / "registration" / name
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps(body))


@pytest.fixture
def files(tmp_path: Path) -> Authored:
    """Hand-made inputs with an area around the cottage."""
    found = synthetic.authored(tmp_path / "authored")
    here = replace(LEFT, name="cottage", east=SHIFT[0], north=SHIFT[1], geometry=COTTAGE.buffer(50))
    put(found, "SU14SW.geojson", collection(here))
    return found


@pytest.fixture
def store(local: LocalStore) -> LayeredStore:
    synthetic.mirror(local)
    content = synthetic.raster_zip(synthetic.WEST, "FZ_DSM", surface)
    synthetic.put(local, synthetic.dsm_key(synthetic.WEST), content)
    return LayeredStore(local)


def world_of(store: LayeredStore, files: Authored, name: str = "present") -> World:
    return World(store, files, name, lambda *_: None, tiles=[synthetic.WEST])


def cottage_of(store: LayeredStore, world: World) -> Solid:
    world.solids(synthetic.WEST)
    key = world.tasks[f"solids {synthetic.WEST.os_name}"].outputs[0]
    (found,) = (each for each in read(store.local.path(key), Solid) if each.record == "building")
    return found


def test_a_shifted_building_lands_where_the_lidar_has_it(
    store: LayeredStore, files: Authored
) -> None:
    world = world_of(store, files)
    ledger_before, before = world.known_features()
    solid = cottage_of(store, world)
    target = translate(COTTAGE, *SHIFT)
    # Positions come from degrees with 7 decimals, which is about a centimetre.
    assert solid.geometry.hausdorff_distance(target) < 0.02
    assert solid.height_source == "measured"
    assert solid.height == pytest.approx(6.5, abs=0.01)
    # The ground below it is the ground where it went.
    x, y = (each.ravel() + 0.5 for each in np.meshgrid(np.arange(72, 84), np.arange(149, 157)))
    assert solid.base == pytest.approx(synthetic.ground(x, y).min(), abs=0.01)
    # So are the samples that are classed as a building.
    world.classes(synthetic.WEST)
    codes = store.local.path(world.tasks["classes SU14SW"].outputs[0])
    with Mosaic({synthetic.WEST: codes}, "uint8", 0) as mosaic:
        box = tile_box(synthetic.WEST)
        rows, columns = np.nonzero(mosaic.read(box) == 1)
    east, north = synthetic.CORNER[0] - X, synthetic.CORNER[1] - Y
    assert (columns.min() - east, columns.max() - east) == (72, 83)
    assert (rows.min() - north, rows.max() - north) == (149, 156)
    # The observation, the ID and the ledger know nothing of it.
    ledger, features = world.known_features()
    assert (ledger.text(), features) == (ledger_before.text(), before)
    assert solid.feature in ledger.entries
    assert not world.problems(ledger, features)
    world.check()


def test_a_name_set_by_hand_moves_but_a_footprint_does_not(
    store: LayeredStore, files: Authored
) -> None:
    """The override of the name is written against the source, so the shift does not upset it."""
    solid = cottage_of(store, world_of(store, files))
    assert solid.name == "Made-up Cottage"

    (row,) = (
        each
        for each in world_of(store, files)._observations(
            synthetic.SNAPSHOT, [synthetic.WEST], "observations"
        )
        if each.role == "building"
    )
    version = observed(geometry=row.geometry, obs_id=row.obs_id)
    # Drawn exactly as the source has it, which says that the source is right.
    override = patch(version, {"geometry": mapping(row.geometry)})
    entry = {
        "feature": override.feature,
        "version": "observed",
        "set": override.change,
        "digest": override.digest,
    }
    path = files.root / "overrides" / "shape.json"
    path.write_text(json.dumps({"overrides": [entry]}))
    world = world_of(store, files)
    assert cottage_of(store, world).geometry.equals_exact(row.geometry, 1e-6)
    world.check()


def test_the_past_does_not_read_shifts(store: LayeredStore, files: Authored) -> None:
    for name, count in (("present", 1), ("past", 0)):
        world = world_of(store, files, name)
        world.features()
        inputs = world.tasks[f"features {name}"].inputs.values()
        assert sum("registration" in str(each) for each in inputs) == count


# What a file may have.


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"east": 2.5, "north": -2.5}, "cannot move buildings over 3 m"),
        ({"east": float("nan")}, "cannot move buildings over 3 m"),
        ({"layer": "os"}, "'layer' must be one of"),
        ({"fit": {}}, "has no 'buildings'"),
        ({"shift": 1}, "unknown fields: shift"),
    ],
)
def test_areas_are_checked(change: dict[str, Any], message: str, tmp_path: Path) -> None:
    body = collection(LEFT)
    path = tmp_path / "t.geojson"
    path.write_text(json.dumps(body))
    assert list(read_shift_areas(path)) == [LEFT]
    body["features"][0]["properties"] |= change
    path.write_text(json.dumps(body))
    with pytest.raises(AuthoredError, match=message):
        list(read_shift_areas(path))


def test_areas_may_meet_but_not_overlap() -> None:
    assert check_shift_areas([RIGHT, LEFT]) == [LEFT, RIGHT]
    over = area("over", 0, 0, (499, 0, 600, 500))
    with pytest.raises(AuthoredError, match="left and over overlap"):
        check_shift_areas([LEFT, over])


# Fitting, on an invented estate. The map has it in two halves, each out of place in its own way.

WEST_SHIFT, EAST_SHIFT = (-1.25, 0.5), (1.0, -0.75)


def estate() -> list[Observation]:
    """Houses of a few sizes, in rows, 20 in each of two cells."""
    rows = []
    for index in range(40):
        side, place = divmod(index, 20)
        west, south = 1050 + side * 500 + place % 5 * 40, 1050 + place // 5 * 40
        shape = shapely.box(0, 0, 9 + place % 3 * 2, 7 + place % 4).union(shapely.box(0, 0, 4, 13))
        # Not all at the same place between samples, which would hide anything below a metre.
        shape = translate(shape, X + west + index * 0.37 % 1, Y + south + index * 0.61 % 1)
        rows.append(observation(index, shape))
    return rows


def observation(number: int, shape: shapely.Geometry) -> Observation:
    return Observation(
        obs_id=f"osm:way/{number}",
        role="building",
        source="osm",
        source_version="2026-12-01",
        retrieved="2026-12-01",
        observed_from=None,
        observed_to=None,
        observed_basis="unknown",
        class_="building",
        attrs={},
        tags={"building": "yes"},
        nodes=(),
        geometry=shape,
        owner_tile=TILE.ea_name,
    )


@pytest.fixture(scope="module")
def fits(tmp_path_factory: pytest.TempPathFactory) -> list[Fit]:
    houses = estate()
    places = [
        translate(each.geometry, *(WEST_SHIFT if index < 20 else EAST_SHIFT))
        for index, each in enumerate(houses)
    ]
    size = 2000
    eastings, northings = np.meshgrid(X + 0.5 + np.arange(size), Y + 0.5 + np.arange(size))
    canopy = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.float32)
    inside = shapely.contains_xy(shapely.union_all(places), eastings, northings)
    canopy[:size, :size][inside] = 6
    path, whole = tmp_path_factory.mktemp("estate") / "canopy.tif", tile_box(TILE)
    write_raster(path, TILE, "float32", np.nan, lambda box: canopy[box.within(whole)])
    # And one that the survey does not have, and one at the edge of what there is.
    extra = [
        observation(90, shapely.box(X + 1300, Y + 1300, X + 1310, Y + 1310)),
        observation(91, shapely.box(X + 1, Y + 1300, X + 11, Y + 1310)),
    ]
    with Mosaic({TILE: path}) as mosaic:
        return list(fit_buildings([*houses, *extra], [*houses, *extra], mosaic))


def test_each_building_is_fitted_to_the_lidar(fits: list[Fit]) -> None:
    found = {each.obs_id: each for each in fits}
    assert "osm:way/90" not in found and "osm:way/91" not in found
    assert len(found) == 40 and all(each.good and each.standing for each in fits)
    for index in range(40):
        fit = found[f"osm:way/{index}"]
        shift = WEST_SHIFT if index < 20 else EAST_SHIFT
        # The survey is in whole metres here, so one house alone can be over half a metre out.
        assert np.hypot(*np.subtract(fit.shift, shift)) < 0.75
        assert fit.height == 6


def proposed(fits: Sequence[Fit], **rest: Any) -> dict[str, Any]:  # noqa: ANN401
    return propose(fits, len(fits), "osm", "2026-12-01", 2021, **rest)


def test_areas_are_proposed_where_neighbours_agree(fits: list[Fit]) -> None:
    proposal = proposed(fits)
    west, east = (each["properties"] for each in proposal["features"])
    assert (west["name"], east["name"]) == ("e4110-n1410", "e4115-n1410")
    for each, shift in ((west, WEST_SHIFT), (east, EAST_SHIFT)):
        assert (each["east"], each["north"]) == pytest.approx(shift, abs=0.2)
        assert each["fit"]["buildings"] == 20
        before, after = each["fit"]["held_out"]["off"]
        assert after < 0.5 < 1 < before
    held_out = proposal["review"]["held_out"]
    assert held_out["standing"] == 40
    assert held_out["share"][0] < 0.9 < 0.92 < held_out["share"][1]
    assert not proposal["review"]["refused"]
    square = shapely.box(X + 1000, Y + 1000, X + 1500, Y + 1500)
    assert shapely.geometry.shape(proposal["features"][0]["geometry"]).equals(square)


def test_the_same_fits_give_the_same_proposal(fits: list[Fit]) -> None:
    mixed = list(fits)
    random.Random(1).shuffle(mixed)
    assert json.dumps(proposed(mixed)) == json.dumps(proposed(fits))


def test_a_proposal_says_what_areas_in_use_leave_over(fits: list[Fit]) -> None:
    old = area("old", WEST_SHIFT[0] - 1, WEST_SHIFT[1], (1000, 1000, 1500, 1500))
    (left,) = proposed(fits, committed=[old, LEFT])["review"]["committed"]
    assert (left["name"], left["buildings"]) == ("old", 20)
    assert left["left"] == pytest.approx([1, 0], abs=0.2)


# Invented fits, to try the limits with.


def made(index: int, shift: tuple[float, float], height: float = 6) -> Fit:
    """A house 10 m square, and a survey that has it where its shift says."""
    west, south = 1050.0 + index % 7 * 50, 1050.0 + index // 7 * 50
    side = (np.arange(40) + 0.5) / 4
    columns, rows = (each.ravel() for each in np.meshgrid(X + west + side, Y + south + side))
    corner = (X + west - 10, Y + south - 10)
    edges = np.arange(30) + 0.5 - 10
    across, up = ((edges > each) & (edges < each + 10) for each in shift)
    return Fit(
        obs_id=f"osm:way/{index:03}",
        geometry=shapely.box(X + west, Y + south, X + west + 10, Y + south + 10),
        shift=shift,
        error=0.1,
        correlation=0.9,
        good=True,
        standing=True,
        height=height,
        points=np.stack([columns, rows], axis=1),
        raised=up[:, None] & across[None, :],
        corner=corner,
    )


def noise(count: int, spread: float) -> list[tuple[float, float]]:
    found: list[tuple[float, float]] = [
        (float(east), float(north))
        for east, north in np.random.default_rng(3).normal(0, spread, (count, 2))
    ]
    return found


def test_the_share_on_raised_samples() -> None:
    fit = made(0, (3, 0))
    assert fit.share((3, 0)) == 1
    assert fit.share((0, 0)) == pytest.approx(0.7)
    assert fit.share((3, -2)) == pytest.approx(0.8)
    # Further than what was read of the survey.
    assert fit.share((50, 0)) == 0


@pytest.mark.parametrize(
    ("count", "shift", "spread", "reason"),
    [
        (10, (1.5, 0), 0.2, None),
        (9, (1.5, 0), 0.2, "only 9 buildings fit well, and it takes 10"),
        (30, (2.5, 0), 1.2, "too unlike each other"),
        (30, (2.5, 2.5), 0.2, "may be 3 m"),
        (30, (0.0, 0), 0.4, "does not bring buildings that it was not fitted to any closer"),
    ],
)
def test_what_is_refused(
    count: int, shift: tuple[float, float], spread: float, reason: str | None
) -> None:
    fits = [
        made(index, (shift[0] + east, shift[1] + north))
        for index, (east, north) in enumerate(noise(count, spread))
    ]
    proposal = proposed(fits)
    if reason is None:
        assert len(proposal["features"]) == 1 and not proposal["review"]["refused"]
    else:
        (refused,) = proposal["review"]["refused"]
        assert not proposal["features"]
        assert len(refused["reasons"]) == 1 and reason in refused["reasons"][0]


def test_a_poor_fit_counts_for_nothing() -> None:
    fits = [made(index, (1.5, 0)) for index in range(12)]
    poor = [replace(each, good=False) if index < 3 else each for index, each in enumerate(fits)]
    assert proposed(fits)["features"] and not proposed(poor)["features"]


@pytest.mark.parametrize(("slope", "shown"), [(-0.15, True), (0.0, False)])
def test_shifts_that_grow_with_height_are_noted(slope: float, shown: bool) -> None:
    fits = [
        made(index, (slope * height - 0.6 + east, north), height)
        for index, (east, north) in enumerate(noise(40, 0.15))
        for height in (3 + index % 6,)
    ]
    ((area),) = proposed(fits)["features"]
    fit = area["properties"]["fit"]
    assert ("lean" in fit) == shown
    if shown:
        assert fit["lean"] == pytest.approx([slope, 0], abs=0.05)


# Accepting a proposal.


@pytest.fixture
def proposal(fits: list[Fit], tmp_path: Path) -> Path:
    path = tmp_path / "proposals" / "SU14SW.geojson"
    registration.write(path, proposed(fits))
    return path


@pytest.fixture
def cursus(tmp_path: Path) -> Callable[..., int]:
    """The command, with hand-made inputs that have no areas yet."""
    place = str(synthetic.authored(tmp_path / "authored").root)
    return lambda *arguments: main(["registration", *arguments, "--authored-dir", place])


def test_accepted_areas_change_only_when_asked(
    cursus: Callable[..., int],
    proposal: Path,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    target = tmp_path / "authored" / "registration" / "SU14SW.geojson"
    assert cursus("accept", str(proposal)) == 0
    assert "new: e4110-n1410" in capsys.readouterr().out
    first = target.read_text()
    assert "review" not in json.loads(first)
    assert len(Authored(tmp_path / "authored").shift_areas()) == 2
    # As the formatter leaves it, which is the same to a reader.
    target.write_text(first := json.dumps(json.loads(first)))
    assert cursus("accept", str(proposal)) == 0
    assert "nothing changed" in capsys.readouterr().out
    assert target.read_text() == first

    # A new fit that comes to the same shift.
    body = json.loads(proposal.read_text())
    body["features"][0]["properties"]["fit"]["buildings"] += 1
    proposal.write_text(json.dumps(body))
    assert cursus("accept", str(proposal)) == 1
    assert "only the evidence" in capsys.readouterr().err
    assert target.read_text() == first

    # A reviewer changes one and takes out the other.
    body = json.loads(proposal.read_text())
    del body["features"][1]
    body["features"][0]["properties"]["east"] = -1.5
    proposal.write_text(json.dumps(body))
    assert cursus("accept", str(proposal)) == 1
    said = capsys.readouterr().err
    assert "gone: e4115-n1410" in said and "changed: e4110-n1410" in said
    assert target.read_text() == first
    assert cursus("accept", str(proposal), "--replace") == 0
    (left,) = Authored(tmp_path / "authored").shift_areas()
    assert left.east == -1.5

    # The same ground under another name of file.
    other = proposal.rename(proposal.with_name("SU14SE.geojson"))
    assert cursus("accept", str(other), "--replace") == 1
    assert not (target.parent / "SU14SE.geojson").exists()


def test_proposing_changes_nothing_that_is_in_use(
    local: LocalStore, files: Authored, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    synthetic.mirror(local)
    in_use = files.root / "registration"
    before = (in_use / "SU14SW.geojson").read_text()
    command = ["--data-dir", str(local.root), "registration", "propose", "--tile", "SU14SW"]
    command += ["--authored-dir", str(files.root), "--into"]
    assert main([*command, str(in_use)]) == 1
    assert "propose into another directory" in capsys.readouterr().err
    assert main([*command, str(tmp_path / "proposals")]) == 0
    assert (in_use / "SU14SW.geojson").read_text() == before
    # One cottage is too few to go by.
    written = json.loads((tmp_path / "proposals" / "SU14SW.geojson").read_text())
    assert written["features"] == [] and written["review"]["buildings"] == 1


# Single buildings.


class Flat(Mosaic):
    """A canopy with something six metres high over one shape."""

    def __init__(self, shape: shapely.Geometry) -> None:
        super().__init__({})
        self._shape = shape

    def read(self, box: Box) -> Any:  # noqa: ANN401
        over = shapely.contains_xy(self._shape, *np.meshgrid(*box.positions()))
        return np.where(over, 6.0, 0.0).astype(np.float32)


NOTHING = shapely.Polygon()
STANDS = shapely.box(X + 100, Y + 100, X + 112, Y + 108)


def test_a_building_plainly_out_of_place_is_moved_to_where_it_is() -> None:
    drawn = translate(STANDS, -2, 1.5)
    found = fit_single(drawn, NOTHING, NOTHING, Flat(STANDS))
    assert found is not None
    east, north, before, after = found
    assert (east, north) == (2, -1.5)
    assert after > 0.95 > before
    # One that is nearly right is left alone.
    assert fit_single(translate(STANDS, 0.5, 0), NOTHING, NOTHING, Flat(STANDS)) is None
    # So is one that the lidar does not show.
    assert fit_single(drawn, NOTHING, NOTHING, Flat(NOTHING)) is None


def test_a_building_is_never_moved_on_to_a_road_or_another_building() -> None:
    drawn = translate(STANDS, -2, 1.5)
    road = shapely.box(X + 111, Y, X + 117, Y + 300)
    assert fit_single(drawn, NOTHING, road, Flat(STANDS)) is None
    # It may be moved off one.
    under = shapely.box(X + 90, Y, X + 99.5, Y + 300)
    assert fit_single(drawn, NOTHING, under, Flat(STANDS)) is not None


def test_a_shift_of_its_own_takes_the_place_of_the_areas() -> None:
    """And moves what touches it too."""
    one, beside, alone = house(1, 100, 100), house(2, 110, 100), house(3, 200, 100)
    single = BuildingShift(one.feature, "osm", 2, -1, "authored/building-shifts/T.json#one")
    report = Report()
    table = shift_buildings(
        version_table([one, beside, alone]), [LEFT, RIGHT], set(), report, [single]
    )
    assert moved(one, table) == moved(beside, table) == (2, -1)
    assert moved(alone, table) == (-1, 0.5)
    assert table[one.feature, "observed"].evidence[-1] == single.source
    assert report.shifted == {"single buildings": 2, "left": 1}


@pytest.mark.parametrize(
    ("change", "message"),
    [({"east": 9.0}, "cannot be moved"), ({"fit": {"before": 0.9, "after": 0.8}}, "fit better")],
)
def test_shifts_of_buildings_are_checked(
    change: dict[str, Any], message: str, tmp_path: Path
) -> None:
    fit = {"before": 0.6, "after": 0.9, "snapshot": "s", "survey": 2021}
    entry: dict[str, Any] = {"feature": "f_1", "layer": "osm", "east": 1, "north": 1, "fit": fit}
    path = tmp_path / "T.json"
    path.write_text(json.dumps({"buildings": [entry]}))
    assert [each.feature for each in read_building_shifts(path)] == ["f_1"]
    changed = {**entry, **change, "fit": {**fit, **change.get("fit", {})}}
    path.write_text(json.dumps({"buildings": [changed]}))
    with pytest.raises(AuthoredError, match=message):
        list(read_building_shifts(path))
