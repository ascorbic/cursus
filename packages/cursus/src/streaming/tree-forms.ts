import type { TreeKind, TreeKinds } from "../data/manifest.ts";
import { TREE_TYPES, type TreeChunk } from "../data/trees.ts";
import { scatter, smoothScatter } from "./scatter.ts";
import { BARK_NAMES, BARKS, barkOf, ivyOf } from "./tree-barks.ts";
import { treeShape } from "./tree-instances.ts";
import { kindOf, lookOf, typeOf } from "./tree-kinds.ts";

/**
 * Shapes of tree: a grown beech or oak, an ash, a plantation conifer, a small or
 * open-grown tree with a low wide crown, and hawthorn or blackthorn.
 */
export const TREE_FORMS = ["broad", "tall", "conifer", "open", "thorn"] as const;
export type TreeForm = (typeof TREE_FORMS)[number];

/** The form of each model. Forms that are seen by themselves have two, and the rest have one. */
export const TREE_MODELS = [
	"broad",
	"broad",
	"tall",
	"conifer",
	"open",
	"open",
	"thorn",
	"thorn",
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
			return height * (0.1 + 0.16 * chance);
		case "open":
			return Math.min(height * 0.36, Math.max(height * (0.2 + 0.1 * chance), 1.9));
		default:
			// Cattle and deer browse whatever they can reach.
			return Math.min(height * 0.45, Math.max(height * (0.16 + 0.1 * chance), 2.3));
	}
}

/** Radius of a trunk that could hold up its crown, in metres. What the player walks into is `treeShape`'s. */
function trunkOf(form: TreeForm, height: number, crown: number): number {
	const wide = form === "conifer" ? 0.035 : form === "thorn" ? 0.05 : 0.058;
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
}: TreeLayoutInput): TreeLayout | undefined {
	const { count } = trees;
	if (count === 0) return undefined;
	const feet = new Float32Array(count * 4);
	const shapes = new Float32Array(count * 4);
	const looks = new Uint8Array(count * 4);
	const woods = new Uint8Array(count * 4);
	const low = [Infinity, Infinity, Infinity];
	const high = [-Infinity, -Infinity, -Infinity];
	for (let k = 0; k < count; k++) {
		const [x, y] = [east + trees.east[k]!, north + trees.north[k]!];
		const random = (salt: number) => scatter(x, y, 200 + salt);
		const height = trees.height[k]! / 100;
		const kind = kindOf(kinds, trees.kind[k]!);
		const look = lookOf(kind);
		const type = trees.type[k]!;
		const { crownRadius } = treeShape(height, trees.crown[k]! / 100, typeOf(kind, type));
		const form = treeForm(height, trees.crown[k]! / 100, type, random(0), kind);
		const models = modelsOf(form);
		const model = models.first + Math.floor(random(1) * models.count);
		const foot = [trees.east[k]! / 100, trees.ground[k]! / 100, -trees.north[k]! / 100] as const;
		feet.set([...foot, height], k * 4);
		// Kept from the ends, where rounding could make it another model.
		const own = 0.001 + 0.998 * random(2);
		const trunk = trunkOf(form, height, crownRadius);
		const base = look?.base
			? height * look.base * (0.85 + 0.3 * random(3))
			: crownBase(form, height, random(3));
		shapes.set([crownRadius, trunk, base, model + own], k * 4);
		const [deep, bright] = look?.leaves ?? LEAVES[form];
		// Neighbours are often one kind, and come into leaf together.
		const together = smoothScatter(x / 6000, y / 6000, 210);
		const tint = Math.min(1, Math.max(0, together * 0.5 + random(4) * 0.75 - 0.12));
		const light = 0.88 + 0.24 * random(5);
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
