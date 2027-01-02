import type { TreeKind, TreeKinds } from "../data/manifest.ts";
import { TREE_TYPES } from "../data/trees.ts";
import type { Leaves, TreeForm } from "./tree-forms.ts";

const [BROADLEAVED, CONIFER] = [TREE_TYPES.indexOf("broadleaved"), TREE_TYPES.indexOf("conifer")];

/** How a genus is drawn: what it leaves out is chosen as for any other tree. */
export interface GenusLook {
	form?: TreeForm;
	/** Young leaves in linear light. Each tree is somewhere between the two. */
	leaves: Leaves;
	/** Height of the crown's base as a share of the tree's. */
	base?: number;
	/** Whether some are in flower. */
	blossom?: boolean;
}

/**
 * The look of each genus in late spring, by its name in the manifest. Any that
 * is not here is drawn by its habit.
 */
export const GENUS_LOOKS: Readonly<Record<string, GenusLook>> = {
	// Broad crowns. The leaves of a beech are never as fresh and pale again.
	beech: {
		form: "broad",
		leaves: [
			[0.13, 0.24, 0.036],
			[0.205, 0.305, 0.058],
		],
	},
	// Oak leaves come out golden brown.
	oak: {
		form: "broad",
		leaves: [
			[0.105, 0.165, 0.03],
			[0.185, 0.225, 0.048],
		],
	},
	hornbeam: {
		form: "broad",
		leaves: [
			[0.1, 0.19, 0.038],
			[0.16, 0.245, 0.052],
		],
	},
	chestnut: {
		form: "broad",
		leaves: [
			[0.095, 0.185, 0.034],
			[0.155, 0.24, 0.046],
		],
	},
	// Taller and more open.
	ash: {
		form: "tall",
		leaves: [
			[0.1, 0.165, 0.046],
			[0.165, 0.222, 0.066],
		],
	},
	maple: {
		form: "tall",
		leaves: [
			[0.075, 0.162, 0.034],
			[0.135, 0.222, 0.046],
		],
	},
	birch: {
		form: "tall",
		leaves: [
			[0.118, 0.205, 0.05],
			[0.188, 0.268, 0.072],
		],
	},
	alder: {
		form: "tall",
		leaves: [
			[0.066, 0.135, 0.036],
			[0.11, 0.185, 0.05],
		],
	},
	poplar: {
		form: "tall",
		leaves: [
			[0.135, 0.19, 0.05],
			[0.195, 0.245, 0.072],
		],
	},
	// Conifers. Pines lose their lower boughs, spruces keep theirs, and a larch has new needles.
	// What grows here as pine is nearly all Scots pine.
	pine: {
		form: "pine",
		base: 0.42,
		leaves: [
			[0.032, 0.062, 0.034],
			[0.06, 0.092, 0.05],
		],
	},
	spruce: {
		form: "conifer",
		base: 0.06,
		leaves: [
			[0.017, 0.044, 0.02],
			[0.035, 0.068, 0.028],
		],
	},
	fir: {
		form: "conifer",
		base: 0.08,
		leaves: [
			[0.02, 0.05, 0.03],
			[0.042, 0.078, 0.042],
		],
	},
	douglas_fir: {
		form: "conifer",
		base: 0.2,
		leaves: [
			[0.026, 0.06, 0.024],
			[0.05, 0.088, 0.034],
		],
	},
	larch: {
		form: "larch",
		base: 0.2,
		leaves: [
			[0.1, 0.195, 0.04],
			[0.165, 0.265, 0.062],
		],
	},
	// Evergreens that are not spires.
	yew: {
		form: "broad",
		leaves: [
			[0.016, 0.038, 0.014],
			[0.032, 0.06, 0.02],
		],
	},
	holly: {
		leaves: [
			[0.022, 0.05, 0.02],
			[0.042, 0.075, 0.028],
		],
	},
	// A bush or a small tree, by its size.
	hazel: {
		leaves: [
			[0.1, 0.19, 0.036],
			[0.16, 0.25, 0.052],
		],
	},
	hawthorn: {
		form: "thorn",
		blossom: true,
		leaves: [
			[0.08, 0.15, 0.036],
			[0.14, 0.205, 0.052],
		],
	},
	blackthorn: {
		form: "thorn",
		blossom: true,
		leaves: [
			[0.07, 0.13, 0.036],
			[0.12, 0.18, 0.05],
		],
	},
};

/** Forms that are of conifers. */
export const CONIFERS: readonly TreeForm[] = ["conifer", "pine", "larch"];

/** What is said of a tree, if its world says anything. */
export function kindOf(kinds: TreeKinds | undefined, code: number): TreeKind | undefined {
	return code === 0 ? undefined : kinds?.[code];
}

/** How a tree's genus is drawn, or `undefined` if it has none that is known here. */
export function lookOf(kind: TreeKind | undefined): GenusLook | undefined {
	const genus = kind?.genus;
	return genus !== undefined && Object.hasOwn(GENUS_LOOKS, genus) ? GENUS_LOOKS[genus] : undefined;
}

/**
 * The type to draw a tree as: a position in `TREE_TYPES`. Its own is that of
 * the wood in an old inventory, so what is said of the tree itself comes first.
 */
export function typeOf(kind: TreeKind | undefined, type: number): number {
	const look = lookOf(kind);
	if (look) return look.form && CONIFERS.includes(look.form) ? CONIFER : BROADLEAVED;
	if (kind?.habit === "evergreen") return CONIFER;
	return kind?.habit === "deciduous" ? BROADLEAVED : type;
}
