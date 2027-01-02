"""Whole worlds, from mirrored sources to a release, on the synthetic one."""

import json
import shutil
from collections.abc import Callable, Iterable, Mapping
from pathlib import Path
from typing import Any

import brotli
import numpy as np
import pytest
import rasterio
import synthetic
from bake_client_fixture import CLIENT_FIXTURE
from boundaries import check_boundaries
from fakes import FakeS3Client
from synthetic import EAST, WEST, Metres

from cursus_pipeline import (
    classes,
    config,
    decks,
    heights,
    identity,
    tables,
    vectors,
    waters,
    way_profiles,
)
from cursus_pipeline.authored import Authored
from cursus_pipeline.cli import main
from cursus_pipeline.heights import TileId
from cursus_pipeline.identity import IdentityError, mint
from cursus_pipeline.publish import Directory, Published, publish_release
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.store import LayeredStore, LocalStore, S3Store
from cursus_pipeline.tasks import Result, code_digests
from cursus_pipeline.terrain import Reconstruction, ground_key
from cursus_pipeline.terrain_edits import shaped_key
from cursus_pipeline.tiles import Tile
from cursus_pipeline.vectors import Chunk
from cursus_pipeline.versions import feature_key
from cursus_pipeline.world import World, WorldError

COTTAGE, BARROW, STONE = (
    mint(f"osm:way/{each}")
    for each in ("9010#building", "9020#site", "9021#site")
)  # fmt: skip
TRACK, FOOTPATH, ROAD, BYPASS, LANE = (
    mint(f"osm:way/{each}#way") for each in (9001, 9002, 9003, 9004, 9005)
)
# A scheduled monument that the map does not have.
ENCLOSURE = mint("monuments:9000002#site")
WOOD = mint("osm:way/9030#wood")
# What the map has as one stone, and what an authored file has in its place.
TRILITHON = mint("osm:way/9022#site")
UPRIGHTS, LINTEL, STUMP = ("a_upright_west", "a_upright_east"), "a_lintel", "a_stump"
AUTHORED = Authored(synthetic.FIXTURE / "authored")


class Log:
    def __init__(self) -> None:
        self.ran: list[str] = []

    def __call__(self, label: str, result: Result) -> None:
        if result.status == "ran":
            self.ran.append(label)


def publish(
    store: LayeredStore, name: str, files: Authored = AUTHORED, tiles: list[Tile] | None = None
) -> tuple[Published, World, list[str]]:
    """Build and publish a reconstruction into the store's own `public` directory."""
    log = Log()
    world = World(store, files, name, log, tiles=tiles)
    release, count = world.release()
    published = publish_release(release, count, store, Directory(store.local.root / "public"))
    return published, world, log.ran


@pytest.fixture(scope="module")
def built(tmp_path_factory: pytest.TempPathFactory) -> LayeredStore:
    """Both reconstructions, built and published. Tests must not change it."""
    store = LayeredStore(LocalStore(tmp_path_factory.mktemp("world")))
    synthetic.mirror(store.local)
    publish(store, "present")
    publish(store, "past")
    return store


@pytest.fixture
def copied(built: LayeredStore, local: LocalStore) -> LayeredStore:
    shutil.copytree(built.local.root, local.root)
    return LayeredStore(local)


@pytest.fixture
def fresh(local: LocalStore) -> LayeredStore:
    synthetic.mirror(local)
    return LayeredStore(local)


class Reader:
    """A published world, read only by what its manifest says."""

    def __init__(self, store: LayeredStore, name: str) -> None:
        self.root = store.local.root / "public"
        pointer = json.loads((self.root / f"current/patch/plain/{name}.json").read_text())
        self.path: str = pointer["manifest"]
        self.manifest: dict[str, Any] = json.loads((self.root / self.path).read_text())

    def blob(self, layer: str, digest: str) -> bytes:
        suffix = self.manifest[layer]["blobSuffix"]
        return (self.root / f"blobs/{digest[:2]}/{digest}{suffix}").read_bytes()

    def records(self, kind: str) -> dict[tuple[str, int], dict[str, Any]]:
        """By feature and part. A record in two chunks is there once."""
        return {
            (record["id"], record.get("part", 0)): record
            for digest in self.manifest["vectors"]["chunks"].values()
            for record in json.loads(brotli.decompress(self.blob("vectors", digest))).get(kind, ())
        }

    def trees(self) -> dict[str, Any]:
        chunks = self.manifest["trees"]["chunks"]
        return {
            chunk: vectors.unpack_trees(self.blob("trees", digest))
            for chunk, digest in chunks.items()
        }


def edit_osm(store: LayeredStore, change: Callable[[dict[int, dict[str, Any]]], object]) -> None:
    """Change the elements of every tile's response, by number."""
    for tile in (WEST, EAST):
        path = store.local.path(synthetic.osm_key(tile))
        body = json.loads(path.read_text())
        elements = {each["id"]: each for each in body["elements"]}
        change(elements)
        body["elements"] = list(elements.values())
        path.write_text(json.dumps(body))


def raster(store: LayeredStore, key: str) -> Any:  # noqa: ANN401
    with rasterio.open(store.local.path(key)) as opened:
        return opened.read(1)


# What is in them.


def test_present(built: LayeredStore) -> None:
    world = Reader(built, "present")
    cottage = world.records("buildings")[COTTAGE, 0]
    assert world.records("buildings").keys() == {(COTTAGE, 0)}
    assert (cottage["height"], cottage["heightSource"], cottage["state"]) == (
        650,
        "measured",
        "intact",
    )
    # It is on the National Heritage List, under another name. An override puts its spelling right.
    assert cottage["listing"] == {
        "entry": "9000004",
        "grade": "II*",
        "name": "Cottage of the Imagination",
    }
    assert cottage["name"] == "Made-up Cottage"
    # As somebody saw it from the road, which an override says.
    assert (cottage["wall"], cottage["wallSource"]) == ("render", "seen")
    assert (cottage["cover"], cottage["coverSource"]) == ("thatch", "seen")
    # What the map says that it is, and made of, which comes second.
    assert cottage["type"] == "house"
    assert [each["form"] for each in cottage["roofs"]] == ["flat"]
    assert cottage["version"] == "observed"
    replaced = {(each, 0) for each in (*UPRIGHTS, LINTEL, STUMP)}
    assert world.records("sites").keys() == {
        *((BARROW, 0), (STONE, 0), (ENCLOSURE, 0)),
        *replaced,
    }
    # The barrow has kept its ID and its name, and the enclosure is only on the list.
    assert world.records("sites")[BARROW, 0]["name"] == "Fictional Barrow"
    assert world.records("sites")[ENCLOSURE, 0]["outline"]
    stone = world.records("blocks")[STONE, 0]
    assert (stone["height"], stone["confidence"]) == (320, "conjectural")
    # Nothing that is only proposed. The track and the footpath are each cut in two.
    ways = world.records("ways")
    assert ways.keys() == {
        *((TRACK, 0), (TRACK, 1), (FOOTPATH, 0), (FOOTPATH, 1), (ROAD, 0)),
        *((BYPASS, 0), (LANE, 0)),
    }
    assert ways[TRACK, 0]["line"][-1][0] == ways[TRACK, 1]["line"][0][0]
    assert ways[TRACK, 1]["nodes"] == [None, "osm:node/800004", "osm:node/800005"]
    assert ways[ROAD, 0]["nodes"][0] == "osm:node/800004"
    # The footpath crosses the track without meeting it.
    assert ways[FOOTPATH, 0]["nodes"] == ["osm:node/800011", None]
    # Not the ones over the cottage and the track, nor the deck over the lane.
    trees = world.trees()
    assert {chunk: len(found) for chunk, found in trees.items()} == {"29,6": 1, "29,7": 4}
    # Two stand in the wood that the forest inventory calls broadleaved.
    assert sorted(trees["29,7"]["type"].tolist()) == [0, 0, 1, 1]
    assert all((found["crown"] > 0).all() for found in trees.values())
    # Those two are beeches as far as anything says, and the others, outside woods, get nothing.
    table = world.manifest["trees"]["kinds"]
    for kind, type_ in zip(trees["29,7"]["kind"], trees["29,7"]["type"], strict=True):
        assert table.get(str(kind)) == (
            {
                "habit": "deciduous",
                "habitConfidence": "inferred",
                "genus": "beech",
                "genusConfidence": "conjectural",
            }
            if type_ == 1
            else None
        )
    assert trees["29,6"]["kind"].tolist() == [0]
    # To a client that knows nothing of kinds, the last byte is padding, and all else is as it was.
    plain = np.dtype([*vectors.TREE.descr[:-1], ("padding", "u1")])
    assert plain.itemsize == world.manifest["trees"]["recordBytes"] == 16
    assert plain.fields is not None
    assert [plain.fields[name][1] for name in ("height", "crown", "type")] == [10, 12, 14]
    assert max(found["type"].max() for found in trees.values()) < 4
    assert world.manifest["version"] == 1


def test_authored_stones_take_the_place_of_a_mapped_one(built: LayeredStore) -> None:
    world = Reader(built, "present")
    blocks = world.records("blocks")
    # Neither the outline that they replace nor the buried stump has one.
    assert blocks.keys() == {(each, 0) for each in (STONE, *UPRIGHTS, LINTEL)}
    lintel, uprights = blocks[LINTEL, 0], [blocks[each, 0] for each in UPRIGHTS]
    assert (lintel["minHeight"], lintel["height"], lintel["confidence"]) == (400, 500, "inferred")
    # The ground falls by a third of a metre between them, and the lintel lies level on both.
    assert abs(uprights[0]["base"] - uprights[1]["base"]) > 30
    for each in uprights:
        # The lidar says 5.5 m here, but what is authored counts.
        assert each["minHeight"] == 0
        assert each["base"] + each["height"] == lintel["base"] + lintel["minHeight"] == 11612
        assert (each["heightSource"], each["confidence"]) == ("authored", "surveyed")
    assert lintel["base"] + lintel["height"] == 11712
    assert [each["material"] for each in (lintel, *uprights)] == ["sarsen", None, "bluestone"]
    # The eastern one narrows by a quarter and leans west, and its bounds are those of its foot.
    shape = ("taper", "lean", "slope")
    assert [uprights[1][each] for each in shape] == [250, [-10, 0], [0, 0]]
    for each in (uprights[0], lintel, blocks[STONE, 0]):
        assert [each[name] for name in shape] == [0, [0, 0], [0, 0]]
    assert not any(
        each.keys() & {"material", *shape} for each in world.records("buildings").values()
    )
    # Every base is the lowest ground under the footprint, so the lintel cannot be above both.
    assert lintel["base"] == min(each["base"] for each in uprights)
    x, y = (each.ravel() + 0.5 for each in np.meshgrid([350.0, 351, 354, 355], [160.0, 161]))
    lowest = synthetic.ground(x, y).min()
    assert lintel["base"] == pytest.approx(lowest * 100, abs=1)
    redirects = json.loads(
        brotli.decompress(world.blob("redirects", world.manifest["redirects"]["hash"]))
    )
    assert redirects == {TRILITHON: {"fate": "split", "into": [*UPRIGHTS, LINTEL]}}
    # They are only from 1950, and the past knows nothing of the map.
    past = Reader(built, "past")
    assert past.records("blocks").keys() == {(STONE, 0)}


def test_things(built: LayeredStore) -> None:
    things = Reader(built, "present").records("things")
    gate, post, bench = (
        things[mint(f"osm:node/{each}"), 0] for each in ("9065#barrier", "9066#thing", "9067#thing")
    )
    poles = [things[mint(f"osm:node/80009{each}#thing"), 0] for each in (1, 2, 3)]
    mast = things[mint("osm:node/9068#thing"), 0]
    assert len(things) == 7
    # It is in the gap of its fence, and the same feature as the opening always was.
    assert (gate["class"], gate["facing"], gate["attrs"]["width"]) == ("gate", 0, 360)
    assert "through" not in gate["attrs"]
    # Nothing says what right the public has on the footpath or the track, so they both count.
    assert [turn for turn, _ in post["attrs"]["fingers"]] == [0, 72, 180, 252]
    # It is by the cottage, and looks away from the wall in front of that.
    assert bench["attrs"] == {"material": "wood"}
    # What holds the line up faces along it, and is as high as its wires have it.
    assert [each["attrs"]["carries"] for each in poles] == ["11", "11", "11"]
    assert poles[0]["attrs"]["transformer"] is True
    assert [each["facing"] for each in poles] == pytest.approx([787, 805, 822], abs=2)
    assert all(each["heightSource"] == "inferred" and each["height"] >= 920 for each in poles)
    assert ["stay" in each["attrs"] for each in poles] == [True, False, True]
    assert (mast["class"], mast["height"], mast["heightSource"]) == ("mast", 1500, "inferred")
    for each in things.values():
        assert each["ground"] > 10_000
        assert each.keys().isdisjoint({"state", "version", "confidence", "name"})
    # A chunk of a world that has things says so, and one of the past has none.
    assert not Reader(built, "past").records("things")
    for name, known in (("present", True), ("past", False)):
        world = Reader(built, name)
        for digest in world.manifest["vectors"]["chunks"].values():
            chunk = json.loads(brotli.decompress(world.blob("vectors", digest)))
            assert ("things" in chunk) == known


def test_wires(built: LayeredStore) -> None:
    world = Reader(built, "present")
    wires = world.records("wires")
    line = mint("osm:way/9095#line")
    # The last node of the line holds nothing up, so its wires stop at the one before.
    assert {feature for feature, _ in wires} == {line}
    # Each has its middle in another chunk.
    assert [(part, len(each["sags"])) for (_, part), each in wires.items()] == [(0, 1), (1, 1)]
    for each in wires.values():
        assert (each["class"], each["layout"], each["bundle"]) == ("wire.bare", "11", 1)
        assert len(each["ends"]) == len(each["sags"]) + 1
        assert len(each["strands"]) == 3
    assert not Reader(built, "past").records("wires")


def test_past(built: LayeredStore) -> None:
    world = Reader(built, "past")
    buildings = world.records("buildings")
    assert buildings.keys() == {(COTTAGE, 0), ("a_barn", 0)}
    assert (buildings[COTTAGE, 0]["state"], buildings[COTTAGE, 0]["version"]) == ("ruin", "burnt")
    assert buildings["a_barn", 0]["heightSource"] == "authored"
    assert {feature for feature, _ in world.records("ways")} == {TRACK}
    (found,) = world.trees().values()
    assert 80 < len(found) < 130 and (found["type"] == 1).all()
    # It admits nothing that tells the kinds of trees, so it says nothing of them.
    assert not found["kind"].any() and "kinds" not in world.manifest["trees"]


def test_ground(built: LayeredStore) -> None:
    """Each reconstruction has its own, and both fill in the ditch."""

    def height(name: str, x: float, y: float) -> float:
        key = ground_key(Reconstruction(name, edited=True), EAST)
        row = int(EAST.bounds[3] - synthetic.CORNER[1] - y)
        column = int(synthetic.CORNER[0] + x - EAST.bounds[0])
        return float(raster(built, key)[row, column])

    def before(x: float, y: float) -> float:
        return float(synthetic.ground(np.array([x]), np.array([y]))[0])

    for name in ("present", "past"):
        assert height(name, 205.5, 182.5) > before(205.5, 182.5) + 1
    assert height("present", 320.5, 60.5) == pytest.approx(before(320.5, 60.5), abs=1e-4)
    assert height("past", 320.5, 60.5) == pytest.approx(before(320.5, 60.5) + 1.5, abs=0.02)


def test_scheduled_ground_is_left_as_it_was_surveyed(built: LayeredStore) -> None:
    """The track runs through the enclosure, and is smoothed on both sides of it."""
    box = Box.around((414_830, 142_090, 414_900, 142_130))
    eastings, northings = box.positions()
    x, y = np.meshgrid(eastings - synthetic.CORNER[0], northings - synthetic.CORNER[1])
    path = built.local_path(ground_key(Reconstruction("present", edited=True), WEST))
    with Mosaic({WEST: path}) as ground:
        change = np.abs(ground.read(box) - synthetic.ground(x, y))
    track = np.abs(y - 50 - (x - 30) * 2 / 7) < 1
    (west, south), _, (east, north), _ = synthetic.ENCLOSURE
    inside = (x > west) & (x < east) & (y > south) & (y < north)
    assert (track & inside).sum() > 30 and change[inside].max() < 1e-4
    clear = (x < west - 6) | (x > east + 6)
    assert np.median(change[track & clear]) > 0.02


def test_a_road_is_whole_over_a_lane_across_the_edge_of_the_tiles(built: LayeredStore) -> None:
    """The survey has a cutting where the deck is. The past has no road there, so it stays."""
    paths = {
        name: {
            tile: built.local_path(ground_key(Reconstruction(name, edited=True), tile))
            for tile in (WEST, EAST)
        }
        for name in ("present", "past")
    }
    box = Box.around((414_980, 142_094, 415_020, 142_122))
    eastings, northings = box.positions()
    x, y = np.meshgrid(eastings - synthetic.CORNER[0], northings - synthetic.CORNER[1])
    cutting, measured = synthetic.cutting(x, y), synthetic.ground(x, y)
    road = (np.abs(y - 54 - (x - 150) * 3 / 105) < 3) & (cutting > 1)
    with Mosaic(paths["present"]) as present, Mosaic(paths["past"]) as past:
        now, then = present.read(box), past.read(box)
    assert road[:, x[0] < 200].any() and road[:, x[0] > 200].any()
    assert np.allclose(then, measured, atol=1e-4)
    # Both tiles have the whole deck, and a chunk has it once.
    both = [
        tables.read(built.local_path(decks.slabs_key("present", tile)), tables.Slab)
        for tile in (WEST, EAST)
    ]
    assert repr(both[0]) == repr(both[1]) and len(both[0]) == 1
    world = Reader(built, "present")
    ((name, record),) = world.records("decks").items()
    assert name[0] == BYPASS and (record["carries"], record["under"]) == ([BYPASS], [LANE])
    (west, south), columns = record["origin"], record["columns"]
    across = Box(west, south, columns, len(record["heights"]) // columns)
    surface = heights.decode(
        np.cumsum(record["heights"]).reshape(across.rows, columns).astype(np.uint16)
    )
    shared = box.overlap(across)
    assert shared
    here, there = shared.within(box), shared.within(across)
    on_deck = road[here]
    assert on_deck.sum() == road.sum()
    assert np.abs(surface[there] - measured[here] - cutting[here])[on_deck].max() < 0.5
    assert set(np.array(record["classes"]).reshape(surface.shape)[there][on_deck]) == {2}
    # Under it and beside it the lane is open, and only shaped along its line.
    lower = np.array(record["open"]).reshape(surface.shape)[there] == 1
    assert (lower & on_deck).sum() > 30
    assert np.abs(now - measured)[here][lower & on_deck].max() <= 0.3 + 1e-4
    beyond = (y > 68) & (cutting > 1)
    assert beyond.any() and np.abs(now - measured)[beyond].max() <= 0.3 + 1e-4


def test_a_world_without_decks_barriers_water_or_yards_has_no_word_of_them(
    built: LayeredStore,
) -> None:
    """So its files are what they were before there were any."""
    for name, decked, bounded, yarded, wired in (
        ("present", {"29,6"}, {"29,6", "29,7"}, {"29,7"}, {"29,6", "29,7"}),
        ("past", set(), set(), set(), set()),
    ):
        world = Reader(built, name)
        for key, digest in world.manifest["vectors"]["chunks"].items():
            chunk = json.loads(brotli.decompress(world.blob("vectors", digest)))
            assert chunk.keys() == {
                *vectors.RECORDS,
                *(("decks",) if key in decked else ()),
                *(("barriers",) if key in bounded else ()),
                # The brook is in the chunk of the deck.
                *(("waters",) if key in decked else ()),
                # The cottage has a yard.
                *(("yards",) if key in yarded else ()),
                # The overhead line has the middle of a span in each.
                *(("wires",) if key in wired else ()),
                # Every chunk of a world that says what things there are, even if it has none.
                *(("things",) if name == "present" else ()),
            }


def test_classes(built: LayeredStore) -> None:
    world = Reader(built, "present")
    table = world.manifest["classes"]["table"]
    assert table["3"] == {"name": "chalk_track", "priority": 100}
    levels = world.manifest["classes"]["tiles"]
    found = {
        (int(level), *map(int, key.split(","))): classes.unpack(world.blob("classes", digest))
        for level, tiles in levels.items()
        for key, digest in tiles.items()
    }
    assert {level for level, _, _ in found} == set(range(9))
    # Neighbours agree on the samples they share, aprons and all.
    compared = 0
    for (level, x, y), codes in found.items():
        if (level, x + 1, y) in found:
            assert np.array_equal(codes[:, -3:], found[level, x + 1, y][:, :3])
            compared += 1
        if (level, x, y + 1) in found:
            assert np.array_equal(codes[-3:], found[level, x, y + 1][:3])
            compared += 1
    assert compared >= 4
    # A class has data exactly where the ground has.
    tiles = world.manifest["heights"]["tiles"]["0"]
    assert tiles.keys() == levels["0"].keys()
    # The cottage is at level 0.
    i, j = (
        int(at + offset - edge)
        for at, offset, edge in zip(synthetic.CORNER, (76, 154), (385_000, 135_000), strict=True)
    )
    tile = found[0, i // 256, j // 256]
    assert tile[j % 256 + 1, i % 256 + 1] == classes.CODES["building"]


def test_present_classes_come_from_the_observed_layers(built: LayeredStore) -> None:
    def at(x: float, y: float, name: str = "present") -> str:
        tile = WEST if x < 200 else EAST
        codes = raster(built, classes.class_keys(name, tile)["classes"])
        row = int(tile.bounds[3] - synthetic.CORNER[1] - y)
        code = codes[row, int(synthetic.CORNER[0] + x - tile.bounds[0])]
        return next(each.name for each in classes.TABLE if each.code == code)

    for place, expected in {
        (76.5, 154.5): "building",
        (60.5, 140.5): "built_up",
        # The same survey's strip along a road is not.
        (130.5, 155.5): "rough_grassland",
        # It goes over the crop map, and habitat and woods go over everything but ways.
        (40.5, 200.5): "woodland",
        (170.5, 220.5): "chalk_grassland",
        (220.5, 220.5): "chalk_grassland",
        # The cell of cover crop is filled in by the wheat around it.
        (125.5, 15.5): "winter_cereal",
        (30.5, 20.5): "winter_cereal",
        (330.5, 20.5): "temporary_grass",
        # Land cover that is not reliable is left to the reconstruction's fallback.
        (380.5, 168.5): "grassland",
        # A wood that has been felled.
        (365.5, 210.5): "rough_grassland",
        (100.5, 70.5): "chalk_track",
        (260.5, 200.5): "tarmac",
    }.items():
        assert at(*place) == expected, place
    assert at(330.5, 20.5, "past") == "chalk_grassland"


def test_height_boundaries(built: LayeredStore) -> None:
    for name in ("present", "past"):
        world = Reader(built, name)
        tiles = {
            TileId(int(level), *map(int, key.split(","))): digest
            for level, found in world.manifest["heights"]["tiles"].items()
            for key, digest in found.items()
        }
        checked = check_boundaries(
            {
                tile: lambda digest=digest: world.blob("heights", digest)  # noqa: B023
                for tile, digest in tiles.items()
            }
        )
        assert checked.keys() == {"edge", "corner", "apron", "level"}


def class_codes(store: LayeredStore, name: str = "present") -> Any:  # noqa: ANN401
    """The classes of the whole place, over both tiles, from south to north."""
    paths = {t: store.local_path(classes.class_keys(name, t)["classes"]) for t in (WEST, EAST)}
    with Mosaic(paths, "uint8", 0) as mosaic:
        return mosaic.read(Box.around((414_800.5, 142_050.5, 415_199.5, 142_289.5)))


def test_worn_ground_and_wide_tracks(built: LayeredStore) -> None:
    """The images have a disc worn bare by the track, and a stretch of the track 9 m wide."""
    codes = class_codes(built)
    bare, chalk = (classes.CODES[name] for name in ("bare_ground", "chalk_track"))
    # Nor under the deck, where nothing grows.
    dark = (slice(44, 68), slice(185, 215))
    assert (codes[dark] == bare).any()
    codes[dark] = 0
    y, x = np.nonzero(codes == bare)
    # In the disc, and broken up around its edge, and nowhere else.
    away = np.hypot(x + 0.5 - synthetic.YARD[0], y + 0.5 - synthetic.YARD[1])
    assert away.max() < synthetic.YARD_RADIUS + 20
    inner = np.hypot(*np.meshgrid(np.arange(400) + 0.5 - synthetic.YARD[0],
                                  np.arange(240) + 0.5 - synthetic.YARD[1])) < 12  # fmt: skip
    assert (codes[inner] == bare).mean() > 0.9
    # Across the edge of the tiles as well as away from it, but not where the image is of turf. The
    # lane to the south is of chalk too.
    for column, least, most in ((150, 7, 11), (199, 7, 11), (200, 7, 11), (230, 7, 11), (45, 3, 5)):
        from_row = 80 if column in (199, 200) else 0
        assert least <= (codes[from_row:, column] == chalk).sum() <= most, column
    record = publish(built, "present")[1]._results["classes SU14SW"].record["details"]
    assert record["tracks"]["wider"].keys() == {TRACK}
    assert set(record["worn"]) == {"painted", "on"}


def test_bareness_only_reaches_the_ground_classes(copied: LayeredStore, tmp_path: Path) -> None:
    """Without it the terrain, the ways and the past are all as they were, and no track is wide."""
    files = synthetic.authored(tmp_path / "authored")
    plan = files.root / "reconstructions" / "present.json"
    body = json.loads(plan.read_text())
    body["observations"].remove("bareness")
    plan.write_text(json.dumps(body))
    with_it = class_codes(copied)
    _, _, ran = publish(copied, "present", files)
    assert {label.split(" ")[0] for label in ran} <= {"features", "classes", "trees", "bake"}
    # A deck takes the classes beside the road, so its chunk is looked at again. Trees keep off
    # water and tracks, so they are too, but none of them has moved.
    assert not any(label.startswith(("bake block", "bake trees")) for label in ran)
    assert {label for label in ran if label.startswith("bake vectors")} <= {"bake vectors 29,6"}
    without = class_codes(copied)
    dark = (slice(44, 68), slice(185, 215))
    with_it[dark] = without[dark] = 0
    assert (with_it == classes.CODES["bare_ground"]).sum() > 500
    assert not (without == classes.CODES["bare_ground"]).any()
    assert not publish(copied, "past", files)[2]


def test_kinds_of_trees_reach_nothing_else(copied: LayeredStore, tmp_path: Path) -> None:
    """Without what tells them, the trees are where they were and as they were."""
    files = synthetic.authored(tmp_path / "authored")
    plan = files.root / "reconstructions" / "present.json"
    before = Reader(copied, "present").trees()
    for less, habit in (("greenness", "conjectural"), ("species", None)):
        body = json.loads(plan.read_text())
        body["observations"].remove(less)
        plan.write_text(json.dumps(body))
        _, _, ran = publish(copied, "present", files)
        assert {label.split(" ")[0] for label in ran} <= {"features", "trees", "bake"}
        assert all(label.startswith("bake trees") for label in ran if label.startswith("bake"))
        world = Reader(copied, "present")
        kinds = world.manifest["trees"].get("kinds")
        for chunk, trees in world.trees().items():
            for name in ("east", "north", "ground", "height", "crown", "type"):
                assert np.array_equal(trees[name], before[chunk][name])
            said = {kinds[str(kind)]["habitConfidence"] for kind in trees["kind"] if kind}
            assert said <= {habit}
        assert (kinds is None) == (habit is None)
    assert not publish(copied, "past", files)[2]


def test_what_tells_the_kinds_of_trees_has_to_be_mirrored(copied: LayeredStore) -> None:
    for path, message in (
        ("source/copernicus/sentinel2_quarterly_mosaics/2024Q1", "greenness as of 2023-2025-q1-q3"),
        ("source/fr/tree_species_map_england", "species as of 2019-2022"),
    ):
        shutil.rmtree(copied.local.path(path))
        with pytest.raises(WorldError, match=f"{message}, .* is not mirrored"):
            World(copied, AUTHORED, "present", Log(), tiles=[WEST]).trees(WEST)
    # The past has no need of it.
    World(copied, AUTHORED, "past", Log()).release()


def test_images_have_to_be_mirrored(copied: LayeredStore) -> None:
    for path in copied.local.path("source/copernicus").rglob("03-07.bin"):
        path.unlink()
    World(copied, AUTHORED, "present", Log(), tiles=[EAST]).classes(EAST)
    with pytest.raises(WorldError, match=r"bareness as of 2023-2025-q2, .* SU14SW: see"):
        World(copied, AUTHORED, "present", Log(), tiles=[WEST]).classes(WEST)


# No modern evidence in the past.


def test_past_declares_nothing_observed_but_the_terrain(built: LayeredStore) -> None:
    _, world, ran = publish(built, "past")
    assert not ran
    own = {label: task for label, task in world.tasks.items() if "reconstruction" in task.scope}
    assert len(own) > 15
    allowed = ("work/terrain/measured/", "work/reconstruct/reconstruction=past/",
               "runtime/game=patch/style=plain/reconstruction=past/")  # fmt: skip
    for label, task in own.items():
        for name, source in task.inputs.items():
            assert isinstance(source, Path) or source.startswith(allowed), f"{label}: {name}"
    # The ledger names modern observations, so only the table of retired IDs may read it.
    readers = {label for label, task in own.items() if AUTHORED.ledger in task.inputs.values()}
    assert readers == {"bake redirects"}


def test_changing_modern_evidence_changes_only_the_present(copied: LayeredStore) -> None:
    before = {name: Reader(copied, name).path for name in ("present", "past")}

    def change(elements: dict[int, dict[str, Any]]) -> None:
        for number in (9001, 9010, 9021):
            if number in elements:
                elements[number]["tags"] |= {"surface": "asphalt", "height": "9"}
                elements[number]["geometry"] = [
                    {"lat": each["lat"] + 2e-5, "lon": each["lon"]}
                    for each in elements[number]["geometry"]
                ]

    edit_osm(copied, change)
    bare = synthetic.raster_zip(EAST, "FZ_DSM", synthetic.ground)
    synthetic.put(copied.local, synthetic.dsm_key(EAST), bare)
    for key, body in synthetic.heritage_pages().items():
        for feature in body["features"]:
            feature["properties"] |= {"Name": "Bowl barrow", "Grade": "I", "PERIOD": "ROMAN"}
        synthetic.put(copied.local, key, json.dumps(body).encode())
    past, _, ran = publish(copied, "past")
    assert past.manifest == before["past"] and past.written == 0
    assert all(label.startswith("observe") for label in ran)
    present, _, _ = publish(copied, "present")
    assert present.manifest != before["present"]


def test_modules_in_the_keys_of_every_task(built: LayeredStore) -> None:
    """Add a module here when code in it starts to compute part of a task's output."""
    _, world, _ = publish(built, "present")
    found = {
        task.name: {name.removeprefix("cursus_pipeline.") for name in code_digests(task)}
        for task in world.tasks.values()
    }
    shared = {"rasters", "tiles"}
    assert found == {
        "observe-terrain": {"terrain", "mending", *shared},
        "observe-canopy": {"canopy", *shared},
        "observe-cover": {"observe_cover", "tables", "tiles"},
        "observe-osm": {
            "observe_osm",
            "osgb",
            "tables",
            "tiles",
            "uses",
            "thing_families",
            "thing_registry",
            "things_paths",
            "things_power",
            "power",
            "things_ranges",
        },
        "observe-bareness": {
            "way_widths",
            "bareness",
            "classes",
            "osgb",
            "sentinel2",
            "tables",
            "tiles",
            "way_profiles",
            "worn",
        },
        "observe-hedges": {"hedges", "canopy", "rasters", "tables", "tiles"},
        "observe-hardstanding": {"hardstanding", "canopy", "tables", "way_widths", *shared},
        "reconstruct-plots": {"plots", "hardstanding", "tables", "way_widths", *shared},
        "reconstruct-gardens": {"gardens", "tables", "way_widths", *shared},
        "reconstruct-barriers": {
            "barriers",
            "hedges",
            "tables",
            "way_widths",
            *shared,
            "thing_families",
            "things_paths",
        },
        "reconstruct-things": {
            "things",
            "rasters",
            "tables",
            "tiles",
            "way_widths",
            "thing_families",
            "thing_registry",
            "things_paths",
            "things_power",
            "power",
            "things_ranges",
        },
        "reconstruct-wires": {"wires", "power", "rasters", "tables", "tiles"},
        "reconstruct-features": {
            "versions",
            "authored",
            "heritage",
            "identity",
            "observe_heritage",
            "tables",
            "tiles",
            "uses",
        },
        "reconstruct-graph": {"waygraph", "tables", "way_widths"},
        "reconstruct-mended": {"mending", "tables", *shared},
        "reconstruct-shaped": {"terrain_edits", "authored", *shared},
        "reconstruct-decks": {"decks", "tables", "way_widths", *shared},
        "reconstruct-centrelines": {"way_profiles", "decks", "tables", *shared},
        "reconstruct-slabs": {
            "way_widths",
            "slabs",
            "classes",
            "decks",
            "heights",
            "tables",
            "water_courses",
            "way_profiles",
            *shared,
        },
        "reconstruct-courses": {"water_courses", "heights", "tables", *shared},
        "reconstruct-waters": {
            "waters",
            "water_courses",
            "heights",
            "tables",
            "way_widths",
            *shared,
        },
        "reconstruct-ground": {"way_profiles", "decks", "heights", "tables", "waters", *shared},
        "reconstruct-solids": {"solids", "uses", "decks", "roofs", "tables", *shared},
        "reconstruct-classes": {
            "way_widths",
            "classes",
            "decks",
            "heights",
            "tables",
            "waters",
            "way_profiles",
            "worn",
            *shared,
        },
        "observe-species": {"species_map", "osgb", "pixels", "sentinel2", "tiles"},
        "observe-heritage": {"observe_heritage", "tables", "tiles"},
        "observe-greenness": {"greenness", "osgb", "pixels", "sentinel2", "tiles"},
        "reconstruct-trees": {
            "way_widths",
            "trees",
            "classes",
            "decks",
            "genera",
            "osgb",
            "pixels",
            "solids",
            "species_map",
            "tables",
            *shared,
        },
        "bake-heights": {"terrain", "heights", *shared},
        "bake-heights-coarse": {"terrain", "heights"},
        "bake-classes": {"classes", "heights", *shared},
        "bake-classes-coarse": {"classes", "heights", *shared},
        "bake-vectors": {"vectors", "classes", "heights", "power", "tables"},
        "bake-trees": {"vectors", "heights", "tables"},
        "observe-terrain50": {"backdrop", "os_terrain50", "tiles"},
        "reconstruct-edge": {"backdrop", "heights", *shared},
        "bake-backdrop": {"backdrop", "heights", *shared},
        "bake-redirects": {"world", "heights", "identity"},
    }


# Incremental builds.


def test_one_tile_at_a_time_is_the_same_as_together(
    fresh: LayeredStore, built: LayeredStore
) -> None:
    """The track, its smoothing and the filled ditch all cross the edge between the tiles."""
    key = ground_key(Reconstruction("present", edited=True), WEST)
    other = ground_key(Reconstruction("present", edited=True), EAST)
    World(fresh, AUTHORED, "present", Log(), tiles=[WEST]).ground(WEST)
    assert not fresh.exists(other)
    assert np.array_equal(raster(fresh, key), raster(built, key), equal_nan=True)
    World(fresh, AUTHORED, "present", Log(), tiles=[EAST]).ground(EAST)
    assert np.array_equal(raster(fresh, other), raster(built, other), equal_nan=True)
    # A release of one tile, and then of both.
    alone, _, _ = publish(fresh, "present", tiles=[WEST])
    together, _, _ = publish(fresh, "present")
    assert alone.manifest != together.manifest
    assert together.manifest == Reader(built, "present").path


def test_a_junction_at_the_edge_of_a_tile(
    fresh: LayeredStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The track and the road meet 0.4 m from the edge, and each tile owns some of their edges. The
    ground of the two tiles, each built alone, is that of both worked out in one piece."""
    monkeypatch.setitem(synthetic.NODES, 4, (200.4, 105))
    monkeypatch.setitem(synthetic.NODES, 21, (196, 160))
    for tile, body in synthetic.responses().items():
        synthetic.put(fresh.local, synthetic.osm_key(tile), json.dumps(body).encode())
    tiles = (WEST, EAST)
    for tile in tiles:
        World(fresh, AUTHORED, "present", Log(), tiles=[tile]).ground(tile)
    keys = {
        "lines": [way_profiles.centreline_key("present", tile) for tile in tiles],
        "sites": [feature_key("present", "site", tile, "touches") for tile in tiles],
        "shaped": [shaped_key("present", tile) for tile in tiles],
        "decks": [decks.decks_key("present", tile) for tile in tiles],
        "slabs": [decks.slabs_key("present", tile) for tile in tiles],
        "ground": [ground_key(Reconstruction("present", edited=True), tile) for tile in tiles],
    }
    paths = {
        what: {tile: fresh.local_path(key) for tile, key in zip(tiles, each, strict=True)}
        for what, each in keys.items()
    }
    lines = tables.read_all(paths["lines"].values(), tables.Centreline)
    assert {line.owner_tile for line in lines if line.shapes_terrain} == {"SU1040", "SU1540"}
    lines.sort(key=lambda line: (line.way, line.part))
    (patch,) = way_profiles.patches(lines, way_profiles.PROFILES)
    assert (patch.easting, patch.northing) == pytest.approx((415_000.4, 142_155), abs=0.1)
    sites = {
        site.feature: site for site in tables.read_all(paths["sites"].values(), tables.Version)
    }
    shapes = [shape for site in sites.values() for shape in tables.polygons(site.geometry)]
    box = Box.around((414_800, 142_050, 415_200, 142_290))
    closed = decks.fills(tables.read_all(paths["decks"].values(), tables.Deck))
    assert len(closed) == 1
    (slab, _) = tables.read_all(paths["slabs"].values(), tables.Slab)
    found = way_profiles.Smoothed()
    with Mosaic(paths["shaped"]) as shaped, Mosaic(paths["ground"]) as ground:
        apart = ground.read(box)
        shaping = way_profiles.Shaping(shaped, closed, lines, shapes, way_profiles.PROFILES)
        whole = shaping.finished(box, [slab], found)
    assert found.changed > 1000
    for tile in tiles:
        cells, _ = waters.read_cells(fresh.local_path(waters.waters_key("present", tile)))
        assert len(cells) > 500, "the brook is in both"
        whole = waters.carve(whole, box, tile, cells)
    assert np.array_equal(whole.astype(np.float32), apart, equal_nan=True)


def fewer_trees(x: Metres, y: Metres) -> Metres:
    """The surface without the only tree of the southern chunk."""
    metres: Metres = np.where(y < 100, synthetic.ground(x, y), synthetic.surface(x, y))
    return metres


def test_incremental_equals_clean_when_things_are_removed(
    copied: LayeredStore, tmp_path: Path
) -> None:
    """The wood and the footpath go, and so does every tree of one chunk."""
    clean = LayeredStore(LocalStore(tmp_path / "clean"))
    synthetic.mirror(clean.local)
    files = synthetic.authored(tmp_path / "authored")
    for store in (copied, clean):
        edit_osm(store, lambda each: [each.pop(number, None) for number in (9002, 9030)])
        for tile in (WEST, EAST):
            content = synthetic.raster_zip(tile, "FZ_DSM", fewer_trees)
            synthetic.put(store.local, synthetic.dsm_key(tile), content)

    with pytest.raises(IdentityError, match=f"{FOOTPATH} .*is no longer there"):
        publish(copied, "present", files)
    ledger = identity.read_ledger(files.ledger)
    for feature in (FOOTPATH, WOOD):
        ledger = identity.retire(ledger, feature, "gone")
    files.ledger.write_text(ledger.text())

    incremental, made, _ = publish(copied, "present", files)
    assert incremental.manifest == publish(clean, "present", files)[0].manifest
    world = Reader(copied, "present")
    assert world.trees().keys() == {"29,7"}
    # The store still has the chunk's trees. The release does not.
    assert copied.exists(f"{made.build.prefix}/trees/29/6.trees.br")
    digest = world.manifest["redirects"]["hash"]
    assert json.loads(brotli.decompress(world.blob("redirects", digest))) == {
        TRILITHON: {"fate": "split", "into": [*UPRIGHTS, LINTEL]},
        **{feature: {"fate": "gone", "into": []} for feature in (FOOTPATH, WOOD)},
    }


def test_client_fixture_is_what_the_pipeline_makes(built: LayeredStore) -> None:
    def files(root: Path) -> dict[str, bytes]:
        return {
            str(path.relative_to(root)): path.read_bytes()
            for path in root.rglob("*")
            if path.is_file()
        }

    committed, made = files(CLIENT_FIXTURE), files(built.local.root / "public")
    assert committed.keys() == made.keys(), "run tests/bake_client_fixture.py"
    assert committed == made


# Publishing.


def test_only_the_tiles_of_a_world_have_to_be_in_the_ledger(
    fresh: LayeredStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    files = synthetic.authored(tmp_path / "authored")
    files.ledger.unlink()
    place = ["--data-dir", str(fresh.local.root), "identity"]
    written = ["--authored-dir", str(files.root)]
    monkeypatch.setattr(config, "remote_store", lambda: None)
    assert main([*place, "append", "--tile", "SU14SW", *written]) == 0
    some = identity.read_ledger(files.ledger)
    whole = identity.read_ledger(AUTHORED.ledger)
    assert {each.tile for each in some.entries.values()} == {WEST.ea_name}
    assert {name: whole.entries[name] for name in some.entries}.keys() == some.entries.keys()
    # The map has the other tile too, which only matters to a world that has it.
    for tiles, missing in (([WEST], False), ([WEST, EAST], True)):
        world = World(fresh, files, "present", Log(), tiles=tiles)
        found = world.problems(*world.known_features())
        assert any("not in the ledger" in each for each in found) == missing
    assert main([*place, "append", *written]) == 0
    both = identity.read_ledger(files.ledger)
    assert {each.tile for each in both.entries.values()} == {WEST.ea_name, EAST.ea_name}


def test_conflicts_block_publishing_but_not_the_run(copied: LayeredStore, tmp_path: Path) -> None:
    files = synthetic.authored(tmp_path / "authored")
    path = files.root / "overrides" / "names.json"
    overrides = json.loads(path.read_text())
    (written,) = overrides["overrides"]
    overrides["overrides"].append({**written, "feature": "f_0000000000000000"})
    written["digest"] = "0" * 64
    path.write_text(json.dumps(overrides))
    world = World(copied, files, "present", Log())
    world.solids(WEST)
    with pytest.raises(IdentityError) as error:
        world.release()
    assert "names.json#0" in str(error.value) and "the digest is now" in str(error.value)
    assert "names.json#1" in str(error.value) and "no such version" in str(error.value)


@pytest.fixture
def cursus(
    copied: LayeredStore, remote: S3Store, monkeypatch: pytest.MonkeyPatch
) -> Callable[..., int]:
    monkeypatch.setattr(config, "remote_store", lambda: remote)
    place = ["--authored-dir", str(AUTHORED.root)]
    return lambda *arguments: main(["--data-dir", str(copied.local.root), *arguments, *place])


def test_publish_to_a_bucket_and_check_it(
    cursus: Callable[..., int], bucket: FakeS3Client, capsys: pytest.CaptureFixture[str]
) -> None:
    assert cursus("check", "world") == 1
    assert cursus("publish", "world", "--to-bucket", "--local") == 0
    capsys.readouterr()
    assert cursus("check", "world") == 0
    assert "missing   0 files" in capsys.readouterr().out
    types = {
        ".u16.br": "application/octet-stream",
        ".u8.br": "application/octet-stream",
        ".trees.br": "application/octet-stream",
        ".json.br": "application/json",
    }
    seen = set()
    for key, headers in bucket.headers.items():
        suffix = next((each for each in types if key.endswith(each)), None)
        if suffix:
            seen.add(suffix)
            assert headers == {
                "ContentType": types[suffix],
                "ContentEncoding": "br",
                "CacheControl": "public, max-age=31536000, immutable",
            }
    assert seen == types.keys()
    del bucket.objects[next(key for key in bucket.objects if key.endswith(".trees.br"))]
    assert cursus("check", "world") == 1


def test_commands_for_each_stage(
    cursus: Callable[..., int], capsys: pytest.CaptureFixture[str]
) -> None:
    for layer in ("osm", "cover", "canopy"):
        assert cursus("observe", layer) == 0
    for layer in ("features", "graph", "shaped", "decks", "centrelines", "slabs", "ground",
                  "solids", "classes", "trees"):  # fmt: skip
        assert cursus("reconstruct", layer, "--tile", "SU14SE", "--reconstruction", "past") == 0
    assert cursus("bake", "world", "--layer", "vectors", "trees") == 0
    assert cursus("world", "--local") == 0
    assert cursus("identity", "check") == 0
    output = capsys.readouterr().out
    assert ": made:" not in output
    assert "0 problems" in output and "written   0 files" in output


def test_problems_are_explained(
    cursus: Callable[..., int], capsys: pytest.CaptureFixture[str]
) -> None:
    for arguments, message in (
        (["--reconstruction", "future"], "there is past, present"),
        (["--game", "viewer"], "is for bare terrain"),
        (["--tile", "SU04SE"], "no terrain is mirrored for SU04SE"),
    ):
        assert cursus("world", *arguments) == 1
        assert message in capsys.readouterr().err


def test_the_repository_has_usable_authored_files() -> None:
    """The real ones, which no other test reads."""
    files = Authored()
    plan = files.plan("present")
    # Hedges are found in lidar, which each tile has from a year of its own.
    assert set(plan.observations) - {"hedges", "hardstanding"} <= files.pins().keys()
    assert classes.code_of(plan.fallback)
    # These raise if anything is wrong with them.
    files.versions(), files.edits(plan), files.cover(plan), files.shift_areas()
    identity.read_ledger(files.ledger)


def test_what_is_left_out_is_said(copied: LayeredStore) -> None:
    """The tunnel and the overhead line belong to the west tile, which is not here."""
    copied.local.path(synthetic.osm_key(WEST)).unlink()
    told: list[str] = []
    world = World(copied, AUTHORED, "present", Log(), tiles=[EAST], tell=told.append)
    world.graph()
    assert f"left out: 2 observations of {WEST.ea_name}, not mirrored" in told
    assert "proposed: 1" in told
    # Nor can the override of the cottage apply, but that is nothing to settle.
    assert not any("conflict" in line for line in told)


def test_chunks_outside_the_area_are_left_out(
    copied: LayeredStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Ways and buildings at the edge of the area go on past it."""
    read = vectors.read_records

    def past_the_edge(paths: Iterable[Mapping[str, Any]]) -> dict[Chunk, Any]:
        found = read(paths)
        return {**found, Chunk(-2, 5): found[min(found)], Chunk(44, 5): found[min(found)]}

    world = World(copied, AUTHORED, "present", Log(), tiles=[WEST, EAST])
    expected = world.bake_vectors()
    monkeypatch.setattr(vectors, "read_records", past_the_edge)
    told: list[str] = []
    world = World(copied, AUTHORED, "present", Log(), tiles=[WEST, EAST], tell=told.append)
    assert world.bake_vectors() == expected
    assert "2 chunks are left out, as they are outside the area" in told


def test_cover_has_to_be_mirrored_and_pinned(copied: LayeredStore, tmp_path: Path) -> None:
    (page,) = (
        path for path in copied.local.path("source/rpa").rglob("*.json") if "SU14SE" in str(path)
    )
    page.unlink()
    World(copied, AUTHORED, "present", Log(), tiles=[WEST]).classes(WEST)
    with pytest.raises(WorldError, match=r"crops as of 2025, .* not mirrored for SU14SE"):
        World(copied, AUTHORED, "present", Log(), tiles=[EAST]).classes(EAST)
    files = synthetic.authored(tmp_path / "authored")
    (files.root / "sources.json").write_text('{"snapshots": {"osm": "2026-12-01"}}')
    with pytest.raises(WorldError, match="pins no snapshot of monuments"):
        World(copied, files, "present", Log(), tiles=[WEST]).classes(WEST)


def test_only_the_pinned_snapshot_is_read(copied: LayeredStore, tmp_path: Path) -> None:
    files = synthetic.authored(tmp_path / "authored")
    (files.root / "sources.json").write_text('{"snapshots": {"osm": "2026-12-02"}}')
    with pytest.raises(WorldError, match=r"2026-12-02, which sources\.json pins, is not mirrored"):
        World(copied, files, "present", Log()).features()
