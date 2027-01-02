import type { BarrierRecord, VectorChunk, WayRecord } from "../data/vectors.ts";
import { polygonDistance, segmentDistance } from "./polygon.ts";

/**
 * What the record of a hedge does not say, and that of a gate, which is only a
 * gap. The shares are about those that street-level photographs show beside the
 * roads here; see the package's README.
 */

type Colour = readonly [number, number, number];
type Outline = readonly (readonly [out: number, up: number])[];

/** How a sort of hedge is grown and cut. */
export interface HedgeStyle {
	/** Its outline cut across, from its left foot to its right one: half widths out, and heights up. */
	section: Outline;
	/** How much the outline wanders in and out, as a share, and how much the top goes up and down. */
	lumps: number;
	waves: number;
	/** Share of the sprays along the top that are long shoots, and how long those are in metres. */
	shoots: readonly [share: number, metres: number];
	/** Share of the height up to which there are bare stems and few leaves, or 0. */
	bare: number;
	/** Share of the sprays that are ivy. */
	ivy: number;
	/** Young leaves in linear light: each hedge is somewhere between the two. */
	leaves: readonly [Colour, Colour];
	/** Which of the trees' pictures of leaves it has. */
	picture: "thorn" | "broad" | "pine";
	/** How much of it can be in flower, 0 to 1. */
	blossom: number;
}

const ROUNDED: Outline = [
	[-0.72, 0],
	[-1, 0.32],
	[-0.92, 0.78],
	[-0.5, 1],
	[0.5, 1],
	[0.92, 0.78],
	[1, 0.32],
	[0.72, 0],
];
/** Cut by a flail or shears: upright sides and a flat top, a little narrower up there. */
const SQUARE: Outline = [
	[-0.94, 0],
	[-1, 0.3],
	[-0.95, 0.88],
	[-0.8, 1],
	[0.8, 1],
	[0.95, 0.88],
	[1, 0.3],
	[0.94, 0],
];
/** Nothing but stems low down. */
const LEGGY: Outline = [
	[-0.3, 0],
	[-0.9, 0.34],
	[-0.98, 0.84],
	[-0.7, 1],
	[0.7, 1],
	[0.98, 0.84],
	[0.9, 0.34],
	[0.3, 0],
];

const THORN: HedgeStyle["leaves"] = [
	[0.075, 0.145, 0.032],
	[0.14, 0.21, 0.05],
];
const plain = { shoots: [0.1, 0.25], bare: 0, ivy: 0, blossom: 0.5, picture: "thorn" } as const;

export const HEDGE_STYLES = {
	/** Hawthorn that is cut each year, with a summer's shoots out of its top. */
	trimmed: { ...plain, section: SQUARE, lumps: 0.1, waves: 0.06, leaves: THORN },
	/** The same, old and thin at the bottom. */
	leggy: { ...plain, section: LEGGY, lumps: 0.16, waves: 0.1, leaves: THORN, bare: 0.3 },
	/** Hazel, field maple and others among the thorn, which are broader in the leaf and brighter. */
	mixed: {
		...plain,
		section: ROUNDED,
		lumps: 0.24,
		waves: 0.16,
		shoots: [0.24, 0.5],
		leaves: [
			[0.095, 0.18, 0.034],
			[0.17, 0.25, 0.054],
		],
		picture: "broad",
		blossom: 0.25,
	},
	/** Left alone for years. */
	overgrown: {
		...plain,
		section: ROUNDED,
		lumps: 0.44,
		waves: 0.42,
		shoots: [0.3, 0.8],
		leaves: THORN,
		ivy: 0.12,
		blossom: 1,
	},
	/** With more ivy on it than leaves of its own, and dark all year. */
	ivied: {
		...plain,
		section: ROUNDED,
		lumps: 0.26,
		waves: 0.14,
		leaves: THORN,
		ivy: 0.55,
		blossom: 0.15,
	},
	/** Privet, yew and laurel in gardens. */
	evergreen: {
		...plain,
		section: SQUARE,
		lumps: 0.05,
		waves: 0.03,
		shoots: [0, 0],
		leaves: [
			[0.032, 0.068, 0.02],
			[0.06, 0.11, 0.028],
		],
		picture: "broad",
		blossom: 0,
	},
	/** Beech in May, which has just pushed off its copper leaves of last year. */
	beech: {
		...plain,
		section: SQUARE,
		lumps: 0.06,
		waves: 0.03,
		shoots: [0.05, 0.15],
		leaves: [
			[0.088, 0.185, 0.028],
			[0.15, 0.27, 0.046],
		],
		picture: "broad",
		blossom: 0,
	},
	/** What is clipped around gardens: small in the leaf, and close. */
	privet: {
		...plain,
		section: SQUARE,
		lumps: 0.045,
		waves: 0.025,
		shoots: [0.05, 0.1],
		leaves: [
			[0.052, 0.112, 0.024],
			[0.088, 0.16, 0.034],
		],
		picture: "thorn",
		blossom: 0,
	},
	laurel: {
		...plain,
		section: ROUNDED,
		lumps: 0.1,
		waves: 0.05,
		shoots: [0.08, 0.15],
		leaves: [
			[0.045, 0.105, 0.02],
			[0.07, 0.15, 0.028],
		],
		picture: "broad",
		blossom: 0,
	},
	conifer: {
		...plain,
		section: SQUARE,
		lumps: 0.06,
		waves: 0.03,
		shoots: [0, 0],
		leaves: [
			[0.036, 0.072, 0.024],
			[0.066, 0.1, 0.03],
		],
		picture: "pine",
		blossom: 0,
	},
} as const satisfies Readonly<Record<string, HedgeStyle>>;

export type HedgeName = keyof typeof HEDGE_STYLES;

/** Shares of each sort beside houses, in the open, and where they are too tall to have been cut. */
const MIX: Readonly<
	Record<"village" | "field" | "tall", readonly (readonly [HedgeName, number])[]>
> = {
	village: [
		["trimmed", 0.3],
		["evergreen", 0.22],
		["beech", 0.13],
		["ivied", 0.17],
		["mixed", 0.18],
	],
	field: [
		["trimmed", 0.42],
		["leggy", 0.16],
		["mixed", 0.26],
		["ivied", 0.06],
		["overgrown", 0.1],
	],
	tall: [
		["overgrown", 0.72],
		["mixed", 0.16],
		["ivied", 0.12],
	],
};
/** Metres of published height above which a hedge has not been cut. */
const UNCUT = 3.2;
/** Metres from a building within which a hedge is a garden's. */
const GARDEN = 18;

/** What is drawn around the plots of buildings, and only near the viewer. */
export function isGarden({ kind }: Pick<BarrierRecord, "kind">): boolean {
	return kind === "garden";
}

/** A number from 0 to 1 that is an ID's own, and the same in every chunk. */
export function chanceOf(id: string): number {
	let seed = 2166136261;
	for (let k = 0; k < id.length; k++) seed = Math.imul(seed ^ id.charCodeAt(k), 16777619);
	seed = Math.imul(seed ^ (seed >>> 15), 2246822519);
	return ((seed ^ (seed >>> 13)) >>> 0) / 2 ** 32;
}

/** Chooses the sort of a hedge, from how high it is and whether it is beside a building. */
export function hedgeName({ id, heights }: BarrierRecord, village: boolean): HedgeName {
	const middle = heights.toSorted((a, b) => a - b)[heights.length >> 1]! / 100;
	const mix = MIX[middle > UNCUT ? "tall" : village ? "village" : "field"];
	let left = chanceOf(id);
	for (const [name, share] of mix) {
		left -= share;
		if (left < 0) return name;
	}
	return mix[0]![0];
}

/**
 * Centimetres to add to the height of a hedge that lidar measured. It was flown
 * early in April, before there were leaves, and the height is the middle one of
 * samples a metre apart, so the tops of twigs are missed. Beside 37 hedges that were looked
 * at in photographs, the published ones are 0.7 m lower in the middle case, and all of it is
 * in the low ones: those over 3 m are no lower. So it is 70 up to 2 m and nothing from 3.5 m.
 */
export function unmeasured(height: number, source: string): number {
	return source === "measured" ? 70 * Math.min(1, Math.max(0, (350 - height) / 150)) : 0;
}

/** A field gate that closes a gap, from post to post: x, height above datum and z, in metres from the chunk's corner. */
export interface Gate {
	from: readonly [number, number, number];
	to: readonly [number, number, number];
}

/**
 * Centimetres across the opening that the pipeline leaves for each gate on the
 * map. No other has just this width: a path's is 250, and narrower gates and stiles have 120.
 */
const GATE = { least: 350, most: 363 } as const;

/** Centimetres of width from which a way needs as large a gap as a gate has, or larger. */
const WIDE_WAY = 250;

/** The gates in a chunk, by the gaps between parts of one barrier that follow on, if no road or track is in them. */
export function gatesOf(
	barriers: readonly BarrierRecord[],
	ways: readonly Pick<WayRecord, "line" | "width">[] = [],
): Gate[] {
	const parts = new Map(barriers.map((each) => [`${each.id}/${each.part}`, each]));
	return barriers.flatMap(({ id, part, line, class: name, kind }) => {
		const next = parts.get(`${id}/${part + 1}`);
		if (!next || name === "barrier.wall" || name === "barrier.gate" || kind) return [];
		const [a, b] = [line.at(-1)!, next.line[0]!];
		const across = Math.hypot(b[0] - a[0], b[1] - a[1]);
		if (across < GATE.least || across > GATE.most) return [];
		const [x, y] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
		const through = ways.some(
			({ line, width }) =>
				width >= WIDE_WAY &&
				line.some(
					([east, north], k) =>
						k > 0 &&
						segmentDistance(x, y, line[k - 1]![0], line[k - 1]![1], east, north) < width / 2,
				),
		);
		if (through) return [];
		const at = ([x, y, ground]: typeof a) => [x / 100, ground / 100, -y / 100] as const;
		return [{ from: at(a), to: at(b) }];
	});
}

/** What is made up about the barriers of a chunk: the sort of each that is a hedge, and the gates. */
export interface BarrierPlan {
	hedges: (HedgeName | undefined)[];
	gates: Gate[];
}

export function planBarriers({
	barriers,
	buildings,
	ways,
}: Pick<VectorChunk, "barriers" | "buildings"> & Partial<Pick<VectorChunk, "ways">>): BarrierPlan {
	const reach = GARDEN * 100;
	const hedges = barriers.map((barrier) => {
		if (barrier.class !== "barrier.hedge") return undefined;
		if (barrier.form && Object.hasOwn(HEDGE_STYLES, barrier.form)) {
			return barrier.form as HedgeName;
		}
		const [west, south, east, north] = barrier.bounds;
		const close = buildings.filter(
			({ bounds }) =>
				bounds[0] < east + reach &&
				bounds[2] > west - reach &&
				bounds[1] < north + reach &&
				bounds[3] > south - reach,
		);
		const village = close.some(({ footprint }) =>
			barrier.line.some(([x, y], k) => k % 3 === 0 && polygonDistance(footprint, x, y) < reach),
		);
		return hedgeName(barrier, village);
	});
	return { hedges, gates: gatesOf(barriers, ways) };
}
