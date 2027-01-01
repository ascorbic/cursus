import { ChunkDecodeError, fullManifest } from "./chunks.ts";
import { fetchBlob, type LoadOptions, type World } from "./world.ts";

// Every number here is a whole number of centimetres. Positions are from the
// chunk's south-west corner (see `ChunkGrid`), and heights that are not of
// something above the ground are above Ordnance Datum Newlyn.

export type Position = [east: number, north: number];

export interface Polygon {
	/** Anticlockwise. The first point is not repeated at the end. */
	outer: Position[];
	/** Clockwise. */
	holes: Position[][];
}

export type Confidence = "surveyed" | "mapped" | "inferred" | "conjectural";
export type HeightSource = "measured" | "inferred" | "authored";

interface BaseRecord {
	/** Persistent feature ID, the same in every reconstruction that has the feature. */
	id: string;
	/** Which polygon of the feature this is, or which piece of a way, from 0. */
	part: number;
	class: string;
	name: string | null;
	/** Such as `intact` or `ruin`. */
	state: string;
	/** Which version of the feature this is. */
	version: string;
	confidence: Confidence;
	/** West, south, east and north. */
	bounds: [number, number, number, number];
}

/** A footprint raised into a solid. It is whole in every chunk that it is in. */
export interface BuildingRecord extends BaseRecord {
	footprint: Polygon;
	/** Height of the ground under it. */
	base: number;
	/** Height of its top above `base`. */
	height: number;
	/** Height of its underside above `base`: 0 unless it is held up, as a lintel is. */
	minHeight: number;
	heightSource: HeightSource;
}

/** A stone, as a solid. The site that it is for has the same ID. */
export interface BlockRecord extends BuildingRecord {
	/** Such as `sarsen`, `bluestone` or `sandstone`, or null if it is not known. */
	material: string | null;
	/** Thousandths by which its top is smaller than its footprint, about the footprint's centroid. */
	taper: number;
	/** How far the middle of its top is east and north of the footprint's. */
	lean: Position;
	/**
	 * Thousandths of a metre that its top rises for each metre east and north.
	 * `height` is that of its highest corner.
	 */
	slope: Position;
}

/** A place of interest. It has either a point or an outline. */
export interface SiteRecord extends BaseRecord {
	point: Position | null;
	outline: Polygon | null;
}

/**
 * A piece of a way. Ways are cut at the edges of chunks: to join one up again,
 * put the pieces with its ID in order of `part`.
 */
export interface WayRecord extends BaseRecord {
	/** The centreline, with a height at each vertex, or null where there is no terrain. */
	line: [east: number, north: number, height: number | null][];
	/**
	 * For each vertex, the identifier of its node if the way ends there or meets
	 * another, and otherwise null. Ways join only where they have a node in common.
	 */
	nodes: (string | null)[];
	width: number;
	reference: string | null;
	surface: string | null;
	access: string | null;
	/** Which way traffic may go, along the whole way from part 0. */
	oneWay: "no" | "forward" | "backward";
	bridge: boolean;
	tunnel: boolean;
	/** Above 0 passes over what is on the ground, and below 0 passes under it. */
	layer: number;
}

export type VectorRecord = BuildingRecord | SiteRecord | WayRecord;

/** The features in a chunk. Each list is in order of ID and then part. */
export interface VectorChunk {
	blocks: BlockRecord[];
	buildings: BuildingRecord[];
	sites: SiteRecord[];
	ways: WayRecord[];
}

const KINDS = ["blocks", "buildings", "sites", "ways"] as const;

// Fields that only some records have, by kind.
const FIELDS = {
	blocks: ["footprint", "base", "height", "heightSource"],
	buildings: ["footprint", "base", "height", "heightSource"],
	sites: ["point", "outline"],
	ways: ["line", "nodes", "width", "oneWay", "bridge", "tunnel", "layer"],
} as const satisfies Record<(typeof KINDS)[number], readonly string[]>;
const COMMON = ["id", "part", "class", "name", "state", "version", "confidence", "bounds"];

function parseJson(buffer: ArrayBuffer, what: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder().decode(buffer));
	} catch (cause) {
		throw new ChunkDecodeError(
			`${what} is not JSON. The server may be missing the "Content-Encoding: br" header.`,
			{ cause },
		);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new ChunkDecodeError(`${what} must be a JSON object`);
	}
	return value as Record<string, unknown>;
}

/**
 * Decodes the uncompressed bytes of a vector chunk. Blobs are named by the hash
 * of their contents, so this checks that each record has the fields of its
 * kind, which a client of another version might not expect, but not every value.
 * Solids from before there was a `minHeight` all stand on the ground, and the
 * material of blocks from before there was a `material` is not known. Blocks
 * with no `taper`, `lean` or `slope` are their footprints raised straight up.
 */
export function decodeVectors(buffer: ArrayBuffer): VectorChunk {
	const chunk = parseJson(buffer, "A vector chunk");
	for (const kind of KINDS) {
		const records = chunk[kind];
		if (!Array.isArray(records)) {
			throw new ChunkDecodeError(`A vector chunk must have a list of ${kind}`);
		}
		for (const record of records as Record<string, unknown>[]) {
			for (const field of [...COMMON, ...FIELDS[kind]]) {
				if (record[field] === undefined) {
					throw new ChunkDecodeError(`A record in ${kind} has no "${field}"`);
				}
			}
		}
	}
	const decoded = chunk as unknown as VectorChunk;
	for (const solids of [decoded.blocks, decoded.buildings]) {
		for (const solid of solids) solid.minHeight ??= 0;
	}
	for (const block of decoded.blocks) {
		block.material ??= null;
		block.taper ??= 0;
		block.lean ??= [0, 0];
		block.slope ??= [0, 0];
	}
	return decoded;
}

/** Downloads the features of a chunk, or gives `undefined` if it has none. */
export async function loadVectorChunk(
	world: World,
	x: number,
	y: number,
	options: LoadOptions = {},
): Promise<VectorChunk | undefined> {
	const layer = fullManifest(world)?.vectors;
	const hash = layer?.chunks[`${x},${y}`];
	if (!layer || hash === undefined) return undefined;
	return decodeVectors(await fetchBlob(world, hash, layer.blobSuffix, options));
}

/** What became of a feature ID that is no longer used. */
export interface Redirect {
	/**
	 * `continues` is the same feature under another ID, `merged` is now part of
	 * another, `split` is now several, and `gone` is nothing.
	 */
	fate: "continues" | "merged" | "split" | "gone";
	/** IDs that it went into, which may be retired themselves. */
	into: string[];
}

const FATES: readonly unknown[] = ["continues", "merged", "split", "gone"];

/**
 * Downloads the table of retired feature IDs, for reading old saves. What to do
 * with saved state is up to the game. It is empty for a world with only terrain.
 */
export async function loadRedirects(
	world: World,
	options: LoadOptions = {},
): Promise<Map<string, Redirect>> {
	const layer = fullManifest(world)?.redirects;
	if (!layer) return new Map();
	const buffer = await fetchBlob(world, layer.hash, layer.blobSuffix, options);
	const table = parseJson(buffer, "The table of redirects") as Record<string, Redirect>;
	for (const [id, redirect] of Object.entries(table)) {
		if (!FATES.includes(redirect.fate) || !Array.isArray(redirect.into)) {
			throw new ChunkDecodeError(`The redirect of ${id} is not valid`);
		}
	}
	return new Map(Object.entries(table));
}
