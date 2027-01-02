import type { TileLayout } from "../data/tile.ts";
import { buildGroundColours, type GroundInput } from "./ground-colours.ts";
import { BLOCK_VALUES, blockCells, measureBlocks } from "./terrain-blocks.ts";

/**
 * Stored in place of a vertex's parent height when the vertex has nothing to
 * morph to, because the parent level has no data there.
 */
export const NO_MORPH = -1e6;

export interface TerrainMeshInput {
	/** Samples are already decoded, so how they were encoded does not matter. */
	layout: Omit<TileLayout, "encoding">;
	/** Distance between the tile's samples in metres. */
	spacing: number;
	samples: Uint16Array<ArrayBuffer>;
	/** The tile one level coarser, and which quarter of it this tile covers. */
	parent?: { samples: Uint16Array<ArrayBuffer>; east: 0 | 1; north: 0 | 1 };
	/** What the ground is, for a world that says. */
	ground?: GroundInput;
}

/**
 * Vertex data for a tile's grid of `intervals + 1` squared vertices, ordered
 * by rows from south to north and west to east within a row.
 */
export interface TerrainMeshData {
	/** Per vertex: its height, then the height of the vertex it morphs to. */
	heights: Float32Array<ArrayBuffer>;
	/**
	 * Per vertex: the x and z of its unit normal, then of the parent's surface
	 * there, as 16-bit floats. The axes are x east, y up and z south.
	 */
	normals: Uint16Array<ArrayBuffer>;
	/** How high each block of it is, and how far off with fewer samples; see `measureBlocks`. */
	blocks: Float32Array<ArrayBuffer>;
	/** Triangles of the blocks that have holes in them, or `undefined` when every cell has data. */
	index: Uint32Array<ArrayBuffer> | undefined;
	/** Furthest that the parent level's surface is from this tile's, in metres. */
	error: number;
	/** Upward part of the unit normal where the ground is steepest, which is 1 if it is all level. */
	steepest: number;
	/** A pixel of colour per sample in the tile's file; see `buildGroundColours`. */
	ground: Uint8Array<ArrayBuffer> | undefined;
}

const float = new Float32Array(1);
const bits = new Uint32Array(float.buffer);

/** The 16-bit float nearest to a number from -1 to 1, as the GPU reads it. */
export function halfFloat(value: number): number {
	// Where a 16-bit float has its exponent, this leaves the same number of places for the fraction.
	float[0] = value * 2 ** -112;
	const found = bits[0]!;
	return (
		((found >>> 16) & 0x8000) | (((found & 0x7fffffff) + 0x0fff + ((found >>> 13) & 1)) >>> 13)
	);
}

/** Cells per strip; narrow strips let the GPU reuse transformed vertices. */
const STRIP = 16;

/**
 * Triangles for a grid of vertices, leaving out cells that `include` rejects.
 * Cells are split from south-west to north-east and wind anticlockwise from above.
 */
export function gridIndex(
	intervals: number,
	include?: (a: number, b: number) => boolean,
): Uint32Array<ArrayBuffer> {
	const index = new Uint32Array(intervals * intervals * 6);
	const row = intervals + 1;
	let count = 0;
	for (let strip = 0; strip < intervals; strip += STRIP) {
		const end = Math.min(strip + STRIP, intervals);
		for (let b = 0; b < intervals; b++) {
			for (let a = strip; a < end; a++) {
				if (include && !include(a, b)) continue;
				const sw = b * row + a;
				index[count++] = sw;
				index[count++] = sw + 1;
				index[count++] = sw + row + 1;
				index[count++] = sw;
				index[count++] = sw + row + 1;
				index[count++] = sw + row;
			}
		}
	}
	return count === index.length ? index : index.slice(0, count);
}

/** Builds a tile's vertex data. Meant to run in a worker. */
export function buildTerrainMesh(input: TerrainMeshInput): TerrainMeshData {
	const { layout, spacing, samples, parent } = input;
	const { intervals, apron, noData, scale, offset } = layout;
	const stride = intervals + 1 + 2 * apron;
	const row = intervals + 1;
	const at = (a: number, b: number) => (b + apron) * stride + a + apron;
	const heights = new Float32Array(row * row * 2);
	const normals = new Float32Array(row * row * 4);

	// Slope along one axis in metres per sample pair, using one side only
	// where the other has no data.
	const slope = (from: Uint16Array, k: number, delta: number): number => {
		const here = from[k]!;
		const before = from[k - delta]!;
		const after = from[k + delta]!;
		if (before === noData) return after === noData ? 0 : 2 * (after - here);
		return after === noData ? 2 * (here - before) : after - before;
	};
	let steepest = 1;
	const writeNormal = (from: Uint16Array, k: number, distance: number, target: number) => {
		const x = (-slope(from, k, 1) * scale) / (2 * distance);
		const z = (slope(from, k, stride) * scale) / (2 * distance);
		const length = Math.sqrt(x * x + z * z + 1);
		steepest = Math.min(steepest, 1 / length);
		normals[target] = x / length;
		normals[target + 1] = z / length;
	};

	let error = 0;
	let hasNoData = false;
	for (let b = 0; b <= intervals; b++) {
		for (let a = 0; a <= intervals; a++) {
			const vertex = b * row + a;
			const k = at(a, b);
			const value = samples[k]!;
			if (value === noData) {
				hasNoData = true;
				heights[vertex * 2 + 1] = NO_MORPH;
				continue;
			}
			heights[vertex * 2] = offset + value * scale;
			writeNormal(samples, k, spacing, vertex * 4);

			const oddA = a & 1;
			const oddB = b & 1;
			const target = at(a - oddA, b - oddB);
			const targetValue = samples[target]!;
			if (targetValue === noData) {
				heights[vertex * 2 + 1] = NO_MORPH;
				normals[vertex * 4 + 2] = normals[vertex * 4]!;
				normals[vertex * 4 + 3] = normals[vertex * 4 + 1]!;
				continue;
			}
			heights[vertex * 2 + 1] = offset + targetValue * scale;
			if (parent) {
				// The parent computes its own normals from these same samples.
				const half = intervals / 2;
				const pa = (a >> 1) + parent.east * half;
				const pb = (b >> 1) + parent.north * half;
				writeNormal(parent.samples, at(pa, pb), spacing * 2, vertex * 4 + 2);
			} else {
				writeNormal(samples, target, spacing, vertex * 4 + 2);
			}
			if (oddA || oddB) {
				// The parent's surface passes midway between these two samples.
				const other = samples[at(a + oddA, b + oddB)]!;
				if (other !== noData) {
					const gap = Math.abs(value - (targetValue + other) / 2) * scale;
					if (gap > error) error = gap;
				}
			}
		}
	}

	// Between the parent's samples its surface has the mean of their normals.
	for (let b = 0; b <= intervals; b++) {
		for (let a = 1 - (b & 1); a <= intervals; a += 2 - (b & 1)) {
			const [oddA, oddB] = [a & 1, b & 1];
			if (samples[at(a - oddA, b - oddB)] === noData) continue;
			if (samples[at(a + oddA, b + oddB)] === noData) continue;
			const vertex = (b * row + a) * 4;
			const [from, to] = [vertex - (oddB * row + oddA) * 4, vertex + (oddB * row + oddA) * 4];
			for (const n of [2, 3]) normals[vertex + n] = (normals[from + n]! + normals[to + n]!) / 2;
		}
	}
	const blocks = measureBlocks(intervals, (a, b) => {
		const value = samples[at(a, b)]!;
		return value === noData ? undefined : offset + value * scale;
	});

	let index: Uint32Array<ArrayBuffer> | undefined;
	if (hasNoData) {
		const cells = blockCells(intervals);
		const holed = (a: number, b: number) => {
			const block = Math.floor(b / cells) * (intervals / cells) + Math.floor(a / cells);
			return blocks[block * BLOCK_VALUES + 2] === Infinity;
		};
		index = gridIndex(
			intervals,
			(a, b) =>
				holed(a, b) &&
				samples[at(a, b)] !== noData &&
				samples[at(a + 1, b)] !== noData &&
				samples[at(a, b + 1)] !== noData &&
				samples[at(a + 1, b + 1)] !== noData,
		);
	}
	const ground = input.ground && buildGroundColours(input.ground, layout);
	return {
		heights,
		normals: Uint16Array.from(normals, halfFloat),
		blocks,
		index,
		error,
		steepest,
		ground,
	};
}
