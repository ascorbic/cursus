import type { TreeKind } from "../data/manifest.ts";
import { scatter, smoothScatter } from "./scatter.ts";
import type { TreeForm } from "./tree-forms.ts";

/**
 * Patterns of bark, each a layer of the leaf texture: smooth, as a beech's;
 * a net of ridges, as an ash's or an oak's; and plates, as a sycamore's or a pine's.
 */
export const BARK_PATTERNS = ["smooth", "ridged", "plated"] as const;
export type BarkPattern = (typeof BARK_PATTERNS)[number];

type Colour = readonly [red: number, green: number, blue: number];

export interface Bark {
	pattern: BarkPattern;
	/** In linear light, at the foot of the trunk and up among the boughs. */
	low: Colour;
	high: Colour;
	/** Metres of bark across the texture, which repeats after them. */
	size: number;
	/** Share of the trees that have ivy. */
	ivy: number;
	/** Green of algae on the damp side, 0 to 1, at most. */
	algae: number;
}

/** What was seen of each beside the Plain's roads is in the package's README. */
export const BARKS = {
	beech: {
		pattern: "smooth",
		low: [0.115, 0.112, 0.09],
		high: [0.15, 0.147, 0.125],
		size: 1.1,
		ivy: 0.3,
		algae: 0.75,
	},
	sycamore: {
		pattern: "plated",
		low: [0.086, 0.08, 0.064],
		high: [0.118, 0.112, 0.092],
		size: 0.75,
		ivy: 0.6,
		algae: 0.5,
	},
	ash: {
		pattern: "ridged",
		low: [0.1, 0.096, 0.078],
		high: [0.136, 0.132, 0.11],
		size: 0.5,
		ivy: 0.55,
		algae: 0.5,
	},
	oak: {
		pattern: "ridged",
		low: [0.072, 0.06, 0.045],
		high: [0.095, 0.082, 0.064],
		size: 0.62,
		ivy: 0.45,
		algae: 0.55,
	},
	birch: {
		pattern: "smooth",
		low: [0.2, 0.18, 0.155],
		high: [0.46, 0.44, 0.4],
		size: 0.7,
		ivy: 0.1,
		algae: 0.25,
	},
	thorn: {
		pattern: "ridged",
		low: [0.045, 0.041, 0.033],
		high: [0.064, 0.057, 0.046],
		size: 0.34,
		ivy: 0,
		algae: 0.5,
	},
	pine: {
		pattern: "plated",
		low: [0.06, 0.046, 0.036],
		high: [0.2, 0.098, 0.05],
		size: 0.6,
		ivy: 0.12,
		algae: 0.2,
	},
	spruce: {
		pattern: "plated",
		low: [0.062, 0.051, 0.041],
		high: [0.07, 0.055, 0.043],
		size: 0.3,
		ivy: 0.05,
		algae: 0.35,
	},
	larch: {
		pattern: "plated",
		low: [0.078, 0.06, 0.046],
		high: [0.108, 0.08, 0.06],
		size: 0.45,
		ivy: 0.1,
		algae: 0.35,
	},
} as const satisfies Readonly<Record<string, Bark>>;

export type BarkName = keyof typeof BARKS;
export const BARK_NAMES = Object.keys(BARKS) as readonly BarkName[];

/** Those of genera that have one much like another's are drawn with that. */
const BY_GENUS: Readonly<Record<string, BarkName>> = {
	beech: "beech",
	hornbeam: "beech",
	holly: "beech",
	hazel: "beech",
	maple: "sycamore",
	yew: "larch",
	ash: "ash",
	poplar: "ash",
	oak: "oak",
	chestnut: "oak",
	alder: "oak",
	birch: "birch",
	hawthorn: "thorn",
	blackthorn: "thorn",
	pine: "pine",
	spruce: "spruce",
	fir: "spruce",
	douglas_fir: "larch",
	larch: "larch",
	hemlock: "larch",
	cypress: "larch",
	red_cedar: "larch",
	redwood: "larch",
};

/** Beside the roads here, most trees of no known genus are sycamores. */
const BY_FORM: Readonly<Record<TreeForm, BarkName>> = {
	broad: "sycamore",
	tall: "ash",
	open: "sycamore",
	conifer: "spruce",
	thorn: "thorn",
	pine: "pine",
	larch: "larch",
};

/** The bark of a tree's genus if the world says what that is, and otherwise of its form. */
export function barkOf(form: TreeForm, kind?: TreeKind): BarkName {
	const genus = kind?.genus;
	return genus !== undefined && Object.hasOwn(BY_GENUS, genus) ? BY_GENUS[genus]! : BY_FORM[form];
}

/**
 * Metres over which trees are alike in whether they have ivy; the lowest tree that has any;
 * and how much less common it is in woods, which are where kinds are known, than beside roads.
 */
const IVY = { together: 45, lowest: 6, inWoods: 0.6 } as const;

/**
 * How far up a tree its ivy goes, as a share of its height, or 0 if it has none.
 * `x` and `y` are its place in whole centimetres, and `inWood` whether it is in a wood.
 */
export function ivyOf(
	name: BarkName,
	height: number,
	x: number,
	y: number,
	inWood = false,
): number {
	if (height < IVY.lowest) return 0;
	const metres = IVY.together * 100;
	// The mean of the two is seldom near 0 or 1, so it is spread out again.
	const mean = smoothScatter(x / metres, y / metres, 220) * 0.4 + scatter(x, y, 221) * 0.6;
	const chance = Math.min(1, Math.max(0, (mean - 0.5) * 1.5 + 0.5));
	if (chance >= BARKS[name].ivy * (inWood ? IVY.inWoods : 1)) return 0;
	// From a collar at the foot to well up among the boughs.
	return 0.12 + 0.43 * scatter(x, y, 222) ** 0.8;
}
