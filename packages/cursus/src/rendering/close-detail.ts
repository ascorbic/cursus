import { Group, type PerspectiveCamera } from "three/webgpu";
import { fullManifest } from "../data/chunks.ts";
import { readCrowns } from "../streaming/canopy.ts";
import { CoverStreamer } from "../streaming/cover-streamer.ts";
import { surfaceTable } from "../streaming/ground-cover.ts";
import { stonesAround } from "../streaming/stone-contact.ts";
import { readGroundWindow } from "../streaming/ground-window.ts";
import type { JobRunner } from "../streaming/job-runner.ts";
import type { TileStreamer } from "../streaming/tile-streamer.ts";
import { CoverRenderer, type CoverStats } from "./cover-renderer.ts";
import { DETAIL_TIERS, type DetailLevel, type DetailTier } from "./detail-tiers.ts";
import { CONTACT, DetailSurfaces, WINDOW } from "./detail-surfaces.ts";
import type { FeatureRenderer } from "./feature-renderer.ts";
import { StoneRenderer } from "./stone-renderer.ts";
import { groundPalette } from "./palette.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";
import { TreeRenderer, type TreeStats } from "./tree-renderer.ts";

export interface CloseDetailOptions {
	streamer: TileStreamer;
	jobs: JobRunner;
	terrain: TerrainRenderer;
	features?: FeatureRenderer;
	level: DetailLevel;
}

export interface CloseDetailStats extends CoverStats {
	/** GPU memory for the textures, which is not in `gpuBytes`. */
	textureBytes: number;
	/** Triangles of stones that stand in for the plain blocks, in view or not. */
	stoneTriangles: number;
	/** Undefined in a world without trees. */
	trees: Readonly<TreeStats> | undefined;
}

/** Samples that the square of ground with close-up texture moves by. */
const MOVE = 32;

/** Everything that is made for one level of detail. */
interface Made {
	cover: CoverStreamer;
	plants: CoverRenderer;
	surfaces: DetailSurfaces;
	window: { i: number; j: number } | undefined;
	busy: boolean;
	stones: StoneRenderer | undefined;
	/** Where the picture of the ground beside stones is, and which chunks it was made from. */
	contact: { i: number; j: number; changes: number } | undefined;
	shading: boolean;
	/** Whether the close-up textures have been made, or failed to be. */
	textured: boolean;
}

/**
 * Plants and textures near the viewer, invented from the classes of ground. Add
 * `object` to the scene, and call `update` in every frame after the terrain's and
 * before the streamer's `endFrame`. It does nothing in a world without classes.
 */
export class CloseDetail {
	readonly object = new Group();
	readonly #options: CloseDetailOptions;
	#level: DetailLevel = "off";
	#made: Made | undefined;
	/** Kept from one level to another, as only how much is drawn differs. */
	#trees: TreeRenderer | undefined;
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
		return {
			...made.plants.stats,
			gpuBytes: made.plants.stats.gpuBytes + stones.bytes,
			textureBytes: made.surfaces.bytes,
			stoneTriangles: stones.triangles,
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
			made.plants.stats.waiting > 0 ||
			(this.#trees?.waiting ?? 0) > 0
		);
	}

	get lastError(): unknown {
		return (
			this.#made?.cover.lastError ??
			this.#made?.stones?.lastError ??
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
		this.#level = world ? level : "off";
		if (world) this.#made = this.#make(DETAIL_TIERS[level]);
		terrain.setDetail(this.#made?.surfaces);
		features?.setDetail(this.#made?.surfaces);
		this.#setTrees();
	}

	/** Without the camera, trees near the viewer are drawn whether or not they are in view. */
	update(
		eye: { easting: number; northing: number; height: number },
		seconds: number,
		camera?: PerspectiveCamera,
	): void {
		const made = this.#made;
		if (!made) return;
		const { streamer, terrain } = this.#options;
		// High up, only coarse tiles are in memory. Without them it would seem to be at ground level.
		const ground = streamer.surfaceAt(eye.easting, eye.northing);
		made.cover.update(eye.easting, eye.northing, ground === undefined ? 0 : eye.height - ground);
		made.plants.update(eye, seconds);
		made.stones?.update(eye);
		this.#follow(made, eye);
		this.#shade(made, eye);
		made.surfaces.update(terrain.originEast, terrain.originNorth, seconds);
		this.#trees?.update(eye, seconds, camera);
		// Until then there are the plain ones.
		if (this.#trees?.ready) this.#options.features?.showTrees(false);
	}

	dispose(): void {
		this.setLevel("off");
	}

	#setTrees(): void {
		const { jobs, terrain, features } = this.#options;
		if (!features) return;
		if (this.#level === "off") {
			features.showTrees(true);
			if (this.#trees) this.object.remove(this.#trees.object);
			this.#trees?.dispose();
			this.#trees = undefined;
			return;
		}
		const tier = DETAIL_TIERS[this.#level].trees;
		if (this.#trees) return this.#trees.setTier(tier);
		this.#trees = new TreeRenderer({ trees: features.features.trees, jobs, terrain, tier });
		this.object.add(this.#trees.object);
	}

	#make({ reach, density, textureSize, surfaceRange, stones: ranges }: DetailTier): Made {
		const { streamer, jobs, terrain, features } = this.#options;
		const palette = groundPalette(fullManifest(streamer.world)!.classes.table);
		const cover = new CoverStreamer({
			streamer,
			jobs,
			palette,
			reach,
			density,
			trees: features?.features.trees,
			...(features && {
				stonesAround: (easting, northing, size) =>
					stonesAround(features.features.vectors, easting, northing, size),
			}),
		});
		const plants = new CoverRenderer(cover, terrain);
		const { spacing } = streamer.grid;
		const surfaces = new DetailSurfaces({ textureSize, range: surfaceRange, spacing });
		this.object.add(plants.object);
		const stones = features && new StoneRenderer({ features, terrain, jobs, surfaces, ranges });
		if (stones) this.object.add(stones.object);
		const made: Made = {
			cover,
			plants,
			surfaces,
			window: undefined,
			busy: false,
			stones,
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
		return made;
	}

	/** Keeps the square of ground with close-up texture around the viewer. */
	#follow(made: Made, { easting, northing }: { easting: number; northing: number }): void {
		const { streamer, jobs, features } = this.#options;
		const { grid } = streamer;
		const snap = (at: number) => Math.round((at - WINDOW / 2) / MOVE) * MOVE;
		const i = snap(grid.toI(easting));
		const j = snap(grid.toJ(northing));
		if (made.busy || (made.window?.i === i && made.window.j === j)) return;
		const window = readGroundWindow(streamer, i, j, WINDOW, 0.5);
		const [west, south] = [grid.toEasting(i), grid.toNorthing(j)];
		const trees = features?.features.trees;
		const crowns = trees
			? readCrowns(trees, west, south, WINDOW, grid.spacing)
			: new Float32Array();
		if (!window || !crowns) return;
		const shares = surfaceTable(fullManifest(streamer.world)!.classes.table);
		made.busy = true;
		jobs
			.run("surfaces", { codes: window.codes, size: WINDOW, shares, crowns })
			.then(
				(pixels) => {
					made.window = { i, j };
					if (this.#made !== made) return;
					made.surfaces.setWindow(pixels, i * grid.spacing, j * grid.spacing);
				},
				(error: unknown) => {
					this.#lastError = error;
					made.window = { i, j };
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
		this.object.remove(made.plants.object);
		if (made.stones) this.object.remove(made.stones.object);
		made.stones?.dispose();
		made.plants.dispose();
		made.cover.dispose();
		made.surfaces.dispose();
	}
}
