import {
	ChunkGrid,
	type Fetch,
	LandBeyond,
	loadClassTile,
	loadLandBeyond,
	loadGazetteer,
	loadTile,
	loadVectorChunk,
	type Place,
	type World,
} from "@ascorbic/cursus/data";
import { type Box, type Digest, digest, type Line } from "./digest.ts";

/** Ground tiles to keep, of heights and of classes, each of up to 134 KB. */
const MOST_TILES = 60;
/** Chunks to keep, boiled down to what a map shows. */
const MOST_CHUNKS = 600;
/** Downloads at once. The view goes first, so these are few. */
const AT_ONCE = 6;
const ATTEMPTS = 4;

interface Samples<T> {
	data: Promise<T | undefined>;
	value: T | undefined;
}

/** Keeps the most recently used of something. */
class Recent<T> {
	readonly #items = new Map<string, T>();
	readonly #most: number;

	constructor(most: number) {
		this.#most = most;
	}

	get(key: string, make: () => T): T {
		const found = this.#items.get(key) ?? make();
		this.#items.delete(key);
		this.#items.set(key, found);
		if (this.#items.size > this.#most) {
			for (const first of this.#items.keys()) {
				this.#items.delete(first);
				break;
			}
		}
		return found;
	}

	peek(key: string): T | undefined {
		return this.#items.get(key);
	}

	delete(key: string): void {
		this.#items.delete(key);
	}
}

/** A square of ground: samples of one level, south row first. */
export interface Ground {
	codes: Uint8Array<ArrayBuffer>;
	/** In metres, and NaN where nothing is known. */
	heights: Float32Array<ArrayBuffer>;
}

/**
 * Gives a map what it needs of a world. It asks only for what the manifest has, at the level that
 * suits the scale. The view has often had the same files already, and then the browser has kept them.
 */
export class MapSource {
	readonly world: World;
	/** Edge of the world, in metres from the lattice's first sample. */
	readonly edge: Box;
	readonly chunkGrid: ChunkGrid | undefined;
	places: Place[] = [];
	/** Rings around each danger area, as a `Digest` has lines. */
	dangers: Line[][] = [];
	beyond: LandBeyond | undefined;
	/** Called when names have come, or the land beyond the edge. */
	onChange: () => void = () => {};
	readonly ready: Promise<void>;
	readonly #fetch: Fetch;
	readonly #heights = new Recent<Samples<Uint16Array>>(MOST_TILES);
	readonly #classes = new Recent<Samples<Uint8Array>>(MOST_TILES);
	readonly #chunks = new Recent<Samples<Digest>>(MOST_CHUNKS);
	readonly #waiting: (() => void)[] = [];
	#active = 0;

	constructor(world: World, fetch: Fetch = lowPriority) {
		this.world = world;
		this.#fetch = fetch;
		this.edge = edgeOf(world);
		if (world.manifest.version === 1) this.chunkGrid = new ChunkGrid(world.manifest.vectors);
		const options = { fetch };
		const beyond = this.#retry(() => loadLandBeyond(world, options)).then((found) => {
			this.beyond = found;
			this.onChange();
		});
		void this.#retry(() => loadGazetteer(world, options)).then((found) => {
			this.places = found?.places ?? [];
			const { grid } = world;
			this.dangers = (found?.areas ?? [])
				.filter(({ kind }) => kind === "danger_area")
				.map(({ rings }) =>
					rings.map((ring) =>
						Float32Array.from(ring.flatMap(([e, n]) => [e - grid.originE, n - grid.originN])),
					),
				);
			this.onChange();
		});
		this.ready = beyond;
	}

	/** Runs a download when there is room for it, and again if it fails. */
	async #retry<T>(load: () => Promise<T>): Promise<T | undefined> {
		if (this.#active >= AT_ONCE) await new Promise<void>((go) => this.#waiting.push(go));
		this.#active++;
		try {
			for (let attempt = 1; ; attempt++) {
				try {
					return await load();
				} catch (error) {
					if (attempt === ATTEMPTS) {
						console.warn("The map could not load something", error);
						return undefined;
					}
					await new Promise((done) => setTimeout(done, 500 * 2 ** attempt));
				}
			}
		} finally {
			this.#active--;
			this.#waiting.shift()?.();
		}
	}

	#load<T>(cache: Recent<Samples<T>>, key: string, load: () => Promise<T | undefined>): Samples<T> {
		return cache.get(key, () => {
			const entry: Samples<T> = {
				value: undefined,
				data: this.#retry(load).then((value) => {
					entry.value = value;
					// What could not be had is asked for again when it is next wanted.
					if (value === undefined) cache.delete(key);
					return value;
				}),
			};
			return entry;
		});
	}

	#heightTile(level: number, x: number, y: number): Samples<Uint16Array> | undefined {
		if (this.world.tileHash(level, x, y) === undefined) return undefined;
		return this.#load(this.#heights, `${level},${x},${y}`, async () => {
			const tile = await loadTile(this.world, level, x, y, { fetch: this.#fetch });
			return tile?.samples;
		});
	}

	#classTile(level: number, x: number, y: number): Samples<Uint8Array> | undefined {
		const { manifest } = this.world;
		if (manifest.version !== 1) return undefined;
		if (manifest.classes.tiles[String(level)]?.[`${x},${y}`] === undefined) return undefined;
		return this.#load(this.#classes, `${level},${x},${y}`, async () => {
			const tile = await loadClassTile(this.world, level, x, y, { fetch: this.#fetch });
			return tile?.codes;
		});
	}

	/** Heights of a square of samples of a level, whose south-west one is at `(i, j)`. */
	async heights(
		level: number,
		i: number,
		j: number,
		size: number,
	): Promise<Float32Array<ArrayBuffer>> {
		const { grid } = this.world;
		const found = new Float32Array(size * size).fill(NaN);
		await this.ready;
		await this.#copy(level, i, j, size, this.#heightTile.bind(this), (value, k) => {
			if (value !== grid.noData) found[k] = grid.decode(value);
		});
		this.#pastEdge(level, i, j, size, (land, x, y, k) => {
			found[k] = land.heightAt(x, y) ?? NaN;
		});
		return found;
	}

	/** Codes of the ground classes of a square of samples, or 0 where nothing is known. */
	async codes(level: number, i: number, j: number, size: number): Promise<Uint8Array<ArrayBuffer>> {
		const found = new Uint8Array(size * size);
		await this.ready;
		await this.#copy(level, i, j, size, this.#classTile.bind(this), (value, k) => {
			found[k] = value;
		});
		this.#pastEdge(level, i, j, size, (land, x, y, k) => {
			found[k] = land.codeAt(x, y);
		});
		return found;
	}

	async #copy<T extends Uint16Array | Uint8Array>(
		level: number,
		i: number,
		j: number,
		size: number,
		tile: (level: number, x: number, y: number) => Samples<T> | undefined,
		put: (value: number, k: number) => void,
	): Promise<void> {
		const { grid } = this.world;
		const n = grid.intervals;
		const wanted = [];
		for (let y = Math.floor(j / n); y <= Math.floor((j + size - 1) / n); y++) {
			for (let x = Math.floor(i / n); x <= Math.floor((i + size - 1) / n); x++) {
				const entry = x < 0 || y < 0 ? undefined : tile(level, x, y);
				if (entry) wanted.push(entry.data.then((samples) => ({ x, y, samples })));
			}
		}
		for (const { x, y, samples } of await Promise.all(wanted)) {
			if (!samples) continue;
			const west = Math.max(0, i - x * n);
			const east = Math.min(n - 1, i + size - 1 - x * n);
			const south = Math.max(0, j - y * n);
			const north = Math.min(n - 1, j + size - 1 - y * n);
			for (let b = south; b <= north; b++) {
				const from = grid.sampleIndex(0, b);
				const to = (y * n + b - j) * size + x * n - i;
				for (let a = west; a <= east; a++) put(samples[from + a]!, to + a);
			}
		}
	}

	#pastEdge(
		level: number,
		i: number,
		j: number,
		size: number,
		put: (land: LandBeyond, x: number, y: number, k: number) => void,
	): void {
		const land = this.beyond;
		if (!land) return;
		const step = this.world.grid.step(level) * this.world.grid.spacing;
		const [west, south, east, north] = this.edge;
		for (let b = 0; b < size; b++) {
			const y = (j + b) * step;
			for (let a = 0; a < size; a++) {
				const x = (i + a) * step;
				if (x < west || x > east || y < south || y > north) put(land, x, y, b * size + a);
			}
		}
	}

	/** The published chunks that touch a box, as `x,y`. */
	chunksIn([west, south, east, north]: Box): { key: string; x: number; y: number }[] {
		const { manifest } = this.world;
		if (manifest.version !== 1) return [];
		const { chunkSize, chunks } = manifest.vectors;
		const found = [];
		for (let y = Math.max(0, Math.floor(south / chunkSize)); y * chunkSize <= north; y++) {
			for (let x = Math.max(0, Math.floor(west / chunkSize)); x * chunkSize <= east; x++) {
				const key = `${x},${y}`;
				if (chunks[key] !== undefined) found.push({ key, x, y });
				if (x * chunkSize > this.edge[2]) break;
			}
			if (y * chunkSize > this.edge[3]) break;
		}
		return found;
	}

	/** What is in the chunks that touch a box. */
	async digests(box: Box): Promise<Digest[]> {
		const found = await Promise.all(
			this.chunksIn(box).map(
				({ key, x, y }) =>
					this.#load(this.#chunks, key, async () => {
						const chunk = await loadVectorChunk(this.world, x, y, { fetch: this.#fetch });
						return chunk && digest(chunk, this.chunkGrid!, x, y);
					}).data,
			),
		);
		return found.filter((each) => each !== undefined);
	}

	/** Those of them that have loaded, without asking for any. */
	loaded(box: Box): Digest[] {
		return this.chunksIn(box).flatMap(({ key }) => this.#chunks.peek(key)?.value ?? []);
	}
}

/** The rectangle that a world is built of. */
export function edgeOf(world: World): Box {
	const { backdrop } = world.manifest;
	const { spacing } = world.grid;
	if (backdrop?.frame) {
		const { west, south, width, height } = backdrop.frame;
		return [west, south, west + width, south + height].map((each) => each * spacing) as [
			number,
			number,
			number,
			number,
		];
	}
	const bounds = world.bounds();
	if (!bounds) return [0, 0, 0, 0];
	const { originE, originN } = world.grid;
	return [
		bounds.minE - originE,
		bounds.minN - originN,
		bounds.maxE - originE,
		bounds.maxN - originN,
	];
}

const lowPriority: Fetch = (url, init) => fetch(url, { ...init, priority: "low" } as RequestInit);
