import { forClass } from "../data/classes.ts";
import type { GroundClass } from "../data/manifest.ts";
import { type TraitTable, traitTable } from "./ground-traits.ts";
import type { ShrubRule } from "./shrubs.ts";
import { DRILL, type DRIFTS } from "./sward.ts";

/** Shapes of plant. The renderer has a model for each, in this order. */
export const PLANTS = [
	"turf",
	"turfOpen",
	"tuft",
	"tuftOpen",
	"cereal",
	"daisy",
	"buttercup",
	"cowslip",
	"orchid",
	"sward",
	"tussock",
	"seeding",
	"oxeye",
	"herb",
	"anthill",
	"bluebell",
	"ivy",
	"fern",
	"nettle",
	"reed",
	"thistle",
	"dock",
	"branch",
	"headstone",
] as const;

export type Plant = (typeof PLANTS)[number];

/**
 * Plants that are cards with a picture on them, as they are made of more small things than there
 * can be shapes for. They are a layer of their own, and the renderer has a model for each, in this order.
 */
export const PICTURED = ["rape", "parsley"] as const;
export type Pictured = (typeof PICTURED)[number];

export interface PicturedRule {
	plant: Pictured;
	/** Of them per square metre, up to `MOST_PICTURED`. */
	density: number;
	height: readonly [low: number, high: number];
	/** Metres across the drifts that it comes in, if it does. */
	drifts?: number;
}

/** Plants that come in drifts, which the ground is coloured for as well: see `DRIFTS`. */
export interface FlowerRule {
	plant: keyof typeof DRIFTS;
	/** Plants per square metre in the middle of a drift. */
	density: number;
	height: readonly [low: number, high: number];
}

/** Something that stands out of the grass, and is seen from further off. */
export interface ClumpRule {
	plant: Plant;
	/** Of them per square metre, where there are most. */
	density: number;
	height: readonly [low: number, high: number];
	/** Whether they are only where grass is tall, or where it is short. Otherwise they are anywhere. */
	where?: "tall" | "short";
}

interface Growth {
	/** Plants, chosen between at random. */
	plants: readonly Plant[];
	/** Plants per square metre, up to `MOST_PLANTS`. */
	density: number;
	/** Heights in metres. */
	height: readonly [low: number, high: number];
}

/** What grows on a class of ground. */
export interface CoverRule extends Growth {
	/** What there is instead where the pattern has tall grass, as far as the ground is rough. */
	tall?: Growth;
	/** How yellow the leaves are: 0 for lush, 1 for straw. */
	dry: number;
	/** Metres between drilled rows, for a crop in rows. */
	rows?: number;
	/** Whether a sprayer's wheels leave bare lines through it. */
	tramlines?: boolean;
	flowers: readonly FlowerRule[];
	clumps: readonly ClumpRule[];
	pictured?: readonly PicturedRule[];
	/** Bushes and saplings, which are made of leaves as hedges are. */
	shrubs?: readonly ShrubRule[];
}

/** Density that candidates are laid out at. A rule with less leaves some out. */
export const MOST_PLANTS = 64;
/** The same for clumps, for all the sorts that a rule has together. */
export const MOST_CLUMPS = 1.5625;
/** And for plants with pictures. */
export const MOST_PICTURED = 4;

/** Spring on chalk downland. A class that is not here has nothing growing on it. */
export const COVER_RULES: Readonly<Record<string, CoverRule>> = {
	// Turf that is grazed or mown: short, fine and pale, and where the small flowers are.
	chalk_grassland: {
		plants: ["turf", "turfOpen"],
		density: 42,
		height: [0.05, 0.1],
		tall: { plants: ["tuft", "tuftOpen"], density: 38, height: [0.12, 0.24] },
		dry: 0.45,
		flowers: [
			{ plant: "cowslip", density: 5, height: [0.12, 0.2] },
			{ plant: "orchid", density: 1.6, height: [0.14, 0.24] },
			{ plant: "daisy", density: 14, height: [0.05, 0.09] },
			{ plant: "buttercup", density: 5, height: [0.1, 0.2] },
		],
		clumps: [
			{ plant: "tussock", density: 0.12, height: [0.14, 0.24], where: "tall" },
			{ plant: "anthill", density: 0.014, height: [0.07, 0.16], where: "short" },
			{ plant: "thistle", density: 0.006, height: [0.15, 0.3] },
		],
	},
	// Fed pasture: even and green, but for the rank tufts that cattle leave.
	grassland: {
		plants: ["tuft", "turf"],
		density: 50,
		height: [0.1, 0.18],
		tall: { plants: ["tuft"], density: 46, height: [0.18, 0.28] },
		dry: 0.08,
		flowers: [
			{ plant: "buttercup", density: 4, height: [0.16, 0.28] },
			{ plant: "daisy", density: 4, height: [0.06, 0.1] },
		],
		clumps: [
			{ plant: "tussock", density: 0.3, height: [0.16, 0.3], where: "tall" },
			{ plant: "dock", density: 0.02, height: [0.25, 0.45] },
			{ plant: "thistle", density: 0.03, height: [0.2, 0.45] },
		],
	},
	temporary_grass: {
		plants: ["tuft"],
		density: 54,
		height: [0.15, 0.21],
		dry: 0,
		flowers: [],
		clumps: [],
	},
	rough_grassland: {
		plants: ["tuft", "tuftOpen"],
		density: 38,
		height: [0.18, 0.34],
		tall: { plants: ["sward", "sward", "tuftOpen", "seeding"], density: 36, height: [0.5, 0.8] },
		dry: 0.65,
		flowers: [
			{ plant: "buttercup", density: 2.5, height: [0.25, 0.45] },
			{ plant: "oxeye", density: 1.5, height: [0.3, 0.5] },
		],
		clumps: [
			{ plant: "seeding", density: 0.5, height: [0.6, 0.95], where: "tall" },
			{ plant: "tussock", density: 0.3, height: [0.4, 0.65], where: "tall" },
			{ plant: "dock", density: 0.02, height: [0.4, 0.7] },
		],
		shrubs: [
			{ shrub: "bramble", density: 0.0016, height: [0.5, 1.1] },
			{ shrub: "thorn", density: 0.0012, height: [0.7, 1.8] },
		],
	},
	winter_cereal: {
		plants: ["cereal"],
		density: 54,
		height: [0.42, 0.54],
		dry: 0,
		rows: 0.25,
		tramlines: true,
		flowers: [],
		clumps: [],
	},
	spring_cereal: {
		plants: ["cereal"],
		density: 40,
		height: [0.07, 0.13],
		dry: 0,
		rows: DRILL,
		tramlines: true,
		flowers: [],
		clumps: [],
	},
	// Under crops, but which is not known.
	arable: {
		plants: ["cereal"],
		density: 40,
		height: [0.07, 0.14],
		dry: 0,
		rows: DRILL,
		tramlines: true,
		flowers: [],
		clumps: [],
	},
	oilseed_rape: {
		// Nothing grows beneath it, and it is all cards.
		plants: ["cereal"],
		density: 0,
		height: [0.1, 0.2],
		dry: 0,
		tramlines: true,
		flowers: [],
		clumps: [],
		pictured: [{ plant: "rape", density: 3.6, height: [1.22, 1.5] }],
	},
	scrub: {
		plants: ["tuftOpen", "tuft"],
		density: 20,
		height: [0.2, 0.4],
		tall: { plants: ["sward", "tuftOpen", "seeding"], density: 20, height: [0.45, 0.75] },
		dry: 0.5,
		flowers: [{ plant: "oxeye", density: 1, height: [0.3, 0.5] }],
		clumps: [
			{ plant: "seeding", density: 0.3, height: [0.55, 0.9], where: "tall" },
			{ plant: "tussock", density: 0.2, height: [0.4, 0.65] },
		],
		shrubs: [
			{ shrub: "bramble", density: 0.03, height: [0.5, 1.3] },
			{ shrub: "thorn", density: 0.02, height: [0.8, 2.4] },
			{ shrub: "gorse", density: 0.008, height: [0.6, 1.5] },
		],
	},
	// Dog's mercury and ivy through dead leaves, and nettles and grass where more light comes in.
	woodland: {
		plants: ["herb", "ivy", "ivy", "herb", "fern"],
		density: 15,
		height: [0.1, 0.24],
		tall: {
			plants: ["nettle", "tuftOpen", "nettle", "tuft", "sward"],
			density: 24,
			height: [0.3, 0.7],
		},
		dry: 0.1,
		flowers: [{ plant: "bluebell", density: 9, height: [0.2, 0.34] }],
		clumps: [{ plant: "branch", density: 0.05, height: [0.1, 0.24] }],
		shrubs: [
			{ shrub: "bramble", density: 0.03, edge: 0.13, height: [0.5, 1.1] },
			{ shrub: "hazel", density: 0.02, edge: 0.05, height: [1.3, 4.4] },
			{ shrub: "elder", density: 0.007, edge: 0.05, height: [1.2, 3.6] },
			{ shrub: "sapling", density: 0.018, edge: 0.03, height: [0.6, 3.8] },
			{ shrub: "holly", density: 0.011, edge: 0.008, height: [0.6, 3.6] },
			{ shrub: "thorn", density: 0, edge: 0.045, height: [1, 2.8] },
		],
	},
	built_up: {
		plants: ["turf"],
		density: 22,
		height: [0.03, 0.06],
		dry: 0.1,
		flowers: [{ plant: "daisy", density: 5, height: [0.04, 0.07] }],
		clumps: [],
	},
	garden: {
		plants: ["turf"],
		density: 34,
		height: [0.025, 0.055],
		dry: 0.02,
		flowers: [{ plant: "daisy", density: 5, height: [0.035, 0.06] }],
		clumps: [],
		shrubs: [
			{ shrub: "box", density: 0.004, height: [0.5, 1.2] },
			{ shrub: "rose", density: 0.004, height: [0.5, 1.1] },
			{ shrub: "hazel", density: 0.0012, height: [1.6, 2.8] },
		],
	},
	flower_bed: {
		plants: ["herb", "herb", "fern", "tuftOpen"],
		density: 15,
		height: [0.14, 0.34],
		dry: 0,
		flowers: [
			{ plant: "oxeye", density: 7, height: [0.25, 0.42] },
			{ plant: "cowslip", density: 7, height: [0.16, 0.3] },
			{ plant: "bluebell", density: 8, height: [0.2, 0.34] },
			{ plant: "buttercup", density: 5, height: [0.2, 0.4] },
		],
		clumps: [{ plant: "herb", density: 0.9, height: [0.25, 0.5] }],
		shrubs: [
			{ shrub: "rose", density: 0.16, height: [0.5, 1.15] },
			{ shrub: "box", density: 0.11, height: [0.4, 0.95] },
		],
	},
	// Mown a few times in a summer, around stones that lean.
	churchyard: {
		plants: ["tuft", "turf"],
		density: 40,
		height: [0.07, 0.15],
		tall: { plants: ["tuft", "tuftOpen"], density: 38, height: [0.16, 0.3] },
		dry: 0.15,
		flowers: [
			{ plant: "daisy", density: 6, height: [0.05, 0.09] },
			{ plant: "cowslip", density: 3, height: [0.12, 0.2] },
			{ plant: "buttercup", density: 3, height: [0.14, 0.26] },
		],
		clumps: [
			{ plant: "headstone", density: 0.045, height: [0.55, 1.15] },
			{ plant: "tussock", density: 0.06, height: [0.16, 0.28], where: "tall" },
		],
	},
};

/** Chalk grassland on open range: tussocks and upright brome in seed, hardly grazed. */
export const OPEN_RANGE: CoverRule = {
	plants: ["tuftOpen", "turfOpen", "tuft"],
	density: 44,
	height: [0.12, 0.26],
	tall: { plants: ["sward", "sward", "tussock", "seeding"], density: 38, height: [0.42, 0.7] },
	dry: 0.75,
	flowers: [
		{ plant: "cowslip", density: 5, height: [0.16, 0.28] },
		{ plant: "orchid", density: 1, height: [0.2, 0.32] },
		{ plant: "daisy", density: 5, height: [0.08, 0.12] },
		{ plant: "oxeye", density: 1.5, height: [0.3, 0.48] },
		{ plant: "buttercup", density: 3, height: [0.22, 0.4] },
	],
	clumps: [
		{ plant: "seeding", density: 0.5, height: [0.5, 0.85], where: "tall" },
		{ plant: "tussock", density: 0.35, height: [0.34, 0.6], where: "tall" },
		{ plant: "anthill", density: 0.024, height: [0.1, 0.24], where: "short" },
		{ plant: "thistle", density: 0.006, height: [0.2, 0.4] },
	],
	shrubs: [
		{ shrub: "thorn", density: 0.0006, height: [0.7, 2] },
		{ shrub: "bramble", density: 0.0004, height: [0.4, 0.9] },
		{ shrub: "gorse", density: 0.0004, height: [0.5, 1.3] },
	],
};

/** Grass near a road or track, which is neither grazed nor trodden. */
export const VERGE: CoverRule = {
	plants: ["tuft", "tuftOpen"],
	density: 42,
	height: [0.22, 0.4],
	tall: { plants: ["sward", "sward", "tuft", "seeding"], density: 42, height: [0.5, 0.8] },
	dry: 0.2,
	flowers: [
		{ plant: "buttercup", density: 3, height: [0.28, 0.45] },
		{ plant: "oxeye", density: 2, height: [0.3, 0.5] },
		{ plant: "cowslip", density: 2, height: [0.18, 0.28] },
	],
	clumps: [
		{ plant: "seeding", density: 0.4, height: [0.6, 0.95] },
		{ plant: "herb", density: 0.12, height: [0.25, 0.42] },
	],
	pictured: [{ plant: "parsley", density: 1.5, height: [0.75, 1.15], drifts: 6 }],
};

/** What stands at the edge of water, whatever is beyond it: sedge and nettles, and grass that leans over. */
export const BANKSIDE: CoverRule = {
	plants: ["sward", "tuft", "sward", "reed"],
	density: 54,
	height: [0.42, 0.8],
	tall: { plants: ["reed", "sward", "reed", "tuft"], density: 50, height: [0.75, 1.25] },
	dry: 0.06,
	flowers: [{ plant: "buttercup", density: 2, height: [0.3, 0.45] }],
	clumps: [
		{ plant: "reed", density: 0.4, height: [0.9, 1.4] },
		{ plant: "nettle", density: 0.35, height: [0.7, 1.1] },
		{ plant: "herb", density: 0.35, height: [0.3, 0.55] },
	],
	pictured: [{ plant: "parsley", density: 0.5, height: [0.7, 1.05], drifts: 6 }],
};

/** What stands in the shallows, with its feet in the water. */
export const SHALLOWS: CoverRule = {
	plants: ["reed"],
	density: 40,
	height: [0.7, 1.25],
	dry: 0.05,
	flowers: [],
	clumps: [{ plant: "reed", density: 0.8, height: [0.9, 1.45] }],
};

/** Grass in the ditch of an old earthwork, where it is damp and nothing cuts it. */
export const DITCH: CoverRule = {
	plants: ["tuft", "tuftOpen"],
	density: 44,
	height: [0.14, 0.26],
	tall: { plants: ["tuft", "tuftOpen", "sward"], density: 42, height: [0.22, 0.4] },
	dry: 0.2,
	flowers: [{ plant: "buttercup", density: 2, height: [0.22, 0.34] }],
	clumps: [
		{ plant: "tussock", density: 0.35, height: [0.24, 0.42] },
		{ plant: "nettle", density: 0.03, height: [0.4, 0.6] },
	],
};

/** Long grass on the sides and the top of an old mound, which nothing has ploughed. */
export const MOUND: CoverRule = {
	plants: ["tuft", "tuftOpen", "turfOpen"],
	density: 52,
	height: [0.14, 0.28],
	tall: { plants: ["sward", "tuftOpen", "tussock", "seeding"], density: 46, height: [0.34, 0.58] },
	dry: 0.5,
	flowers: [
		{ plant: "cowslip", density: 4, height: [0.16, 0.26] },
		{ plant: "daisy", density: 4, height: [0.08, 0.12] },
		{ plant: "buttercup", density: 2, height: [0.2, 0.36] },
	],
	clumps: [
		{ plant: "seeding", density: 0.35, height: [0.45, 0.75], where: "tall" },
		{ plant: "tussock", density: 0.35, height: [0.3, 0.5] },
	],
};

/** What comes up on earth that was tipped and left. */
export const HEAP: CoverRule = {
	plants: ["nettle", "tuftOpen", "herb", "tuft"],
	density: 30,
	height: [0.25, 0.5],
	tall: { plants: ["nettle", "nettle", "sward", "tuftOpen"], density: 34, height: [0.45, 0.85] },
	dry: 0.15,
	flowers: [],
	clumps: [
		{ plant: "nettle", density: 0.8, height: [0.6, 1] },
		{ plant: "dock", density: 0.35, height: [0.5, 0.9] },
		{ plant: "thistle", density: 0.2, height: [0.4, 0.8] },
	],
};

/** Classes whose ground near any way is a verge. Near a sealed road more are, by `VERGED`. */
const HAS_VERGES: ReadonlySet<string> = new Set(["grassland", "rough_grassland"]);
const WAYS: ReadonlySet<string> = new Set(["tarmac", "chalk_track"]);
const SOWN: ReadonlySet<string> = new Set([
	"arable",
	"winter_cereal",
	"spring_cereal",
	"oilseed_rape",
	"temporary_grass",
]);

/** A manifest's classes as the builder needs them: plain values, by class code. */
export interface CoverTable {
	rules: readonly (CoverRule | undefined)[];
	/** What chalk grassland has instead where it is open range. */
	openRange: CoverRule;
	traits: TraitTable;
	verge: CoverRule;
	ditch: CoverRule;
	mound: CoverRule;
	heap: CoverRule;
	bankside: CoverRule;
	shallows: CoverRule;
	hasVerge: readonly boolean[];
	way: readonly boolean[];
	/** Classes that are sealed ways. */
	sealed: readonly boolean[];
	/** Classes that are woods, where what grows goes by how much light there is. */
	woodland: readonly boolean[];
	/** Classes that are water, whose banks are as rough as a verge. */
	water: readonly boolean[];
	/** Classes that are sown, and so do not grow beneath a tree. */
	sown: readonly boolean[];
}

/** What grows on a class. Hard ground beside a building is a sort of built-up land, but nothing does there. */
function ruleOf(entry: GroundClass | undefined): CoverRule | undefined {
	return entry?.variant?.startsWith("yard_") ? undefined : entry && forClass(entry, COVER_RULES);
}

export function coverTable(table: Readonly<Record<string, GroundClass>>): CoverTable {
	const names = Array.from({ length: 256 }, (_, code) => table[String(code)]?.name ?? "");
	return {
		// A class that this client does not know is left bare: it might be a surface.
		rules: Array.from({ length: 256 }, (_, code) => ruleOf(table[String(code)])),
		openRange: OPEN_RANGE,
		traits: traitTable(table),
		verge: VERGE,
		ditch: DITCH,
		mound: MOUND,
		heap: HEAP,
		bankside: BANKSIDE,
		shallows: SHALLOWS,
		hasVerge: names.map((name) => HAS_VERGES.has(name)),
		way: names.map((name) => WAYS.has(name)),
		sealed: names.map((name) => name === "tarmac"),
		woodland: names.map((name) => name === "woodland"),
		water: names.map((name) => name === "water"),
		sown: names.map((name) => SOWN.has(name)),
	};
}
