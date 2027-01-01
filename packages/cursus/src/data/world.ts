import { TerrainGrid, tileId } from "./grid.ts";
import { ManifestError, parseManifest, parseTileKey, type WorldManifest } from "./manifest.ts";
import { decodeSamples, HeightTile, tileLayout } from "./tile.ts";

export interface TileAddress {
	level: number;
	x: number;
	y: number;
}

export interface WorldBounds {
	minE: number;
	minN: number;
	maxE: number;
	maxN: number;
}

/** A loaded manifest, and where its files are. */
export class World {
	readonly manifest: WorldManifest;
	readonly grid: TerrainGrid;
	/** Every published tile. */
	readonly tiles: readonly (TileAddress & { hash: string })[];
	/** Absolute URL of the published root, ending in a slash. */
	readonly baseUrl: string;
	readonly #hashes = new Map<number, string>();

	constructor(manifest: WorldManifest, baseUrl: string) {
		this.manifest = manifest;
		this.grid = new TerrainGrid(manifest);
		this.baseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
		const tiles: (TileAddress & { hash: string })[] = [];
		for (const [levelKey, entries] of Object.entries(manifest.heights.tiles)) {
			const level = Number(levelKey);
			for (const [key, hash] of Object.entries(entries)) {
				const { x, y } = parseTileKey(key)!;
				tiles.push({ level, x, y, hash });
				this.#hashes.set(tileId(level, x, y), hash);
			}
		}
		this.tiles = tiles;
	}

	/** Hash that names a tile's blob, or `undefined` if the tile is not published. */
	tileHash(level: number, x: number, y: number): string | undefined {
		return this.#hashes.get(tileId(level, x, y));
	}

	/** URL of a blob. Each layer has its own suffix; the default is that of height tiles. */
	blobUrl(hash: string, suffix = this.manifest.heights.blobSuffix): string {
		return new URL(`blobs/${hash.slice(0, 2)}/${hash}${suffix}`, this.baseUrl).href;
	}

	/** Extent of the finest published tiles, which may include samples without data. */
	bounds(): WorldBounds | undefined {
		if (this.tiles.length === 0) return undefined;
		const { grid } = this;
		const finest = this.tiles.reduce((level, tile) => Math.min(level, tile.level), Infinity);
		const span = grid.span(finest);
		const bounds = { minE: Infinity, minN: Infinity, maxE: -Infinity, maxN: -Infinity };
		for (const { level, x, y } of this.tiles) {
			if (level !== finest) continue;
			bounds.minE = Math.min(bounds.minE, grid.toEasting(x * span));
			bounds.minN = Math.min(bounds.minN, grid.toNorthing(y * span));
			bounds.maxE = Math.max(bounds.maxE, grid.toEasting(Math.min((x + 1) * span, grid.width - 1)));
			bounds.maxN = Math.max(
				bounds.maxN,
				grid.toNorthing(Math.min((y + 1) * span, grid.height - 1)),
			);
		}
		return bounds;
	}
}

export type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export interface LoadOptions {
	/** Defaults to the global `fetch`. */
	fetch?: Fetch;
	signal?: AbortSignal;
}

export interface LoadWorldOptions extends LoadOptions {
	/**
	 * Root that blob paths are relative to. By default it is worked out from
	 * the published layout: `current/<game>/<style>/<reconstruction>.json` and
	 * `manifests/<game>/<style>/<reconstruction>/<hash>.json`.
	 */
	baseUrl?: string;
}

const defaultFetch: Fetch = (url, init) => fetch(url, init);

async function getJson(url: string, options: LoadOptions): Promise<unknown> {
	const response = await (options.fetch ?? defaultFetch)(
		url,
		options.signal ? { signal: options.signal } : undefined,
	);
	if (!response.ok) throw new Error(`Could not load ${url}: HTTP ${response.status}`);
	try {
		return await response.json();
	} catch (cause) {
		throw new ManifestError(`${url} is not JSON`, { cause });
	}
}

/** Loads a world from the absolute URL of its manifest or of a release pointer. */
export async function loadWorld(url: string, options: LoadWorldOptions = {}): Promise<World> {
	let json = await getJson(url, options);
	let base = options.baseUrl;
	if (typeof json === "object" && json !== null && "manifest" in json) {
		if (typeof json.manifest !== "string") {
			throw new ManifestError('The release pointer\'s "manifest" must be a path');
		}
		base ??= new URL("../../../", url).href;
		json = await getJson(new URL(json.manifest, base).href, options);
	} else {
		base ??= new URL("../../../../", url).href;
	}
	return new World(parseManifest(json), base);
}

/** Downloads the uncompressed bytes of a tile. */
export function fetchTileBytes(
	world: World,
	hash: string,
	options: LoadOptions = {},
): Promise<ArrayBuffer> {
	return fetchBlob(world, hash, world.manifest.heights.blobSuffix, options);
}

/** Downloads the uncompressed bytes of a blob of any layer, given the layer's suffix. */
export async function fetchBlob(
	world: World,
	hash: string,
	suffix: string,
	options: LoadOptions = {},
): Promise<ArrayBuffer> {
	const url = world.blobUrl(hash, suffix);
	const response = await (options.fetch ?? defaultFetch)(
		url,
		options.signal ? { signal: options.signal } : undefined,
	);
	if (!response.ok) throw new Error(`Could not load ${url}: HTTP ${response.status}`);
	return response.arrayBuffer();
}

/** Downloads and decodes one tile on the calling thread. */
export async function loadTile(
	world: World,
	level: number,
	x: number,
	y: number,
	options: LoadOptions = {},
): Promise<HeightTile | undefined> {
	const hash = world.tileHash(level, x, y);
	if (hash === undefined) return undefined;
	const buffer = await fetchTileBytes(world, hash, options);
	return new HeightTile(world.grid, level, x, y, decodeSamples(buffer, tileLayout(world.grid)));
}
