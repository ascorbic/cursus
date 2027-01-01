import { forClass } from "../data/classes.ts";
import type { GroundClass } from "../data/manifest.ts";
import { scatter } from "./scatter.ts";

/**
 * The pattern of the ground: where grass is tall, where it is dry, where flowers
 * are in drifts and where the chalk shows. Plants are placed by it, and the
 * ground beneath and beyond them is coloured by it, so that the two agree at any
 * distance. Both read one picture of noise, the sheet, at two sizes, and both go
 * through the functions here, which work on numbers and on a shader's nodes alike.
 */

/** Pixels along a side of the sheet, and the metres that it covers when it is read for each of the two sizes. */
export const SHEET = { size: 512, fine: 256, broad: 2048 } as const;
/** Metres after which the pattern repeats, so that positions can stay small on the GPU. */
export const SWARD_WRAP = SHEET.broad;
/** How far along the sheet the broad reading starts, so that the two are never the same noise. */
export const BROAD_OFFSET = { u: 0.37, v: 0.61 } as const;

/** What can be done with a value, for numbers and for a shader's nodes. */
export interface Maths<T> {
	value(number: number): T;
	add(a: T, b: T | number): T;
	mul(a: T, b: T | number): T;
	/** 0 up to `low`, 1 from `high`, and smooth in between. */
	ramp(low: number, high: number, at: T): T;
	/** `a` where `much` is 0, `b` where it is 1. */
	mix(a: T, b: T, much: T): T;
	/** Keeps something that is used more than once from being worked out again. */
	keep(value: T): T;
}

export const NUMBERS: Maths<number> = {
	value: (number) => number,
	add: (a, b) => a + b,
	mul: (a, b) => a * b,
	ramp(low, high, at) {
		const t = Math.min(1, Math.max(0, (at - low) / (high - low)));
		return t * t * (3 - 2 * t);
	},
	mix: (a, b, much) => a + (b - a) * much,
	keep: (value) => value,
};

/** What the ground at a place can be like, 0 to 1 each, by its class and what is around it. */
export interface Traits<T> {
	/** How far the grass is left to grow: none is cut or grazed at 1. */
	rough: T;
	/** How thin the soil is over the chalk. */
	chalky: T;
	/** How many flowers there are among the grass, or how far a crop is in flower. */
	flowers: T;
	/** How far it is a crop. */
	crop: T;
}
export const TRAITS = ["rough", "chalky", "flowers", "crop"] as const;

/** The pattern at a place, 0 to 1 each. */
export interface Pattern<T> {
	tall: T;
	dry: T;
	/** Which flowers there can be: each sort has a band of this, as `DRIFTS` says. */
	drift: T;
	/** Where the ground is scraped bare, by rabbits or wheels. */
	scraped: T;
}

/** What the four channels of the sheet are for. */
const FINE_SHARE = { tall: 0.55, dry: 0.45, drift: 0.55 } as const;

/** The pattern from the sheet's four channels, read at the fine size and at the broad one. */
export function patternOf<T>(
	m: Maths<T>,
	fine: readonly [T, T, T, T],
	broad: readonly [T, T, T, T],
): Pattern<T> {
	const both = (n: 0 | 1 | 2, share: number) =>
		m.add(m.mul(fine[n], share), m.mul(broad[n], 1 - share));
	return {
		tall: m.keep(m.ramp(0.22, 0.78, both(0, FINE_SHARE.tall))),
		dry: m.keep(m.ramp(0.2, 0.8, both(1, FINE_SHARE.dry))),
		drift: m.keep(both(2, FINE_SHARE.drift)),
		scraped: m.keep(m.mul(m.ramp(0.9, 0.99, fine[3]), m.ramp(0.5, 0.85, broad[3]))),
	};
}

/** Bands of `Pattern.drift` in which each flower grows. The ends of the scale are in the largest drifts. */
export const DRIFTS = {
	cowslip: [0.66, 1.2],
	orchid: [0.57, 0.64],
	daisy: [0.45, 0.53],
	oxeye: [0.36, 0.43],
	buttercup: [-0.2, 0.33],
} as const;
/** How far the edge of a band is blurred. */
const DRIFT_EDGE = 0.045;

/** How far a place is inside the drifts of a flower, 0 to 1. */
export function inDrift<T>(m: Maths<T>, drift: T, flower: keyof typeof DRIFTS): T {
	const [low, high] = DRIFTS[flower];
	return m.mul(
		m.ramp(low - DRIFT_EDGE, low + DRIFT_EDGE, drift),
		m.add(m.mul(m.ramp(high - DRIFT_EDGE, high + DRIFT_EDGE, drift), -1), 1),
	);
}

/** Share of the ground that is scraped bare. Steep slopes have thinner soil. */
export function scrapedShare<T>(m: Maths<T>, traits: Traits<T>, scraped: T, steep: T): T {
	return m.mul(scraped, m.ramp(0.3, 0.85, m.add(traits.chalky, m.mul(steep, 0.2))));
}

/** How far the grass is the lush growth of a verge, which the chalk does not starve. */
export function lushness<T>(m: Maths<T>, { rough, chalky }: Traits<T>): T {
	return m.ramp(0.3, 0.85, m.add(rough, m.mul(chalky, -1.6)));
}

type Rgb = readonly [red: number, green: number, blue: number];
/**
 * Colours that the pattern gives the ground, in linear light. Those that are
 * shifts multiply the colour of the class.
 */
export const SWARD_COLOURS = {
	/** Grass beside a road. */
	lush: [0.078, 0.118, 0.03],
	/** Shifts towards straw where it is dry, and green where it is not. */
	straw: [1.22, 1.07, 0.84],
	fresh: [0.84, 0.95, 0.82],
	/** Old tussocks hold last year's leaves, and shade each other. */
	tussock: [0.74, 0.74, 0.7],
	/** The haze of seed heads over tall grass. */
	seed: [0.3, 0.262, 0.165],
	scrape: [0.3, 0.265, 0.19],
	cowslip: [0.43, 0.37, 0.075],
	buttercup: [0.45, 0.34, 0.02],
	daisy: [0.4, 0.405, 0.32],
	/** Shift of a cereal, which is bluer than grass in May. */
	cereal: [0.9, 0.95, 1.16],
	/** Bare earth in a tramline. */
	tramline: [0.145, 0.11, 0.065],
} as const satisfies Record<string, Rgb>;
/** The most that each of those shows, where it is strongest. */
const SHOWS = { seed: 0.3, scrape: 0.85, cowslip: 0.11, buttercup: 0.09, daisy: 0.12 } as const;

/** The colour of the ground in linear light, given the colour of its class. */
export function swardColour<T>(
	m: Maths<T>,
	ground: readonly [T, T, T],
	traits: Traits<T>,
	pattern: Pattern<T>,
	steep: T,
): [T, T, T] {
	const { rough, chalky, flowers, crop } = traits;
	const C = SWARD_COLOURS;
	const not = (value: T) => m.add(m.mul(value, -1), 1);
	const grassy = not(crop);
	const lush = m.keep(lushness(m, traits));
	// Short grass has the pattern too, but faintly.
	const wild = m.keep(m.mul(m.add(m.mul(rough, 0.85), 0.15), grassy));
	const tussocks = m.keep(m.mul(m.mul(pattern.tall, rough), not(lush)));
	const seed = m.keep(
		m.mul(m.mul(m.mul(pattern.tall, rough), m.add(m.mul(pattern.dry, 0.7), 0.3)), SHOWS.seed),
	);
	const bloom = m.keep(m.mul(flowers, grassy));
	const starved = m.ramp(0.1, 0.4, chalky);
	const cast = (flower: "cowslip" | "buttercup" | "daisy") =>
		m.mul(m.mul(inDrift(m, pattern.drift, flower), bloom), SHOWS[flower]);
	const cowslips = m.keep(m.mul(cast("cowslip"), starved));
	const buttercups = m.keep(cast("buttercup"));
	const daisies = m.keep(m.mul(cast("daisy"), starved));
	const bare = m.keep(m.mul(scrapedShare(m, traits, pattern.scraped, steep), SHOWS.scrape));
	const cereal = m.keep(m.mul(crop, not(flowers)));
	/** Crops come up a little better in some places than in others. */
	const stand = m.keep(m.add(m.mul(m.mul(m.add(pattern.tall, -0.5), crop), -0.16), 1));
	return ([0, 1, 2] as const).map((n) => {
		const shift = (colour: Rgb, much: T) => m.mix(m.value(1), m.value(colour[n]), much);
		const blend = (from: T, colour: Rgb, much: T) => m.mix(from, m.value(colour[n]), much);
		let c = blend(ground[n], C.lush, m.mul(lush, 0.95));
		c = m.mul(c, shift(C.straw, m.mul(pattern.dry, wild)));
		c = m.mul(c, shift(C.fresh, m.mul(not(pattern.dry), wild)));
		c = m.mul(c, shift(C.tussock, tussocks));
		c = blend(c, C.seed, seed);
		c = blend(c, C.buttercup, buttercups);
		c = blend(c, C.daisy, daisies);
		c = blend(c, C.cowslip, cowslips);
		c = m.mul(m.mul(c, shift(C.cereal, cereal)), stand);
		return blend(c, C.scrape, bare);
	}) as [T, T, T];
}

/** Which way crops are drilled, as a whole-number direction so that it is exact: about 23 degrees. */
export const DRILLED = { east: 5 / 13, north: 12 / 13 } as const;
/**
 * Metres between the pairs of bare lines that a sprayer's wheels keep to, between
 * the two of a pair, and across each, with its blurred edge.
 */
export const TRAMLINES = { apart: 24, pair: 1.9, width: 0.62, edge: 0.14 } as const;

/** Metres across the rows of a crop, from a place in metres on the lattice. */
export function acrossRows(east: number, north: number): number {
	return east * DRILLED.north - north * DRILLED.east;
}

/** Metres from the middle of the nearest tramline, for a place from `acrossRows`. */
export function fromTramline(across: number): number {
	const { apart, pair } = TRAMLINES;
	const from = Math.abs(across - Math.round(across / apart) * apart);
	return Math.abs(from - pair / 2);
}

const KEPT: Traits<number> = { rough: 0.3, chalky: 0.36, flowers: 0.8, crop: 0 };
const GRASS: Traits<number> = { rough: 0, chalky: 0, flowers: 0, crop: 0 };
const CROP: Traits<number> = { ...GRASS, crop: 1 };
/** Traits by class. Chalk grassland here is what is grazed or mown. */
const TRAITS_OF: Readonly<Record<string, Traits<number>>> = {
	chalk_grassland: KEPT,
	rough_grassland: { rough: 1, chalky: 0.4, flowers: 0.35, crop: 0 },
	scrub: { rough: 0.9, chalky: 0.42, flowers: 0.2, crop: 0 },
	grassland: { rough: 0.2, chalky: 0, flowers: 0.35, crop: 0 },
	temporary_grass: { ...GRASS, rough: 0.05 },
	built_up: { ...GRASS, flowers: 0.15 },
	woodland: { ...GRASS, rough: 0.2 },
	winter_cereal: CROP,
	spring_cereal: CROP,
	arable: CROP,
	oilseed_rape: { ...CROP, flowers: 1 },
};
/** Chalk grassland on open range, which is hardly grazed. */
export const OPEN_TRAITS: Traits<number> = { rough: 1, chalky: 0.85, flowers: 0.6, crop: 0 };
export const VERGE_TRAITS: Traits<number> = { rough: 0.92, chalky: 0, flowers: 0.5, crop: 0 };
export const NO_TRAITS: Traits<number> = GRASS;

/** Traits of a class, or none for one that nothing grows on. */
export function classTraits(entry: Pick<GroundClass, "name" | "variant">): Traits<number> {
	return forClass(entry, TRAITS_OF) ?? NO_TRAITS;
}

/** Metres from a sealed road within which the ground is a verge, whatever is beyond it. */
export const VERGE_REACH = 4;
/** Classes that are grown or kept right up to a road on the map, but have a verge in life. */
export const VERGED: ReadonlySet<string> = new Set([
	"chalk_grassland",
	"grassland",
	"rough_grassland",
	"scrub",
	"temporary_grass",
	"winter_cereal",
	"spring_cereal",
	"arable",
	"oilseed_rape",
]);

/** Gives each value its rank among all, so that the result is spread evenly from 0 to 255. */
function evenly(values: Float32Array): Uint8Array<ArrayBuffer> {
	const bins = 1 << 14;
	let [low, high] = [Infinity, -Infinity];
	for (const value of values) {
		low = Math.min(low, value);
		high = Math.max(high, value);
	}
	const binOf = (value: number) =>
		Math.min(bins - 1, Math.floor(((value - low) / (high - low)) * bins));
	const below = new Uint32Array(bins + 1);
	for (const value of values) below[binOf(value) + 1]!++;
	for (let k = 0; k < bins; k++) below[k + 1]! += below[k]!;
	return Uint8Array.from(values, (value) =>
		Math.round((below[binOf(value)]! / values.length) * 255),
	);
}

/**
 * Several sizes of smooth noise together, each twice as fine and half as strong,
 * for a whole sheet, repeating at its edges. `cells` is how many of the largest
 * there are along a side.
 */
function noise(size: number, cells: number, octaves: number, salt: number): Float32Array {
	const values = new Float32Array(size * size);
	for (let octave = 0; octave < octaves; octave++) {
		const many = cells * 2 ** octave;
		const lattice = Float32Array.from({ length: many * many }, (_, k) =>
			scatter(k % many, Math.floor(k / many), salt + octave),
		);
		const places = Array.from({ length: size }, (_, k) => {
			const at = ((k + 0.5) / size) * many;
			const from = Math.floor(at);
			const t = at - from;
			return { from, to: (from + 1) % many, much: t * t * (3 - 2 * t) };
		});
		for (let y = 0, k = 0; y < size; y++) {
			const { from: south, to: north, much: v } = places[y]!;
			for (let x = 0; x < size; x++, k++) {
				const { from: west, to: east, much: u } = places[x]!;
				const sw = lattice[south * many + west]!;
				const nw = lattice[north * many + west]!;
				const low = sw + (lattice[south * many + east]! - sw) * u;
				const high = nw + (lattice[north * many + east]! - nw) * u;
				values[k]! += (low + (high - low) * v) / 2 ** octave;
			}
		}
	}
	return values;
}

let sheet: Uint8Array<ArrayBuffer> | undefined;

/**
 * Noise in four channels, each spread evenly over its range: how tall grass is,
 * how dry, where flowers drift, and scrapes. It is the same wherever it is made,
 * and is only made once in each worker.
 */
export function swardSheet(): Uint8Array<ArrayBuffer> {
	if (sheet) return sheet;
	const { size } = SHEET;
	const pixels = new Uint8Array(size * size * 4);
	const channels = [
		noise(size, 14, 5, 301),
		noise(size, 9, 4, 311),
		noise(size, 11, 5, 321),
		noise(size, 37, 4, 331),
	];
	for (const [n, values] of channels.entries()) {
		for (const [k, value] of evenly(values).entries()) pixels[k * 4 + n] = value;
	}
	return (sheet = pixels);
}

/** Reads the sheet as the GPU does, blending between pixels: `u` and `v` are in sheets. */
function readSheet(pixels: Uint8Array, u: number, v: number): [number, number, number, number] {
	const { size } = SHEET;
	const x = u * size - 0.5;
	const y = v * size - 0.5;
	const [x0, y0] = [Math.floor(x), Math.floor(y)];
	const [fx, fy] = [x - x0, y - y0];
	const at = (a: number, b: number) =>
		((((b % size) + size) % size) * size + (((a % size) + size) % size)) * 4;
	const corners = [at(x0, y0), at(x0 + 1, y0), at(x0, y0 + 1), at(x0 + 1, y0 + 1)] as const;
	const read = (n: number) => {
		const south = pixels[corners[0] + n]! * (1 - fx) + pixels[corners[1] + n]! * fx;
		const north = pixels[corners[2] + n]! * (1 - fx) + pixels[corners[3] + n]! * fx;
		return (south * (1 - fy) + north * fy) / 255;
	};
	return [read(0), read(1), read(2), read(3)];
}

/** The pattern at a place, in metres east and north on the lattice. */
export function swardAt(east: number, north: number): Pattern<number> {
	const pixels = swardSheet();
	return patternOf(
		NUMBERS,
		readSheet(pixels, east / SHEET.fine, north / SHEET.fine),
		readSheet(pixels, east / SHEET.broad + BROAD_OFFSET.u, north / SHEET.broad + BROAD_OFFSET.v),
	);
}

/** Metres from a standing stone within which the turf is kept short, and from which it is not. */
export const MOWN = [90, 150] as const;
/** Places of stones, in metres on the lattice. */
export type Monuments = readonly (readonly [east: number, north: number])[];

/** How far a place is among the stones of a monument, 0 to 1, where the turf is mown for visitors. */
export function mownAt(monuments: Monuments, east: number, north: number): number {
	let nearest = Infinity;
	for (const [x, y] of monuments) nearest = Math.min(nearest, Math.hypot(x - east, y - north));
	return 1 - NUMBERS.ramp(...MOWN, nearest);
}
