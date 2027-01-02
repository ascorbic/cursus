/**
 * Where there are clouds, and how thick: fair-weather cumulus with flat bases, all at
 * one height. What is seen in the sky and what shades the land are both made from this,
 * so that they agree. It repeats, and the wind carries all of it along.
 */

/** How much of the sky has clouds. */
export type CloudCover = "clear" | "fair" | "cloudy";

export const CLOUD_LAYER = {
	/** Metres above datum of the bases, and the greatest thickness there can be. */
	base: 1200,
	depth: 800,
	/** Metres after which the field repeats, and its samples along a side. */
	across: 20_480,
	samples: 512,
	/** Metres of cloud that take away all but a third of the sunlight. */
	thinning: 110,
} as const;

interface Sort {
	/** Clouds along a side of the field, each somewhere in a square of its own. */
	along: number;
	/** Share of the squares that have one. */
	share: number;
	/** Metres from the middle to the edge, of the smallest and the largest. */
	radius: readonly [number, number];
	/** Thickness of a cloud as a share of how wide it is. */
	tall: number;
}

/** A few large ones, and more that are small. */
const SORTS: Readonly<Record<CloudCover, readonly Sort[]>> = {
	clear: [],
	fair: [
		{ along: 8, share: 0.9, radius: [650, 1350], tall: 0.36 },
		{ along: 15, share: 0.5, radius: [200, 560], tall: 0.5 },
	],
	cloudy: [
		{ along: 11, share: 0.95, radius: [800, 1350], tall: 0.27 },
		{ along: 18, share: 0.6, radius: [220, 600], tall: 0.4 },
	],
};

/** Numbers from 0 to 1 that are the same every time. */
export function repeatable(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

const { samples: SAMPLES, across: ACROSS, depth: DEPTH } = CLOUD_LAYER;
const METRES = ACROSS / SAMPLES;
/** `SAMPLES` is a power of 2. */
const wrap = (sample: number) => sample & (SAMPLES - 1);

/**
 * How thick the clouds are, as shares of `CLOUD_LAYER.depth`: rows from south to north, each
 * from west to east. Each cloud is a heap of domes, with smaller ones growing out of them.
 */
export function buildCloudField(cover: CloudCover): Float32Array<ArrayBuffer> {
	const field = new Float32Array(SAMPLES * SAMPLES);
	const random = repeatable(20_270_501);
	const between = (from: number, to: number) => from + (to - from) * random();
	const dome = (east: number, north: number, radius: number, top: number) => {
		const [x, y, r] = [east / METRES, north / METRES, radius / METRES];
		for (let row = Math.ceil(y - r); row <= y + r; row++) {
			for (let column = Math.ceil(x - r); column <= x + r; column++) {
				const away = ((column - x) ** 2 + (row - y) ** 2) / (r * r);
				if (away >= 1) continue;
				// Fourth powers are added up, which rounds off the valleys where domes meet.
				field[wrap(row) * SAMPLES + wrap(column)]! += top ** 4 * (1 - away) ** 2;
			}
		}
	};
	for (const { along, share, radius, tall } of SORTS[cover]) {
		const square = ACROSS / along;
		for (let n = 0; n < along * along; n++) {
			const east = ((n % along) + between(0.1, 0.9)) * square;
			const north = (Math.floor(n / along) + between(0.1, 0.9)) * square;
			// Small ones are more usual than large ones.
			const size = radius[0] + (radius[1] - radius[0]) * random() ** 1.7;
			const there = random() < share;
			const turned = random() * Math.PI;
			const long = between(1, 1.7);
			const domes = Math.round(between(7, 12));
			for (let each = 0; each < domes; each++) {
				const around = random() * 2 * Math.PI;
				const out = each === 0 ? 0 : Math.sqrt(random()) * 0.75;
				const own = size * (each === 0 ? 0.62 : between(0.24, 0.5));
				const [a, b] = [Math.cos(around) * out * long, Math.sin(around) * out];
				const top = (2 * size * tall * (1 - 0.55 * out) * between(0.75, 1.1)) / DEPTH;
				const x = east + size * (a * Math.cos(turned) - b * Math.sin(turned));
				const y = north + size * (a * Math.sin(turned) + b * Math.cos(turned));
				const knobs = Array.from({ length: 4 }, () => [random(), random(), random()] as const);
				if (!there) continue;
				dome(x, y, own, Math.min(0.85, top));
				for (const [way, far, wide] of knobs) {
					const [angle, off] = [way * 2 * Math.PI, Math.sqrt(far) * 0.85];
					dome(
						x + Math.cos(angle) * off * own,
						y + Math.sin(angle) * off * own,
						own * (0.22 + 0.24 * wide),
						Math.min(0.9, top * (Math.sqrt(1 - off * off) * 0.9 + 0.22)),
					);
				}
			}
		}
	}
	for (let n = 0; n < field.length; n++) field[n] = Math.min(0.97, field[n]! ** 0.25);
	return field;
}

/** The field at a place in metres, blended between its samples as the GPU does. */
export function sampleField(field: Float32Array, east: number, north: number): number {
	const [x, y] = [east / METRES, north / METRES];
	const [column, row] = [Math.floor(x), Math.floor(y)];
	const [right, up] = [x - column, y - row];
	const at = (c: number, r: number) => field[wrap(row + r) * SAMPLES + wrap(column + c)]!;
	const low = at(0, 0) * (1 - right) + at(1, 0) * right;
	const high = at(0, 1) * (1 - right) + at(1, 1) * right;
	return low * (1 - up) + high * up;
}

/**
 * Metres east and north by which the sun's rays move for each metre up, for a unit vector towards
 * it as the scene has it. A sun that is almost down is taken to be a little higher, as its
 * rays would otherwise cross the whole field.
 */
export function slantOf(sun: { x: number; y: number; z: number }): [number, number] {
	const up = Math.max(0.1, sun.y);
	return [sun.x / up, -sun.z / up];
}

/**
 * How much of the sun's light is lost, 0 to 1, by a ray that enters the clouds' bases
 * at each sample on its way to the sun.
 */
export function buildCloudShade(field: Float32Array, slant: readonly [number, number]) {
	const shade = new Float32Array(SAMPLES * SAMPLES);
	const steps = 10;
	const rise = DEPTH / steps;
	const length = rise * Math.hypot(slant[0], slant[1], 1);
	for (let step = 0; step < steps; step++) {
		const height = (step + 0.5) * rise;
		const c = Math.round((slant[0] * height) / METRES);
		const r = Math.round((slant[1] * height) / METRES);
		for (let row = 0; row < SAMPLES; row++) {
			const from = wrap(row + r) * SAMPLES;
			for (let column = 0; column < SAMPLES; column++) {
				const over = (field[from + wrap(column + c)]! * DEPTH - height) / rise + 0.5;
				if (over > 0) shade[row * SAMPLES + column]! += Math.min(1, over);
			}
		}
	}
	for (let n = 0; n < shade.length; n++) {
		shade[n] = 1 - Math.exp((-shade[n]! * length) / CLOUD_LAYER.thinning);
	}
	// The sun is half a degree wide and clouds have ragged edges, so their shadows are soft.
	return softened(softened(shade));
}

/** Samples of the sunlight among the clouds: along each side of the field, and upwards from the bases. */
export const SUN_GRID = { along: 256, up: 20 } as const;
/** Share of the light that `buildSunGrid` has left after a metre of cloud: its natural logarithm. */
export const SUN_GRID_LOSS = -0.004;
/** How much lower clouds are than the field on average, as billows are cut out of them, and over how much they begin. */
const CUT = 0.17;
const BEGINS = 0.12;

/**
 * How much sunlight gets to each place among the clouds, 0 to 255, in layers from the bases
 * up. It is smooth, so that no edges show in the shade that clouds cast on themselves, which
 * they would if each place looked for cloud at a few distances towards the sun.
 */
export function buildSunGrid(
	field: Float32Array,
	slant: readonly [number, number],
): Uint8Array<ArrayBuffer> {
	const { along, up } = SUN_GRID;
	const grid = new Uint8Array(along * along * up);
	const each = SAMPLES / along;
	const rise = DEPTH / up;
	const length = rise * Math.hypot(slant[0], slant[1], 1);
	const around = (n: number) => n & (along - 1);
	const thick = new Float32Array(along * along);
	for (let n = 0; n < thick.length; n++) {
		const [column, row] = [(n % along) * each, Math.floor(n / along) * each];
		// At the middle of its samples, as the GPU has both pictures.
		for (let k = 0; k < each * each; k++) {
			thick[n]! += field[(row + Math.floor(k / each)) * SAMPLES + column + (k % each)]!;
		}
		thick[n]! /= each * each;
	}
	// How far the sun's rays move from one layer to the next, in samples of this grid.
	const [x, y] = slant.map((by) => (by * rise * along) / ACROSS) as [number, number];
	const [east, north] = [Math.floor(x), Math.floor(y)];
	const [right, over] = [x - east, y - north];
	const weights = [(1 - right) * (1 - over), right * (1 - over), (1 - right) * over, right * over];
	let above = new Float32Array(along * along);
	for (let layer = up - 1; layer >= 0; layer--) {
		const height = (layer + 0.5) / up;
		const here = new Float32Array(along * along);
		for (let row = 0; row < along; row++) {
			const from = around(row + north) * along;
			const next = around(row + north + 1) * along;
			for (let column = 0; column < along; column++) {
				const [a, b] = [around(column + east), around(column + east + 1)];
				const at = row * along + column;
				const beyond =
					above[from + a]! * weights[0]! +
					above[from + b]! * weights[1]! +
					above[next + a]! * weights[2]! +
					above[next + b]! * weights[3]!;
				const inside = Math.min(1, Math.max(0, (thick[at]! - CUT - height) / BEGINS));
				// Half of what is in its own layer is behind it.
				const own = inside * length;
				here[at] = beyond + own;
				grid[layer * along * along + at] = Math.round(
					255 * Math.exp(SUN_GRID_LOSS * (beyond + own / 2)),
				);
			}
		}
		above = here;
	}
	return grid;
}

/** Each sample blended with those beside it. */
function softened(field: Float32Array): Float32Array {
	const pass = (from: Float32Array, across: number, up: number) => {
		const to = new Float32Array(from.length);
		for (let row = 0; row < SAMPLES; row++) {
			for (let column = 0; column < SAMPLES; column++) {
				const before = from[wrap(row - up) * SAMPLES + wrap(column - across)]!;
				const after = from[wrap(row + up) * SAMPLES + wrap(column + across)]!;
				const at = row * SAMPLES + column;
				to[at] = (before + 2 * from[at]! + after) / 4;
			}
		}
		return to;
	};
	return pass(pass(field, 1, 0), 0, 1);
}

/** Share of a field where there is any cloud. */
export function coverOf(field: Float32Array): number {
	return field.reduce((count, each) => count + (each > 0.02 ? 1 : 0), 0) / field.length;
}

/** Samples along a side of the billows, and metres after which they repeat. */
export const BILLOWS = { samples: 48, across: ACROSS / 27 } as const;

/** Lumps in clouds in three dimensions, 0 to 255, which repeat: rounded, with creases between them. */
export function buildBillows(): Uint8Array<ArrayBuffer> {
	const { samples } = BILLOWS;
	const sum = new Float32Array(samples ** 3);
	const random = repeatable(77);
	const around = (sample: number) => (sample + samples) % samples;
	for (const [cells, weight] of [
		[4, 0.62],
		[9, 0.38],
	] as const) {
		// How close each sample is to the nearest of some points, one in each cell.
		const size = samples / cells;
		const close = new Float32Array(samples ** 3);
		for (let cell = 0; cell < cells ** 3; cell++) {
			const x = ((cell % cells) + random()) * size;
			const y = ((Math.floor(cell / cells) % cells) + random()) * size;
			const z = (Math.floor(cell / cells ** 2) + random()) * size;
			for (let k = Math.ceil(z - size); k <= z + size; k++) {
				for (let j = Math.ceil(y - size); j <= y + size; j++) {
					const row = (around(k) * samples + around(j)) * samples;
					const off = (k - z) ** 2 + (j - y) ** 2;
					for (let i = Math.ceil(x - size); i <= x + size; i++) {
						const near = 1 - Math.sqrt(off + (i - x) ** 2) / size;
						const at = row + around(i);
						if (near > close[at]!) close[at] = near;
					}
				}
			}
		}
		for (let at = 0; at < sum.length; at++) sum[at]! += weight * close[at]!;
	}
	return Uint8Array.from(sum, (each) => Math.round(255 * Math.min(1, each * 1.25)));
}
