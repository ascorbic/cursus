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

/** Metres around a place that leaves have to close over for it to be inside a wood. */
const INSIDE = 12;
/**
 * How closed they have to be at the most open place around it: where it starts
 * to count, and where it is all wood. Within what is mapped as woodland, where
 * crowns part now and then, it is the mean along the way out that counts.
 */
const CLOSED = { mapped: [0.15, 0.45], other: [0.1, 0.35] } as const;

/**
 * How far each sample is inside a wood, from 0 to 1, given what `buildCanopy`
 * makes: 1 where leaves close over on every side. Beneath a row of trees, or an
 * avenue, there is open sky not far off, and grass.
 */
export function buildWoods(
	canopy: Float32Array,
	size: number,
	spacing: number,
	isWoodland: (k: number) => boolean = () => false,
): Float32Array<ArrayBuffer> {
	const woods = new Float32Array(size * size);
	const around = Array.from({ length: 12 }, (_, n) => {
		const angle = (n / 12) * Math.PI * 2;
		return [Math.cos(angle), Math.sin(angle)] as const;
	});
	const last = size - 1;
	for (let b = 0; b < size; b++) {
		for (let a = 0; a < size; a++) {
			// Where the crowns of a wood part there is still a wood, so two gaps do not count.
			if (canopy[b * size + a]! === 0) continue;
			const mapped = isWoodland(b * size + a);
			const [from, to] = CLOSED[mapped ? "mapped" : "other"];
			const closed: number[] = [];
			for (const [x, y] of around) {
				let [least, sum] = [1, 0];
				for (const share of [0.5, 1]) {
					const i = Math.min(last, Math.max(0, Math.round(a + (x * INSIDE * share) / spacing)));
					const j = Math.min(last, Math.max(0, Math.round(b + (y * INSIDE * share) / spacing)));
					const here = canopy[j * size + i]!;
					least = Math.min(least, here);
					sum += here;
				}
				closed.push(mapped ? sum / 2 : least);
			}
			closed.sort((p, q) => p - q);
			const t = Math.min(1, Math.max(0, (closed[2]! - from) / (to - from)));
			woods[b * size + a] = t * t * (3 - 2 * t);
		}
	}
	return woods;
}

/** Metres from a gap in a wood over which the leaves around it light it, and how much they make up for it. */
const AROUND = 7;
const MAKES_UP = 1.5;

/**
 * How much of the green light of a wood there is at each sample, 0 to 1, given how far inside
 * one it is: as much as that, and some in a gap between crowns too, where no leaves are overhead.
 */
export function buildLeafLight(
	canopy: Float32Array,
	woods: Float32Array,
	size: number,
	spacing: number,
): Float32Array<ArrayBuffer> {
	const reach = Math.round(AROUND / spacing);
	const pass = (from: Float32Array, step: number, next: number) => {
		const to = new Float32Array(from.length);
		for (let line = 0; line < size; line++) {
			const at = (n: number) => line * next + Math.min(size - 1, Math.max(0, n)) * step;
			let sum = 0;
			for (let n = -reach; n <= reach; n++) sum += from[at(n)]!;
			for (let n = 0; n < size; n++) {
				to[at(n)] = sum / (2 * reach + 1);
				sum += from[at(n + reach + 1)]! - from[at(n - reach)]!;
			}
		}
		return to;
	};
	const around = pass(pass(woods, 1, size), size, 1);
	return around.map((each, k) => {
		const gap = Math.max(0, 1 - canopy[k]! / 0.4);
		return Math.max(woods[k]!, Math.min(1, each * MAKES_UP) * gap);
	});
}

/** How much of the ground in a wood is dead leaves. The ground's material agrees. */
export const CANOPY = {
	litterFrom: 0.58,
	litterTo: 0.95,
	litterMost: 0.85,
} as const;
/** Dead leaves that have mostly turned to mould, in linear light. */
export const LITTER: readonly [number, number, number] = [0.112, 0.089, 0.059];

/**
 * Changes a colour in linear light to what the ground has beneath a canopy, and as far inside
 * a wood as `buildWoods` has it. How dark it is there is for the light and its shadows to say.
 */
export function underCanopy(colour: number[], closed: number, inside: number): void {
	const t = Math.min(
		1,
		Math.max(0, (closed - CANOPY.litterFrom) / (CANOPY.litterTo - CANOPY.litterFrom)),
	);
	const litter = t * t * (3 - 2 * t) * CANOPY.litterMost * inside;
	for (let n = 0; n < 3; n++) {
		colour[n]! += (LITTER[n]! - colour[n]!) * litter;
	}
}
