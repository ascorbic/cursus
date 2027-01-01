import { ChunkDecodeError, fullManifest } from "./chunks.ts";
import { fetchBlob, type LoadOptions, type World } from "./world.ts";

/** Kinds of tree, in the order of their codes. */
export const TREE_TYPES = ["unknown", "broadleaved", "conifer", "mixed"] as const;
export type TreeType = (typeof TREE_TYPES)[number];

const RECORD_BYTES = 16;

/**
 * The trees of a chunk, by column. Everything is in centimetres, and positions
 * are from the chunk's south-west corner: see `ChunkGrid`. They are ordered by
 * north and then east. Trees have no identity from one release to the next.
 */
export class TreeChunk {
	readonly count: number;
	readonly east: Int32Array;
	readonly north: Int32Array;
	/** Height of the ground above Ordnance Datum Newlyn. */
	readonly ground: Uint16Array;
	/** Height of the tree above the ground. */
	readonly height: Uint16Array;
	/** Radius of the crown, or 0 if it is not known. */
	readonly crown: Uint16Array;
	/** Position in `TREE_TYPES`. */
	readonly type: Uint8Array;
	/** Code in the `kinds` of the manifest's `trees`, or 0 if nothing more is known. */
	readonly kind: Uint8Array;

	constructor(count: number) {
		this.count = count;
		this.east = new Int32Array(count);
		this.north = new Int32Array(count);
		this.ground = new Uint16Array(count);
		this.height = new Uint16Array(count);
		this.crown = new Uint16Array(count);
		this.type = new Uint8Array(count);
		this.kind = new Uint8Array(count);
	}
}

/** Decodes the uncompressed bytes of a tree chunk. */
export function decodeTrees(buffer: ArrayBuffer): TreeChunk {
	if (buffer.byteLength % RECORD_BYTES !== 0) {
		throw new ChunkDecodeError(
			`A tree chunk should be a multiple of ${RECORD_BYTES} bytes but has ${buffer.byteLength}. ` +
				`The server may be missing the "Content-Encoding: br" header.`,
		);
	}
	const view = new DataView(buffer);
	const trees = new TreeChunk(buffer.byteLength / RECORD_BYTES);
	for (let k = 0; k < trees.count; k++) {
		const at = k * RECORD_BYTES;
		trees.east[k] = view.getInt32(at, true);
		trees.north[k] = view.getInt32(at + 4, true);
		trees.ground[k] = view.getUint16(at + 8, true);
		trees.height[k] = view.getUint16(at + 10, true);
		trees.crown[k] = view.getUint16(at + 12, true);
		const type = view.getUint8(at + 14);
		if (type >= TREE_TYPES.length) throw new ChunkDecodeError(`Unknown type of tree: ${type}`);
		trees.type[k] = type;
		trees.kind[k] = view.getUint8(at + 15);
	}
	return trees;
}

/** Downloads the trees of a chunk, or gives `undefined` if it has none. */
export async function loadTreeChunk(
	world: World,
	x: number,
	y: number,
	options: LoadOptions = {},
): Promise<TreeChunk | undefined> {
	const layer = fullManifest(world)?.trees;
	const hash = layer?.chunks[`${x},${y}`];
	if (!layer || hash === undefined) return undefined;
	return decodeTrees(await fetchBlob(world, hash, layer.blobSuffix, options));
}
