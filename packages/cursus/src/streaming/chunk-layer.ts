import { ChunkGrid } from "../data/chunks.ts";
import { type ChunkedLayer, parseTileKey } from "../data/manifest.ts";
import { type Fetch, fetchBlob, type World } from "../data/world.ts";
import { RequestQueue } from "./request-queue.ts";

/** A published chunk of one layer, and its contents while they are in memory. */
export interface LayerChunk<T> {
	readonly x: number;
	readonly y: number;
	readonly hash: string;
	data: T | undefined;
	/** Metres from the viewer to the nearest edge, when last worked out. */
	distance: number;
	/** Size when it was last loaded, or 0. */
	bytes: number;
	failures: number;
	/** Time before which a failed chunk is not requested again. */
	retryAt: number;
	wanted: boolean;
	kept: boolean;
}

export interface ChunkLayerOptions<T> {
	world: World;
	layer: ChunkedLayer;
	/** Chunks with any part within this many metres of the viewer are loaded. */
	radius: number;
	/** Most memory to use, in bytes. The nearest chunks have it first. */
	memoryBudget: number;
	/** Downloads running at once. */
	concurrency: number;
	decode: (buffer: ArrayBuffer) => Promise<T>;
	/** Bytes that a chunk takes up in memory, given the size of its file uncompressed. */
	size: (data: T, downloaded: number) => number;
	onLoad?: (chunk: LayerChunk<T>) => void;
	onUnload?: (chunk: LayerChunk<T>) => void;
	fetch?: Fetch;
	now?: () => number;
}

/** Chunks stay loaded this much further away than where they start to load, in metres. */
const SLACK = 256;
/** How far the viewer moves, in metres, and how long passes, in ms, before looking again. */
const MOVED = 16;
const INTERVAL = 500;

/** Keeps the chunks of one layer around a viewer in memory, nearest first. */
export class ChunkLayer<T> {
	readonly grid: ChunkGrid;
	readonly #options: ChunkLayerOptions<T>;
	readonly #chunks = new Map<string, LayerChunk<T>>();
	readonly #loaded = new Set<LayerChunk<T>>();
	readonly #near: LayerChunk<T>[] = [];
	readonly #queue: RequestQueue<LayerChunk<T>>;
	readonly #now: () => number;
	#easting = Infinity;
	#northing = Infinity;
	#lookedAt = -Infinity;
	#stale = true;
	#changes = 0;
	#lastError: unknown;

	constructor(options: ChunkLayerOptions<T>) {
		this.#options = options;
		this.#now = options.now ?? (() => performance.now());
		this.grid = new ChunkGrid(options.layer);
		for (const [key, hash] of Object.entries(options.layer.chunks)) {
			this.#chunks.set(key, {
				...parseTileKey(key)!,
				hash,
				data: undefined,
				distance: Infinity,
				bytes: 0,
				failures: 0,
				retryAt: 0,
				wanted: false,
				kept: false,
			});
		}
		this.#queue = new RequestQueue<LayerChunk<T>>({
			concurrency: options.concurrency,
			maxPending: 256,
			run: (chunk, signal) => this.#load(chunk, signal),
			onError: (chunk, error) => {
				chunk.failures++;
				chunk.retryAt = this.#now() + Math.min(1000 * 2 ** (chunk.failures - 1), 30_000);
				this.#lastError = error;
			},
		});
	}

	/** Chunks in memory. */
	get loaded(): ReadonlySet<LayerChunk<T>> {
		return this.#loaded;
	}

	/** Goes up whenever a chunk is loaded or unloaded. */
	get changes(): number {
		return this.#changes;
	}

	/** Chunks waiting to load or loading. */
	get waiting(): number {
		return this.#queue.pendingCount + this.#queue.activeCount;
	}

	get bytes(): number {
		let total = 0;
		for (const chunk of this.#loaded) total += chunk.bytes;
		return total;
	}

	get lastError(): unknown {
		return this.#lastError;
	}

	/** A published chunk, whether or not it is loaded. */
	chunk(x: number, y: number): LayerChunk<T> | undefined {
		return this.#chunks.get(`${x},${y}`);
	}

	/**
	 * Whether it is known what is at a position: its chunk has loaded, has
	 * failed to, or is not published because it is empty.
	 */
	settledAt(easting: number, northing: number): boolean {
		const { x, y } = this.grid.chunkAt(easting, northing);
		const chunk = this.chunk(x, y);
		return !chunk || chunk.data !== undefined || chunk.failures > 0;
	}

	/** Loads and unloads chunks for a viewer at a position. Call in every frame. */
	update(easting: number, northing: number): void {
		const now = this.#now();
		if (
			!this.#stale &&
			now - this.#lookedAt < INTERVAL &&
			Math.hypot(easting - this.#easting, northing - this.#northing) < MOVED
		) {
			return;
		}
		this.#easting = easting;
		this.#northing = northing;
		this.#lookedAt = now;
		this.#stale = false;
		this.#choose(easting, northing);

		// A set can lose members while it is being gone through.
		for (const chunk of this.#loaded) if (!chunk.kept) this.#unload(chunk);
		this.#queue.cancelUnless((chunk) => chunk.wanted);
		for (const chunk of this.#near) {
			if (!chunk.wanted || chunk.data || (chunk.failures > 0 && chunk.retryAt > now)) continue;
			this.#queue.request(chunk, chunk.distance);
		}
		this.#queue.pump();
	}

	dispose(): void {
		this.#queue.cancelUnless(() => false);
		for (const chunk of this.#loaded) this.#unload(chunk);
	}

	/** Decides which chunks to have, and which of those in memory may stay. */
	#choose(easting: number, northing: number): void {
		const { grid } = this;
		const { radius, memoryBudget } = this.#options;
		for (const chunk of this.#near) chunk.wanted = chunk.kept = false;
		this.#near.length = 0;
		const reach = radius + SLACK;
		const first = grid.chunkAt(easting - reach, northing - reach);
		const last = grid.chunkAt(easting + reach, northing + reach);
		for (let y = Math.max(0, first.y); y <= last.y; y++) {
			for (let x = Math.max(0, first.x); x <= last.x; x++) {
				const chunk = this.chunk(x, y);
				if (!chunk) continue;
				const west = grid.toEasting(x, 0);
				const south = grid.toNorthing(y, 0);
				chunk.distance = Math.hypot(
					Math.max(west - easting, easting - west - grid.size, 0),
					Math.max(south - northing, northing - south - grid.size, 0),
				);
				if (chunk.distance <= reach) this.#near.push(chunk);
			}
		}
		this.#near.sort((a, b) => a.distance - b.distance);
		let total = 0;
		for (const chunk of this.#near) {
			// Sizes are remembered, so a chunk that did not fit is not fetched again and again.
			total += chunk.bytes;
			if (total > memoryBudget && chunk.distance > 0) break;
			chunk.kept = true;
			chunk.wanted = chunk.distance <= radius;
		}
	}

	#unload(chunk: LayerChunk<T>): void {
		this.#loaded.delete(chunk);
		this.#changes++;
		this.#options.onUnload?.(chunk);
		chunk.data = undefined;
	}

	async #load(chunk: LayerChunk<T>, signal: AbortSignal): Promise<void> {
		const { world, layer, fetch, decode, size, onLoad } = this.#options;
		const buffer = await fetchBlob(world, chunk.hash, layer.blobSuffix, {
			signal,
			...(fetch && { fetch }),
		});
		signal.throwIfAborted();
		const downloaded = buffer.byteLength;
		const data = await decode(buffer);
		signal.throwIfAborted();
		chunk.data = data;
		chunk.bytes = size(data, downloaded);
		chunk.failures = 0;
		this.#loaded.add(chunk);
		this.#changes++;
		this.#stale = true;
		onLoad?.(chunk);
	}
}
