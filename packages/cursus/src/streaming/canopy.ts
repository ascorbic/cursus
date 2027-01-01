import type { ChunkLayer } from "./chunk-layer.ts";
import type { TreeChunkData } from "./jobs.ts";

/** Widest crown that there can be, in metres, with what it shades beyond its edge. */
const WIDEST = 12;
/** Share of the sky that one crown hides from the ground beneath it. */
const HIDES = 0.72;

/** Crowns as x and y in samples from some corner, and the radius in samples, three to a tree. */
export type Crowns = Float32Array<ArrayBuffer>;

/**
 * Finds the crowns over a square of ground, or gives `undefined` if it is not yet
 * known what trees are there, so that the answer never depends on what loaded
 * first. `west` and `south` are its corner on the National Grid, in metres.
 */
export function readCrowns(
	trees: ChunkLayer<TreeChunkData>,
	west: number,
	south: number,
	samples: number,
	spacing: number,
): Crowns | undefined {
	const { grid } = trees;
	const size = samples * spacing;
	const first = grid.chunkAt(west - WIDEST, south - WIDEST);
	const last = grid.chunkAt(west + size + WIDEST, south + size + WIDEST);
	const found: number[] = [];
	for (let y = first.y; y <= last.y; y++) {
		for (let x = first.x; x <= last.x; x++) {
			const chunk = trees.chunk(x, y);
			if (!chunk) continue;
			if (chunk.data === undefined) {
				if (chunk.failures > 0) continue;
				return undefined;
			}
			const { count, east, north, crown, height } = chunk.data.trees;
			const offEast = grid.toEasting(x, 0) - west;
			const offNorth = grid.toNorthing(y, 0) - south;
			for (let k = 0; k < count; k++) {
				const atNorth = offNorth + north[k]! / 100;
				if (atNorth < -WIDEST) continue;
				// They are in order of north.
				if (atNorth > size + WIDEST) break;
				const atEast = offEast + east[k]! / 100;
				if (atEast < -WIDEST || atEast > size + WIDEST) continue;
				const radius = crown[k]! > 0 ? crown[k]! / 100 : Math.min(8, height[k]! * 0.003);
				found.push(atEast / spacing, atNorth / spacing, radius / spacing);
			}
		}
	}
	return new Float32Array(found);
}

/**
 * How far leaves close over each sample of a square, 0 for open sky up to nearly
 * 1 in a wood. Meant to run in a worker.
 */
export function buildCanopy(crowns: Crowns, size: number, margin = 0): Float32Array<ArrayBuffer> {
	const open = new Float32Array(size * size).fill(1);
	for (let k = 0; k < crowns.length; k += 3) {
		const x = crowns[k]! + margin;
		const y = crowns[k + 1]! + margin;
		const radius = crowns[k + 2]!;
		const reach = radius * 1.25 + 0.5;
		for (let b = Math.max(0, Math.ceil(y - reach)); b <= Math.min(size - 1, y + reach); b++) {
			for (let a = Math.max(0, Math.ceil(x - reach)); a <= Math.min(size - 1, x + reach); a++) {
				const t = Math.min(1, Math.max(0, (reach - Math.hypot(a - x, b - y)) / (reach * 0.5)));
				open[b * size + a]! *= 1 - HIDES * t * t * (3 - 2 * t);
			}
		}
	}
	return open.map((value) => 1 - value);
}

/** Light that reaches the ground, and how much of the ground is dead leaves. The ground's material agrees. */
export const CANOPY = { dark: 0.62, litterFrom: 0.58, litterTo: 0.95, litterMost: 0.85 } as const;
/** Last year's beech leaves, in linear light. */
export const LITTER: readonly [number, number, number] = [0.2, 0.128, 0.068];

/** Changes a colour in linear light to what it is beneath a canopy. */
export function underCanopy(colour: number[], closed: number): void {
	const t = Math.min(
		1,
		Math.max(0, (closed - CANOPY.litterFrom) / (CANOPY.litterTo - CANOPY.litterFrom)),
	);
	const litter = t * t * (3 - 2 * t) * CANOPY.litterMost;
	for (let n = 0; n < 3; n++) {
		colour[n] = (colour[n]! + (LITTER[n]! - colour[n]!) * litter) * (1 - CANOPY.dark * closed);
	}
}
