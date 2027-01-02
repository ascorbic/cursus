import { Color, DataTexture, FloatType, NearestFilter, RGBAFormat } from "three/webgpu";
import { type Plant, PLANTS } from "../streaming/cover-rules.ts";
import { ANTHILL_WIDE } from "../streaming/ground-cover.ts";
import { scatter } from "../streaming/scatter.ts";

/**
 * Every plant is this many kites, so that one draw can hold any mixture of plants.
 * Further off only the first half of them are drawn, and have to look like the whole.
 */
export const KITES = 12;
/** Pixels for each corner in the texture: see `createPlantModels`. */
export const CORNER_PIXELS = 3;
/** What marks the kites of a solid: see `createPlantModels`. */
export const SOLID = 0.75;
/** What marks those of something stiff that has a colour of its own, as a stone. */
export const STIFF = 0.25;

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
	/** What the colour of the grass is multiplied by. */
	shift?: Vector;
	/** Part of something solid, which has the grass's colour but is no blade of it. */
	solid?: boolean;
	/** It does not bend or widen. */
	stiff?: boolean;
}

const STALK = "#7d9a4a";
/** Seed heads of grasses, and the stems beneath them. */
const SEEDS = ["#cfc096", "#c2b083", "#d9cda6"] as const;
const SEED_STEM = "#a5a266";
/** Flowers of cow parsley. */
const WHITE = ["#f1f0e4", "#e6e8d6"] as const;
/** Last year's blades, which are left standing among the new ones. */
const DEAD: Vector = [1.7, 1.45, 1.35];
/** How much lighter and darker the two halves of a blade are, which is folded along its middle. */
const FOLD = 0.24;
/** Leaves that are not grass. */
const HERB = ["#557d38", "#638d40", "#4b7233"] as const;
const IVY = ["#456237", "#527142", "#3b5630"] as const;
const FERN = ["#55793a", "#618743", "#4b6d33"] as const;
const NETTLE = ["#3f5f2c", "#4a6c33", "#365526"] as const;
const THISTLE = ["#6d8266", "#5f7659", "#788c70"] as const;
const DOCK = ["#4c6b2f", "#5a7a38", "#6b6a35"] as const;
const RAPE = {
	leaf: ["#4a6434", "#435c30", "#54703b"],
	flower: ["#e2ca20", "#d8bf1c", "#e8d22c", "#d2bd22"],
} as const;
const DEADWOOD = ["#5d5346", "#6a6052", "#4d453a"] as const;

/** Plants are one unit high. */
function grass(
	seed: number,
	shape: { spread: number; lean: number; width: number; droop: number; dead?: number },
	count = KITES,
): Kite[] {
	return Array.from({ length: count }, (_, k) => {
		const random = (n: number) => scatter(k, n, seed);
		// Not one after the other, so that the first half of them go all the way round too.
		const turn = ((((k * 5) % count) + random(0) * 0.8) / count) * 2 * Math.PI;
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
			// Widest low down, and then it narrows all the way to its tip.
			middle: point(0.2, 0.36),
			tip: point(1, 1 - shape.droop * random(5)),
			side: [Math.cos(face) * shape.width, 0, Math.sin(face) * shape.width],
			...(random(6) < (shape.dead ?? 0) && { shift: DEAD }),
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

/** Stems in seed: a thin stem and a pale head on each, leaning and nodding. */
function seedHeads(count: number, seed: number, spread: number): Kite[] {
	return Array.from({ length: count }, (_, k) => {
		const random = (n: number) => scatter(k, n, seed);
		const turn = ((k + random(0)) / count) * 2 * Math.PI;
		const [east, south] = [Math.cos(turn), Math.sin(turn)];
		const tall = 0.78 + 0.22 * random(1);
		const out = spread * (0.35 + random(2));
		const neck: Vector = [east * out * 0.65, tall * 0.68, south * out * 0.65];
		const tip: Vector = [east * out * 1.15, tall, south * out * 1.15];
		const head = stalk(neck, tip, 0.0095, SEEDS[k % SEEDS.length]!);
		return [stalk([0, 0, 0], neck, 0.0045, SEED_STEM), head];
	}).flat();
}

/** Flat heads of tiny white flowers on rays from a branching stem. */
function umbels(): Kite[] {
	const heads: readonly Vector[] = [
		[0.02, 0.97, 0.02],
		[0.2, 0.84, 0.08],
		[-0.15, 0.8, 0.13],
	];
	return [
		stalk([0, 0, 0], heads[0]!, 0.01),
		stalk([0.01, 0.45, 0], heads[1]!, 0.007),
		stalk([0.01, 0.38, 0], heads[2]!, 0.007),
		// Small heads apart from each other, as the rays hold them.
		...heads.flatMap((at, n) =>
			Array.from({ length: n === 0 ? 3 : 2 }, (_, k): Kite => {
				const turn = k * 2.4 + n;
				const [east, south] = [Math.cos(turn), Math.sin(turn)];
				const from = (out: number, up: number): Vector => [
					at[0] + east * out,
					at[1] + up,
					at[2] + south * out,
				];
				return {
					base: from(-0.008, -0.012),
					middle: from(0.032, 0.012),
					tip: from(0.07, 0.006),
					side: [-south * 0.03, 0, east * 0.03],
					colour: WHITE[k % 2]!,
				};
			}),
		),
		...[0.3, 0.5].map((y, k): Kite => {
			const way = k === 0 ? 1 : -1;
			return {
				base: [0, y * 0.5, 0],
				middle: [0.15 * way, y * 0.9, 0.08],
				tip: [0.28 * way, y * 0.8, 0.14],
				side: [-0.05, 0, 0.09],
				colour: HERB[k]!,
			};
		}),
	];
}

/** Broad leaves held out around a few stems. */
function herb(): Kite[] {
	return Array.from({ length: KITES }, (_, k) => {
		const random = (n: number) => scatter(k, n, 15);
		const turn = k * 2.4;
		const [east, south] = [Math.cos(turn), Math.sin(turn)];
		const up = 0.25 + 0.7 * (k / KITES);
		const out = 0.5 - 0.25 * (k / KITES) + random(1) * 0.12;
		return {
			base: [east * 0.06, up * 0.8, south * 0.06],
			middle: [east * out * 0.55, up + 0.05, south * out * 0.55],
			tip: [east * out, up - 0.08, south * out],
			side: [-south * 0.09, 0, east * 0.09],
			colour: HERB[k % HERB.length]!,
		};
	});
}

/** A mat of small pointed leaves, close to the ground. */
function ivy(): Kite[] {
	return Array.from({ length: KITES }, (_, k) => {
		const random = (n: number) => scatter(k, n, 18);
		const turn = k * 2.4 + random(0);
		const out = 1.3 * Math.sqrt((k + 0.5) / KITES);
		const [east, south] = [Math.cos(turn) * out, Math.sin(turn) * out];
		const way = random(1) * 2 * Math.PI;
		const up = 0.25 + 0.6 * random(2);
		const at = (share: number, y: number): Vector => [
			east + Math.cos(way) * share,
			y,
			south + Math.sin(way) * share,
		];
		return {
			base: at(0, up * 0.8),
			middle: at(0.12, up),
			tip: at(0.34, up * 0.75),
			side: [-Math.sin(way) * 0.14, 0, Math.cos(way) * 0.14],
			colour: IVY[k % IVY.length]!,
		};
	});
}

/** Fronds that rise from one place and arch over. */
function fern(): Kite[] {
	const fronds = KITES / 2;
	return Array.from({ length: fronds }, (_, k): Kite[] => {
		const turn = ((k + 0.6 * scatter(k, 1, 19)) / fronds) * 2 * Math.PI;
		const long = 0.85 + 0.35 * scatter(k, 2, 19);
		const at = (out: number, y: number): Vector => [
			Math.cos(turn) * out * long,
			y,
			Math.sin(turn) * out * long,
		];
		const side = (width: number): Vector => [-Math.sin(turn) * width, 0, Math.cos(turn) * width];
		const colour = FERN[k % FERN.length]!;
		return [
			{ base: at(0.06, 0), middle: at(0.34, 0.66), tip: at(0.66, 0.96), side: side(0.085), colour },
			{
				base: at(0.34, 0.66),
				middle: at(0.66, 0.95),
				tip: at(1.15, 0.72),
				side: side(0.15),
				colour,
			},
		];
	}).flat();
}

/** Upright stems with pairs of leaves all the way up, each pair across the last. */
function nettle(): Kite[] {
	const stems = [
		[0, 0, 1],
		[0.16, 0.1, 0.82],
		[-0.1, 0.17, 0.9],
	] as const;
	return stems.flatMap(([x, z, tall], n) => {
		const leaves = Array.from({ length: 3 }, (_, k): Kite => {
			const up = tall * (0.45 + 0.24 * k);
			const turn = n + k * 1.9;
			const out = 0.11 - k * 0.02;
			const at = (share: number, y: number): Vector => [
				x + Math.cos(turn) * out * share,
				y,
				z + Math.sin(turn) * out * share,
			];
			return {
				// Right across the stem, so that it is two leaves.
				base: at(-1, up - 0.05),
				middle: at(0, up + 0.02),
				tip: at(1, up - 0.05),
				side: [-Math.sin(turn) * 0.03, 0, Math.cos(turn) * 0.03],
				colour: NETTLE[(n + k) % NETTLE.length]!,
			};
		});
		return [stalk([x * 0.5, 0, z * 0.5], [x, tall, z], 0.009, NETTLE[2]), ...leaves];
	});
}

/** A spiny stem above a rosette, which is not in flower yet. */
function thistle(): Kite[] {
	return [
		stalk([0, 0, 0], [0.03, 0.95, 0.02], 0.022, THISTLE[1]),
		...petals([0, 0.03, 0], 6, 0.5, 0.06, 0.22, THISTLE),
		...petals([0.02, 0.45, 0], 3, 0.24, 0.035, 0.9, THISTLE),
		...petals([0.03, 0.85, 0.02], 2, 0.1, 0.05, 1.2, ["#7d8f6c", "#8a6f86"]),
	];
}

/** Broad blunt leaves from the ground, and a stem that is about to flower. */
function dock(): Kite[] {
	return [
		...petals([0, 0.02, 0], 7, 0.62, 0.12, 0.75, DOCK),
		...petals([0, 0.1, 0], 3, 0.36, 0.08, 1.7, DOCK),
		stalk([0, 0, 0], [0.04, 1, 0.02], 0.014, "#6f7a3e"),
		stalk([0.02, 0.5, 0], [0.1, 0.86, 0.04], 0.018, "#7a6f42"),
	];
}

/** A bough that has come down and lies with its twigs in the air. It is several times as long as it is high. */
function branch(): Kite[] {
	const bough: Kite[] = [0.16, -0.16].map((lift, k) => ({
		base: [-5, 0.12, 0.3],
		middle: [-1, 0.34 + lift * 0.5, 0],
		tip: [4.6, 0.42, -0.9],
		side: k === 0 ? [0, 0.24, 0] : [0, 0.02, 0.22],
		colour: DEADWOOD[k]!,
	}));
	const twigs = Array.from({ length: KITES - 2 }, (_, k): Kite => {
		const along = -3.4 + k * 0.8;
		const way = k % 2 === 0 ? 1 : -1;
		const long = 0.9 + 1.1 * scatter(k, 1, 23);
		return stalk(
			[along, 0.32, -0.08 * along],
			[along + long, 0.25 + 0.75 * scatter(k, 2, 23), way * long * 0.8 - 0.08 * along],
			0.035,
			DEADWOOD[k % DEADWOOD.length]!,
		);
	});
	return [...bough, ...twigs];
}

/** A nodding spike of bells, blue with a little violet, over a few long leaves. */
function bluebell(): Kite[] {
	return [
		stalk([0, 0, 0], [0.05, 0.86, 0], 0.012, "#5d7a45"),
		...spike(
			8,
			25,
			(k, random) => {
				const up = 0.6 + k * 0.045;
				const lean = 0.05 + Math.max(0, k - 4) * 0.035;
				const turn = k * 2.2;
				return {
					from: [lean, up, 0],
					to: [
						lean + Math.cos(turn) * 0.05 + 0.03,
						up - 0.085 - random(1) * 0.02,
						Math.sin(turn) * 0.05,
					],
				};
			},
			0.026,
			["#5a5fc0", "#6a68cc", "#4e52ae"],
		),
		...grass(24, { spread: 0.1, lean: 0.5, width: 0.03, droop: 0.5 }, 3).map((leaf) => ({
			...lower(leaf),
			colour: "#48692f",
		})),
	];
}

/** A few leafy stems, and above them many small heads of flowers that all end at one height. */
function rape(): Kite[] {
	const stems = 3;
	return Array.from({ length: KITES }, (_, k): Kite => {
		const random = (n: number) => scatter(k, n, 6);
		const turn = k * 2.4 + random(0);
		const [east, south] = [Math.cos(turn), Math.sin(turn)];
		if (k < stems) {
			const at = (out: number, y: number): Vector => [east * out, y, south * out];
			return {
				base: at(0.01, 0.05),
				middle: at(0.07, 0.5),
				tip: at(0.1, 0.86),
				side: [-south * 0.045, 0, east * 0.045],
				colour: RAPE.leaf[k]!,
			};
		}
		const out = 0.19 * Math.sqrt((k - stems + 0.5) / (KITES - stems));
		const top = 0.9 + 0.1 * random(1);
		const way = random(2) * 2 * Math.PI;
		const at = (along: number, y: number): Vector => [
			east * out + Math.cos(way) * along,
			y,
			south * out + Math.sin(way) * along,
		];
		return {
			base: at(-0.008, top - 0.09),
			middle: at(0, top - 0.03),
			tip: at(0.01, top),
			side: [-Math.sin(way) * 0.016, 0.005, Math.cos(way) * 0.016],
			colour: RAPE.flower[k % RAPE.flower.length]!,
		};
	});
}

/** A mound of yellow meadow ants, grown over with the turf around it. */
function anthill(): Kite[] {
	return Array.from({ length: KITES }, (_, k) => {
		const turn = (((k * 5) % KITES) / KITES) * 2 * Math.PI;
		const rough = 0.92 + 0.16 * scatter(k, 1, 17);
		const at = (out: number, y: number): Vector => [Math.cos(turn) * out, y, Math.sin(turn) * out];
		return {
			// Well into the ground, where each is still narrow.
			base: at(1.45 * ANTHILL_WIDE * rough, -0.9),
			middle: at(0.66 * ANTHILL_WIDE * rough, 0.5 + 0.18 * scatter(k, 2, 17)),
			tip: at(-0.3, 1),
			side: [-Math.sin(turn) * 0.33 * ANTHILL_WIDE, 0, Math.cos(turn) * 0.33 * ANTHILL_WIDE],
			solid: true,
		};
	});
}

/** A slab with a low point to its top. Each face is a kite, with two of its corners out to the sides. */
function headstone(): Kite[] {
	const [half, thick, shoulder] = [0.29, 0.055, 0.8];
	const quad = (a: Vector, b: Vector, c: Vector, colour: string): Kite => {
		// From one corner to the one across from it, by way of the other two.
		const middle = a.map((each, n) => (each + c[n]!) / 2) as unknown as Vector;
		const side = b.map((each, n) => each - middle[n]!) as unknown as Vector;
		return { base: a, middle, tip: c, side, colour, stiff: true };
	};
	const face = (z: number, colour: string): Kite[] => [
		quad([-half, -0.15, z], [half, -0.15, z], [half, shoulder, z], colour),
		{
			base: [0, 0.5, z],
			middle: [0, shoulder, z],
			tip: [0, 1, z],
			side: [half, 0, 0],
			colour,
			stiff: true,
		},
	];
	const edge = (x: number, colour: string) =>
		quad([x, -0.15, -thick], [x, -0.15, thick], [x, shoulder, thick], colour);
	const [front, back] = [face(thick, "#6f6d60"), face(-thick, "#625f54")];
	return [
		...front,
		...back,
		edge(-half, "#57554b"),
		edge(half, "#77756a"),
		quad([-half, shoulder, -thick], [-half, shoulder, thick], [0, 1.0, thick], "#78766a"),
		quad([half, shoulder, -thick], [half, shoulder, thick], [0, 1.0, thick], "#78766a"),
		...Array.from({ length: KITES - 8 }, () => edge(-half, "#57554b")),
	];
}

const MODELS: Readonly<Record<Plant, () => Kite[]>> = {
	turf: () => grass(1, { spread: 1.7, lean: 0.7, width: 0.046, droop: 0.3, dead: 0.16 }),
	turfOpen: () => grass(2, { spread: 2, lean: 1, width: 0.04, droop: 0.5, dead: 0.25 }),
	tuft: () => grass(3, { spread: 0.45, lean: 0.4, width: 0.02, droop: 0.2, dead: 0.06 }),
	tuftOpen: () => grass(4, { spread: 0.3, lean: 0.75, width: 0.015, droop: 0.45, dead: 0.2 }),
	cereal: () => grass(5, { spread: 0.12, lean: 0.17, width: 0.015, droop: 0.25 }),
	rape,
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
		...rosette(3, 0.42, 0.1),
	],
	orchid: () => [
		stalk([0, 0, 0], [0, 0.95, 0], 0.014, "#6d5a5e"),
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
		...rosette(2, 0.4, 0.07),
	],
	sward: () => grass(11, { spread: 0.3, lean: 0.42, width: 0.0095, droop: 0.28, dead: 0.22 }),
	tussock: () => grass(12, { spread: 0.16, lean: 1, width: 0.012, droop: 0.62, dead: 0.3 }),
	seeding: () => [
		...seedHeads(4, 14, 0.24),
		...grass(13, { spread: 0.18, lean: 0.5, width: 0.01, droop: 0.45 }, 4).map(lower),
	],
	umbel: umbels,
	oxeye: () => [
		stalk([0, 0, 0], [0.03, 0.96, 0.01], 0.008),
		...petals([0.03, 0.96, 0.01], 7, 0.075, 0.026, 0.1, ["#f7f5ef", "#efeee6"]),
		...petals([0.03, 0.972, 0.01], 3, 0.03, 0.026, 0, ["#eebc22"]),
		...rosette(1, 0.18, 0.04),
	],
	herb,
	anthill,
	bluebell,
	ivy,
	fern,
	nettle,
	thistle,
	dock,
	branch,
	headstone,
};

/** What the colour of the grass is multiplied by at one corner of a kite, from the side that it is on. */
function folded({ shift = [1, 1, 1], solid }: Kite, way: number): number[] {
	return shift.map((each) => each * (solid ? 1 : 1 + way * FOLD));
}

/** Leaves that are only half as high as the stems among them. */
function lower(kite: Kite): Kite {
	const down = ([x, y, z]: Vector): Vector => [x, y * 0.6, z];
	return { ...kite, base: down(kite.base), middle: down(kite.middle), tip: down(kite.tip) };
}

/**
 * All the plants as a texture, a row for each of `PLANTS`. Each corner of each
 * kite, in the order of base, two sides and tip, has three pixels: the place on
 * the kite's spine and how far up the plant it is; the way out to its side; and
 * its colour in linear light, with 1 after it if it is to multiply the grass's, or
 * `SOLID` if it is to be that but is not a blade. `STIFF` is for a colour of its own on
 * something that does not bend.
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
					kite.colour === undefined
						? [...folded(kite, way), kite.solid ? SOLID : 1]
						: [colour.r, colour.g, colour.b, kite.stiff ? STIFF : 0],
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
