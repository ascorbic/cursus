import {
	type BarrierDetail,
	HEDGE_PICTURES,
	type Instance,
	laidOut,
	look,
	ORDINARY,
} from "./barrier-mesh.ts";
import { scatter } from "./scatter.ts";

type Colour = readonly [number, number, number];

interface ShrubStyle {
	/** Which of the pictures of leaves it has. */
	picture: (typeof HEDGE_PICTURES)[number];
	/** Widest radius as a share of the height, and how far up that is. */
	wide: number;
	widest: number;
	/** Share of the height below which there are only stems. */
	bare: number;
	/** Sprays of leaves for a square metre of its outside, and half the width of one in metres. */
	sprays: number;
	spray: number;
	/** Young leaves in linear light: each is somewhere between the two. */
	leaves: readonly [Colour, Colour];
	/** How much of it can be in white flower, and share of the sprays that are another colour. */
	blossom: number;
	flowers?: { share: number; colour: Colour };
	/** How many stems there are, how thick the largest is in metres, and how far out they lean. */
	stems: number;
	thick: number;
	lean: number;
	bark: Colour;
}

const plain = { blossom: 0, bark: [0.115, 0.095, 0.072] } as const;

/** What grows wild on the Plain and beneath its woods, as it is in May. */
export const SHRUBS = {
	/** A mound of arching canes that come down to the ground all round. */
	bramble: {
		...plain,
		picture: "broad",
		wide: 1.15,
		widest: 0.2,
		bare: 0,
		sprays: 11,
		spray: 0.17,
		leaves: [
			[0.068, 0.125, 0.032],
			[0.115, 0.17, 0.044],
		],
		stems: 5,
		thick: 0.007,
		lean: 1.25,
	},
	gorse: {
		...plain,
		picture: "pine",
		wide: 0.72,
		widest: 0.45,
		bare: 0.04,
		sprays: 20,
		spray: 0.15,
		leaves: [
			[0.066, 0.105, 0.032],
			[0.095, 0.14, 0.042],
		],
		flowers: { share: 0.3, colour: [0.52, 0.37, 0.025] },
		stems: 3,
		thick: 0.016,
		lean: 0.3,
	},
	/** Young hawthorn and blackthorn. */
	thorn: {
		...plain,
		picture: "thorn",
		wide: 0.5,
		widest: 0.5,
		bare: 0.05,
		sprays: 12,
		spray: 0.19,
		leaves: [
			[0.075, 0.145, 0.032],
			[0.13, 0.2, 0.048],
		],
		blossom: 0.5,
		stems: 4,
		thick: 0.02,
		lean: 0.35,
	},
	/** Many straight rods from one stool, with most of the leaves well up. */
	hazel: {
		...plain,
		picture: "broad",
		wide: 0.48,
		widest: 0.68,
		bare: 0.22,
		sprays: 5.5,
		spray: 0.3,
		leaves: [
			[0.1, 0.18, 0.036],
			[0.15, 0.235, 0.052],
		],
		stems: 9,
		thick: 0.02,
		lean: 0.3,
		bark: [0.17, 0.14, 0.1],
	},
	elder: {
		...plain,
		picture: "broad",
		wide: 0.5,
		widest: 0.6,
		bare: 0.12,
		sprays: 6,
		spray: 0.27,
		leaves: [
			[0.062, 0.12, 0.03],
			[0.095, 0.165, 0.04],
		],
		stems: 5,
		thick: 0.03,
		lean: 0.34,
		bark: [0.14, 0.125, 0.1],
	},
	holly: {
		...plain,
		picture: "broad",
		wide: 0.34,
		widest: 0.26,
		bare: 0.02,
		sprays: 16,
		spray: 0.15,
		leaves: [
			[0.034, 0.07, 0.027],
			[0.048, 0.09, 0.032],
		],
		stems: 1,
		thick: 0.028,
		lean: 0.02,
		bark: [0.13, 0.13, 0.115],
	},
	/** Clipped box and the like, in a garden. */
	box: {
		...plain,
		picture: "broad",
		wide: 0.56,
		widest: 0.42,
		bare: 0,
		sprays: 24,
		spray: 0.11,
		leaves: [
			[0.04, 0.085, 0.022],
			[0.075, 0.14, 0.032],
		],
		stems: 2,
		thick: 0.014,
		lean: 0.1,
	},
	/** Roses, lavender and whatever else flowers in a bed. */
	rose: {
		...plain,
		picture: "thorn",
		wide: 0.6,
		widest: 0.6,
		bare: 0.1,
		sprays: 13,
		spray: 0.13,
		leaves: [
			[0.065, 0.12, 0.034],
			[0.1, 0.17, 0.05],
		],
		flowers: { share: 0.24, colour: [0.5, 0.16, 0.24] },
		stems: 5,
		thick: 0.009,
		lean: 0.5,
	},
	/** An ash or a sycamore that has come up in the shade, thin and reaching. */
	sapling: {
		...plain,
		picture: "broad",
		wide: 0.3,
		widest: 0.72,
		bare: 0.3,
		sprays: 6,
		spray: 0.24,
		leaves: [
			[0.095, 0.17, 0.036],
			[0.14, 0.22, 0.05],
		],
		stems: 2,
		thick: 0.014,
		lean: 0.12,
		bark: [0.12, 0.11, 0.085],
	},
} as const satisfies Record<string, ShrubStyle>;

export type ShrubName = keyof typeof SHRUBS;

/** Which bushes there are on a class of ground. */
export interface ShrubRule {
	shrub: ShrubName;
	/** Of them per square metre, and where its class ends, if that is not the same. */
	density: number;
	edge?: number;
	/** Heights in metres. */
	height: readonly [low: number, high: number];
}

/** Places for bushes per square metre, for all the sorts that a rule has together. */
export const MOST_SHRUBS = 0.5625;

export interface ShrubDetail extends BarrierDetail {
	/** Whether all of them stand in the open. Beneath trees their shadows would not be seen. */
	open: boolean;
}

/** A bush where it stands, in metres from its patch's corner and datum. */
export interface PlacedShrub {
	shrub: ShrubName;
	x: number;
	y: number;
	z: number;
	height: number;
	/** Whether it is in a wood. */
	shaded: boolean;
	/** How far the ground rises along x and z, as a rise over a run. */
	slope: readonly [x: number, z: number];
	/** Two whole numbers that are its own. */
	seed: readonly [number, number];
}

/** Makes the leaves and stems of bushes, in the same form as those of hedges. */
export function growShrubs(placed: readonly PlacedShrub[]): ShrubDetail | undefined {
	const leaves: Instance[] = [];
	const stems: Instance[] = [];
	for (const each of placed) {
		addLeaves(each, SHRUBS[each.shrub], leaves);
		addStems(each, SHRUBS[each.shrub], stems);
	}
	if (leaves.length + stems.length === 0) return undefined;
	const open = placed.every(({ shaded }) => !shaded);
	return { leaves: laidOut(leaves, 1), pieces: undefined, stems: laidOut(stems, 1), open };
}

/** How much lighter leaves are that grow in the shade, which are thin and let more light through. */
const IN_SHADE = 1.5;

const randomOf =
	({ seed }: PlacedShrub, from: number) =>
	(k: number, salt: number) =>
		scatter(seed[0] * 31 + k * 7919, seed[1], from + salt);

const tinted = (colour: Colour, light: number): Colour => [
	colour[0] * light,
	colour[1] * light,
	colour[2] * light,
];

/** Radius at a share of the height above the lowest leaves, as a share of the widest. */
function outlineOf(widest: number, up: number): number {
	const t = up < widest ? (widest - up) / Math.max(widest, 0.35) : (up - widest) / (1 - widest);
	return Math.sqrt(Math.max(0, 1 - t * t));
}

function addLeaves(at: PlacedShrub, style: ShrubStyle, to: Instance[]): void {
	const random = randomOf(at, 600);
	const { height, slope } = at;
	const foot = height * style.bare;
	const tall = height - foot;
	// Some are slender and others sprawl, and some have gaps where a bough has died.
	const radius = height * style.wide * (0.68 + 0.66 * random(0, 30) ** 1.5);
	const outside = 2 * Math.PI * radius * tall * 0.8 + Math.PI * radius * radius;
	const count = Math.round(outside * style.sprays * (at.shaded ? 0.5 + 0.6 * random(0, 36) : 1));
	const age = random(0, 31);
	const own = style.leaves[0].map(
		(low, n) => low + (style.leaves[1][n]! - low) * age,
	) as unknown as Colour;
	const blossom = style.blossom * (random(0, 32) < 0.5 ? random(0, 33) : 0);
	// It is a few lobes, not a ball: each has its own way out and its own height.
	const lobes = Array.from({ length: 5 }, (_, n) => ({
		turn: ((n + random(n, 34)) / 5) * 2 * Math.PI,
		more: 0.5 + 0.8 * random(n, 35),
	}));
	for (let k = 0; k < count; k++) {
		// Spread evenly, as by chance there would be holes.
		const turn = (random(0, 1) + k * 0.618034) * 2 * Math.PI;
		const up = Math.min(1, ((k + random(k, 0)) / count) ** 0.85);
		let lobe = 1;
		for (const each of lobes) {
			const near = Math.max(0, Math.cos(turn - each.turn));
			lobe += (each.more - 1) * near ** 4;
		}
		const deep = random(k, 2) < 0.3 ? 0.35 + 0.5 * random(k, 3) : 0.86 + 0.2 * random(k, 3);
		const out = radius * outlineOf(style.widest, up) * lobe * deep;
		const [x, z] = [Math.cos(turn) * out, Math.sin(turn) * out];
		const y = foot + tall * up * (0.82 + 0.18 * lobe) * (0.94 + 0.1 * random(k, 4));
		const normal = [
			Math.cos(turn) * (1 - up * 0.7) + (random(k, 5) - 0.5) * 0.8,
			0.15 + 0.85 * up + (random(k, 6) - 0.5) * 0.4,
			Math.sin(turn) * (1 - up * 0.7) + (random(k, 7) - 0.5) * 0.8,
		];
		const length = Math.hypot(...normal);
		const light =
			(at.shaded ? 0.42 + 0.6 * up : 0.62 + 0.42 * up) *
			(0.8 + 0.4 * random(k, 8)) *
			(deep < 0.85 ? 0.72 : 1) *
			(at.shaded ? IN_SHADE : 1);
		const inFlower =
			style.flowers !== undefined && up > 0.3 && random(k, 9) < style.flowers.share * 1.4;
		const colour = inFlower ? tinted(style.flowers!.colour, 0.75 + 0.4 * up) : tinted(own, light);
		const size = style.spray * (0.75 + 0.5 * random(k, 10)) * (inFlower ? 0.75 : 1);
		to.push({
			rank: random(k, 11) * ORDINARY,
			first: [
				at.x + x,
				at.y + Math.max(size * 0.35, y) + slope[0] * x + slope[1] * z,
				at.z + z,
				size,
			],
			second: [
				...normal.map((each) => each / length),
				HEDGE_PICTURES.indexOf(style.picture) + 0.001 + 0.998 * random(k, 12),
			],
			look: look(colour, blossom),
		});
	}
}

function addStems(at: PlacedShrub, style: ShrubStyle, to: Instance[]): void {
	const random = randomOf(at, 640);
	const { height, slope } = at;
	for (let k = 0; k < style.stems; k++) {
		const turn = ((k + random(k, 0)) / style.stems) * 2 * Math.PI;
		const lean = height * style.lean * (0.45 + 0.75 * random(k, 1));
		const [east, south] = [Math.cos(turn), Math.sin(turn)];
		const top = height * (0.72 + 0.24 * random(k, 2));
		const thick = style.thick * (0.4 + 0.5 * random(k, 3)) * Math.min(1.5, height / 2 + 0.4);
		const shade = 0.75 + 0.5 * random(k, 4);
		const rank = (0.25 + 0.6 * random(k, 5)) * ORDINARY;
		// A stem goes out and then turns up to the light, and is never quite straight.
		const place = (t: number): readonly [number, number, number] => {
			const bend = (salt: number) =>
				(random(k * 9 + Math.round(t * STEM_LENGTHS), salt) - 0.5) *
				height *
				0.07 *
				Math.min(1, t * 4);
			const out = 0.05 + lean * t ** 0.75;
			const [x, z] = [east * out + bend(11), south * out + bend(12)];
			return [at.x + x, at.y - 0.08 + (top + 0.08) * t + slope[0] * x + slope[1] * z, at.z + z];
		};
		const half = (t: number) => thick * (1 - 0.85 * t);
		const add = (
			from: readonly number[],
			end: readonly number[],
			half: number,
			last: number,
			rank: number,
		) =>
			to.push({
				rank,
				first: [...from, half],
				second: [...end, rank],
				look: look(tinted(style.bark, shade), 1 - last / half),
			});
		for (let n = 0; n < STEM_LENGTHS; n++) {
			const [t, u] = [n / STEM_LENGTHS, (n + 1) / STEM_LENGTHS];
			add(place(t), place(u), half(t), half(u), rank);
			if (n === 0 || t * height < height * style.bare) continue;
			// Twigs, which are too thin to see from far off.
			for (const side of [0, 1]) {
				const own = (salt: number) => random(k * 20 + n * 2 + side, salt);
				const way = turn + (side === 0 ? 1 : -1) * (0.5 + 1.1 * own(13));
				const long = height * (0.12 + 0.16 * own(14)) * (1.1 - t);
				const from = place(t);
				const end = [
					from[0] + Math.cos(way) * long,
					from[1] + long * (0.25 + 0.7 * own(15)),
					from[2] + Math.sin(way) * long,
				];
				add(from, end, half(t) * 0.5, half(t) * 0.1, ORDINARY + 0.3 * own(16));
			}
		}
	}
}

/** Straight lengths that a stem of a bush is made of. */
const STEM_LENGTHS = 3;
