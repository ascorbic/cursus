import type { GroundClass } from "../data/manifest.ts";
import { type TraitTable, traitTable } from "./ground-traits.ts";
import type { DRIFTS } from "./sward.ts";

/** Shapes of plant. The renderer has a model for each, in this order. */
export const PLANTS = [
	"turf",
	"turfOpen",
	"tuft",
	"tuftOpen",
	"cereal",
	"rape",
	"daisy",
	"buttercup",
	"cowslip",
	"orchid",
	"sward",
	"tussock",
	"seeding",
	"umbel",
	"oxeye",
	"herb",
	"bush",
	"anthill",
] as const;

export type Plant = (typeof PLANTS)[number];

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
	/** More plants around each, within its height of it, which make one bush. */
	cluster?: number;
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
}

/** Density that candidates are laid out at. A rule with less leaves some out. */
export const MOST_PLANTS = 49;
/** The same for clumps, for all the sorts that a rule has together. */
export const MOST_CLUMPS = 1.5625;

/** Spring on chalk downland. A class that is not here has nothing growing on it. */
export const COVER_RULES: Readonly<Record<string, CoverRule>> = {
	// Turf that is grazed or mown: short, fine and pale, and where the small flowers are.
	chalk_grassland: {
		plants: ["turf", "turfOpen"],
		density: 44,
		height: [0.05, 0.1],
		tall: { plants: ["tuft", "tuftOpen"], density: 36, height: [0.12, 0.24] },
		dry: 0.45,
		flowers: [
			{ plant: "cowslip", density: 5, height: [0.12, 0.2] },
			{ plant: "orchid", density: 1.6, height: [0.14, 0.24] },
			{ plant: "daisy", density: 14, height: [0.05, 0.09] },
			{ plant: "buttercup", density: 5, height: [0.1, 0.2] },
		],
		clumps: [
			{ plant: "tussock", density: 0.12, height: [0.14, 0.24], where: "tall" },
			{ plant: "anthill", density: 0.008, height: [0.1, 0.22], where: "short" },
		],
	},
	// Fed pasture: even and green, but for the rank tufts that cattle leave.
	grassland: {
		plants: ["tuft", "turf"],
		density: 36,
		height: [0.1, 0.18],
		tall: { plants: ["tuft"], density: 34, height: [0.18, 0.28] },
		dry: 0.08,
		flowers: [
			{ plant: "buttercup", density: 4, height: [0.16, 0.28] },
			{ plant: "daisy", density: 4, height: [0.06, 0.1] },
		],
		clumps: [{ plant: "tussock", density: 0.1, height: [0.2, 0.32], where: "tall" }],
	},
	temporary_grass: {
		plants: ["tuft"],
		density: 40,
		height: [0.15, 0.21],
		dry: 0,
		flowers: [],
		clumps: [],
	},
	rough_grassland: {
		plants: ["tuft", "tuftOpen"],
		density: 28,
		height: [0.18, 0.34],
		tall: { plants: ["sward", "sward", "tuftOpen", "seeding"], density: 28, height: [0.5, 0.8] },
		dry: 0.65,
		flowers: [
			{ plant: "buttercup", density: 2.5, height: [0.25, 0.45] },
			{ plant: "oxeye", density: 1.5, height: [0.3, 0.5] },
		],
		clumps: [
			{ plant: "seeding", density: 0.5, height: [0.6, 0.95], where: "tall" },
			{ plant: "tussock", density: 0.3, height: [0.4, 0.65], where: "tall" },
			{ plant: "umbel", density: 0.05, height: [0.6, 1], where: "tall" },
			{ plant: "bush", density: 0.003, height: [0.5, 1.2], cluster: 13 },
		],
	},
	winter_cereal: {
		plants: ["cereal"],
		density: 42,
		height: [0.42, 0.54],
		dry: 0,
		rows: 0.25,
		tramlines: true,
		flowers: [],
		clumps: [],
	},
	spring_cereal: {
		plants: ["cereal"],
		density: 28,
		height: [0.13, 0.21],
		dry: 0.05,
		rows: 0.25,
		tramlines: true,
		flowers: [],
		clumps: [],
	},
	// Under crops, but which is not known.
	arable: {
		plants: ["cereal"],
		density: 24,
		height: [0.1, 0.18],
		dry: 0.1,
		rows: 0.25,
		tramlines: true,
		flowers: [],
		clumps: [],
	},
	oilseed_rape: {
		plants: ["rape"],
		density: 22,
		height: [0.95, 1.25],
		dry: 0,
		tramlines: true,
		flowers: [],
		clumps: [{ plant: "rape", density: 0.5, height: [1.15, 1.4] }],
	},
	scrub: {
		plants: ["tuftOpen", "tuft"],
		density: 20,
		height: [0.2, 0.4],
		tall: { plants: ["sward", "tuftOpen", "seeding"], density: 20, height: [0.45, 0.75] },
		dry: 0.5,
		flowers: [{ plant: "oxeye", density: 1, height: [0.3, 0.5] }],
		clumps: [
			{ plant: "bush", density: 0.03, height: [0.6, 1.6], cluster: 13 },
			{ plant: "seeding", density: 0.3, height: [0.55, 0.9], where: "tall" },
			{ plant: "tussock", density: 0.2, height: [0.4, 0.65] },
		],
	},
	// Little but dead leaves, with dog's mercury and a few thin grasses through them.
	woodland: {
		plants: ["herb", "herb", "tuftOpen"],
		density: 9,
		height: [0.1, 0.24],
		dry: 0.2,
		flowers: [],
		clumps: [{ plant: "bush", density: 0.01, height: [0.3, 0.8], cluster: 8 }],
	},
	built_up: {
		plants: ["turf"],
		density: 22,
		height: [0.03, 0.06],
		dry: 0.1,
		flowers: [{ plant: "daisy", density: 5, height: [0.04, 0.07] }],
		clumps: [],
	},
};

/** Chalk grassland on open range: tussocks and upright brome in seed, hardly grazed. */
export const OPEN_RANGE: CoverRule = {
	plants: ["tuftOpen", "turfOpen", "tuft"],
	density: 32,
	height: [0.12, 0.26],
	tall: { plants: ["sward", "sward", "tussock", "seeding"], density: 29, height: [0.42, 0.7] },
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
		{ plant: "anthill", density: 0.02, height: [0.16, 0.34], where: "short" },
		{ plant: "bush", density: 0.0012, height: [0.5, 1.3], cluster: 13 },
	],
};

/** Grass near a road or track, which is neither grazed nor trodden. */
export const VERGE: CoverRule = {
	plants: ["tuft", "tuftOpen"],
	density: 32,
	height: [0.22, 0.4],
	tall: { plants: ["sward", "sward", "tuft", "seeding"], density: 32, height: [0.5, 0.8] },
	dry: 0.2,
	flowers: [
		{ plant: "buttercup", density: 3, height: [0.28, 0.45] },
		{ plant: "oxeye", density: 2, height: [0.3, 0.5] },
		{ plant: "cowslip", density: 2, height: [0.18, 0.28] },
	],
	clumps: [
		{ plant: "umbel", density: 0.75, height: [0.65, 1.05] },
		{ plant: "seeding", density: 0.4, height: [0.6, 0.95] },
		{ plant: "herb", density: 0.25, height: [0.25, 0.42] },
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
	hasVerge: readonly boolean[];
	way: readonly boolean[];
	/** Classes that are sealed ways. */
	sealed: readonly boolean[];
	/** Classes that are sown, and so do not grow beneath a tree. */
	sown: readonly boolean[];
}

export function coverTable(table: Readonly<Record<string, GroundClass>>): CoverTable {
	const names = Array.from({ length: 256 }, (_, code) => table[String(code)]?.name ?? "");
	return {
		// A class that this client does not know is left bare: it might be a surface.
		rules: names.map((name) => (Object.hasOwn(COVER_RULES, name) ? COVER_RULES[name] : undefined)),
		openRange: OPEN_RANGE,
		traits: traitTable(table),
		verge: VERGE,
		hasVerge: names.map((name) => HAS_VERGES.has(name)),
		way: names.map((name) => WAYS.has(name)),
		sealed: names.map((name) => name === "tarmac"),
		sown: names.map((name) => SOWN.has(name)),
	};
}
