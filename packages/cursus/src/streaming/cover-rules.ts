import type { GroundClass } from "../data/manifest.ts";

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
] as const;

export type Plant = (typeof PLANTS)[number];

export interface FlowerRule {
	plant: Plant;
	/** Plants per square metre at the middle of a clump. */
	density: number;
	/** Share of the ground that is in a clump, 0 to 1. */
	share: number;
	/** Metres across a clump. */
	clump: number;
	height: readonly [low: number, high: number];
}

/** What grows on a class of ground. */
export interface CoverRule {
	/** Plants, chosen between at random. */
	plants: readonly Plant[];
	/** Plants per square metre, up to `MOST_PLANTS`. */
	density: number;
	/** Heights in metres. */
	height: readonly [low: number, high: number];
	/** How yellow the leaves are: 0 for lush, 1 for straw. */
	dry: number;
	/** Metres between drilled rows, for a crop in rows. */
	rows?: number;
	flowers: readonly FlowerRule[];
}

/** Density that candidates are laid out at. A rule with less leaves some out. */
export const MOST_PLANTS = 49;

/** Spring on chalk downland. A class that is not here has nothing growing on it. */
export const COVER_RULES: Readonly<Record<string, CoverRule>> = {
	// Grazed turf: short, fine and pale, and where the flowers are.
	chalk_grassland: {
		plants: ["turf", "turfOpen"],
		density: 46,
		height: [0.05, 0.105],
		dry: 0.45,
		flowers: [
			{ plant: "daisy", density: 12, share: 0.35, clump: 3.5, height: [0.05, 0.09] },
			{ plant: "buttercup", density: 5, share: 0.35, clump: 7, height: [0.1, 0.2] },
			{ plant: "cowslip", density: 7, share: 0.35, clump: 5, height: [0.12, 0.22] },
			{ plant: "orchid", density: 1.5, share: 0.12, clump: 6, height: [0.14, 0.24] },
		],
	},
	// Fed pasture: longer, greener and plainer.
	grassland: {
		plants: ["tuft", "turf"],
		density: 34,
		height: [0.1, 0.2],
		dry: 0.08,
		flowers: [
			{ plant: "buttercup", density: 2, share: 0.15, clump: 9, height: [0.16, 0.28] },
			{ plant: "daisy", density: 3, share: 0.08, clump: 3, height: [0.06, 0.1] },
		],
	},
	temporary_grass: {
		plants: ["tuft"],
		density: 40,
		height: [0.14, 0.2],
		dry: 0,
		flowers: [],
	},
	rough_grassland: {
		plants: ["tuft", "tuftOpen"],
		density: 26,
		height: [0.2, 0.48],
		dry: 0.65,
		flowers: [{ plant: "buttercup", density: 1.5, share: 0.15, clump: 6, height: [0.25, 0.45] }],
	},
	winter_cereal: {
		plants: ["cereal"],
		density: 42,
		height: [0.26, 0.36],
		dry: 0,
		rows: 0.25,
		flowers: [],
	},
	spring_cereal: {
		plants: ["cereal"],
		density: 26,
		height: [0.08, 0.13],
		dry: 0.05,
		rows: 0.25,
		flowers: [],
	},
	arable: {
		plants: ["cereal"],
		density: 24,
		height: [0.1, 0.18],
		dry: 0.1,
		rows: 0.25,
		flowers: [],
	},
	oilseed_rape: {
		plants: ["rape"],
		density: 22,
		height: [0.8, 1.05],
		dry: 0,
		flowers: [],
	},
	scrub: {
		plants: ["tuftOpen", "tuft"],
		density: 18,
		height: [0.25, 0.6],
		dry: 0.5,
		flowers: [],
	},
	woodland: {
		plants: ["tuftOpen", "turfOpen"],
		density: 9,
		height: [0.08, 0.25],
		dry: 0.2,
		flowers: [],
	},
	built_up: {
		plants: ["turf"],
		density: 22,
		height: [0.03, 0.06],
		dry: 0.1,
		flowers: [{ plant: "daisy", density: 3, share: 0.15, clump: 3, height: [0.04, 0.07] }],
	},
};

/** Grass near a road or track, which is neither grazed nor trodden. */
export const VERGE: CoverRule = {
	plants: ["tuft", "tuftOpen"],
	density: 32,
	height: [0.2, 0.42],
	dry: 0.25,
	flowers: [
		{ plant: "buttercup", density: 3, share: 0.3, clump: 5, height: [0.25, 0.42] },
		{ plant: "cowslip", density: 2, share: 0.15, clump: 4, height: [0.18, 0.28] },
	],
};

/** Classes whose ground near a way is a verge. */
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
		verge: VERGE,
		hasVerge: names.map((name) => HAS_VERGES.has(name)),
		way: names.map((name) => WAYS.has(name)),
		sealed: names.map((name) => name === "tarmac"),
		sown: names.map((name) => SOWN.has(name)),
	};
}
