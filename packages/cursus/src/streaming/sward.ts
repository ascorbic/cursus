import { forClass } from "../data/classes.ts";
import type { GroundClass } from "../data/manifest.ts";
import { scatter } from "./scatter.ts";

/**
 * The pattern of the ground: where grass is tall, where it is dry, where flowers
 * are in drifts and where the chalk shows. Plants are placed by it, and the
 * ground beneath and beyond them is coloured by it, so that the two agree at any
 * distance. Both read one picture of noise, the sheet, at three sizes, and both go
 * through the functions here, which work on numbers and on a shader's nodes alike.
 */

/** Pixels along a side of the sheet, and the metres that it covers when it is read at each size. */
export const SHEET = { size: 512, close: 32, fine: 256, broad: 2048 } as const;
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
	/** How far it is a crop. For one, `rough` is how far bare soil shows between the plants. */
	crop: T;
}
export const TRAITS = ["rough", "chalky", "flowers", "crop"] as const;

/** The pattern at a place, 0 to 1 each. */
export interface Pattern<T> {
	tall: T;
	dry: T;
	/** Which flowers there can be: each sort grows at one end of one of these, as `DRIFTS` says. */
	drift: T;
	other: T;
	/** Where the ground is scraped bare, by rabbits or wheels. */
	scraped: T;
	/** Rank tufts a metre or less across, such as cattle leave around their dung. */
	tufts: T;
	/** Metres that the stripes of a mower are off a straight line, and how far a ley has any, 0 to 1. */
	sweep: T;
	mown: T;
}

/** What the channels of the sheet are for, and how much of each is from the fine reading. */
const FINE_SHARE = { tall: 0.55, dry: 0.45, drift: 0.55, other: 0.5 } as const;

/** The pattern from the sheet's four channels, read at the close, the fine and the broad size. */
export function patternOf<T>(
	m: Maths<T>,
	close: readonly [T, T, T, T],
	fine: readonly [T, T, T, T],
	broad: readonly [T, T, T, T],
): Pattern<T> {
	const both = (n: 0 | 1 | 2 | 3, share: number) =>
		m.add(m.mul(fine[n], share), m.mul(broad[n], 1 - share));
	// The close noise breaks up the outline of a scrape into spurs and islands of turf.
	const ragged = m.add(m.mul(close[3], 0.26), m.mul(close[0], 0.22));
	const worn = m.mul(m.ramp(1.16, 1.34, m.add(fine[3], ragged)), m.ramp(0.5, 0.85, broad[3]));
	// Runs that rabbits and wheels keep to: short pieces of a line, and broken ones.
	const line = m.mul(
		m.ramp(0.485, 0.499, fine[2]),
		m.add(m.mul(m.ramp(0.501, 0.515, fine[2]), -1), 1),
	);
	const run = m.mul(m.mul(line, m.ramp(0.66, 0.8, broad[1])), m.ramp(0.3, 0.6, close[1]));
	return {
		tall: m.keep(m.ramp(0.22, 0.78, both(0, FINE_SHARE.tall))),
		dry: m.keep(m.ramp(0.2, 0.8, both(1, FINE_SHARE.dry))),
		drift: m.keep(both(2, FINE_SHARE.drift)),
		other: m.keep(both(3, FINE_SHARE.other)),
		scraped: m.keep(m.add(worn, m.mul(m.mul(run, 0.7), m.add(m.mul(worn, -1), 1)))),
		// With no edge of their own: from the air a sharp one is a spot of paint.
		tufts: m.keep(m.mul(m.ramp(0.62, 1, close[3]), m.ramp(0.25, 0.6, fine[1]))),
		sweep: m.keep(m.add(m.mul(m.add(broad[0], -0.5), 16), m.mul(m.add(fine[1], -0.5), 4))),
		mown: m.keep(m.ramp(0.6, 0.78, broad[1])),
	};
}

/**
 * Where each flower grows: which value of the pattern goes by, and between which
 * two. Ground that is coloured by one has to be at an end of the scale. A band in
 * the middle would follow the noise around like a contour, and look like marble.
 */
export const DRIFTS = {
	cowslip: ["drift", 0.66, 1.2],
	buttercup: ["drift", -0.2, 0.33],
	orchid: ["drift", 0.57, 0.66],
	daisy: ["other", 0.64, 1.2],
	oxeye: ["other", -0.2, 0.34],
	bluebell: ["other", 0.5, 1.2],
} as const;
/** How far the edge of a band is blurred. */
const DRIFT_EDGE = 0.045;

/** How far a place is inside the drifts of a flower, 0 to 1. */
export function inDrift<T>(
	m: Maths<T>,
	pattern: Pick<Pattern<T>, "drift" | "other">,
	flower: keyof typeof DRIFTS,
): T {
	const [by, low, high] = DRIFTS[flower];
	const at = pattern[by];
	return m.mul(
		m.ramp(low - DRIFT_EDGE, low + DRIFT_EDGE, at),
		m.add(m.mul(m.ramp(high - DRIFT_EDGE, high + DRIFT_EDGE, at), -1), 1),
	);
}

/** Share of the ground that is scraped bare. Steep slopes have thinner soil. */
export function scrapedShare<T>(m: Maths<T>, traits: Traits<T>, scraped: T, steep: T): T {
	return m.mul(scraped, m.ramp(0.3, 0.85, m.add(traits.chalky, m.mul(steep, 0.2))));
}

/** How far the grass is the lush growth of a verge, which the chalk does not starve. */
export function lushness<T>(m: Maths<T>, { rough, chalky, crop }: Traits<T>): T {
	return m.ramp(0.3, 0.85, m.add(m.add(rough, m.mul(chalky, -1.6)), m.mul(crop, -2)));
}

/** How far it is pasture that is fed and grazed, and so has the tufts that cattle leave. */
export function pastured<T>(m: Maths<T>, { rough, chalky, crop }: Traits<T>): T {
	const not = (value: T) => m.add(m.mul(value, -1), 1);
	return m.mul(
		m.mul(m.ramp(0.11, 0.18, rough), not(m.ramp(0.3, 0.5, rough))),
		m.mul(not(m.ramp(0.05, 0.2, chalky)), not(m.ramp(0, 0.5, crop))),
	);
}

type Rgb = readonly [red: number, green: number, blue: number];
/**
 * Colours that the pattern gives the ground, in linear light. Those that are
 * shifts multiply the colour of the class.
 */
export const SWARD_COLOURS = {
	/** Grassland on deep soil, and on thin soil over the chalk. */
	deep: [0.102, 0.135, 0.035],
	thin: [0.143, 0.157, 0.064],
	/** Grass beside a road. */
	lush: [0.078, 0.112, 0.033],
	/** Shifts towards straw where it is dry, and green where it is not. */
	straw: [0.94, 0.92, 0.88],
	fresh: [0.72, 0.88, 0.8],
	/** Old tussocks hold last year's leaves, and shade each other. */
	tussock: [0.72, 0.72, 0.74],
	/** The haze of seed heads over tall grass. */
	seed: [0.25, 0.228, 0.165],
	scrape: [0.33, 0.305, 0.25],
	cowslip: [0.38, 0.34, 0.085],
	buttercup: [0.4, 0.32, 0.03],
	daisy: [0.34, 0.345, 0.28],
	/** Shift of the rank tufts in a pasture. */
	rank: [0.6, 0.74, 0.55],
	/** Shifts of a ley where the mower went one way and where it came back. */
	swath: [1.055, 1.045, 1.035],
	swathBack: [0.94, 0.958, 0.95],
	/** Shift of a cereal, which is bluer than grass in May. */
	cereal: [0.9, 0.95, 1.16],
	/** Tilled soil on the chalk, which is pale and full of flints. */
	tilth: [0.158, 0.131, 0.084],
	/** The same in a tramline, where wheels have pressed it down. */
	tramline: [0.14, 0.117, 0.076],
} as const satisfies Record<string, Rgb>;
/** The most that each of those shows, where it is strongest. */
const SHOWS = {
	seed: 0.24,
	scrape: 0.85,
	cowslip: 0.08,
	buttercup: 0.07,
	daisy: 0.07,
	rank: 0.62,
	tilth: 0.45,
} as const;

/** The colour of the ground in linear light, given the colour of its class. */
export function swardColour<T>(
	m: Maths<T>,
	ground: readonly [T, T, T],
	traits: Traits<T>,
	pattern: Pattern<T>,
	steep: T,
	/** Which way the mower went over it, 0 or 1, from `swathAt`. */
	swath: T,
	/** How far it is turf, and not a track or a field beside it, by how much its class varies. */
	turfy: T,
): [T, T, T] {
	const { rough, chalky, flowers, crop } = traits;
	const C = SWARD_COLOURS;
	const not = (value: T) => m.add(m.mul(value, -1), 1);
	const grassy = not(crop);
	const lush = m.keep(lushness(m, traits));
	// Short grass has the pattern too, but faintly.
	const wild = m.keep(m.mul(m.add(m.mul(rough, 0.7), 0.3), grassy));
	const tussocks = m.keep(m.mul(m.mul(pattern.tall, rough), not(lush)));
	const seed = m.keep(
		m.mul(m.mul(m.mul(pattern.tall, rough), m.add(m.mul(pattern.dry, 0.7), 0.3)), SHOWS.seed),
	);
	const bloom = m.keep(m.mul(flowers, grassy));
	const starved = m.ramp(0.1, 0.4, chalky);
	const cast = (flower: "cowslip" | "buttercup" | "daisy") =>
		m.mul(m.mul(inDrift(m, pattern, flower), bloom), SHOWS[flower]);
	const cowslips = m.keep(m.mul(cast("cowslip"), starved));
	const buttercups = m.keep(cast("buttercup"));
	const daisies = m.keep(m.mul(cast("daisy"), starved));
	const bare = m.keep(m.mul(scrapedShare(m, traits, pattern.scraped, steep), SHOWS.scrape));
	const cereal = m.keep(m.mul(crop, not(flowers)));
	const rank = m.keep(m.mul(m.mul(pattern.tufts, pastured(m, traits)), SHOWS.rank));
	// Only a ley is as short as this, and not quite nothing.
	const ley = m.mul(
		m.mul(m.ramp(0.02, 0.045, rough), not(m.ramp(0.06, 0.09, rough))),
		m.mul(grassy, pattern.mown),
	);
	const there = m.keep(m.mul(ley, swath));
	const back = m.keep(m.mul(ley, not(swath)));
	/** Spring-sown crops have hardly covered the soil, and less in some places than in others. */
	const thin = m.keep(m.mul(m.mul(crop, rough), m.add(m.mul(pattern.tall, -0.45), SHOWS.tilth)));
	/** Crops come up a little better in some places than in others. */
	const stand = m.keep(m.add(m.mul(m.mul(m.add(pattern.tall, -0.5), crop), -0.16), 1));
	// The map's colours change along a ruled line from one sort of grassland to another, and traits do not.
	// Traits are a sample every 2 m, and where they end would be a staircase along the edge of a track,
	// so how much of it is turf goes by what the map's own colours blend there.
	const grassland = m.keep(
		m.mul(m.mul(m.ramp(0.02, 0.14, rough), turfShare(m, turfy)), not(m.ramp(0, 0.3, crop))),
	);
	const onChalk = m.keep(m.ramp(0, 0.36, chalky));
	return ([0, 1, 2] as const).map((n) => {
		const shift = (colour: Rgb, much: T) => m.mix(m.value(1), m.value(colour[n]), much);
		const blend = (from: T, colour: Rgb, much: T) => m.mix(from, m.value(colour[n]), much);
		const turf = m.mix(m.value(C.deep[n]), m.value(C.thin[n]), onChalk);
		let c = m.mix(ground[n], turf, grassland);
		c = blend(c, C.lush, m.mul(lush, 0.95));
		c = m.mul(c, shift(C.straw, m.mul(pattern.dry, wild)));
		c = m.mul(c, shift(C.fresh, m.mul(not(pattern.dry), wild)));
		c = m.mul(c, shift(C.tussock, tussocks));
		c = m.mul(c, shift(C.rank, rank));
		c = m.mul(m.mul(c, shift(C.swath, there)), shift(C.swathBack, back));
		c = blend(c, C.seed, seed);
		c = blend(c, C.buttercup, buttercups);
		c = blend(c, C.daisy, daisies);
		c = blend(c, C.cowslip, cowslips);
		c = m.mul(m.mul(c, shift(C.cereal, cereal)), stand);
		c = blend(c, C.tilth, thin);
		return blend(c, C.scrape, bare);
	}) as [T, T, T];
}

/** How much of a place is turf, from how much the ground varies there, as `GROUND_COLOURS` has it. */
export function turfShare<T>(m: Maths<T>, varies: T): T {
	return m.ramp(0.45, 1, varies);
}

/** Which way crops are drilled, as a whole-number direction so that it is exact: about 23 degrees. */
export const DRILLED = { east: 5 / 13, north: 12 / 13 } as const;
/**
 * Metres between the pairs of bare lines that a sprayer's wheels keep to, between
 * the two of a pair, and across each, with its blurred edge.
 */
export const TRAMLINES = { apart: 24, pair: 1.85, width: 0.42, edge: 0.07 } as const;
/** Metres between drilled rows of what is sown in spring. It has to go into `TRAMLINES.apart`. */
export const DRILL = 0.16;
/** Metres that a mower goes up a ley and back again. It has to go into `TRAMLINES.apart`. */
export const SWATH = 6;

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

/** Which way a mower went over a place from `acrossRows`, 0 or 1, and a blurred edge between. `sweep` is the pattern's. */
export function swathAt(across: number, sweep = 0): number {
	const at = (across + sweep) / SWATH;
	const along = Math.abs(at - Math.floor(at) - 0.5) * 2;
	return NUMBERS.ramp(0.45, 0.55, along);
}

const KEPT: Traits<number> = { rough: 0.3, chalky: 0.36, flowers: 0.8, crop: 0 };
const GRASS: Traits<number> = { rough: 0, chalky: 0, flowers: 0, crop: 0 };
const CROP: Traits<number> = { ...GRASS, crop: 1 };
const THIN: Traits<number> = { ...CROP, rough: 1 };
/** Traits by class. Chalk grassland here is what is grazed or mown. */
const TRAITS_OF: Readonly<Record<string, Traits<number>>> = {
	chalk_grassland: KEPT,
	rough_grassland: { rough: 1, chalky: 0.4, flowers: 0.35, crop: 0 },
	scrub: { rough: 0.9, chalky: 0.42, flowers: 0.2, crop: 0 },
	grassland: { rough: 0.2, chalky: 0, flowers: 0.35, crop: 0 },
	// Hardly anything but what `swardColour` knows a ley by.
	temporary_grass: { ...GRASS, rough: 0.05 },
	built_up: { ...GRASS, rough: 0.1, flowers: 0.15 },
	// A lawn that is cut each week, and one that is cut when somebody has the time.
	garden: { ...GRASS, rough: 0.04, flowers: 0.12 },
	churchyard: { ...GRASS, rough: 0.45, flowers: 0.5 },
	yard_tarmac: GRASS,
	yard_concrete: GRASS,
	yard_gravel: GRASS,
	yard_paving: GRASS,
	flower_bed: GRASS,
	woodland: { ...GRASS, rough: 0.1 },
	winter_cereal: CROP,
	spring_cereal: THIN,
	arable: { ...CROP, rough: 0.8 },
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
	// The size is a power of two, so this wraps, and for places below 0 too.
	const [west, east] = [x0 & (size - 1), (x0 + 1) & (size - 1)];
	const [low, high] = [(y0 & (size - 1)) * size, ((y0 + 1) & (size - 1)) * size];
	const [sw, se] = [(low + west) * 4, (low + east) * 4];
	const [nw, ne] = [(high + west) * 4, (high + east) * 4];
	const read = (n: number) => {
		const south = pixels[sw + n]! * (1 - fx) + pixels[se + n]! * fx;
		const north = pixels[nw + n]! * (1 - fx) + pixels[ne + n]! * fx;
		return (south * (1 - fy) + north * fy) / 255;
	};
	return [read(0), read(1), read(2), read(3)];
}

/** The pattern at a place, in metres east and north on the lattice. */
export function swardAt(east: number, north: number): Pattern<number> {
	const pixels = swardSheet();
	return patternOf(
		NUMBERS,
		readSheet(pixels, east / SHEET.close, north / SHEET.close),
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
