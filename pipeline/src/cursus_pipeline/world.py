"""A whole world: every layer of one reconstruction, from mirrored sources to one release.

`World` works out each task from what the earlier ones wrote, and runs whatever it needs first, so
asking for one thing is enough. A task whose result is still good is skipped.

Vector stages cover every source tile that has terrain, because they are cheap and because the ways
of one tile shape the ground of the next. Raster stages and the release cover the tiles asked for.
"""

import json
from collections import defaultdict
from collections.abc import Callable, Collection, Iterable, Mapping
from functools import cached_property
from typing import Any

import brotli

from cursus_pipeline import (
    backdrop,
    backdrop_cover,
    bareness,
    barriers,
    classes,
    decks,
    gardens,
    geofabrik,
    greenness,
    hardstanding,
    hedges,
    heights,
    heritage,
    historic_england,
    identity,
    observe_heritage,
    place_names,
    plots,
    power,
    registration,
    sentinel2,
    slabs,
    solids,
    species_map,
    surroundings,
    tables,
    thing_families,
    things,
    trees,
    vectors,
    water_courses,
    waters,
    way_widths,
    wires,
)
from cursus_pipeline.authored import Authored, Cover, Plan, TerrainEdit
from cursus_pipeline.canopy import canopy_key, canopy_task, surface_surveys
from cursus_pipeline.classes import Evidence
from cursus_pipeline.ea_lidar import Survey
from cursus_pipeline.errors import CursusError
from cursus_pipeline.heights import TileId
from cursus_pipeline.identity import IdentityError, Known, Ledger, read_ledger
from cursus_pipeline.mending import mend_task, mended_key
from cursus_pipeline.observe_cover import COVER_LAYERS, mirrored_pages
from cursus_pipeline.observe_cover import observe_task as cover_task
from cursus_pipeline.observe_heritage import MONUMENTS
from cursus_pipeline.observe_osm import LAYER, absence, mirrored, observe_task, table_key
from cursus_pipeline.osm_elements import elements_task
from cursus_pipeline.publish import BLOB, CLASS_BLOB, JSON_BLOB, TREE_BLOB, Release, lay_out
from cursus_pipeline.rasters import Mosaic
from cursus_pipeline.review import Review, compare
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.tables import (
    KINDS,
    Deck,
    GraphEdge,
    Observation,
    Slab,
    Version,
    polygons,
    read,
    read_trees,
)
from cursus_pipeline.tasks import Result, Task, TaskContext, completed, run_task
from cursus_pipeline.terrain import (
    Build,
    Reconstruction,
    Report,
    TerrainError,
    coverage_key,
    measured_key,
    plan_bake,
    surveys,
    tile_of,
)
from cursus_pipeline.terrain import observe_task as terrain_task
from cursus_pipeline.terrain_edits import near, shape_task
from cursus_pipeline.tiles import Tile
from cursus_pipeline.vectors import Chunk
from cursus_pipeline.versions import choose, feature_key, features_task, report_key
from cursus_pipeline.way_profiles import PROFILES, centreline_task, ground_task
from cursus_pipeline.waygraph import graph_key, graph_task

GAME = "patch"
# The viewer at this name only reads version 0, which `cursus terrain` publishes.
BARE_GAME = "viewer"


class WorldError(CursusError):
    """A world cannot be built or published as things are."""


class World:
    """One reconstruction of some source tiles, built for a game and style.

    With `make` off nothing is run: whatever is out of date is an error instead.
    """

    def __init__(
        self,
        store: LayeredStore,
        authored: Authored,
        reconstruction: str,
        report: Report,
        *,
        tell: Callable[[str], object] = lambda _: None,
        tiles: Collection[Tile] | None = None,
        game: str = GAME,
        style: str = "plain",
        make: bool = True,
        force: bool = False,
        verify: bool = False,
    ) -> None:
        if game == BARE_GAME:
            raise WorldError(f"{game} is for bare terrain: see `cursus terrain`")
        self.store = store
        self.authored = authored
        self.plan: Plan = authored.plan(reconstruction)
        self.build = Build(Reconstruction(reconstruction, edited=True), game, style)
        self._report = report
        # Called with what a person should know of each result, one line at a time.
        self._tell = tell
        self._make, self._force, self._verify = make, force, verify
        # Every task looked at so far, by label.
        self.tasks: dict[str, Task] = {}
        self._results: dict[str, Result] = {}
        # Pages of each layer of cover, by tile.
        self._cover_pages: dict[str, dict[Tile, list[str]]] = {}
        # Pages of each of Historic England's layers, which are for the whole area.
        self._heritage_pages: dict[str, list[str]] = {}
        # The pinned snapshot of images for each layer, and what each tile needs of it.
        self._mirrored_images: dict[str, tuple[str, dict[Tile, dict[str, str]]]] = {}

        self.surveys: dict[Tile, Survey] = surveys(store)
        if not self.surveys:
            raise TerrainError("no terrain is mirrored yet: see `cursus ingest ea-lidar`")
        self.tiles = sorted(self.surveys if tiles is None else set(tiles))
        self._need(self.surveys, "terrain", "ea-lidar --product dtm")
        self.surfaces = surface_surveys(store, self.surveys)
        pin = authored.pins().get(LAYER)
        if pin is None:
            raise WorldError(f"sources.json pins no snapshot of {LAYER}")
        self.snapshot = pin
        self.mapped = mirrored(store, pin, sorted(self.surveys))

    def _need(self, available: Collection[Tile], what: str, source: str) -> None:
        if missing := [tile.os_name for tile in self.tiles if tile not in available]:
            raise WorldError(
                f"no {what} is mirrored for {', '.join(missing)}: see `cursus ingest {source}`"
            )

    def _run(self, label: str, task: Task) -> Result:
        """Run a task, unless this has already been done or its result is still good."""
        if label in self._results:
            return self._results[label]
        self.tasks[label] = task
        rerun = self._make and (self._force or self._verify)
        result = None if rerun else completed(task, self.store)
        if result is None:
            if not self._make:
                raise WorldError(f"{label} is out of date: run `cursus world` again")
            result = run_task(task, self.store, force=self._force, verify=self._verify)
        self._results[label] = result
        self._report(label, result)
        for line in notices(result.record["details"]):
            self._tell(line)
        return result

    # Observe.

    def observe_terrain(self, tile: Tile) -> None:
        self._run(f"observe terrain {tile.os_name}", terrain_task(self.surveys[tile]))

    def observe_canopy(self, tile: Tile) -> None:
        self.observe_terrain(tile)
        task = canopy_task(self.surveys[tile], self.surfaces[tile])
        self._run(f"observe canopy {tile.os_name}", task)

    def observe_osm(self, snapshot: str | None = None) -> list[Tile]:
        """Observe OpenStreetMap, wherever the pinned snapshot, or another one, has been mirrored.
        Gives the tiles that have it."""
        pinned = snapshot in (None, self.snapshot)
        snapshot = snapshot or self.snapshot
        mapped = self.mapped if pinned else mirrored(self.store, snapshot, sorted(self.surveys))
        missing = [tile for tile in self.tiles if tile not in mapped]
        if missing and (pinned or not mapped):
            which = ", which sources.json pins," if pinned else ""
            raise WorldError(
                f"OpenStreetMap as of {snapshot}{which} is not mirrored "
                f"for {', '.join(tile.os_name for tile in missing)}: "
                f"{absence(self.store, snapshot, missing[0])}"
            )
        if geofabrik.is_extract(snapshot):
            self._run(f"cut the OpenStreetMap extract of {snapshot}", elements_task(snapshot))
        names = {tile.ea_name for tile in mapped}
        for tile in mapped:
            label = f"observe osm {tile.os_name}" + ("" if pinned else f" as of {snapshot}")
            if label in self._results:
                continue
            result = self._run(label, observe_task(snapshot, tile, mapped))
            for owner, found in result.record["details"]["elsewhere"].items():
                if owner not in names:
                    self._tell(f"left out: {len(found)} observations of {owner}, not mirrored")
        return mapped

    def observe_cover(self, name: str) -> str:
        """Observe one of the layers that say what covers the ground. Gives its snapshot."""
        pin = self.authored.pins().get(name)
        if pin is None:
            raise WorldError(f"sources.json pins no snapshot of {name}")
        layer = COVER_LAYERS[name]
        if name not in self._cover_pages:
            self._cover_pages[name] = mirrored_pages(self.store, layer, pin, self.surveys)
        pages = self._cover_pages[name]
        if missing := [tile for tile in self.tiles if tile not in pages]:
            raise WorldError(
                f"{name} as of {pin}, which sources.json pins, is not mirrored for "
                f"{', '.join(tile.os_name for tile in missing)}: there is nothing in "
                f"{', '.join(layer.places(pin, missing[0]))}"
            )
        for tile in self.tiles:
            self._run(f"observe {name} {tile.os_name}", cover_task(layer, pin, tile, pages))
        return pin

    def observe_covers(self) -> None:
        """Observe every layer of cover that the reconstruction admits."""
        for name in self.plan.observations:
            if name in COVER_LAYERS:
                self.observe_cover(name)
        if bareness.LAYER in self.plan.observations:
            for tile in self.tiles:
                self.observe_bareness([tile], tile)
        for tile in self.tiles:
            self.observe_leaves(tile)

    def observe_hedges(self) -> dict[Tile, str]:
        """Find the hedges of every tile that has a surface model, if the reconstruction admits
        them. Gives the keys. Like all features, they are made for the whole area at once."""
        if hedges.LAYER not in self.plan.observations:
            return {}
        found = {}
        mapped = self.observe_osm()
        for tile in sorted(set(self.surfaces) & set(mapped)):
            around = {each: self.surveys[each] for each in trees.near(tile, self.surfaces)}
            for each in sorted(around):
                self.observe_canopy(each)
            osm = table_key(LAYER, self.snapshot, tile, "touches")
            task = hedges.observe_task(tile, around, osm, self.snapshot)
            self._run(f"observe {hedges.LAYER} {tile.os_name}", task)
            found[tile] = hedges.observations_key(self.snapshot, tile)
        return found

    def observe_heritage(self, name: str) -> dict[Tile, str]:
        """Observe one of Historic England's layers, wherever OpenStreetMap is mirrored. Gives the
        keys of the tables of what touches each tile."""
        layer, pin = observe_heritage.LAYERS[name], self._pin(name)
        if name not in self._heritage_pages:
            self._heritage_pages[name] = observe_heritage.mirrored(self.store, layer, pin)
        if not (pages := self._heritage_pages[name]):
            raise WorldError(
                f"{name} as of {pin}, which sources.json pins, is not mirrored: there is nothing "
                f"in {layer.source.place(pin)} (see `cursus ingest {historic_england.TASK_NAME}`)"
            )
        for tile in self.mapped:
            task = observe_heritage.observe_task(layer, pin, tile, pages)
            self._run(f"observe {name} {tile.os_name}", task)
        return {tile: table_key(name, pin, tile, "touches") for tile in self.mapped}

    def _scheduled(self) -> dict[Tile, str]:
        """Tables of scheduled monuments, whose ground no way may shape, if the plan admits them."""
        admitted = MONUMENTS in self.plan.observations
        return self.observe_heritage(MONUMENTS) if admitted else {}

    def _images(self, layer: str) -> tuple[str, dict[Tile, dict[str, str]]]:
        """The snapshot of satellite images that is pinned for a layer, and what each tile needs of
        it."""
        if layer not in self._mirrored_images:
            pin = self._pin(layer)
            if pin not in sentinel2.SNAPSHOTS:
                known = ", ".join(sentinel2.SNAPSHOTS)
                raise WorldError(f"{layer} has no snapshot {pin}: there is {known}")
            found = sentinel2.mirrored(self.store, pin, self.surveys, bareness.MARGIN)
            self._mirrored_images[layer] = pin, found
        return self._mirrored_images[layer]

    def _pin(self, layer: str) -> str:
        pin = self.authored.pins().get(layer)
        if pin is None:
            raise WorldError(f"sources.json pins no snapshot of {layer}")
        return pin

    def _need_images(self, layer: str, needed: Tile) -> tuple[str, dict[Tile, dict[str, str]]]:
        pin, images = self._images(layer)
        if needed not in images:
            raise WorldError(
                f"{layer} as of {pin}, which sources.json pins, is not mirrored for "
                f"{needed.os_name}: see `cursus ingest {sentinel2.TASK_NAME}`"
            )
        return pin, images

    def observe_leaves(self, tile: Tile) -> trees.Leaves | None:
        """Observe what tells the kinds of a tile's trees, as far as the reconstruction admits it.
        Gives the keys."""
        if species_map.LAYER not in self.plan.observations:
            return None
        pin = self._pin(species_map.LAYER)
        if not species_map.mirrored(self.store, pin):
            raise WorldError(
                f"{species_map.LAYER} as of {pin}, which sources.json pins, is not mirrored: see "
                f"`cursus ingest {species_map.TASK_NAME}`"
            )
        task = species_map.observe_task(pin, tile)
        self._run(f"observe {species_map.LAYER} {tile.os_name}", task)
        species, green, osm = species_map.species_key(pin, tile), None, None
        if greenness.LAYER in self.plan.observations:
            pin, images = self._need_images(greenness.LAYER, tile)
            task = greenness.observe_task(pin, tile, images[tile], bareness.MARGIN)
            self._run(f"observe {greenness.LAYER} {tile.os_name}", task)
            green = greenness.greenness_key(pin, tile)
        if LAYER in self.plan.observations:
            self.observe_osm()
            osm = table_key(LAYER, self.snapshot, tile, "touches")
        return trees.Leaves(species, green, osm)

    def observe_bareness(self, tiles: Iterable[Tile], needed: Tile) -> dict[Tile, str]:
        """Observe how bare some tiles are. Only the one being built has to have images. Gives the
        keys of the rasters."""
        pin, images = self._need_images(bareness.LAYER, needed)
        mapped, found = self.observe_osm(), {}
        for tile in sorted(each for each in tiles if each in images and each in mapped):
            osm = table_key(LAYER, self.snapshot, tile, "touches")
            task = bareness.observe_task(pin, tile, images[tile], osm)
            self._run(f"observe {bareness.LAYER} {tile.os_name}", task)
            found[tile] = bareness.bareness_key(pin, tile)
        return found

    def propose_shifts(self, tile: Tile) -> dict[str, Any]:
        """Fit OpenStreetMap's buildings to the lidar of a tile, and propose areas to shift."""
        self.observe_osm()
        surface = self._canopies([tile], tile)
        buildings, near = (
            [
                row
                for row in self._observations(self.snapshot, [tile], table)
                if row.role == "building"
            ]
            for table in ("observations", "touches")
        )
        paths = {each: self.store.local_path(canopy_key(it)) for each, it in surface.items()}
        with Mosaic(paths) as canopy:
            fits = list(registration.fit_buildings(buildings, near, canopy))
        return registration.propose(
            fits,
            len(buildings),
            LAYER,
            self.snapshot,
            self.surveys[tile].year,
            self.authored.shift_areas(),
        )

    def propose_singles(self, tile: Tile) -> list[dict[str, Any]]:
        """Shifts for the buildings of a tile that are still plainly out of place where they are."""
        self.features()
        surface = self._canopies([tile], tile)
        near = self._features("building", tile, "touches")
        owned = {each.feature for each in self._features("building", tile, "features")}
        mapped = {
            each.obs_id: each
            for each in self._observations(self.snapshot, self.mapped, "observations")
        }
        roads = [
            each.geometry.buffer(way_widths.width_of(each) / 2, cap_style="flat")
            for each in self._features("way", tile, "touches")
            if each.class_ != "way.path" and not each.attrs.get("tunnel")
        ]
        found = []
        paths = {each: self.store.local_path(canopy_key(it)) for each, it in surface.items()}
        with Mosaic(paths) as canopy:
            for single in registration.singles(near, owned, roads, canopy):
                version, east, north, before, after = single
                row = mapped.get(version.evidence[0])
                if row is None:
                    continue
                # From where the source has it, whatever shift it has now.
                at, was = version.geometry.bounds, row.geometry.bounds
                found.append(
                    {
                        "feature": version.feature,
                        "layer": LAYER,
                        "east": round(at[0] - was[0] + east, 2) + 0.0,
                        "north": round(at[1] - was[1] + north, 2) + 0.0,
                        "fit": {
                            "before": round(before, 3),
                            "after": round(after, 3),
                            "snapshot": self.snapshot,
                            "survey": self.surveys[tile].year,
                        },
                    }
                )
        return found

    def _cover_tables(self, names: Collection[str], tile: Tile) -> dict[str, str]:
        """Keys of the `touches` tables of some layers, out of those that the plan admits."""
        return {
            name: table_key(name, self.observe_cover(name), tile, "touches")
            for name in self.plan.observations
            if name in names and name in COVER_LAYERS
        }

    # Reconstruct.

    def features(self) -> None:
        observed = {}
        # OpenStreetMap and the scheduled monuments give features an identity that lasts. The
        # others add to them.
        if LAYER in self.plan.observations:
            self.observe_osm()
            observed[LAYER] = (self.snapshot, self.mapped)
        for name in observe_heritage.LAYERS:
            if name in self.plan.observations:
                self.observe_heritage(name)
                observed[name] = (self._pin(name), self.mapped)
        task = features_task(
            self.plan, self.authored, sorted(self.surveys), observed, self.observe_hedges()
        )
        self._run(f"features {self.plan.name}", task)

    def graph(self) -> None:
        self.features()
        self._run(f"graph {self.plan.name}", graph_task(self.plan.name, sorted(self.surveys)))

    @cached_property
    def _edits(self) -> list[TerrainEdit]:
        return self.authored.edits(self.plan)

    @cached_property
    def _cover(self) -> list[Cover]:
        return self.authored.cover(self.plan)

    def shaped(self, tile: Tile) -> None:
        """Terrain after restorations and landforms."""
        task = shape_task(self.plan.name, tile, self._edits, self._terrain)
        for source in self.surveys:
            if source.ea_name.lower() in task.inputs:
                self.mended(source)
        self._run(f"shaped {tile.os_name}", task)

    @cached_property
    def _mends(self) -> bool:
        """Whether the reconstruction admits what shows the feet of trees in the terrain."""
        return self.plan.producers["vegetation"] == "detected" and LAYER in self.plan.observations

    @cached_property
    def _terrain(self) -> dict[Tile, str]:
        """The key of the terrain that the reconstruction starts from, for each tile."""
        return {
            tile: mended_key(self.plan.name, tile)
            if self._mends and tile in self.surfaces and tile in self.mapped
            else measured_key(survey)
            for tile, survey in self.surveys.items()
        }

    def mended(self, tile: Tile) -> None:
        """The measured terrain without the feet of trees, if the reconstruction can tell them."""
        self.observe_terrain(tile)
        if self._terrain[tile] == measured_key(self.surveys[tile]):
            return
        around = sorted(trees.near(tile, self.surveys))
        for each in around:
            self.observe_terrain(each)
        canopies = [each for each in around if each in self.surfaces]
        for each in canopies:
            self.observe_canopy(each)
        self.observe_osm()
        rows = {"osm": table_key(LAYER, self.snapshot, tile, "touches")}
        if scheduled := self._scheduled().get(tile):
            rows["monuments"] = scheduled
        task = mend_task(
            self.plan.name,
            tile,
            {each: measured_key(self.surveys[each]) for each in around},
            {each: canopy_key(self.surveys[each]) for each in canopies},
            rows,
        )
        self._run(f"mended {tile.os_name}", task)

    def decks(self, tile: Tile) -> None:
        """Gaps under the ways of a tile, and what closes them."""
        self.shaped(tile)
        self.features()
        roads = decks.stretches(tile, self._features("way", tile, "touches"))
        sources = {tile} | near(self.surveys, roads, decks.REACH)
        for source in sorted(sources):
            self.shaped(source)
        canopies = {}
        if self.plan.producers["decks"] == "measured":
            canopies = {each: self.surveys[each] for each in sorted(sources & set(self.surfaces))}
            for source in canopies:
                self.observe_canopy(source)
        owners = decks.neighbours(tile, self.surveys)
        water = {}
        if LAYER in self.plan.observations:
            mapped = [each for each in owners if each in self.mapped]
            water = {each: table_key(LAYER, self.snapshot, each, "touches") for each in mapped}
        task = decks.decks_task(
            self.plan.name, tile, sources, owners, canopies, PROFILES.widths, water
        )
        self._run(f"decks {tile.os_name}", task)

    def centrelines(self, tile: Tile) -> None:
        self.graph()
        edges = self._table(graph_key(self.plan.name, "edges", tile), GraphEdge)
        sources = near(self.surveys, [each.geometry for each in edges], PROFILES.radius + 1)
        for source in sorted(sources):
            self.decks(source)
        task = centreline_task(self.plan.name, tile, sources)
        self._run(f"centrelines {tile.os_name}", task)

    def _owners(self, tile: Tile) -> list[Tile]:
        """The tiles whose ways come near one, whose centrelines this finishes."""
        names = {way.owner_tile for way in self._features("way", tile, "touches")}
        owners = [each for each in sorted(self.surveys) if each.ea_name in names]
        for owner in owners:
            self.centrelines(owner)
        return owners

    def courses(self) -> str | None:
        """Where the water runs and how high it is, for the whole area, if the reconstruction admits
        what maps it. Gives the key."""
        if LAYER not in self.plan.observations:
            return None
        mapped = {
            f"{LAYER}_{tile.ea_name.lower()}": table_key(LAYER, self.snapshot, tile, "touches")
            for tile in self.observe_osm()
        }
        if "landcover" in self.plan.observations:
            for tile in self.tiles:
                keys = self._cover_tables(("landcover",), tile)
                mapped |= {f"{name}_{tile.ea_name.lower()}": key for name, key in keys.items()}
        for tile in self.surveys:
            self.shaped(tile)
        task = water_courses.courses_task(self.plan.name, sorted(self.surveys), mapped)
        self._run(f"courses of water {self.plan.name}", task)
        return water_courses.courses_key(self.plan.name)

    def waters(self, tile: Tile) -> str | None:
        """The samples of a tile that are water or beside it. Gives the key."""
        if self.courses() is None:
            return None
        self.slabs(tile)
        self._run(f"water {tile.os_name}", waters.waters_task(self.plan.name, tile))
        return waters.waters_key(self.plan.name, tile)

    def slabs(self, tile: Tile) -> list[Slab]:
        """The finished surfaces of the decks that touch a tile."""
        self.decks(tile)
        courses = self.courses()
        found = self._table(decks.decks_key(self.plan.name, tile), Deck)
        outlines = [deck.outline for deck in found if deck.treatment == "deck" and deck.outline]
        if courses:
            outlines += [
                way.geometry.buffer(slabs.SLABS.astray)
                for way in self._features("way", tile, "touches")
                if way.attrs.get("bridge")
            ]
        # With room for the samples around them.
        around = near(self.surveys, outlines, 2 + slabs.MARGIN)
        owners: set[Tile] = set()
        for each in sorted(around):
            self.decks(each)
            owners |= set(self._owners(each))
        task = slabs.slabs_task(
            self.plan.name, tile, around, owners, monuments=self._scheduled(), waters=courses
        )
        self._run(f"slabs {tile.os_name}", task)
        return self._table(decks.slabs_key(self.plan.name, tile), Slab)

    def ground(self, tile: Tile) -> None:
        """Finished terrain."""
        self.slabs(tile)
        owners = self._owners(tile)
        scheduled = self._scheduled().get(tile)
        water = self.waters(tile)
        task = ground_task(self.plan.name, tile, owners, monuments=scheduled, water=water)
        self._run(f"ground {tile.os_name}", task)

    def solids(self, tile: Tile) -> None:
        self.features()
        shapes = [
            polygon
            for kind in ("building", "site")
            for each in self._features(kind, tile, "features")
            if kind == "building" or each.class_ in solids.STANDING
            for polygon in polygons(each.geometry)
        ]
        sources = near(self.surveys, shapes, 2)
        for source in sorted(sources):
            self.ground(source)
        canopies = {}
        if self.plan.producers["buildings"] == "measured":
            canopies = self._canopies(sources, tile)
        task = solids.solids_task(self.plan.name, tile, sources, canopies)
        self._run(f"solids {tile.os_name}", task)

    def barriers(self, tile: Tile) -> None:
        """The hedges, fences and walls of a tile, on the finished ground."""
        self.features()
        lines = [each.geometry for each in self._features("barrier", tile, "features")]
        sources = near(self.surveys, lines, 2) | {tile}
        for source in sorted(sources):
            self.ground(source)
        canopies = {}
        if hedges.LAYER in self.plan.observations:
            canopies = {each: self.surveys[each] for each in sources if each in self.surfaces}
            for source in sorted(canopies):
                self.observe_canopy(source)
        task = barriers.barriers_task(self.plan.name, tile, sources, canopies)
        self._run(f"barriers {tile.os_name}", task)

    @cached_property
    def _furnished(self) -> bool:
        """Whether the reconstruction has things, which are only known from what is there today."""
        return LAYER in self.plan.observations

    def things(self, tile: Tile) -> None:
        """Gates, pylons and other single objects of a tile, on the finished ground."""
        if not self._furnished:
            return
        self.barriers(tile)
        self.wires(tile)
        mine = [
            each.geometry
            for kind in ("barrier", "thing")
            for each in self._features(kind, tile, "features")
            if things.class_of(each)
        ]
        # With room to look down a slope.
        sources = near(self.surveys, mine, thing_families.REACH) | {tile}
        for source in sorted(sources):
            self.ground(source)
        canopies = {each: self.surveys[each] for each in sources if each in self.surfaces}
        for source in sorted(canopies):
            self.observe_canopy(source)
        osm = table_key(LAYER, self.snapshot, tile, "touches") if tile in self.mapped else None
        task = things.things_task(
            self.plan.name,
            tile,
            sources,
            canopies,
            osm,
            held=wires.wires_key(self.plan.name, tile, "supports"),
        )
        self._run(f"things {tile.os_name}", task)

    def wires(self, tile: Tile) -> None:
        """The overhead lines of a tile, hung on its pylons and poles."""
        if not self._furnished:
            return
        self.features()
        lines = self._features("line", tile, "touches")
        standing = [
            each.geometry
            for each in self._features("thing", tile, "features")
            if each.class_ in power.SUPPORTS
        ]
        parts = [wires.near_part(each, tile) for each in lines]
        reached = [*standing, *(each for each in parts if not each.is_empty)]
        # A pylon can be some metres from where it is mapped.
        sources = near(self.surveys, reached, 2 * power.OPTIONS.widest) | {tile}
        for source in sorted(sources):
            self.ground(source)
        canopies = {each: self.surveys[each] for each in sources if each in self.surfaces}
        for source in sorted(canopies):
            self.observe_canopy(source)
        passing = near(self.surveys, [each.geometry for each in lines], 0)
        task = wires.wires_task(self.plan.name, tile, sources, passing, canopies)
        self._run(f"wires {tile.os_name}", task)

    @cached_property
    def _plotted(self) -> bool:
        """Whether the reconstruction has plots around its buildings, which are made out of what is
        seen and mapped today."""
        return {hardstanding.LAYER, LAYER} <= set(self.plan.observations)

    def observe_hardstanding(self, tile: Tile) -> dict[Tile, str]:
        """Find the hard ground of a tile and its neighbours. Gives the keys, for those that have
        what it takes."""
        found = {}
        for each in sorted(trees.near(tile, set(self.surfaces) & set(self.mapped))):
            if (survey := self._intensity.get(each)) is None:
                continue
            self.observe_canopy(each)
            osm = table_key(LAYER, self.snapshot, each, "touches")
            task = hardstanding.observe_task(survey, self.surveys[each], osm, self.snapshot)
            self._run(f"observe {hardstanding.LAYER} {each.os_name}", task)
            found[each] = hardstanding.observations_key(self.snapshot, each)
        return found

    @cached_property
    def _intensity(self) -> dict[Tile, Survey]:
        return hardstanding.intensity_surveys(self.store, self.surveys)

    def plots(self, tile: Tile) -> dict[Tile, str]:
        """The plots of the buildings of a tile and its neighbours, as far as they are mapped. Gives
        the keys of the tables of yards."""
        if not self._plotted:
            return {}
        self.observe_osm()
        self.features()
        found = {}
        for each in sorted(trees.near(tile, self.mapped)):
            osm = table_key(LAYER, self.snapshot, each, "touches")
            hard = self.observe_hardstanding(each)
            canopies = {it: self.surveys[it] for it in trees.near(each, self.surfaces)}
            for it in sorted(canopies):
                self.observe_canopy(it)
            self._run(
                f"plots {each.os_name}", plots.plots_task(self.plan.name, each, osm, hard, canopies)
            )
            found[each] = plots.plots_key(self.plan.name, each, "yards")
        return found

    def gardens(self, tile: Tile) -> None:
        """The boundaries of the plots of a tile, on the finished ground."""
        if not self.plots(tile):
            return
        self.barriers(tile)
        hems = self._table(plots.plots_key(self.plan.name, tile, "hems"), tables.Hem)
        sources = near(self.surveys, [each.geometry for each in hems], 2) | {tile}
        for source in sorted(sources):
            self.ground(source)
        self._run(f"gardens {tile.os_name}", gardens.gardens_task(self.plan.name, tile, sources))

    def classes(self, tile: Tile) -> None:
        self.ground(tile)
        cover, observed = self._cover, {}
        if self.plan.producers["classes"] == "classified":
            cover, observed = [], self._cover_tables(classes.OBSERVED, tile)
            if LAYER in self.plan.observations:
                observed[LAYER] = table_key(LAYER, self.snapshot, tile, "touches")
        evidence = self._worn(tile) if bareness.LAYER in self.plan.observations else None
        water = self.waters(tile)
        task = classes.classes_task(
            self.plan, tile, cover, observed, evidence, water=water, plots=self.plots(tile)
        )
        self._run(f"classes {tile.os_name}", task)

    def _worn(self, tile: Tile) -> Evidence:
        """Everything that says what is worn bare in a tile, from it and its neighbours."""
        around = sorted(trees.near(tile, self.surveys))
        for each in around:
            self.observe_terrain(each)
        return Evidence(
            shares=self.observe_bareness(around, tile),
            ways={each: feature_key(self.plan.name, "way", each, "touches") for each in around},
            terrain={each: measured_key(self.surveys[each]) for each in around},
        )

    def trees(self, tile: Tile) -> None:
        self.ground(tile)
        canopies, cover, woods, leaves, mapped = {}, self._cover, None, None, None
        if self.plan.producers["vegetation"] == "detected":
            canopies, cover = self._canopies(trees.near(tile, self.surveys), tile), []
            woods = self._cover_tables(("woods_nfi",), tile).get("woods_nfi")
            leaves = self.observe_leaves(tile)
            self.classes(tile)
            if LAYER in self.plan.observations:
                mapped = table_key(LAYER, self.snapshot, tile, "touches")
        task = trees.trees_task(self.plan, tile, canopies, cover, woods, leaves, mapped)
        self._run(f"trees {tile.os_name}", task)

    def _canopies(self, tiles: Iterable[Tile], needed: Tile) -> dict[Tile, Survey]:
        """Observe the canopy of some tiles. Only the one being built has to have it."""
        if needed not in self.surfaces:
            raise WorldError(
                f"no surface model from {self.surveys[needed].year} is mirrored for "
                f"{needed.os_name}: see `cursus ingest ea-lidar --product dsm`"
            )
        found = {tile: self.surveys[tile] for tile in sorted(tiles) if tile in self.surfaces}
        for tile in found:
            self.observe_canopy(tile)
        return found

    def _table[Row](self, key: str, row: type[Row]) -> list[Row]:
        return read(self.store.local_path(key), row)

    def _features(self, kind: str, tile: Tile, table: str) -> list[Version]:
        return self._table(feature_key(self.plan.name, kind, tile, table), Version)

    # Bake.

    def _covered(self, key: Callable[[Tile], str]) -> dict[Tile, list[TileId]]:
        found = {}
        for tile in self.tiles:
            with self.store.open(key(tile)) as stream:
                found[tile] = [TileId(*each) for each in json.load(stream)]
        return found

    def bake_heights(self) -> dict[str, str]:
        """Bake a layer, and give the hash of each of its files by store key."""
        for tile in self.tiles:
            self.ground(tile)
        covered = self._covered(lambda tile: coverage_key(self.build.reconstruction, tile))
        plan = plan_bake(self.build, covered)
        tasks = {f"bake block {block.x},{block.y}": task for block, task in plan.blocks.items()}
        if plan.coarse:
            tasks["bake levels above the blocks"] = plan.coarse
        return self._bake(tasks)

    def bake_classes(self) -> dict[str, str]:
        for tile in self.tiles:
            self.classes(tile)
        covered = self._covered(lambda tile: classes.class_keys(self.plan.name, tile)["coverage"])
        return self._bake(classes.plan_classes(self.build, covered))

    def bake_vectors(self) -> dict[str, str]:
        members: dict[Chunk, set[Tile]] = defaultdict(set)
        # The tiles of this world that the decks in a chunk are on, as they have its classes.
        decked: dict[Chunk, set[Tile]] = defaultdict(set)
        for tile in self.tiles:
            self.solids(tile)
            self.centrelines(tile)
            self.barriers(tile)
            self.gardens(tile)
            self.things(tile)
            keys = vectors.vector_sources(self.plan.name, tile, self._plotted, self._furnished)
            paths = {name: self.store.local_path(key) for name, key in keys.items()}
            for chunk in vectors.read_records([paths]):
                members[chunk].add(tile)
            for slab in self.slabs(tile):
                for chunk in vectors.chunks_of(slab.geometry):
                    decked[chunk] |= {tile, *near(self.tiles, [slab.geometry], 2 + slabs.MARGIN)}
        for tile in sorted({tile for tiles in decked.values() for tile in tiles}):
            self.classes(tile)
        # The tiles of this world with water in each chunk.
        wet: dict[Chunk, set[Tile]] = defaultdict(set)
        for tile in self.tiles:
            if key := self.waters(tile):
                for chunk in vectors.water_chunks(tile, self.store.local_path(key)):
                    wet[chunk].add(tile)
        members = self._published(members)
        decked = defaultdict(
            set, {chunk: tiles for chunk, tiles in decked.items() if chunk.published}
        )
        return self._bake(
            {
                f"bake vectors {chunk.x},{chunk.y}": vectors.vectors_task(
                    self.build,
                    chunk,
                    members.get(chunk, set()),
                    decked.get(chunk, ()),
                    wet.get(chunk, ()),
                    self._plotted,
                    self._furnished,
                )
                for chunk in sorted({*members, *decked, *wet})
            }
        )

    def bake_trees(self) -> dict[str, str]:
        members: dict[Chunk, set[Tile]] = defaultdict(set)
        for tile in self.tiles:
            self.trees(tile)
            path = self.store.local_path(trees.trees_key(self.plan.name, tile))
            for chunk in vectors.tree_chunks(read_trees(path)):
                members[chunk].add(tile)
        members = self._published(members)
        return self._bake(
            {
                f"bake trees {chunk.x},{chunk.y}": vectors.trees_chunk_task(
                    self.build, chunk, owners
                )
                for chunk, owners in sorted(members.items())
            }
        )

    def _published(self, members: Mapping[Chunk, set[Tile]]) -> dict[Chunk, set[Tile]]:
        """Without the chunks past the edge of the area, where ways and buildings can go on."""
        found = {chunk: tiles for chunk, tiles in members.items() if chunk.published}
        if left := len(members) - len(found):
            self._tell(f"{left} chunks are left out, as they are outside the area")
        return found

    def bake_backdrop(self) -> dict[str, str]:
        """Empty if OS Terrain 50 is not mirrored, as a world need not have a backdrop."""
        if not backdrop.mirrored(self.store):
            return {}
        for tile in backdrop.edge_tiles(self.tiles):
            self.ground(tile)
        *earlier, last = backdrop.plan(self.build, self.tiles).items()
        for label, task in earlier:
            self._run(label, task)
        return self._bake(dict([last]))

    def bake_backdrop_cover(self) -> dict[str, str]:
        """Empty if there is no backdrop, or if the reconstruction does not admit the map or has one
        of no more than the area."""
        if not (
            backdrop.mirrored(self.store)
            and LAYER in self.plan.observations
            and geofabrik.is_extract(self.snapshot)
        ):
            return {}
        self._run(
            f"cut the surroundings out of the OpenStreetMap extract of {self.snapshot}",
            surroundings.surroundings_task(self.snapshot, backdrop.LAND_BOUNDS),
        )
        for tile in backdrop.edge_tiles(self.tiles):
            self.classes(tile)
        task = backdrop_cover.bake_task(self.build, self.tiles, self.snapshot)
        return self._bake({"bake the cover of the backdrop": task})

    def bake_places(self) -> dict[str, str]:
        """Empty if the reconstruction does not admit the map, or has one of no more than the
        area."""
        if LAYER not in self.plan.observations or not geofabrik.is_extract(self.snapshot):
            return {}
        self._run(
            f"cut the names of places out of the OpenStreetMap extract of {self.snapshot}",
            place_names.names_task(self.snapshot, backdrop.LAND_BOUNDS),
        )
        self.observe_osm()
        mapped = {
            tile: table_key(LAYER, self.snapshot, tile, "touches")
            for tile in self.tiles
            if tile in self.mapped
        }
        task = place_names.bake_task(self.build, self.tiles, self.snapshot, mapped)
        return self._bake({"bake the names of places": task})

    def bake_redirects(self) -> dict[str, str]:
        return self._bake({"bake redirects": redirects_task(self.build, self.authored)})

    def _bake(self, tasks: Mapping[str, Task]) -> dict[str, str]:
        return {
            key: entry["sha256"]
            for label, task in tasks.items()
            for key, entry in self._run(label, task).record["outputs"].items()
        }

    # Publish.

    def _observations(self, snapshot: str, tiles: Iterable[Tile], table: str) -> list[Observation]:
        keys = [table_key(LAYER, snapshot, tile, table) for tile in tiles]
        return [row for key in keys for row in self._table(key, Observation)]

    def known_features(self) -> tuple[Ledger, dict[str, Known]]:
        """The ledger, and the features in the pinned sources and the authored files: all that the
        ledger has, and any others that belong to the tiles of this world."""
        rows = self._founding()
        ledger = read_ledger(self.authored.ledger)
        mapped = {tile.ea_name for tile in self.mapped}
        found = heritage.standing(rows, ledger, mapped)
        known = identity.known_features(found, self.authored.versions(), ledger)
        mine = {tile.ea_name for tile in self.tiles}
        return ledger, {
            feature: each
            for feature, each in known.items()
            if feature in ledger.entries or tables.owner_of(each.geometry).ea_name in mine
        }

    def _founding(self) -> list[Observation]:
        """Every observation that can found a feature, the most trusted source first."""
        rows = self._observations(self.snapshot, self.observe_osm(), "observations")
        if MONUMENTS in self.authored.pins():
            for key in self.observe_heritage(MONUMENTS).values():
                rows += self._table(key, Observation)
        return rows

    def match(self) -> heritage.Matching:
        """Which scheduled monuments look like sites that the ledger has already."""
        ledger = read_ledger(self.authored.ledger)
        mapped = {tile.ea_name for tile in self.mapped}
        return heritage.proposals(heritage.standing(self._founding(), ledger, mapped), ledger)

    def problems(self, ledger: Ledger, known: Mapping[str, Known]) -> list[str]:
        """What the ledger does not account for yet, whatever the reconstruction."""
        mapped = {tile.ea_name for tile in self.mapped}
        names = {plan.name for plan in self.authored.plans()}
        return identity.problems(ledger, known, mapped, names)

    def review(self, before: str, after: str) -> Review:
        """Compare two snapshots, where both are mirrored."""
        earlier, later = self.observe_osm(before), self.observe_osm(after)
        both = [tile for tile in earlier if tile in later]
        if not both:
            raise WorldError(f"no tile has both the {before} and the {after} snapshot")
        for tile in sorted(set(earlier) ^ set(later)):
            self._tell(f"not compared: {tile.os_name}, which only one of the snapshots has")
        # A tile's own response is complete only for what touches the tile itself, so whatever
        # touches just its margin could be missing from one of them for no reason.
        old = self._observations(before, earlier, "touches")
        sure = {
            row.founding
            for row in old
            if any(tables.touches(row.geometry, tile, 0) for tile in both)
        }
        ledger, versions = read_ledger(self.authored.ledger), self.authored.versions()
        rows = self._observations(before, earlier, "observations")
        mapped = {tile.ea_name for tile in earlier}
        shown = {}
        for plan in self.authored.plans():
            admitted = rows if LAYER in plan.observations else []
            chosen, _ = choose(plan, admitted, versions, self.authored.overrides(), ledger, mapped)
            shown[plan.name] = {each.feature: each.version for each in chosen}
        new = self._observations(after, later, "touches")
        return compare(old, sure, new, ledger, versions, shown, {tile.ea_name for tile in later})

    def check(self) -> None:
        """Raise if anything has to be decided before this world is published."""
        self.features()
        with self.store.open(report_key(self.plan.name)) as stream:
            report = json.load(stream)
        ledger, known = self.known_features()
        problems = []
        for each in report["conflicts"]:
            line = f"{each['override']} on {each['feature']} {each['version']}: {each['reason']}"
            if "digest" in each:
                line += f" (the digest is now {each['digest']})"
            elif (entry := ledger.entries.get(each["feature"])) and entry.fate:
                line += f" (the ledger has it as {entry.outcome})"
            problems.append(line)
        problems += self.problems(ledger, known)
        selected = {
            each.feature
            for kind in KINDS
            for tile in self.surveys
            for each in self._features(kind, tile, "features")
        }
        # A hedge found in lidar is in no ledger, so nothing has to be said of one that goes.
        removed = [each for each in report["removed"] if each in known]
        problems += identity.misplaced(ledger, self.plan.name, selected, removed)
        if problems:
            listed = "\n".join(f"  {each}" for each in problems)
            raise IdentityError(
                f"{self.plan.name} cannot be published until these are settled:\n{listed}"
            )

    def release(self) -> tuple[Release, int]:
        """Bake every layer, and lay them out as one release. Also gives how many files it has."""
        self.check()
        height_files, class_files = self.bake_heights(), self.bake_classes()
        vector_files, tree_files = self.bake_vectors(), self.bake_trees()
        land_files, redirect_files = self.bake_backdrop(), self.bake_redirects()
        cover_files, place_files = self.bake_backdrop_cover(), self.bake_places()
        ((_, redirects),) = redirect_files.items()
        manifest = world_manifest(
            self.build,
            height_tiles={tile_of(key): each for key, each in height_files.items()},
            class_tiles={_tile_of(key, classes.SUFFIX): each for key, each in class_files.items()},
            vector_chunks={
                _chunk_of(key, vectors.VECTOR_SUFFIX): each for key, each in vector_files.items()
            },
            tree_chunks={
                _chunk_of(key, vectors.TREE_SUFFIX): each for key, each in tree_files.items()
            },
            redirects=redirects,
            kinds=species_map.LAYER in self.plan.observations,
            water=LAYER in self.plan.observations,
        )
        if land_files:
            frame = backdrop.Frame.around(self.tiles)
            entry = backdrop.describe(self.build, backdrop.Baked(land_files, frame))
            if cover_files:
                entry |= backdrop_cover.describe(self.build, cover_files, frame)
            manifest["backdrop"] = entry
        for digest in place_files.values():
            manifest["places"] = place_names.describe(digest)
        files = {
            BLOB: {**height_files, **land_files},
            CLASS_BLOB: {
                **class_files,
                **{key: each for key, each in cover_files.items() if key.endswith(classes.SUFFIX)},
            },
            JSON_BLOB: {
                **vector_files,
                **redirect_files,
                **place_files,
                **{
                    key: each
                    for key, each in cover_files.items()
                    if not key.endswith(classes.SUFFIX)
                },
            },
            TREE_BLOB: tree_files,
        }
        return lay_out(self.build, manifest, files), sum(map(len, files.values()))


def notices(details: Mapping[str, Any]) -> list[str]:
    """What a person should know of a task's result, out of what it recorded."""
    found = [f"{what}: {count}" for what, count in details.get("notes", {}).items() if count]
    for name, text in (
        ("conflicts", "overrides conflict, which blocks publishing"),
        ("carried", "overrides were carried over other changes"),
        ("unowned", "features are left out, as their tile has no terrain"),
        ("inferred", "heights are not measured or authored"),
        ("without_ground", "solids are left out, as there is no ground under them"),
    ):
        if details.get(name):
            found.append(f"{details[name]} {text}")
    for name, text in (
        ("gaps", "gaps in the survey are filled"),
        ("trunks", "feet of trees are levelled in the terrain"),
        ("structures", "detected trees are left out, as they are masts, poles or pylons"),
        ("spanned", "gaps under ways are left open under a deck"),
        ("filled", "gaps under ways are filled"),
        ("refused", "gaps under ways look like decks but are left, as the record explains"),
    ):
        if details.get(name):
            found.append(f"{len(details[name])} {text}")
    if capped := details.get("capped"):
        found.append(f"{len(capped)} ways reach the cap on how far they may change the ground")
    return found


def _tile_of(key: str, suffix: str) -> TileId:
    level, x, y = map(int, key.removesuffix(suffix).split("/")[-3:])
    return TileId(level, x, y)


def _chunk_of(key: str, suffix: str) -> Chunk:
    x, y = map(int, key.removesuffix(suffix).split("/")[-2:])
    return Chunk(x, y)


def redirects_task(build: Build, files: Authored) -> Task:
    """The table of the feature IDs that the reconstruction had once, and what became of them."""
    key = f"{build.prefix}/redirects{vectors.VECTOR_SUFFIX}"
    inputs = {"ledger": files.ledger} if files.ledger.is_file() else {}

    def run(context: TaskContext) -> None:
        ledger = read_ledger(context.input("ledger")) if inputs else Ledger()
        content = heights.canonical_json(ledger.redirects(build.reconstruction.name))
        context.output(key).write_bytes(brotli.compress(content, **heights.BROTLI))

    return Task(
        name="bake-redirects",
        version="1",
        scope=build.scope,
        inputs=inputs,
        outputs=[key],
        run=run,
        modules=[heights, identity],
    )


def world_manifest(
    build: Build,
    *,
    height_tiles: Mapping[TileId, str],
    class_tiles: Mapping[TileId, str],
    vector_chunks: Mapping[Chunk, str],
    tree_chunks: Mapping[Chunk, str],
    redirects: str,
    kinds: bool = False,
    water: bool = False,
) -> dict[str, object]:
    """Describe a version 1 world, given the SHA-256 of each of its files. `kinds` is for one that
    says what kinds of tree it has, and `water` for one whose chunks have the surface of it."""
    # Version 0 with more layers.
    manifest = heights.manifest(
        game=build.game,
        style=build.style,
        reconstruction=build.reconstruction.name,
        tiles=height_tiles,
    )
    levels: dict[str, dict[str, str]] = {}
    for tile, digest in class_tiles.items():
        name = heights.published_name(digest)
        levels.setdefault(str(tile.level), {})[f"{tile.x},{tile.y}"] = name
    grid = {
        "chunkLevel": vectors.CHUNK_LEVEL,
        "chunkSize": vectors.CHUNK_SIZE,
        "originE": heights.ORIGIN_EAST,
        "originN": heights.ORIGIN_NORTH,
        "coordinateUnit": "cm",
    }

    def index(chunks: Mapping[Chunk, str]) -> dict[str, str]:
        return {
            f"{chunk.x},{chunk.y}": heights.published_name(digest)
            for chunk, digest in chunks.items()
        }

    return {
        **manifest,
        "version": 1,
        "classes": {
            "tileIntervals": heights.INTERVALS,
            "apron": heights.APRON,
            "levels": heights.LEVELS,
            "encoding": "uint8",
            "noData": classes.NO_DATA,
            "rowOrder": "south-to-north",
            "blobSuffix": classes.SUFFIX,
            "table": {
                str(each.code): {
                    **each.record,
                    # What draws the world has more than the colour of the ground for it.
                    **({"surface": True} if water and each.name == "water" else {}),
                }
                for each in classes.TABLE
            },
            "tiles": levels,
        },
        "vectors": {
            **grid,
            "encoding": "json",
            "blobSuffix": vectors.VECTOR_SUFFIX,
            "chunks": index(vector_chunks),
        },
        "trees": {
            **grid,
            "encoding": "binary-le",
            "recordBytes": vectors.TREE.itemsize,
            "blobSuffix": vectors.TREE_SUFFIX,
            **({"kinds": vectors.tree_kinds()} if kinds else {}),
            "chunks": index(tree_chunks),
        },
        "redirects": {
            "blobSuffix": vectors.VECTOR_SUFFIX,
            "hash": heights.published_name(redirects),
        },
    }
