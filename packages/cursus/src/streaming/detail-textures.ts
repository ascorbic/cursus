import { scatter } from "./scatter.ts";

/** Layers of the close-up texture that are surfaces. The first four are `SURFACES`, in the same order. */
export const DETAIL_LAYERS = [
	"turf",
	"chalk",
	"tarmac",
	"soil",
	"sarsen",
	"bluestone",
	"wornTarmac",
	"litter",
] as const;

/**
 * The layer after them, which is four sorts of smooth noise about 128, one to a
 * channel: two that are jagged, for the edges between surfaces, then two that are
 * broad, for mixing. It is meant to be stretched over more ground than the others.
 */
export const NOISE_LAYER = DETAIL_LAYERS.length;

/** Metres that one repeat of a surface covers. */
export const DETAIL_SIZE = 2;

/** One layer as it is made: everything repeats at the edges. */
export interface Sheet {
	/** Pixels along a side. */
	size: number;
	/** How light it is; only differences matter. */
	light: Float32Array;
	/** Height in metres. */
	height: Float32Array;
	/** How much there is of the layer's second colour, 0 to 1: flints, chalk, cracks, lichen or spots. */
	mark: Float32Array;
}

/** Smooth noise about 0, from -1 to 1, repeating after a whole number of cells each way. */
export function wave(u: number, v: number, cells: number, salt: number, rows = cells): number {
	const x = u * cells;
	const y = v * rows;
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const fx = x - x0;
	const fy = y - y0;
	const x1 = (x0 + 1) % cells;
	const y1 = (y0 + 1) % rows;
	const sx = fx * fx * (3 - 2 * fx);
	const sy = fy * fy * (3 - 2 * fy);
	const low = scatter(x0, y0, salt) * (1 - sx) + scatter(x1, y0, salt) * sx;
	const high = scatter(x0, y1, salt) * (1 - sx) + scatter(x1, y1, salt) * sx;
	return (low * (1 - sy) + high * sy) * 2 - 1;
}

/** Several sizes of noise together, each twice as fine and half as strong. */
export function waves(u: number, v: number, cells: number, octaves: number, salt: number): number {
	let sum = 0;
	for (let n = 0; n < octaves; n++) sum += wave(u, v, cells * 2 ** n, salt + n) / 2 ** n;
	return sum / 2;
}

/** The nearest two of points scattered one to a cell, and a random number for the nearest. */
const near = { first: 0, second: 0, id: 0 };
export function nearest(u: number, v: number, cells: number, salt: number): typeof near {
	const x = u * cells;
	const y = v * cells;
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	near.first = near.second = 9;
	for (let dy = -1; dy <= 1; dy++) {
		for (let dx = -1; dx <= 1; dx++) {
			const cx = (x0 + dx + cells) % cells;
			const cy = (y0 + dy + cells) % cells;
			const px = x0 + dx + scatter(cx, cy, salt) - x;
			const py = y0 + dy + scatter(cx, cy, salt + 1) - y;
			const distance = Math.sqrt(px * px + py * py);
			if (distance < near.first) {
				near.second = near.first;
				near.first = distance;
				near.id = scatter(cx, cy, salt + 2);
			} else if (distance < near.second) near.second = distance;
		}
	}
	return near;
}

export const ramp = (from: number, to: number, value: number) => {
	const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
	return t * t * (3 - 2 * t);
};

export function paint(size: number, at: (u: number, v: number) => [number, number, number]): Sheet {
	const light = new Float32Array(size * size);
	const height = new Float32Array(size * size);
	const mark = new Float32Array(size * size);
	for (let y = 0, k = 0; y < size; y++) {
		for (let x = 0; x < size; x++, k++) {
			[light[k], height[k], mark[k]] = at((x + 0.5) / size, (y + 0.5) / size);
		}
	}
	return { size, light, height, mark };
}

/** Lumps of stone of one size, as a height from 0 to 1 and a random number for each. */
function lumps(u: number, v: number, cells: number, share: number, salt: number) {
	const { first, id } = nearest(u, v, cells, salt);
	const there = id < share;
	const radius = 0.28 + 0.3 * (id / share);
	return { top: there ? Math.sqrt(Math.max(0, 1 - (first / radius) ** 2)) : 0, id: id / share };
}

/** How a stroke of a brush goes: what `strokes` draws one by one. */
interface Stroke {
	/** In repeats of the sheet, and its turn and bend in radians. */
	u: number;
	v: number;
	length: number;
	turn: number;
	bend: number;
}

/** Draws strokes over a sheet, and calls `at` for each pixel with how far along its stroke it is. */
function strokes(
	size: number,
	count: number,
	strokeOf: (n: number) => Stroke,
	at: (k: number, n: number, along: number) => void,
): void {
	for (let n = 0; n < count; n++) {
		let { u, v } = strokeOf(n);
		const { length, turn, bend } = strokeOf(n);
		const steps = Math.ceil(length * size * 1.3);
		for (let step = 0; step < steps; step++) {
			const along = step / steps;
			const angle = turn + bend * along;
			u += (Math.cos(angle) * length) / steps;
			v += (Math.sin(angle) * length) / steps;
			const x = ((Math.floor(u * size) % size) + size) % size;
			const y = ((Math.floor(v * size) % size) + size) % size;
			at(y * size + x, n, along);
		}
	}
}

/**
 * Turf from above: short fine blades that stand out from many small tufts, pale at
 * their tips, over moss and dead grass that is dark between them.
 */
function turf(size: number): Sheet {
	const sheet = paint(size, (u, v) => {
		const broad = waves(u, v, 9, 3, 1);
		const moss = waves(u, v, 64, 3, 5);
		return [
			-0.5 + broad * 0.2 + moss * 0.5,
			broad * 0.008 + moss * 0.003,
			ramp(0.1, 0.6, waves(u, v, 13, 3, 9)),
		];
	});
	// Each tuft is a few blades from one place.
	const [tufts, blades] = [10_000, 8];
	strokes(
		size,
		tufts * blades,
		(n) => {
			const tuft = Math.floor(n / blades);
			const way = scatter(n, 2, 20) * Math.PI * 2;
			const out = (0.004 * scatter(n, 5, 20)) / DETAIL_SIZE;
			return {
				u: scatter(tuft, 5, 21) + Math.cos(way) * out,
				v: scatter(tuft, 6, 21) + Math.sin(way) * out,
				length: (0.012 + 0.026 * scatter(n, 1, 20)) / DETAIL_SIZE,
				turn: way,
				bend: (scatter(n, 4, 20) - 0.5) * 0.9,
			};
		},
		(k, n, along) => {
			const tuft = Math.floor(n / blades);
			const own = (scatter(tuft, 3, 21) - 0.5) * 0.35 + (scatter(n, 3, 20) - 0.5) * 0.3;
			sheet.light[k] = own - 0.3 + along * 0.55;
			sheet.height[k] = 0.003 + 0.012 * along + 0.006 * scatter(tuft, 7, 21);
		},
	);
	return sheet;
}

/** Dead leaves lying on each other, most of them gone dark, with twigs among them. */
function litter(size: number): Sheet {
	const sheet = paint(size, (u, v) => {
		const broad = waves(u, v, 7, 4, 400);
		return [-0.55 + broad * 0.3, broad * 0.01, 0];
	});
	const count = 2600;
	for (let n = 0; n < count; n++) {
		const length = ((0.03 + 0.045 * scatter(n, 1, 410)) / DETAIL_SIZE) * size;
		const width = length * (0.24 + 0.16 * scatter(n, 2, 410));
		const turn = scatter(n, 3, 410) * Math.PI * 2;
		const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
		const [x0, y0] = [scatter(n, 4, 410) * size, scatter(n, 5, 410) * size];
		const shade = (scatter(n, 6, 410) - 0.5) * 0.7;
		const fresh = scatter(n, 7, 410) ** 3;
		const reach = Math.ceil(length / 2);
		for (let b = -reach; b <= reach; b++) {
			for (let a = -reach; a <= reach; a++) {
				const along = (a * cos + b * sin) / (length / 2);
				const across = (b * cos - a * sin) / (width / 2);
				const edge = along * along + Math.abs(across) ** 1.6;
				if (edge > 1) continue;
				const x = (((Math.round(x0) + a) % size) + size) % size;
				const y = (((Math.round(y0) + b) % size) + size) % size;
				const k = y * size + x;
				// Curled, with a rib down the middle, and dark where one lies over the next.
				const rib = Math.abs(across) < 0.2 ? 0.12 : 0;
				sheet.light[k] = shade + rib + across * 0.16 - ramp(0.7, 1, edge) * 0.3;
				sheet.height[k] = 0.006 + 0.006 * edge + 0.004 * scatter(n, 8, 410);
				sheet.mark[k] = fresh;
			}
		}
	}
	strokes(
		size,
		90,
		(n) => ({
			u: scatter(n, 1, 420),
			v: scatter(n, 2, 420),
			length: (0.08 + 0.22 * scatter(n, 3, 420)) / DETAIL_SIZE,
			turn: scatter(n, 4, 420) * Math.PI * 2,
			bend: (scatter(n, 5, 420) - 0.5) * 0.8,
		}),
		(k, n) => {
			sheet.light[k] = -0.1 + 0.4 * scatter(n, 6, 420);
			sheet.height[k] = 0.014;
			sheet.mark[k] = 0.3;
		},
	);
	return sheet;
}

/**
 * Chalk packed down by wheels, with fine rubble in it, and flints from one to
 * four centimetres across, or up to seven in the larger of the two samples that
 * are mixed.
 */
function chalk(size: number): Sheet {
	return paint(size, (u, v) => {
		const broad = waves(u, v, 4, 5, 30);
		const fine = waves(u, v, 90, 2, 36);
		let height = broad * 0.012 + fine * 0.001;
		let light = broad * 0.3 + fine * 0.25;
		for (const [cells, share, size] of [
			[48, 0.12, 0.003],
			[100, 0.3, 0.002],
			[190, 0.4, 0.001],
		] as const) {
			const { top, id } = lumps(u, v, cells, share, 40 + cells);
			if (top === 0) continue;
			height += top * size;
			light += 0.1 + id * 0.3;
		}
		const bend = wave(u, v, 60, 190) * 0.006;
		const flint = lumps(u + bend, v, 54, 0.05, 200);
		const flints = lumps(u, v + bend, 110, 0.07, 210);
		const mark = Math.max(ramp(0, 0.35, flint.top), ramp(0, 0.35, flints.top));
		height += flint.top * 0.005 + flints.top * 0.0025;
		return [mark > 0.5 ? flint.id - 0.5 + fine * 0.3 : light, height, mark];
	});
}

/** Chippings across a repeat of the tarmacs: 7 mm each, or 11 mm in the larger of the two samples that are mixed. */
const CHIPPINGS = 300;

/**
 * Chippings of tarmac as a light and a height: mostly fine ones, with some that are
 * larger and paler or darker, which are what is seen of it from a car, and hollows
 * between that are dark with binder. `worn` is how far they stand out of it.
 */
function aggregate(u: number, v: number, worn: number): { light: number; height: number } {
	const { first, id } = nearest(u, v, CHIPPINGS, 55);
	const stone = ramp(0.65, 0.2, first);
	const large = lumps(u, v, 130, 0.34, 57);
	const top = ramp(0, 0.5, large.top);
	const hollow = ramp(0.15, 0.7, waves(u, v, 84, 2, 59));
	const mottle = waves(u, v, 26, 3, 62);
	return {
		light:
			stone * (id - 0.42) * 0.95 +
			top * (large.id - 0.34) * (0.75 + 0.35 * worn) -
			hollow * (0.3 + 0.2 * worn) +
			mottle * (0.22 + 0.16 * worn),
		height: stone * 0.0015 + top * (0.0012 + 0.0012 * worn) - hollow * 0.0012,
	};
}

/** Even, closed tarmac, rolled flat. */
function tarmac(size: number): Sheet {
	return paint(size, (u, v) => {
		const broad = waves(u, v, 3, 4, 50);
		const { light, height } = aggregate(u, v, 0);
		return [broad * 0.16 + light, height + broad * 0.001, 0];
	});
}

/** Tarmac whose binder has worn away from the chippings, with fine cracks a metre or two apart. */
function wornTarmac(size: number): Sheet {
	return paint(size, (u, v) => {
		const broad = waves(u, v, 3, 4, 50);
		const { light, height } = aggregate(u, v, 1);
		const bend = (salt: number) =>
			waves(u, v, 5, 2, salt) * 0.05 + waves(u, v, 40, 2, salt + 4) * 0.008;
		const plate = nearest(u + bend(70), v + bend(80), 2, 65);
		// Each runs for a way and stops, or they would join up into a net.
		const crack =
			ramp(0.015, 0.004, plate.second - plate.first) * ramp(0.02, 0.16, waves(u, v, 3, 2, 90));
		return [broad * 0.3 + light, height + broad * 0.003 - crack * 0.001, crack];
	});
}

/** Tilled ground that rain has settled: crumbs and a few flat clods, and broken flints. */
function soil(size: number): Sheet {
	return paint(size, (u, v) => {
		const broad = waves(u, v, 6, 5, 80);
		const crumb = waves(u, v, 70, 3, 86);
		// Bent, so that clods have angles and bays and not round backs.
		const bend = waves(u, v, 34, 2, 88) * 0.016;
		let height = broad * 0.014 + crumb * 0.005;
		let light = broad * 0.35 + crumb * 0.6;
		for (const [cells, share, size] of [
			[44, 0.16, 0.012],
			[96, 0.3, 0.006],
		] as const) {
			const clod = nearest(u + bend, v - bend, cells, 90 + cells);
			if (clod.id > share) continue;
			const top = ramp(0.04, 0.3, clod.second - clod.first);
			height += top * size * (0.6 + 0.8 * crumb);
			light += top * (0.05 + 0.25 * (clod.id / share));
		}
		const warp = wave(u, v, 60, 190) * 0.006;
		const flint = lumps(u + warp, v - warp, 46, 0.045, 180);
		const chip = lumps(u - warp, v + warp, 100, 0.055, 184);
		const mark = Math.max(ramp(0, 0.35, flint.top), ramp(0, 0.35, chip.top));
		if (mark > 0.5) light = (flint.top > 0 ? flint.id : chip.id) - 0.5 + crumb * 0.2;
		return [light, height + flint.top * 0.007 + chip.top * 0.003, mark];
	});
}

function sarsen(size: number): Sheet {
	return paint(size, (u, v) => {
		const broad = waves(u, v, 3, 5, 110);
		const fine = waves(u, v, 70, 3, 116);
		const warp = waves(u, v, 11, 3, 118);
		const hollow = nearest(u + warp * 0.07, v + broad * 0.05, 7, 120);
		const pit = hollow.id < 0.35 ? ramp(0.4, 0.05, hollow.first) : 0;
		const pock = nearest(u + warp * 0.02, v + broad * 0.02, 34, 125);
		const hole = pock.id < 0.25 * (1 + warp) ? ramp(0.3 + pock.id * 0.5, 0.05, pock.first) : 0;
		const patch = waves(u, v, 5, 4, 130) + (nearest(u, v, 18, 135).first - 0.5) * -0.35;
		return [
			broad * 0.5 + fine * 0.5 - pit * 0.55 - hole * 0.5,
			broad * 0.05 + fine * 0.004 - pit * 0.016 - hole * 0.005,
			ramp(0.08, 0.24, patch) * (0.6 + 0.4 * ramp(-0.3, 0.2, fine)),
		];
	});
}

function bluestone(size: number): Sheet {
	return paint(size, (u, v) => {
		const broad = waves(u, v, 4, 4, 140);
		const fine = waves(u, v, 90, 2, 146);
		const spot = nearest(u, v, 40, 150);
		const mark = spot.id < 0.3 ? ramp(0.1 + spot.id, 0.05 + spot.id * 0.4, spot.first) : 0;
		// Long shallow facets, where flakes have come away.
		const facet = nearest(u + broad * 0.05, v, 5, 155);
		return [
			broad * 0.4 + fine * 0.35 + (facet.id - 0.5) * 0.25,
			broad * 0.02 + fine * 0.0015 + facet.first * 0.012,
			mark,
		];
	});
}

const SHEETS = { turf, chalk, tarmac, soil, sarsen, bluestone, wornTarmac, litter };

/** How much lighter or darker the lightest and darkest parts are drawn; 127 steps to 1. */
const CONTRAST: Readonly<Record<(typeof DETAIL_LAYERS)[number], number>> = {
	turf: 0.5,
	chalk: 0.3,
	tarmac: 0.5,
	soil: 0.5,
	sarsen: 0.42,
	bluestone: 0.36,
	wornTarmac: 0.5,
	litter: 0.5,
};

/** Cells across, and octaves, for each channel of `NOISE_LAYER`. */
const NOISES = [
	[32, 3],
	[32, 3],
	[6, 2],
	[10, 2],
] as const;

/**
 * Writes a sheet into a texture, from the byte `start`: red is how light it is, and
 * green and blue are how the surface leans along u and v, all about a mean of 128,
 * so that they come to nothing when seen from far enough away to be averaged. Alpha
 * is how much there is of a second colour.
 */
export function packSheet(
	{ size, light, height, mark }: Sheet,
	contrast: number,
	pixels: Uint8Array,
	start: number,
	metres = DETAIL_SIZE / size,
): void {
	// The ends are bent in, which moves the mean, so it is taken out before and after.
	for (const tone of [(value: number) => value, Math.tanh]) {
		for (let k = 0; k < light.length; k++) light[k] = tone(light[k]!);
		const mean = light.reduce((sum, value) => sum + value, 0) / light.length;
		for (let k = 0; k < light.length; k++) light[k]! -= mean;
	}
	const byte = (value: number) => Math.round(Math.min(1, Math.max(-1, value)) * 127) + 128;
	for (let y = 0, k = 0; y < size; y++) {
		for (let x = 0; x < size; x++, k++) {
			const east = height[y * size + ((x + 1) % size)]! - height[y * size + ((x || size) - 1)]!;
			const north = height[((y + 1) % size) * size + x]! - height[((y || size) - 1) * size + x]!;
			const [u, v] = [-east / (2 * metres), -north / (2 * metres)];
			const length = Math.hypot(u, v, 1);
			const p = start + k * 4;
			pixels[p] = byte(light[k]! * (contrast / 0.5));
			pixels[p + 1] = byte(u / length);
			pixels[p + 2] = byte(v / length);
			pixels[p + 3] = Math.round(Math.min(1, Math.max(0, mark[k]!)) * 255);
		}
	}
}

/**
 * Draws the close-up texture: `size` by `size` pixels for each of
 * `DETAIL_LAYERS` in turn, every one of which repeats without a seam, as `packSheet`
 * lays them out. `NOISE_LAYER` follows them. Meant to run in a worker.
 */
export function buildDetailTextures(size: number): Uint8Array<ArrayBuffer> {
	const pixels = new Uint8Array(size * size * 4 * (DETAIL_LAYERS.length + 1));
	for (const [layer, name] of DETAIL_LAYERS.entries()) {
		packSheet(SHEETS[name](size), CONTRAST[name], pixels, layer * size * size * 4);
	}
	for (let y = 0, p = NOISE_LAYER * size * size * 4; y < size; y++) {
		for (let x = 0; x < size; x++, p += 4) {
			const [u, v] = [(x + 0.5) / size, (y + 0.5) / size];
			for (const [channel, [cells, octaves]] of NOISES.entries()) {
				pixels[p + channel] =
					128 + Math.round(127 * waves(u, v, cells, octaves, 300 + channel * 10));
			}
		}
	}
	return pixels;
}
