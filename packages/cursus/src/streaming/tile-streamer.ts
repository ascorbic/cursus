import { fullManifest } from "../data/chunks.ts";
import { ClassTile, decodeClasses } from "../data/classes.ts";
import { type TerrainGrid, tileId } from "../data/grid.ts";
import { heightAt, type TileSource } from "../data/heights.ts";
import type { LandBeyond } from "../data/land-beyond.ts";
import { HeightTile, tileLayout, type TileLayout } from "../data/tile.ts";
import { type Fetch, fetchBlob, fetchTileBytes, type World } from "../data/world.ts";
import type { JobRunner } from "./job-runner.ts";
import { MemoryPool } from "./memory-pool.ts";
import { RequestQueue } from "./request-queue.ts";

/** A published tile, and its samples while they are in memory. */
export interface TileEntry {
	readonly level: number;
	readonly x: number;
	readonly y: number;
	readonly hash: string;
	tile: HeightTile | undefined;
	/** What the ground is, loaded with the heights if the world says. */
	classes: ClassTile | undefined;
	/** Frame in which the tile was last wanted. */
	wantedFrame: number;
	priority: number;
	failures: number;
	/** Time before which a failed tile is not requested again. */
	retryAt: number;
}

export interface TileStreamerOptions {
	world: World;
	jobs: JobRunner;
	/** Downloads running at once. Default 8. */
	concurrency?: number;
	/** Downloads waiting to start. Default 256. */
	maxPending?: number;
	/** Budget for samples in bytes. Default 64 MiB: about 500 tiles, or 330 with ground classes. */
	memoryBudget?: number;
	/** Frames for which a running download survives being unwanted. Default 30. */
	graceFrames?: number;
	fetch?: Fetch;
	/** Milliseconds on any steady clock. Defaults to `performance.now`. */
	now?: () => number;
}

export interface StreamerStats {
	/** Tiles whose samples are in memory. */
	loaded: number;
	/** Tiles waiting to be downloaded. */
	pending: number;
	/** Tiles being downloaded or decoded. */
	active: number;
	/** Tiles wanted in the last frame whose latest download failed. */
	failed: number;
	bytes: number;
}

/**
 * Downloads and decodes tiles on demand. In every frame, call `beginFrame`,
 * then `want` for each tile needed, then `endFrame`. Tiles no longer wanted
 * are cancelled, and evicted once memory runs short.
 */
export class TileStreamer implements TileSource {
	readonly world: World;
	readonly grid: TerrainGrid;
	readonly #options: TileStreamerOptions;
	readonly #layout: TileLayout;
	readonly #entries = new Map<number, TileEntry>();
	readonly #missing: TileEntry[] = [];
	readonly #queue: RequestQueue<TileEntry>;
	readonly #pool: MemoryPool<TileEntry>;
	readonly #now: () => number;
	readonly #keep: (entry: TileEntry, active: boolean) => boolean;
	#frame = 0;
	#beyond: LandBeyond | undefined;
	#lastError: unknown;

	constructor(options: TileStreamerOptions) {
		this.#options = options;
		this.world = options.world;
		this.grid = options.world.grid;
		this.#layout = tileLayout(this.grid);
		this.#now = options.now ?? (() => performance.now());
		for (const { level, x, y, hash } of this.world.tiles) {
			this.#entries.set(tileId(level, x, y), {
				level,
				x,
				y,
				hash,
				tile: undefined,
				classes: undefined,
				wantedFrame: -1,
				priority: 0,
				failures: 0,
				retryAt: 0,
			});
		}
		const grace = options.graceFrames ?? 30;
		this.#keep = (entry, active) => entry.wantedFrame >= this.#frame - (active ? grace : 0);
		this.#pool = new MemoryPool<TileEntry>({
			budget: options.memoryBudget ?? 64 * 2 ** 20,
			evict: (entry) => {
				entry.tile = undefined;
				entry.classes = undefined;
			},
		});
		this.#queue = new RequestQueue<TileEntry>({
			concurrency: options.concurrency ?? 8,
			maxPending: options.maxPending ?? 256,
			run: (entry, signal) => this.#load(entry, signal),
			onError: (entry, error) => {
				entry.failures++;
				entry.retryAt = this.#now() + Math.min(1000 * 2 ** (entry.failures - 1), 30_000);
				this.#lastError = error;
			},
		});
	}

	get stats(): StreamerStats {
		let failed = 0;
		for (const entry of this.#missing) if (!entry.tile && entry.failures > 0) failed++;
		return {
			loaded: this.#pool.count,
			pending: this.#queue.pendingCount,
			active: this.#queue.activeCount,
			failed,
			bytes: this.#pool.bytes,
		};
	}

	/** The most recent download or decoding error. */
	get lastError(): unknown {
		return this.#lastError;
	}

	/** Looks up a tile, whether or not it is loaded; `undefined` if not published. */
	entry(level: number, x: number, y: number): TileEntry | undefined {
		return this.#entries.get(tileId(level, x, y));
	}

	getTile(level: number, x: number, y: number): HeightTile | undefined {
		return this.#entries.get(tileId(level, x, y))?.tile;
	}

	/**
	 * The land beyond the world's edge, once there is any. Heights and windows of the ground
	 * then go on past the edge, but there are no tiles there.
	 */
	get beyond(): LandBeyond | undefined {
		return this.#beyond;
	}

	set beyond(land: LandBeyond | undefined) {
		this.#beyond = land;
	}

	/** Ground height at level 0; `undefined` for no data or a tile not loaded. */
	heightAt(easting: number, northing: number): number | undefined {
		return heightAt(this, easting, northing) ?? this.#heightBeyond(easting, northing);
	}

	#heightBeyond(easting: number, northing: number): number | undefined {
		const { originE, originN } = this.grid;
		return this.#beyond?.heightAt(easting - originE, northing - originN);
	}

	/**
	 * Ground height from the finest tile in memory there, for places too far
	 * away to have level 0. `undefined` where no level has data.
	 */
	surfaceAt(easting: number, northing: number): number | undefined {
		for (let level = 0; level < this.grid.levels; level++) {
			const height = heightAt(this, easting, northing, level);
			if (height !== undefined) return height;
		}
		return this.#heightBeyond(easting, northing);
	}

	beginFrame(): void {
		this.#frame++;
		this.#missing.length = 0;
	}

	/**
	 * Keeps a tile in memory for this frame, requesting it if necessary. Lower
	 * priorities load first; of several in one frame the lowest counts.
	 */
	want(entry: TileEntry, priority: number): HeightTile | undefined {
		if (entry.wantedFrame === this.#frame) {
			if (priority < entry.priority) entry.priority = priority;
			return entry.tile;
		}
		entry.wantedFrame = this.#frame;
		entry.priority = priority;
		if (entry.tile) this.#pool.touch(entry, this.#frame);
		else this.#missing.push(entry);
		return entry.tile;
	}

	endFrame(): void {
		this.#queue.cancelUnless(this.#keep);
		const now = this.#now();
		for (let k = 0; k < this.#missing.length; k++) {
			const entry = this.#missing[k]!;
			if (entry.tile || (entry.failures > 0 && entry.retryAt > now)) continue;
			this.#queue.request(entry, entry.priority);
		}
		this.#queue.pump();
		this.#pool.trim(this.#frame);
	}

	/** Cancels all downloads and drops all samples. */
	dispose(): void {
		this.#queue.cancelUnless(() => false);
		this.#pool.clear();
	}

	async #load(entry: TileEntry, signal: AbortSignal): Promise<void> {
		const options = { signal, ...(this.#options.fetch && { fetch: this.#options.fetch }) };
		const layer = fullManifest(this.world)?.classes;
		const classHash = layer?.tiles[String(entry.level)]?.[`${entry.x},${entry.y}`];
		const [buffer, codes] = await Promise.all([
			fetchTileBytes(this.world, entry.hash, options),
			layer && classHash !== undefined
				? fetchBlob(this.world, classHash, layer.blobSuffix, options)
				: undefined,
		]);
		signal.throwIfAborted();
		const classes =
			layer &&
			codes &&
			new ClassTile(
				this.grid,
				layer,
				entry.level,
				entry.x,
				entry.y,
				decodeClasses(codes, this.grid),
			);
		const decoded = await this.#options.jobs.run("decode", { buffer, layout: this.#layout }, [
			buffer,
		]);
		signal.throwIfAborted();
		entry.tile = new HeightTile(this.grid, entry.level, entry.x, entry.y, decoded);
		entry.classes = classes;
		entry.failures = 0;
		this.#pool.add(entry, this.grid.tileBytes + (codes?.byteLength ?? 0), this.#frame);
	}
}
