import type { Position } from "../data/vectors.ts";
import type { ChunkLayer } from "./chunk-layer.ts";
import type { VectorChunkData } from "./jobs.ts";
import { polygonDistance } from "./polygon.ts";

/** Where a stone meets the ground, in metres east and north of some corner. */
export interface StoneFoot {
	outline: Position[];
	/** Metres from the ground to its top. */
	height: number;
}

/** Metres from a tall stone over which the ground is darker. Low ones shade less. */
const REACH = 1.1;

function reachOf({ height }: StoneFoot): number {
	return REACH * Math.min(1, 0.35 + height * 0.3);
}

/**
 * The stones that stand or lie within `REACH` of a square of ground, as positions
 * from its south-west corner, or `undefined` if it is not known yet what is there.
 */
export function stonesAround(
	vectors: ChunkLayer<VectorChunkData>,
	easting: number,
	northing: number,
	size: number,
): StoneFoot[] | undefined {
	const [west, south] = [easting - REACH, northing - REACH];
	const [east, north] = [easting + size + REACH, northing + size + REACH];
	const { grid } = vectors;
	const first = grid.chunkAt(west, south);
	const last = grid.chunkAt(east, north);
	const found = new Map<string, StoneFoot>();
	for (let y = first.y; y <= last.y; y++) {
		for (let x = first.x; x <= last.x; x++) {
			if (!vectors.settledAt(grid.toEasting(x, 1), grid.toNorthing(y, 1))) return undefined;
			for (const block of vectors.chunk(x, y)?.data?.records.blocks ?? []) {
				if (block.minHeight > 0) continue;
				const [left, low, right, high] = block.bounds;
				if (grid.toEasting(x, left) > east || grid.toEasting(x, right) < west) continue;
				if (grid.toNorthing(y, low) > north || grid.toNorthing(y, high) < south) continue;
				found.set(`${block.id}/${block.part}`, {
					outline: block.footprint.outer.map(([a, b]) => [
						grid.toEasting(x, a) - easting,
						grid.toNorthing(y, b) - northing,
					]),
					height: block.height / 100,
				});
			}
		}
	}
	return [...found.values()];
}

/**
 * Where there are stones on a square of ground or within some metres of it, in
 * metres on the lattice, or `undefined` if it is not known yet. Of those that are
 * close together there is only one.
 */
export function monumentsAround(
	vectors: ChunkLayer<VectorChunkData>,
	easting: number,
	northing: number,
	size: number,
	within: number,
	lattice: { toI(easting: number): number; toJ(northing: number): number; spacing: number },
): [east: number, north: number][] | undefined {
	const { grid } = vectors;
	const first = grid.chunkAt(easting - within, northing - within);
	const last = grid.chunkAt(easting + size + within, northing + size + within);
	const found = new Map<string, [number, number]>();
	for (let y = first.y; y <= last.y; y++) {
		for (let x = first.x; x <= last.x; x++) {
			if (!vectors.settledAt(grid.toEasting(x, 1), grid.toNorthing(y, 1))) return undefined;
			for (const { bounds } of vectors.chunk(x, y)?.data?.records.blocks ?? []) {
				// The same place for a stone that is cut by the edge of a chunk, near enough.
				const east =
					Math.round((lattice.toI(grid.toEasting(x, bounds[0])) * lattice.spacing) / 10) * 10;
				const north =
					Math.round((lattice.toJ(grid.toNorthing(y, bounds[1])) * lattice.spacing) / 10) * 10;
				found.set(`${east},${north}`, [east, north]);
			}
		}
	}
	return [...found.values()];
}

/** How much of the light is kept from the ground at a place, from 0 to 1: all of it under a stone. */
export function contactShade(stones: readonly StoneFoot[], x: number, y: number): number {
	let lit = 1;
	for (const stone of stones) {
		const away = polygonDistance({ outer: stone.outline, holes: [] }, x, y) / reachOf(stone);
		if (away < 1) lit *= 1 - (1 - away) ** 2;
	}
	return 1 - lit;
}

export interface ContactInput {
	stones: StoneFoot[];
	/** Pixels along a side, and metres between them. The first is half a pixel from the corner. */
	size: number;
	spacing: number;
}

/** A picture of `contactShade`, south row first, with nothing in its outermost pixels. Meant to run in a worker. */
export function buildContact({ stones, size, spacing }: ContactInput): Uint8Array<ArrayBuffer> {
	const lit = new Float32Array(size * size).fill(1);
	for (const stone of stones) {
		const reach = reachOf(stone);
		const range = (axis: 0 | 1): [number, number] => {
			const values = stone.outline.map((point) => point[axis]);
			return [
				Math.max(1, Math.floor((Math.min(...values) - reach) / spacing)),
				Math.min(size - 2, Math.ceil((Math.max(...values) + reach) / spacing)),
			];
		};
		const [west, east] = range(0);
		const [south, north] = range(1);
		for (let b = south; b <= north; b++) {
			for (let a = west; a <= east; a++) {
				const shade = contactShade([stone], (a + 0.5) * spacing, (b + 0.5) * spacing);
				lit[b * size + a]! *= 1 - shade;
			}
		}
	}
	return Uint8Array.from(lit, (each) => Math.round((1 - each) * 255));
}
