import { Color, DataTexture, FloatType, NearestFilter, RGBAFormat } from "three/webgpu";
import { type Plant, PLANTS } from "../streaming/cover-rules.ts";
import { scatter } from "../streaming/scatter.ts";

/** Every plant is this many kites, so that one draw can hold any mixture of plants. */
export const KITES = 12;
/** Pixels for each corner in the texture: see `createPlantModels`. */
export const CORNER_PIXELS = 3;

type Vector = readonly [x: number, y: number, z: number];

/** A blade, petal or stalk: two triangles from a base to a tip, widest in between. */
interface Kite {
	base: Vector;
	middle: Vector;
	tip: Vector;
	/** From the middle to one side. */
	side: Vector;
	/** Colour in CSS, or undefined for the colour of the grass. */
	colour?: string;
}

const STALK = "#7d9a4a";

/** Plants are one unit high. */
function grass(
	seed: number,
	shape: { spread: number; lean: number; width: number; droop: number },
): Kite[] {
	return Array.from({ length: KITES }, (_, k) => {
		const random = (n: number) => scatter(k, n, seed);
		const turn = ((k + random(0) * 0.8) / KITES) * 2 * Math.PI;
		const [east, south] = [Math.cos(turn), Math.sin(turn)];
		const out = shape.spread * Math.sqrt(random(1));
		const tall = 0.55 + 0.45 * random(2);
		const lean = shape.lean * (0.3 + random(3));
		const point = (along: number, y: number): Vector => [
			east * (out + lean * along),
			y * tall,
			south * (out + lean * along),
		];
		const face = turn + Math.PI / 2 + (random(4) - 0.5) * 1.6;
		return {
			base: point(0, 0),
			middle: point(0.35, 0.55),
			tip: point(1, 1 - shape.droop * random(5)),
			side: [Math.cos(face) * shape.width, 0, Math.sin(face) * shape.width],
		};
	});
}

function stalk(from: Vector, to: Vector, width: number, colour = STALK): Kite {
	const middle = from.map((value, n) => (value + to[n]!) / 2) as unknown as Vector;
	return { base: from, middle, tip: to, side: [width, 0, width * 0.6], colour };
}

/** Petals around a centre, tilted up by `cup`. */
function petals(
	centre: Vector,
	count: number,
	radius: number,
	width: number,
	cup: number,
	colours: readonly string[],
): Kite[] {
	return Array.from({ length: count }, (_, k) => {
		const turn = (k / count) * 2 * Math.PI;
		const at = (out: number): Vector => [
			centre[0] + Math.cos(turn) * radius * out,
			centre[1] + radius * out * cup,
			centre[2] + Math.sin(turn) * radius * out,
		];
		return {
			base: at(0),
			middle: at(0.65),
			tip: at(1),
			side: [-Math.sin(turn) * width, 0, Math.cos(turn) * width],
			colour: colours[k % colours.length]!,
		};
	});
}

/** Florets hanging or held around a stalk. */
function spike(
	count: number,
	seed: number,
	place: (k: number, random: (n: number) => number) => { from: Vector; to: Vector },
	width: number,
	colours: readonly string[],
): Kite[] {
	return Array.from({ length: count }, (_, k) => {
		const { from, to } = place(k, (n) => scatter(k, n, seed));
		const turn = (k / count) * 7;
		const middle = from.map((value, n) => value * 0.35 + to[n]! * 0.65) as unknown as Vector;
		return {
			base: from,
			middle,
			tip: to,
			side: [Math.cos(turn) * width, width * 0.3, Math.sin(turn) * width],
			colour: colours[k % colours.length]!,
		};
	});
}

/** A flat rosette of leaves. */
function rosette(count: number, length: number, width: number): Kite[] {
	return petals([0, 0.02, 0], count, length, width, 0.25, ["#6f8f45", "#64833f"]);
}

const MODELS: Readonly<Record<Plant, () => Kite[]>> = {
	turf: () => grass(1, { spread: 1.7, lean: 0.7, width: 0.038, droop: 0.3 }),
	turfOpen: () => grass(2, { spread: 2, lean: 1, width: 0.034, droop: 0.5 }),
	tuft: () => grass(3, { spread: 0.45, lean: 0.4, width: 0.02, droop: 0.2 }),
	tuftOpen: () => grass(4, { spread: 0.3, lean: 0.75, width: 0.015, droop: 0.45 }),
	cereal: () => grass(5, { spread: 0.16, lean: 0.4, width: 0.022, droop: 0.35 }),
	rape: () => [
		stalk([0, 0, 0], [0.02, 0.95, 0.02], 0.007),
		stalk([0, 0.45, 0], [0.12, 0.88, 0.07], 0.005),
		...rosette(2, 0.17, 0.05).map((leaf) => lift(leaf, 0.35)),
		...spike(
			8,
			6,
			(k, random) => {
				const top: Vector = k < 5 ? [0.02, 0.84 + k * 0.035, 0.02] : [0.12, 0.72 + k * 0.025, 0.07];
				const turn = k * 2.4;
				const out = 0.045 + random(1) * 0.02;
				return {
					from: top,
					to: [top[0] + Math.cos(turn) * out, top[1] + 0.03, top[2] + Math.sin(turn) * out],
				};
			},
			0.026,
			["#f0dc2c", "#e5cd1f", "#f6e64a"],
		),
	],
	daisy: () => [
		stalk([0, 0, 0], [0.05, 0.96, 0], 0.018),
		...petals([0.05, 0.96, 0], 8, 0.19, 0.06, 0.12, ["#f7f5ef", "#efeaea"]),
		...petals([0.05, 1, 0], 3, 0.085, 0.075, 0, ["#eebc22"]),
	],
	buttercup: () => [
		stalk([0, 0, 0], [0.06, 0.95, 0.02], 0.009),
		stalk([0.02, 0.4, 0], [-0.16, 0.78, 0.08], 0.007),
		...petals([0.06, 0.95, 0.02], 5, 0.1, 0.05, 0.55, ["#f4cf1c", "#f9d930"]),
		...petals([-0.16, 0.78, 0.08], 4, 0.07, 0.04, 0.7, ["#f4cf1c", "#f9d930"]),
		...rosette(1, 0.25, 0.06),
	],
	cowslip: () => [
		stalk([0, 0, 0], [0.02, 0.9, 0], 0.014, "#9db36d"),
		...rosette(3, 0.42, 0.1),
		...spike(
			8,
			8,
			(k, random) => {
				const turn = (k / 8) * 2 * Math.PI;
				const out = 0.1 + random(1) * 0.05;
				const from: Vector = [
					0.02 + Math.cos(turn) * out * 0.4,
					0.93 + random(2) * 0.06,
					Math.sin(turn) * out * 0.4,
				];
				return {
					from,
					to: [0.02 + Math.cos(turn) * out, from[1] - 0.17, Math.sin(turn) * out],
				};
			},
			0.034,
			["#cfd48a", "#f0cf3a", "#f4d84c"],
		),
	],
	orchid: () => [
		stalk([0, 0, 0], [0, 0.95, 0], 0.014, "#6d5a5e"),
		...rosette(2, 0.4, 0.07),
		...spike(
			9,
			9,
			(k, random) => {
				const turn = k * 2.4;
				const up = 0.5 + (k / 9) * 0.45;
				const out = 0.13 * (1.15 - k / 14) + random(1) * 0.02;
				return {
					from: [0, up, 0],
					to: [Math.cos(turn) * out, up + 0.05, Math.sin(turn) * out],
				};
			},
			0.05,
			["#8f3f8c", "#a552a0", "#7a3480"],
		),
	],
};

function lift(kite: Kite, by: number): Kite {
	const up = ([x, y, z]: Vector): Vector => [x, y + by, z];
	return { ...kite, base: up(kite.base), middle: up(kite.middle), tip: up(kite.tip) };
}

/**
 * All the plants as a texture, a row for each of `PLANTS`. Each corner of each
 * kite, in the order of base, two sides and tip, has three pixels: the place on
 * the kite's spine and how far up the plant it is; the way out to its side; and
 * its colour in linear light, with 1 after it if it is to be the grass's.
 */
export function createPlantModels(): DataTexture {
	const width = KITES * 4 * CORNER_PIXELS;
	const pixels = new Float32Array(width * PLANTS.length * 4);
	const colour = new Color();
	for (const [row, plant] of PLANTS.entries()) {
		for (const [k, kite] of MODELS[plant]().entries()) {
			const { base, middle, tip, side } = kite;
			if (kite.colour !== undefined) colour.set(kite.colour);
			for (const [corner, spine] of [base, middle, middle, tip].entries()) {
				const at = (row * width + (k * 4 + corner) * CORNER_PIXELS) * 4;
				const way = [0, -1, 1, 0][corner]!;
				pixels.set([...spine, spine[1]], at);
				pixels.set(
					side.map((value) => value * way),
					at + 4,
				);
				pixels.set(
					kite.colour === undefined ? [1, 1, 1, 1] : [colour.r, colour.g, colour.b, 0],
					at + 8,
				);
			}
		}
	}
	const texture = new DataTexture(pixels, width, PLANTS.length, RGBAFormat, FloatType);
	texture.minFilter = texture.magFilter = NearestFilter;
	texture.needsUpdate = true;
	return texture;
}
