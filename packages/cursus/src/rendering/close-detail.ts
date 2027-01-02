import { type DataArrayTexture, Group, type PerspectiveCamera } from "three/webgpu";
import { fullManifest } from "../data/chunks.ts";
import type { LandBeyond } from "../data/land-beyond.ts";
import { tileLayout } from "../data/tile.ts";
import { readCrowns } from "../streaming/canopy.ts";
import { CoverStreamer } from "../streaming/cover-streamer.ts";
import { traitTable, type TraitTable } from "../streaming/ground-traits.ts";
import { type OpenRange, cutOpenRange, readOpenRange } from "../streaming/open-range.ts";
import { type Setting, surfaceTable } from "../streaming/ground-cover.ts";
import { SORT } from "../streaming/ground-surfaces.ts";
import { ROAD_PART } from "../streaming/road-mesh.ts";
import { reliefWindow } from "../streaming/relief.ts";
import { RoadWays } from "../streaming/road-ways.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import { wornAround } from "../streaming/gateways.ts";
import { type PackedYards, packYards } from "../streaming/yard-picture.ts";
import { monumentsAround, stonesAround } from "../streaming/stone-contact.ts";
import { type Monuments, MOWN } from "../streaming/sward.ts";
import { readGroundWindow } from "../streaming/ground-window.ts";
import { watersAround } from "../streaming/water-levels.ts";
import type { JobRunner } from "../streaming/job-runner.ts";
import type { TileStreamer } from "../streaming/tile-streamer.ts";
import type { BarrierStats } from "./barrier-renderer.ts";
import { CoverRenderer, type CoverStats } from "./cover-renderer.ts";
import { createPictures } from "./pictured-plants.ts";
import { DETAIL_TIERS, type DetailLevel, type DetailTier } from "./detail-tiers.ts";
import { CONTACT, DetailSurfaces, TRAIT_PICTURE, WINDOW } from "./detail-surfaces.ts";
import type { Daylight } from "./daylight.ts";
import type { FeatureRenderer } from "./feature-renderer.ts";
import { HouseRenderer } from "./house-renderer.ts";
import { RoadRenderer } from "./road-renderer.ts";
import { ShrubRenderer, type ShrubStats } from "./shrub-renderer.ts";
import { StoneRenderer } from "./stone-renderer.ts";
import { groundPalette } from "./palette.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";
import type { ThingStats } from "./thing-renderer.ts";
import type { WireStats } from "./wire-renderer.ts";
import { TreeRenderer, type TreeStats } from "./tree-renderer.ts";

export interface CloseDetailOptions {
	streamer: TileStreamer;
	jobs: JobRunner;
	terrain: TerrainRenderer;
	features?: FeatureRenderer;
	/** What lights the scene. Without it, nothing has a shadow. */
	light?: Daylight;
	level: DetailLevel;
}

export interface CloseDetailStats extends CoverStats {
	/** GPU memory for the textures, which is not in `gpuBytes`. */
	textureBytes: number;
	/** Triangles of stones that stand in for the plain blocks, in view or not. */
	stoneTriangles: number;
	/** Triangles of buildings with roofs that stand in for the plain solids, in view or not. */
	houseTriangles: number;
	/** Hedges, fences and walls. Undefined in a world without features. */
	barriers: Readonly<BarrierStats> | undefined;
	/** Gates and other single things. Undefined in a world without features. */
	things: Readonly<ThingStats> | undefined;
	/** Overhead lines. Undefined in a world without features. */
	wires: Readonly<WireStats> | undefined;
	/** Bushes and what grows beneath trees, whose bytes are in `gpuBytes`. Undefined in a world without features. */
	shrubs: Readonly<ShrubStats> | undefined;
	/** Undefined in a world without trees. */
	trees: Readonly<TreeStats> | undefined;
}

/** Samples that the square of ground with close-up texture moves by. */
const MOVE = 32;

/** The same for the larger square whose pattern is coloured, in samples of its own level. */
const TRAITS_MOVE = 32;
/** Metres above the ground beyond which that pattern is too far away to see. */
const TRAITS_HIGH = 500;

/** Samples along a side of the square whose roads are drawn plainly without detail, and that it moves by. */
const PLAIN_WINDOW = 384;
const PLAIN_MOVE = 64;
/** Metres above the ground beyond which they are too far away to matter. */
const PLAIN_HIGH = 250;

/** What there is of roads without detail. */
interface PlainRoads {
	ways: RoadWays;
	drawn: RoadRenderer;
	at: { i: number; j: number; changes: number } | undefined;
	busy: boolean;
}

/** A layer of plants around the viewer. */
interface Plants {
	cover: CoverStreamer;
	plants: CoverRenderer;
}

/** Everything that is made for one level of detail. */
interface Made {
	/** Grass and flowers, then what stands out of them, and then the plants with pictures. */
	layers: readonly Plants[];
	/** Those pictures. */
	pictures: DataArrayTexture;
	/** Bushes, whose leaves are the trees'. Undefined in a world without features. */
	shrubs: { cover: CoverStreamer; plants: ShrubRenderer } | undefined;
	traits: { table: TraitTable; at: { i: number; j: number } | undefined; busy: boolean };
	surfaces: DetailSurfaces;
	/** Where the square of ground with close-up texture is, and which chunks its roads are from. */
	window: { i: number; j: number; changes: number } | undefined;
	/** What was worked out with it, or null if that failed. */
	setting: (Setting & { i: number; j: number }) | null | undefined;
	roads: RoadWays | undefined;
	pavements: RoadRenderer | undefined;
	busy: boolean;
	stones: StoneRenderer | undefined;
	houses: HouseRenderer | undefined;
	/** Where the picture of the ground beside stones is, and which chunks it was made from. */
	contact: { i: number; j: number; changes: number } | undefined;
	shading: boolean;
	/** Whether the close-up textures have been made, or failed to be. */
	textured: boolean;
}

/**
 * Plants and textures near the viewer, invented from the classes of ground, and buildings with roofs. Add
 * `object` to the scene, and call `update` in every frame after the terrain's and
 * before the streamer's `endFrame`. It does nothing in a world without classes.
 */
export class CloseDetail {
	readonly object = new Group();
	readonly #options: CloseDetailOptions;
	#level: DetailLevel = "off";
	#plain: PlainRoads | undefined;
	#made: Made | undefined;
	/** Kept from one level to another, as only how much is drawn differs. */
	#trees: TreeRenderer | undefined;
	/** The land beyond the edge that what there is was made with. */
	#beyond: LandBeyond | undefined;
	/** The same for the whole world, so it is only worked out once. */
	#openRange: OpenRange | undefined;
	#lastError: unknown;

	constructor(options: CloseDetailOptions) {
		this.#options = options;
		this.object.name = "close detail";
		this.setLevel(options.level);
	}

	get level(): DetailLevel {
		return this.#level;
	}

	get stats(): Readonly<CloseDetailStats> | undefined {
		const made = this.#made;
		if (!made) return undefined;
		const stones = made.stones?.stats ?? { triangles: 0, bytes: 0 };
		const houses = made.houses?.stats ?? { triangles: 0, bytes: 0, textureBytes: 0 };
		const cover: CoverStats = { ...made.layers[0]!.plants.stats };
		for (const { plants } of made.layers.slice(1)) {
			for (const [name, value] of Object.entries(plants.stats)) {
				cover[name as keyof CoverStats] += value as number;
			}
		}
		return {
			...cover,
			gpuBytes:
				cover.gpuBytes +
				stones.bytes +
				houses.bytes +
				(made.pavements?.bytes ?? 0) +
				(made.shrubs?.plants.stats.gpuBytes ?? 0),
			textureBytes: made.surfaces.bytes + houses.textureBytes,
			stoneTriangles: stones.triangles,
			houseTriangles: houses.triangles,
			barriers: this.#options.features?.barriers.stats,
			things: this.#options.features?.things.stats,
			wires: this.#options.features?.wires.stats,
			shrubs: made.shrubs?.plants.stats,
			trees: this.#trees?.stats,
		};
	}

	/** Whether anything is still being made, which can hold up frames when it arrives. */
	get busy(): boolean {
		const made = this.#made;
		if (!made) return false;
		return (
			!made.textured ||
			made.busy ||
			made.shading ||
			(made.houses?.busy ?? false) ||
			made.traits.busy ||
			made.layers.some(({ plants }) => plants.stats.waiting > 0) ||
			(made.shrubs?.plants.stats.waiting ?? 0) > 0 ||
			(this.#trees?.waiting ?? 0) > 0 ||
			(this.#options.features?.barriers.stats.waiting ?? 0) > 0 ||
			(this.#options.features?.things.stats.waiting ?? 0) > 0
		);
	}

	/** What gives the ground its close-up look, for more ground than the terrain's. */
	get surfaces(): DetailSurfaces | undefined {
		return this.#made?.surfaces;
	}

	get lastError(): unknown {
		return (
			this.#made?.layers.map(({ cover }) => cover.lastError).find((error) => error !== undefined) ??
			this.#made?.shrubs?.cover.lastError ??
			this.#made?.stones?.lastError ??
			this.#made?.houses?.lastError ??
			this.#trees?.lastError ??
			this.#lastError
		);
	}

	/** Changes the level. Materials are made again, so it can hold up a frame. */
	setLevel(level: DetailLevel): void {
		const { streamer, terrain, features } = this.#options;
		const world = level !== "off" && fullManifest(streamer.world);
		if (level === this.#level) return;
		this.#drop();
		this.#dropPlain();
		this.#level = world ? level : "off";
		// Before the materials, which have to know of it.
		this.#options.light?.setShadows(world ? DETAIL_TIERS[level].shadows : undefined);
		if (world) this.#made = this.#make(DETAIL_TIERS[level]);
		terrain.setDetail(this.#made?.surfaces);
		features?.setDetail(this.#made?.surfaces, this.#level === "off" ? "plain" : this.#level);
		this.#setTrees();
	}

	/** Without the camera, trees near the viewer are drawn whether or not they are in view. */
	update(
		eye: { easting: number; northing: number; height: number },
		seconds: number,
		camera?: PerspectiveCamera,
	): void {
		const made = this.#made;
		if (!made) return this.#drawPlain(eye);
		const { streamer, terrain } = this.#options;
		if (this.#beyond !== streamer.beyond) {
			// What is near the edge was made as if there were nothing past it.
			this.#beyond = streamer.beyond;
			made.window = made.traits.at = undefined;
			for (const { cover } of made.layers) cover.refresh();
		}
		// High up, only coarse tiles are in memory. Without them it would seem to be at ground level.
		const ground = streamer.surfaceAt(eye.easting, eye.northing);
		const above = ground === undefined ? 0 : eye.height - ground;
		for (const { cover, plants } of made.layers) {
			cover.update(eye.easting, eye.northing, above);
			plants.update(eye, seconds);
		}
		made.shrubs?.cover.update(eye.easting, eye.northing, above);
		made.shrubs?.plants.update(eye);
		made.stones?.update(eye);
		made.houses?.update(eye);
		if (above < TRAITS_HIGH) this.#describe(made, eye);
		this.#follow(made, eye);
		this.#shade(made, eye);
		made.pavements?.update();
		made.surfaces.update(terrain.originEast, terrain.originNorth, seconds);
		this.#trees?.update(eye, seconds, camera);
		this.#options.features?.barriers.setLeaves(this.#trees?.leaves);
		made.shrubs?.plants.setLeaves(this.#trees?.leaves);
		// Plain ones until then would all turn into others at once, so there are none.
		if (this.#trees) this.#options.features?.showTrees(this.#trees.failed);
	}

	dispose(): void {
		this.setLevel("off");
		this.#dropPlain();
	}

	/** Keeps the roads around the viewer drawn with clean edges and their lines, where there is no detail. */
	#drawPlain({ easting, northing, height }: { easting: number; northing: number; height: number }) {
		const { streamer, jobs, terrain, features } = this.#options;
		const table = fullManifest(streamer.world)?.classes.table;
		if (!features || !table) return;
		if (!this.#plain) {
			const drawn = new RoadRenderer(terrain);
			this.#plain = { ways: new RoadWays(features.features), drawn, at: undefined, busy: false };
			this.object.add(drawn.object);
		}
		const plain = this.#plain;
		plain.drawn.update();
		const ground = streamer.surfaceAt(easting, northing);
		const isHigh = ground === undefined || height - ground > PLAIN_HIGH;
		plain.drawn.object.visible = !isHigh;
		if (isHigh || plain.busy) return;
		const { grid } = streamer;
		const snap = (at: number) => Math.round((at - PLAIN_WINDOW / 2) / PLAIN_MOVE) * PLAIN_MOVE;
		const [i, j] = [snap(grid.toI(easting)), snap(grid.toJ(northing))];
		const { changes } = plain.ways;
		if (plain.at?.i === i && plain.at.j === j && plain.at.changes === changes) return;
		const [west, south] = [grid.toEasting(i), grid.toNorthing(j)];
		const window = readGroundWindow(streamer, i, j, PLAIN_WINDOW, 0.7);
		const ways = window && plain.ways.around(west, south, (PLAIN_WINDOW - 1) * grid.spacing);
		if (!ways) return;
		const [grades, builtUp] = [new Uint8Array(256), new Uint8Array(256)];
		for (const [code, { name, variant }] of Object.entries(table)) {
			if (name === "built_up" || name === "building") builtUp[Number(code)] = 1;
			if (name !== "tarmac") continue;
			grades[Number(code)] =
				variant === "worn_tarmac"
					? ROAD_PART.worn
					: variant === "dark_tarmac"
						? ROAD_PART.dark
						: ROAD_PART.good;
		}
		plain.busy = true;
		const { codes, samples } = window;
		const [size, { spacing }, layout] = [PLAIN_WINDOW, grid, tileLayout(grid)];
		jobs
			.run("plain-roads", { ways, codes, samples, grades, builtUp, size, spacing, layout })
			.then(
				(mesh) => this.#plain === plain && plain.drawn.set(mesh, west, south),
				(error: unknown) => (this.#lastError = error),
			)
			.finally(() => {
				plain.at = { i, j, changes };
				plain.busy = false;
			});
	}

	#dropPlain(): void {
		if (!this.#plain) return;
		this.object.remove(this.#plain.drawn.object);
		this.#plain.drawn.dispose();
		this.#plain = undefined;
	}

	#setTrees(): void {
		const { jobs, terrain, features, light } = this.#options;
		if (!features) return;
		if (this.#level === "off") {
			features.barriers.setTier(undefined);
			features.things.setTier(undefined);
			features.barriers.setLeaves(undefined);
			features.showTrees(true);
			if (this.#trees) this.object.remove(this.#trees.object);
			this.#trees?.dispose();
			this.#trees = undefined;
			return;
		}
		features.barriers.setTier(DETAIL_TIERS[this.#level].barriers, jobs);
		features.things.setTier(DETAIL_TIERS[this.#level].things);
		const tier = DETAIL_TIERS[this.#level].trees;
		if (this.#trees) return this.#trees.setTier(tier);
		const { trees, vectors } = features.features;
		this.#trees = new TreeRenderer({ trees, vectors, jobs, terrain, tier, light });
		this.object.add(this.#trees.object);
	}

	#make(tier: DetailTier): Made {
		const { reach, density, textureSize, surfaceRange, stones: ranges } = tier;
		const { streamer, jobs, terrain, features } = this.#options;
		const palette = groundPalette(fullManifest(streamer.world)!.classes.table);
		const roads = features && new RoadWays(features.features);
		const common = {
			streamer,
			jobs,
			palette,
			openRange: () => this.#openRange,
			trees: features?.features.trees,
			...(roads && {
				tracksAround: (easting: number, northing: number, size: number) =>
					roads.tracksOn(easting, northing, size),
			}),
			...(features && {
				stonesAround: (easting: number, northing: number, size: number) =>
					stonesAround(features.features.vectors, easting, northing, size),
				watersAround: (easting: number, northing: number, size: number) =>
					watersAround(
						features.features.vectors,
						tileLayout(streamer.grid),
						streamer.grid.spacing,
						easting,
						northing,
						size,
					),
				monumentsAround: (easting: number, northing: number, size: number) =>
					this.#monuments(easting, northing, size),
			}),
		};
		const grass: CoverStreamer = new CoverStreamer({
			...common,
			reach,
			density,
			...(features && {
				settingAround: (i, j, size) => made.setting && cutSetting(made.setting, i, j, size),
			}),
		});
		const clumps = new CoverStreamer({ ...common, ...tier.clumps, layer: "clumps" });
		const pictured = new CoverStreamer({ ...common, ...tier.pictured, layer: "pictured" });
		const pictures = createPictures(tier.pictured.textureSize);
		const { spacing } = streamer.grid;
		const surfaces = new DetailSurfaces({
			plants: { reach, density },
			textureSize,
			range: surfaceRange,
			anisotropy: tier.anisotropy,
			spacing,
			pattern: tier.pattern,
			light: this.#options.light,
		});
		const layers = [grass, clumps, pictured].map((cover) => ({
			cover,
			plants: new CoverRenderer(
				cover,
				terrain,
				surfaces,
				cover === pictured ? pictures : undefined,
			),
		}));
		for (const { plants } of layers) this.object.add(plants.object);
		const bushes =
			features && new CoverStreamer({ ...common, ...tier.shrubs, layer: "shrubs", concurrency: 1 });
		const shrubs = bushes && {
			cover: bushes,
			plants: new ShrubRenderer(bushes, terrain, surfaces),
		};
		if (shrubs) this.object.add(shrubs.plants.object);
		const stones = features && new StoneRenderer({ features, terrain, jobs, surfaces, ranges });
		if (stones) this.object.add(stones.object);
		const houses = features && new HouseRenderer({ features, terrain, jobs, tier: tier.houses });
		if (houses) this.object.add(houses.object);
		const pavements = features && new RoadRenderer(terrain, surfaces);
		if (pavements) this.object.add(pavements.object);
		const made: Made = {
			layers,
			pictures,
			shrubs,
			traits: {
				table: traitTable(fullManifest(streamer.world)!.classes.table),
				at: undefined,
				busy: false,
			},
			surfaces,
			window: undefined,
			setting: undefined,
			roads,
			pavements,
			busy: false,
			stones,
			houses,
			contact: undefined,
			shading: false,
			textured: false,
		};
		jobs
			.run("detail-textures", { size: textureSize })
			.then(
				(pixels) => this.#made === made && surfaces.setTextures(pixels),
				(error: unknown) => (this.#lastError = error),
			)
			.finally(() => (made.textured = true));
		jobs.run("plant-pictures", { size: tier.pictured.textureSize }).then(
			(pixels) => {
				if (this.#made !== made) return;
				pictures.image.data = pixels;
				pictures.needsUpdate = true;
			},
			(error: unknown) => (this.#lastError = error),
		);
		jobs.run("sward-sheet", undefined).then(
			(pixels) => this.#made === made && surfaces.setSheet(pixels),
			(error: unknown) => (this.#lastError = error),
		);
		return made;
	}

	/** Stones near enough to a square of ground that the turf there is mown, if it is known yet. */
	#monuments(easting: number, northing: number, size: number): Monuments | undefined {
		const { features, streamer } = this.#options;
		if (!features) return [];
		const { vectors } = features.features;
		return monumentsAround(vectors, easting, northing, size, MOWN[1], streamer.grid);
	}

	/** Keeps the picture of what sort of ground there is around the viewer. */
	#describe(made: Made, { easting, northing }: { easting: number; northing: number }): void {
		const { streamer, jobs } = this.#options;
		const { grid } = streamer;
		const { traits } = made;
		const range = (this.#openRange ??= readOpenRange(streamer));
		if (!range || traits.busy) return;
		const { size, level } = TRAIT_PICTURE;
		const step = grid.step(level);
		const snap = (at: number) => Math.round((at / step - size / 2) / TRAITS_MOVE) * TRAITS_MOVE;
		const at = { i: snap(grid.toI(easting)), j: snap(grid.toJ(northing)) };
		if (traits.at?.i === at.i && traits.at.j === at.j) return;
		const window = readGroundWindow(streamer, at.i, at.j, size, 0.6, level);
		const metres = step * grid.spacing;
		const corner = [grid.toEasting(at.i * step), grid.toNorthing(at.j * step)] as const;
		const monuments = this.#monuments(...corner, size * metres);
		if (!window || !monuments) return;
		traits.busy = true;
		jobs
			.run("traits", {
				...at,
				size,
				step,
				table: traits.table,
				codes: window.codes,
				relief: reliefWindow(streamer, window),
				spacing: grid.spacing,
				monuments,
				range: cutOpenRange(range, at.i * step, at.j * step, size * step),
			})
			.then(
				(pixels) => {
					if (this.#made !== made) return;
					made.surfaces.setTraits(pixels, at.i * metres, at.j * metres);
				},
				(error: unknown) => (this.#lastError = error),
			)
			.finally(() => {
				traits.at = at;
				traits.busy = false;
			});
	}

	/** Keeps the square of ground with close-up texture around the viewer. */
	#follow(made: Made, { easting, northing }: { easting: number; northing: number }): void {
		const { streamer, jobs, features } = this.#options;
		const { grid } = streamer;
		const snap = (at: number) => Math.round((at - WINDOW / 2) / MOVE) * MOVE;
		const i = snap(grid.toI(easting));
		const j = snap(grid.toJ(northing));
		const changes = made.roads?.changes ?? 0;
		const { window: before } = made;
		if (made.busy || (before?.i === i && before.j === j && before.changes === changes)) return;
		const window = readGroundWindow(streamer, i, j, WINDOW, 0.5);
		const [west, south] = [grid.toEasting(i), grid.toNorthing(j)];
		const trees = features?.features.trees;
		const crowns = trees
			? readCrowns(trees, west, south, WINDOW, grid.spacing)
			: new Float32Array();
		const ways = made.roads?.around(west, south, (WINDOW - 1) * grid.spacing);
		const yards =
			features && yardsAround(features.features.vectors, west, south, WINDOW * grid.spacing);
		const places =
			features && wornAround(features.features.vectors, west, south, WINDOW * grid.spacing);
		const monuments = this.#monuments(west, south, (WINDOW - 1) * grid.spacing);
		const range = (this.#openRange ??= readOpenRange(streamer));
		if (!window || !crowns || !monuments || !range || (made.roads && !ways)) return;
		const { table } = fullManifest(streamer.world)!.classes;
		const shares = surfaceTable(table);
		const sorts = new Uint8Array(256);
		let path: number | undefined;
		for (const [code, { name }] of Object.entries(table)) {
			if (name === "path") path ??= Number(code);
			if (name === "tarmac") sorts[Number(code)] = SORT.sealed;
			if (name === "built_up" || name === "building") sorts[Number(code)] = SORT.builtUp;
			if (name === "woodland") sorts[Number(code)] = SORT.woodland;
			if (name === "chalk_track") sorts[Number(code)] = SORT.track;
		}
		made.busy = true;
		jobs
			.run("surfaces", {
				corner: [i, j],
				heights: { samples: window.samples, layout: tileLayout(grid) },
				range: cutOpenRange(range, i, j, WINDOW),
				codes: window.codes,
				size: WINDOW,
				spacing: grid.spacing,
				shares,
				sorts,
				crowns,
				ways,
				...(yards && { yards }),
				...(places && path !== undefined && { worn: { places, path } }),
				verged: made.traits.table.verged,
				monuments: monuments.map(([x, y]) => [x - i * grid.spacing, y - j * grid.spacing]),
			})
			.then(
				({ pictures, strokes, setting, pavements, yards: drawn }) => {
					made.window = { i, j, changes };
					if (this.#made !== made) return;
					made.setting = { ...setting, i, j };
					made.surfaces.setWindow(pictures, strokes, i * grid.spacing, j * grid.spacing, drawn);
					made.pavements?.set(pavements, west, south);
				},
				(error: unknown) => {
					this.#lastError = error;
					made.window = { i, j, changes };
					// Plants then go by the classes alone.
					made.setting ??= null;
				},
			)
			.finally(() => (made.busy = false));
	}

	/** Keeps the picture of where stones darken the ground around the viewer. */
	#shade(made: Made, { easting, northing }: { easting: number; northing: number }): void {
		const { streamer, jobs, features } = this.#options;
		if (!features || made.shading) return;
		const { grid } = streamer;
		const { vectors } = features.features;
		const metres = CONTACT.size * CONTACT.spacing;
		const snap = (at: number) => Math.round((at - metres / grid.spacing / 2) / MOVE) * MOVE;
		const at = {
			i: snap(grid.toI(easting)),
			j: snap(grid.toJ(northing)),
			changes: vectors.changes,
		};
		const { contact } = made;
		if (contact?.i === at.i && contact.j === at.j && contact.changes === at.changes) return;
		const stones = stonesAround(vectors, grid.toEasting(at.i), grid.toNorthing(at.j), metres);
		if (!stones) return;
		made.shading = true;
		jobs
			.run("contact", { stones, ...CONTACT })
			.then(
				(pixels) => {
					if (this.#made !== made) return;
					made.surfaces.setContact(pixels, at.i * grid.spacing, at.j * grid.spacing);
				},
				(error: unknown) => (this.#lastError = error),
			)
			.finally(() => {
				made.contact = at;
				made.shading = false;
			});
	}

	#drop(): void {
		const made = this.#made;
		if (!made) return;
		this.#made = undefined;
		for (const { cover, plants } of made.layers) {
			this.object.remove(plants.object);
			plants.dispose();
			cover.dispose();
		}
		made.pictures.dispose();
		if (made.shrubs) {
			this.object.remove(made.shrubs.plants.object);
			made.shrubs.plants.dispose();
			made.shrubs.cover.dispose();
		}
		if (made.stones) this.object.remove(made.stones.object);
		if (made.houses) this.object.remove(made.houses.object);
		if (made.pavements) this.object.remove(made.pavements.object);
		made.pavements?.dispose();
		made.stones?.dispose();
		made.houses?.dispose();
		made.surfaces.dispose();
	}
}

/** The hard ground beside buildings in a square, if there is any. */
function yardsAround(
	{ loaded, grid }: FeatureStreamer["vectors"],
	west: number,
	south: number,
	size: number,
): PackedYards | undefined {
	const found: number[] = [];
	for (const { x, y, data } of loaded) {
		const { yards } = data!.records;
		// From the corner of the chunk.
		const [east, north] = [west - grid.toEasting(x, 0), south - grid.toNorthing(y, 0)];
		if (yards.length === 0 || east > grid.size || north > grid.size) continue;
		if (east + size < 0 || north + size < 0) continue;
		packYards(yards, east, north, size, found);
	}
	return found.length > 0 ? new Float32Array(found) : undefined;
}

/** A square of samples out of a larger one, or `undefined` if that does not have all of it. */
function cutSetting(
	from: Setting & { i: number; j: number },
	i: number,
	j: number,
	size: number,
): Setting | undefined {
	const [west, south] = [i - from.i, j - from.j];
	if (west < 0 || south < 0 || west + size > WINDOW || south + size > WINDOW) return undefined;
	const cut = (values: Float32Array) => {
		const part = new Float32Array(size * size);
		for (let b = 0; b < size; b++) {
			const start = (south + b) * WINDOW + west;
			part.set(values.subarray(start, start + size), b * size);
		}
		return part;
	};
	return {
		edge: cut(from.edge),
		woods: cut(from.woods),
		...(from.splay && { splay: cut(from.splay) }),
	};
}
