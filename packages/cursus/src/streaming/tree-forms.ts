import type { TreeKind, TreeKinds } from "../data/manifest.ts";
import { TREE_TYPES, type TreeChunk } from "../data/trees.ts";
import { cutBack, type RoadPiece, standClear } from "./roadside.ts";
import { scatter, smoothScatter } from "./scatter.ts";
import { BARK_NAMES, BARKS, barkOf, ivyOf } from "./tree-barks.ts";
import { treeShape } from "./tree-instances.ts";
import { GENUS_LOOKS, kindOf, LIKELY, lookOf, typeOf } from "./tree-kinds.ts";

/**
 * Shapes of tree: a grown beech or oak, an ash, a spruce or fir, a small or
 * open-grown tree with a low wide crown, hawthorn or blackthorn, a Scots pine,
 * and a larch.
 */
export const TREE_FORMS = ["broad", "tall", "conifer", "open", "thorn", "pine", "larch"] as const;
export type TreeForm = (typeof TREE_FORMS)[number];

/** The form of each model, in the order of `TREE_FORMS`. Forms that are seen in rows or alone have two. */
export const TREE_MODELS = [
	"broad",
	"broad",
	"tall",
	"tall",
	"conifer",
	"open",
	"open",
	"thorn",
	"thorn",
	"pine",
	"pine",
	"larch",
] as const satisfies readonly TreeForm[];
export const MODEL_COUNT = TREE_MODELS.length;
/** Height of the crown's base in a model, as a share of the tree's. Each tree has its own. */
export const MODEL_BASE = 0.25;

/** The first model of a form, and how many it has. */
export function modelsOf(form: TreeForm): { first: number; count: number } {
	return {
		first: TREE_MODELS.indexOf(form),
		count: TREE_MODELS.filter((each) => each === form).length,
	};
}

/** Metres of height from which nothing is a thorn, and the widest crown of one that is not tiny. */
const THORN = { height: 5, radius: 4, tiny: 4 } as const;
/** Metres of height below which a tree that is not narrow is a small one, and not a beech or oak. */
const GROWN = 9;
/** Crown radius as a share of height: below the first a tree is narrow, and above the second open-grown. */
const SPREAD = { narrow: 0.29, open: 0.5 } as const;

/**
 * Chooses a form from a tree's record: its height and crown radius in metres,
 * and its position in `TREE_TYPES`. `chance`, 0 to 1, settles what the record
 * leaves open, which is what each tree of a mixed wood is. `kind` is what more
 * the world says of it, if anything: a genus that has a form comes before all
 * else, and a habit before the type. This is the only place where forms are chosen.
 */
export function treeForm(
	height: number,
	crown: number,
	type: number,
	chance: number,
	kind?: TreeKind,
): TreeForm {
	const own = lookOf(kind)?.form;
	if (own === "broad") return grown(height, crown);
	if (own) return own;
	const name = TREE_TYPES[typeOf(kind, type)];
	if (name === "conifer" || (name === "mixed" && chance < 0.45)) return "conifer";
	const spread = crown > 0 ? crown / height : 0.35;
	if (spread < SPREAD.narrow + (chance - 0.5) * 0.06) return "tall";
	// What is low is a bush, or a thicket of them, unless it is too wide for that and not very low.
	if (height < THORN.height && (crown <= THORN.radius || height < THORN.tiny)) return "thorn";
	return grown(height, crown);
}

/** A beech or oak, or a small or open-grown tree. */
function grown(height: number, crown: number): TreeForm {
	return height < GROWN || crown / height > SPREAD.open ? "open" : "broad";
}

/** Metres of height below which a crown that is wider than `spread` times that, from its middle, is several bushes. */
const CLUMP = { height: 8, spread: 1.15, most: 5 } as const;

/** One of the bushes that a wide, low record is drawn as: its middle from the record's, and its size. */
export interface Bush {
	east: number;
	north: number;
	height: number;
	crown: number;
}

/**
 * Bushes that fill the outline of a crown that is too wide for its height to be
 * one tree's, in metres, or `undefined` if it need not be more than one. One is as high as the
 * record says. `random` gives numbers from 0 to 1 that are the record's own.
 */
export function clumpOf(
	height: number,
	crown: number,
	random: (salt: number) => number,
): Bush[] | undefined {
	if (height >= CLUMP.height || crown <= height * CLUMP.spread) return undefined;
	const around = Math.min(CLUMP.most - 1, Math.max(3, Math.round(crown / height + 1)));
	const turn = random(40) * 2 * Math.PI;
	const middle = { east: 0, north: 0, height, crown: crown * 0.6 };
	return [
		middle,
		...Array.from({ length: around }, (_, k) => {
			const size = crown * (0.5 + 0.08 * random(41 + k));
			const angle = turn + ((k + 0.5 * random(51 + k)) / around) * 2 * Math.PI;
			// Out to the edge that was measured, and no further.
			const out = crown - size;
			return {
				east: Math.cos(angle) * out,
				north: Math.sin(angle) * out,
				height: height * (0.62 + 0.34 * random(61 + k)),
				crown: size,
			};
		}),
	];
}

/** Trees of a chunk, ready for the detailed renderer. Columns have four values for each tree. */
export interface TreeLayout {
	count: number;
	/** x, y and z of its foot from the chunk's south-west corner and datum, and its height, in metres. */
	feet: Float32Array<ArrayBuffer>;
	/**
	 * Crown radius, trunk radius and height of the crown's base in metres, and its
	 * model's number plus a fraction, which is different for each tree.
	 */
	shapes: Float32Array<ArrayBuffer>;
	/** Square roots of the red, green and blue of its leaves, and how much it is in blossom. */
	looks: Uint8Array<ArrayBuffer>;
	/**
	 * Its bark, as a place in `BARK_NAMES`; how far up it its ivy goes, as a share of
	 * 255, or 0 for none; how green its damp side is; and how light its bark is.
	 */
	woods: Uint8Array<ArrayBuffer>;
	sphere: [x: number, y: number, z: number, radius: number];
}

export interface TreeLayoutInput {
	trees: Pick<
		TreeChunk,
		"count" | "east" | "north" | "ground" | "height" | "crown" | "type" | "kind"
	>;
	/** What the codes in `kind` mean, if the world says. */
	kinds?: TreeKinds | undefined;
	/** The chunk's south-west corner in centimetres on the grid of chunks. */
	east: number;
	north: number;
	/** The chunk's roads, which trees stand clear of and are cut back from. */
	roads?: readonly RoadPiece[];
}

type Colour = readonly [red: number, green: number, blue: number];
export type Leaves = readonly [deep: Colour, bright: Colour];

/** Young leaves in linear light: each tree is somewhere between two colours. */
const LEAVES: Readonly<Record<TreeForm, Leaves>> = {
	broad: [
		[0.09, 0.185, 0.034],
		[0.168, 0.245, 0.052],
	],
	tall: [
		[0.085, 0.165, 0.042],
		[0.17, 0.235, 0.06],
	],
	conifer: [
		[0.024, 0.056, 0.026],
		[0.05, 0.085, 0.034],
	],
	open: [
		[0.088, 0.17, 0.038],
		[0.16, 0.23, 0.056],
	],
	thorn: [
		[0.08, 0.15, 0.036],
		[0.14, 0.205, 0.052],
	],
	pine: [
		[0.032, 0.062, 0.034],
		[0.06, 0.092, 0.05],
	],
	larch: [
		[0.1, 0.195, 0.04],
		[0.165, 0.265, 0.062],
	],
};

/** Metres over which thorns are alike in how much they are in flower. */
const FLOWERING = 30;

/**
 * How much of a thorn's crown is in flower, 0 to 1, from two numbers that are
 * evenly spread. About a third have none, most have a little, and a few are white over.
 * Wide ones are thickets of other things too, and have less.
 */
export function blossomOf(crown: number, place: number, chance: number): number {
	const t = Math.max(0, (place * 0.5 + chance * 0.8 - 0.42) / 0.88);
	return 0.8 * t * Math.min(1, 3 / Math.max(crown, 1));
}

function crownBase(form: TreeForm, height: number, chance: number): number {
	switch (form) {
		case "thorn":
			// Its leaves start below this, as the model has them.
			return height * MODEL_BASE;
		case "conifer":
		case "larch":
			return height * (0.1 + 0.16 * chance);
		case "pine":
			return height * (0.3 + 0.2 * chance);
		case "open":
			return Math.min(height * 0.36, Math.max(height * (0.2 + 0.1 * chance), 1.9));
		default:
			// Cattle and deer browse whatever they can reach.
			return Math.min(height * 0.45, Math.max(height * (0.16 + 0.1 * chance), 2.3));
	}
}

/** Radius of a trunk as a share of its crown's. That of a thorn is of its thickest stem. */
const TRUNKS: Readonly<Record<TreeForm, number>> = {
	broad: 0.058,
	tall: 0.058,
	conifer: 0.035,
	open: 0.058,
	thorn: 0.045,
	pine: 0.045,
	larch: 0.035,
};

/** Radius of a trunk that could hold up its crown, in metres. What the player walks into is `treeShape`'s. */
function trunkOf(form: TreeForm, height: number, crown: number): number {
	const wide = TRUNKS[form];
	return Math.min(0.7, height * 0.05, Math.max(0.07, height * 0.019, crown * wide));
}

/**
 * Works out how each tree of a chunk looks, from its record and a hash of its
 * position, so that it is the same tree on every visit. Meant to run in a worker.
 */
export function buildTreeLayout({
	trees,
	kinds,
	east,
	north,
	roads = [],
}: TreeLayoutInput): TreeLayout | undefined {
	if (trees.count === 0) return undefined;
	// A record is one tree, or several bushes.
	const drawn: { record: number; bush?: Bush }[] = [];
	for (let record = 0; record < trees.count; record++) {
		const [x, y] = [east + trees.east[record]!, north + trees.north[record]!];
		const [height, crown] = [trees.height[record]! / 100, trees.crown[record]! / 100];
		const kind = kindOf(kinds, trees.kind[record]!);
		const conifer = TREE_TYPES[typeOf(kind, trees.type[record]!)] === "conifer";
		const bushes = conifer
			? undefined
			: clumpOf(height, crown, (salt) => scatter(x, y, 200 + salt));
		if (bushes) for (const bush of bushes) drawn.push({ record, bush });
		else drawn.push({ record });
	}
	const count = drawn.length;
	const feet = new Float32Array(count * 4);
	const shapes = new Float32Array(count * 4);
	const looks = new Uint8Array(count * 4);
	const woods = new Uint8Array(count * 4);
	const low = [Infinity, Infinity, Infinity];
	const high = [-Infinity, -Infinity, -Infinity];
	for (let k = 0; k < count; k++) {
		const { record, bush } = drawn[k]!;
		const atEast = trees.east[record]! + Math.round((bush?.east ?? 0) * 100);
		const atNorth = trees.north[record]! + Math.round((bush?.north ?? 0) * 100);
		// What is random about it goes by where it was found.
		const [x, y] = [east + atEast, north + atNorth];
		const stands = standClear(roads, atEast / 100, atNorth / 100);
		const random = (salt: number) => scatter(x, y, 200 + salt);
		const height = bush?.height ?? trees.height[record]! / 100;
		const crown = bush?.crown ?? trees.crown[record]! / 100;
		const kind = kindOf(kinds, trees.kind[record]!);
		const look = lookOf(kind);
		const type = trees.type[record]!;
		const { crownRadius: measured } = treeShape(height, crown, typeOf(kind, type));
		const { crown: crownRadius, lowest } = cutBack(roads, ...stands, height, measured);
		const shaped = bush ? "thorn" : treeForm(height, crown, type, random(0), kind);
		// Conifers of no known genus are mostly Scots pine here, and a stand of them is of one kind.
		const stand = smoothScatter(x / 15000, y / 15000, 212);
		const form = shaped === "conifer" && !look && stand < 0.56 ? "pine" : shaped;
		const models = modelsOf(form);
		const model = models.first + Math.floor(random(1) * models.count);
		const foot = [stands[0], trees.ground[record]! / 100, -stands[1]] as const;
		feet.set([...foot, height], k * 4);
		// Kept from the ends, where rounding could make it another model.
		const own = 0.001 + 0.998 * random(2);
		const trunk = trunkOf(form, height, crownRadius);
		const grown = look?.base
			? height * look.base * (0.85 + 0.3 * random(3))
			: crownBase(form, height, random(3));
		const base = Math.max(grown, lowest);
		shapes.set([crownRadius, trunk, base, model + own], k * 4);
		// Neighbours are often alike in this too.
		const likely = look ? undefined : LIKELY[form];
		const pick = Math.min(0.999, smoothScatter(x / 4000, y / 4000, 213) * 0.4 + random(9) * 0.6);
		const as = likely && GENUS_LOOKS[likely[Math.floor(pick * likely.length)]!];
		const [deep, bright] = (look ?? as)?.leaves ?? LEAVES[form];
		// Neighbours are often one kind, and come into leaf together.
		const together = smoothScatter(x / 6000, y / 6000, 210);
		const tint = Math.min(1, Math.max(0, together * 0.5 + random(4) * 0.75 - 0.12));
		const light = 0.8 + 0.36 * random(5);
		for (let n = 0; n < 3; n++) {
			const value = (deep[n]! + (bright[n]! - deep[n]!) * tint) * light;
			looks[k * 4 + n] = Math.round(Math.sqrt(value) * 255);
		}
		const bark = barkOf(form, kind);
		const ivy = ivyOf(bark, height, x, y, kind !== undefined);
		const algae = BARKS[bark].algae * (0.25 + 0.75 * random(7));
		woods.set([BARK_NAMES.indexOf(bark), ...[ivy, algae, random(8)].map((n) => n * 255)], k * 4);
		if (form === "thorn" && (!look || look.blossom)) {
			const metres = FLOWERING * 100;
			const place = smoothScatter(x / metres, y / metres, 211);
			looks[k * 4 + 3] = Math.round(blossomOf(crownRadius, place, random(6)) * 255);
		}
		for (let axis = 0; axis < 3; axis++) {
			// It leans and is lopsided, so it can reach a little further than its record says.
			const around = crownRadius * 1.3 + height * 0.08;
			low[axis] = Math.min(low[axis]!, foot[axis]! - (axis === 1 ? 1 : around));
			high[axis] = Math.max(high[axis]!, foot[axis]! + (axis === 1 ? height * 1.1 : around));
		}
	}
	const [x, y, z] = low.map((value, axis) => (value + high[axis]!) / 2) as [number, number, number];
	const radius = Math.hypot(high[0]! - x, high[1]! - y, high[2]! - z);
	return { count, feet, shapes, looks, woods, sphere: [x, y, z, radius] };
}
