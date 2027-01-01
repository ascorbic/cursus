import { fullManifest } from "./chunks.ts";
import type { TerrainGrid } from "./grid.ts";
import type { GroundClass, WorldManifestV1 } from "./manifest.ts";
import { TileDecodeError } from "./tile.ts";
import { fetchBlob, type LoadOptions, type World } from "./world.ts";

/** What a table by class name has for a class: under its variant, or else under its name. */
export function forClass<T>(
	{ name, variant }: Pick<GroundClass, "name" | "variant">,
	table: Readonly<Record<string, T>>,
): T | undefined {
	for (const key of [variant, name]) {
		if (key !== undefined && Object.hasOwn(table, key)) return table[key];
	}
	return undefined;
}

/** Checks the uncompressed bytes of a class tile file. */
export function decodeClasses(buffer: ArrayBuffer, grid: TerrainGrid): Uint8Array<ArrayBuffer> {
	const expected = grid.stride * grid.stride;
	if (buffer.byteLength !== expected) {
		throw new TileDecodeError(
			`A class tile should hold ${expected} bytes but has ${buffer.byteLength}. ` +
				`If it is smaller, the server may be missing the "Content-Encoding: br" header.`,
		);
	}
	return new Uint8Array(buffer);
}

/**
 * One tile of ground classes, on the same grid as the height tile with the same
 * address. Coarse levels hold the class that covers most of the ground around
 * each sample, so use level 0 to ask what is underfoot.
 */
export class ClassTile {
	readonly grid: TerrainGrid;
	readonly level: number;
	readonly x: number;
	readonly y: number;
	/** Class codes for the whole file, apron included, south row first. */
	readonly codes: Uint8Array<ArrayBuffer>;
	readonly #layer: WorldManifestV1["classes"];

	constructor(
		grid: TerrainGrid,
		layer: WorldManifestV1["classes"],
		level: number,
		x: number,
		y: number,
		codes: Uint8Array<ArrayBuffer>,
	) {
		this.grid = grid;
		this.#layer = layer;
		this.level = level;
		this.x = x;
		this.y = y;
		this.codes = codes;
	}

	/** Class of sample `(a, b)`, or `undefined` where there is no data. */
	classAt(a: number, b: number): GroundClass | undefined {
		const code = this.codes[this.grid.sampleIndex(a, b)];
		return code === undefined || code === this.#layer.noData
			? undefined
			: this.#layer.table[String(code)];
	}
}

/** Downloads one class tile, or gives `undefined` if the world does not have it. */
export async function loadClassTile(
	world: World,
	level: number,
	x: number,
	y: number,
	options: LoadOptions = {},
): Promise<ClassTile | undefined> {
	const layer = fullManifest(world)?.classes;
	const hash = layer?.tiles[String(level)]?.[`${x},${y}`];
	if (!layer || hash === undefined) return undefined;
	const buffer = await fetchBlob(world, hash, layer.blobSuffix, options);
	return new ClassTile(world.grid, layer, level, x, y, decodeClasses(buffer, world.grid));
}
