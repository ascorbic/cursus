import type { ShrubDetail } from "./shrubs.ts";
import { fullManifest } from "../data/chunks.ts";
import { tileLayout } from "../data/tile.ts";
import { type Crowns, readCrowns } from "./canopy.ts";
import type { ChunkLayer } from "./chunk-layer.ts";
import { type CoverTable, coverTable } from "./cover-rules.ts";
import {
	CLUMP_PATCH,
	type CoverData,
	type CoverInput,
	type CoverLayer,
	PATCH,
	PATCH_MARGIN,
	PICTURED_PATCH,
	type Setting,
	SHRUB_PATCH,
} from "./ground-cover.ts";
import type { GroundPalette } from "./ground-colours.ts";
import { readGroundWindow } from "./ground-window.ts";
import type { JobRunner } from "./job-runner.ts";
import { cutOpenRange, type OpenRange } from "./open-range.ts";
import type { TreeChunkData } from "./jobs.ts";
import { readRelief, RELIEF_LEVEL, RELIEF_REACH, type ReliefWindow } from "./relief.ts";
import type { Monuments } from "./sward.ts";
import type { StoneFoot } from "./stone-contact.ts";
import type { TileStreamer } from "./tile-streamer.ts";
import type { WaterLevels } from "./water-levels.ts";

/** A square of ground and the plants on it. */
export interface CoverPatch {
	readonly key: string;
	/** Lattice position of its south-west sample. */
	readonly i: number;
	readonly j: number;
	/** Undefined while it is being built, or if nothing grows there. */
	data: CoverData | undefined;
	/** The same for a layer of shrubs, which has no `data`. */
	shrubs: ShrubDetail | undefined;
	state: "waiting" | "building" | "ready";
	/** Metres across the ground from the viewer, when last worked out. */
	distance: number;
}

export interface CoverStreamerOptions {
	streamer: TileStreamer;
	jobs: JobRunner;
	palette: GroundPalette;
	/** What there is in each patch. Default "grass". */
	layer?: CoverLayer;
	/**
	 * Where chalk grassland is open range, or `undefined` if that is not known yet,
	 * in which case patches wait. Without this, none is.
	 */
	openRange?: () => OpenRange | undefined;
	/** Stones within `MOWN` of a square of ground, given as for `stonesAround`, or `undefined` if that is not known yet. */
	monumentsAround?: (easting: number, northing: number, size: number) => Monuments | undefined;
	/** Metres from the viewer to the furthest plant. */
	reach: number;
	/** Share of the plants to have, 0 to 1. */
	density: number;
	/** Unsealed ways as `CoverInput.tracks` has them, given as for `stonesAround`, or `undefined` if that is not known yet. */
	tracksAround?: (
		easting: number,
		northing: number,
		size: number,
	) => Float32Array<ArrayBuffer> | undefined;
	/** The surface of water, given as for `stonesAround`, as `watersAround` has it, or `undefined` if that is not known yet. */
	watersAround?: (easting: number, northing: number, size: number) => WaterLevels | undefined;
	/** Trees, beneath which less grows. */
	trees?: ChunkLayer<TreeChunkData> | undefined;
	/** Patches being built at once. Default 2. */
	concurrency?: number;
	/**
	 * What stands on a square of ground, from its south-west corner in metres, or
	 * `undefined` if that is not known yet, in which case the patch waits.
	 */
	stonesAround?: (easting: number, northing: number, size: number) => StoneFoot[] | undefined;
	/**
	 * What is known of a square of samples, given its south-west one and its size,
	 * or `undefined` if nothing is known yet, in which case the patch waits. It is
	 * null if nothing ever will be.
	 */
	settingAround?: (i: number, j: number, size: number) => Setting | null | undefined;
}

/** Metres beyond the reach at which patches are built, and at which they are let go. */
const AHEAD = 14;
const BEHIND = 30;

/** Keeps the patches of plants around a viewer built, nearest first. */
export class CoverStreamer {
	readonly reach: number;
	/** Lattice samples along the side of a patch. */
	readonly patch: number;
	readonly #options: CoverStreamerOptions;
	readonly #table: CoverTable;
	readonly #patches = new Map<string, CoverPatch>();
	readonly #waiting: CoverPatch[] = [];
	#building = 0;
	#disposed = false;
	#lastError: unknown;

	constructor(options: CoverStreamerOptions) {
		this.#options = options;
		this.reach = options.reach;
		const { layer = "grass" } = options;
		this.patch = {
			grass: PATCH,
			clumps: CLUMP_PATCH,
			pictured: PICTURED_PATCH,
			shrubs: SHRUB_PATCH,
		}[layer];
		this.#table = coverTable(fullManifest(options.streamer.world)?.classes.table ?? {});
	}

	get patches(): Iterable<CoverPatch> {
		return this.#patches.values();
	}

	/** Patches near enough to be needed that are not built yet. */
	get waiting(): number {
		return this.#waiting.length + this.#building;
	}

	get lastError(): unknown {
		return this.#lastError;
	}

	/**
	 * Call in every frame, between the tile streamer's `beginFrame` and `endFrame`.
	 * `above` is how far the viewer is above the ground, in metres.
	 */
	update(easting: number, northing: number, above: number): void {
		const { grid } = this.#options.streamer;
		const i = grid.toI(easting);
		const j = grid.toJ(northing);
		const metres = this.patch * grid.spacing;
		const ahead = above > this.reach ? 0 : this.reach + AHEAD;
		for (const patch of this.#patches.values()) {
			patch.distance = this.#distance(patch, i, j);
			// One that is being built is let go of when it is done.
			if (patch.state !== "building" && patch.distance > this.reach + BEHIND) {
				this.#patches.delete(patch.key);
			}
		}
		const span = Math.ceil(ahead / metres);
		const [x0, y0] = [Math.floor(i / this.patch), Math.floor(j / this.patch)];
		this.#waiting.length = 0;
		for (let y = y0 - span; y <= y0 + span; y++) {
			for (let x = x0 - span; x <= x0 + span; x++) {
				const key = `${x},${y}`;
				let patch = this.#patches.get(key);
				if (!patch) {
					patch = {
						key,
						i: x * this.patch,
						j: y * this.patch,
						data: undefined,
						shrubs: undefined,
						state: "waiting",
						distance: 0,
					};
					patch.distance = this.#distance(patch, i, j);
					if (patch.distance >= ahead) continue;
					this.#patches.set(key, patch);
				}
				if (patch.state === "waiting" && patch.distance < ahead) this.#waiting.push(patch);
			}
		}
		this.#waiting.sort((a, b) => a.distance - b.distance);
		const { concurrency = 2, streamer } = this.#options;
		for (let k = 0; k < this.#waiting.length && this.#building < concurrency;) {
			const patch = this.#waiting[k]!;
			const size = this.patch + 1 + 2 * PATCH_MARGIN;
			const from = [patch.i - PATCH_MARGIN, patch.j - PATCH_MARGIN] as const;
			const window = readGroundWindow(streamer, ...from, size, patch.distance / 256);
			const relief = this.#relief(patch);
			const corner = [grid.toEasting(patch.i), grid.toNorthing(patch.j)] as const;
			const {
				stonesAround = () => [],
				settingAround = () => null,
				monumentsAround = () => [],
				tracksAround = () => new Float32Array(),
				watersAround = () => new Float32Array(),
				openRange,
			} = this.#options;
			const setting = settingAround(...from, size);
			const range = openRange?.();
			const monuments = monumentsAround(...corner, metres);
			const stones = stonesAround(...corner, metres);
			const crowns = window && stones && this.#crowns(patch);
			if (
				!window ||
				!relief ||
				!stones ||
				!monuments ||
				!crowns ||
				setting === undefined ||
				(openRange && !range)
			) {
				k++;
				continue;
			}
			// Last, as it is the most work.
			const tracks = tracksAround(...corner, metres);
			const waters = tracks && watersAround(...corner, metres);
			if (!tracks || !waters) {
				k++;
				continue;
			}
			this.#waiting.splice(k, 1);
			void this.#build(patch, {
				window,
				relief,
				stones,
				crowns,
				monuments,
				tracks,
				waters,
				setting: setting ?? undefined,
				range: range && cutOpenRange(range, window.i, window.j, window.size),
			});
		}
	}

	/** Makes every patch again, for when the ground is not what it was. */
	refresh(): void {
		for (const patch of this.#patches.values()) {
			if (patch.state !== "building") this.#patches.delete(patch.key);
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#patches.clear();
		this.#waiting.length = 0;
	}

	/** Heights over a patch and around it, or `undefined` until they have loaded. */
	#relief({ i, j, distance }: CoverPatch): ReliefWindow | undefined {
		const { streamer } = this.#options;
		const step = streamer.grid.step(RELIEF_LEVEL);
		const around = Math.ceil(PATCH_MARGIN / step) + RELIEF_REACH + 1;
		return readRelief(
			streamer,
			Math.floor(i / step) - around,
			Math.floor(j / step) - around,
			Math.ceil(this.patch / step) + 2 * around + 1,
			distance / 256,
		);
	}

	/** Crowns over a patch, or `undefined` until it is known what trees there are. */
	#crowns({ i, j }: CoverPatch): Crowns | undefined {
		const { streamer, trees } = this.#options;
		const { grid } = streamer;
		if (!trees) return new Float32Array();
		return readCrowns(trees, grid.toEasting(i), grid.toNorthing(j), this.patch, grid.spacing);
	}

	#distance({ i, j }: CoverPatch, atI: number, atJ: number): number {
		const { spacing } = this.#options.streamer.grid;
		const east = Math.max(i - atI, atI - i - this.patch, 0);
		const north = Math.max(j - atJ, atJ - j - this.patch, 0);
		return Math.hypot(east, north) * spacing;
	}

	async #build(
		patch: CoverPatch,
		around: Pick<
			CoverInput,
			| "window"
			| "relief"
			| "stones"
			| "crowns"
			| "setting"
			| "range"
			| "monuments"
			| "tracks"
			| "waters"
		>,
	): Promise<void> {
		const { streamer, jobs, palette, density, layer = "grass" } = this.#options;
		patch.state = "building";
		this.#building++;
		try {
			const input: CoverInput = {
				...around,
				layer,
				layout: tileLayout(streamer.grid),
				spacing: streamer.grid.spacing,
				table: this.#table,
				palette,
				density,
			};
			if (layer === "shrubs") {
				const shrubs = await jobs.run("shrubs", input);
				if (!this.#disposed) patch.shrubs = shrubs;
			} else {
				const data = await jobs.run("cover", input);
				if (!this.#disposed) patch.data = data;
			}
		} catch (error) {
			// It is left bare, which is how it looked before.
			this.#lastError = error;
		} finally {
			patch.state = "ready";
			this.#building--;
		}
	}
}
