import type { TreeForm } from "./tree-forms.ts";

/**
 * How much of a tree is drawn at a distance. Close to, it has all its sprays of
 * leaves. Further off they shrink away one by one while those that are left grow
 * to cover for them, and in the end a card takes over, pixel by pixel.
 */

/** Least share of a model's sprays that it has while it is still a mesh. */
const LEAST = 0.08;
/** How quickly sprays go: each one over this share of `kept`. */
const GOING = 0.2;
/**
 * Share of the sprays that each mesh of a model has, and so how far out it can be used. They look
 * the same: sprays that a tree has none of are only so many corners to work out for nothing, so the
 * steps are small.
 */
export const MESH_SHARES = [1, 0.72, 0.53, 0.4, 0.25, 0.16, 0.1, 0.05] as const;
/** Share up to which a mesh has boughs with fewer sides. */
export const FAR_BOUGHS = 0.4;
/** Share of the distance to the cards at which they start to show. */
export const CARD_FADE = 0.82;

/** Sprays in each model. */
export const SPRAYS = 2000;
/** Half the width of the largest spray close to, in metres, however large the tree. */
export const LARGEST_SPRAY = 0.7;

export interface Foliage {
	/** Height of the model in crown radii, so that masses are round for a tree of usual proportions. */
	proportion: number;
	/** Half the width of a spray in metres, which is the same for all but the largest trees. */
	spray: number;
	/** Area of all the sprays together, for a crown of 1 m. */
	cover: number;
}

export const FOLIAGE: Readonly<Record<TreeForm, Foliage>> = {
	broad: { proportion: 2.5, spray: 0.46, cover: 56 },
	tall: { proportion: 4, spray: 0.44, cover: 64 },
	conifer: { proportion: 3, spray: 0.42, cover: 88 },
	open: { proportion: 1.6, spray: 0.36, cover: 50 },
	thorn: { proportion: 1.5, spray: 0.26, cover: 54 },
	pine: { proportion: 3.4, spray: 0.35, cover: 42 },
	larch: { proportion: 3.4, spray: 0.36, cover: 62 },
};

/**
 * The share of its model's sprays that a tree of some size has close to, and
 * half the width of one in metres. Leaves are no larger on a larger tree: there
 * are more of them, as far as the model goes. The trees' material does the same.
 */
export function foliageOf(
	form: TreeForm,
	height: number,
	crown: number,
): { share: number; spray: number } {
	const { proportion, spray, cover } = FOLIAGE[form];
	const scale = Math.cbrt((crown * crown * height) / proportion);
	const share = Math.min(1, (cover * scale * scale) / (4 * spray * spray * SPRAYS));
	const fitted = scale * Math.sqrt(cover / (4 * SPRAYS * share));
	return { share, spray: Math.min(LARGEST_SPRAY, fitted) };
}

/** Share of its sprays that a tree has at a distance, if it has all of them as far as `full`. */
export function kept(distance: number, full: number): number {
	return Math.max(LEAST, Math.min(1, full / Math.max(distance, 1e-3)) ** 1.4);
}

/**
 * Size of a spray, 0 to 1, by its rank among a model's, 0 to 1, for a share that
 * is kept. Nothing with a rank beyond `kept * (1 + GOING)` shows at all, except
 * that none is missing when all are kept. The trees' material does the same.
 */
export function spraySize(rank: number, share: number): number {
	if (share >= 1) return 1;
	const t = Math.min(1, Math.max(0, (share * (1 + GOING) - rank) / (share * GOING)));
	return t * t * (3 - 2 * t);
}

/** How much larger the sprays that are left are, for a share that is kept. */
export function sprayGrowth(share: number): number {
	return share ** -0.43;
}

/** The mesh with the fewest sprays that has all of those that show, for a share of the model's that is kept. */
export function meshFor(share: number): number {
	const needed = share * (1 + GOING);
	let mesh = 0;
	while (mesh + 1 < MESH_SHARES.length && MESH_SHARES[mesh + 1]! >= needed) mesh++;
	return mesh;
}

export const LEVEL_CONSTANTS = { LEAST, GOING, POWER: 1.4, GROWTH: -0.43 } as const;

/** Steps in which `meshReach` looks for a distance. */
const STEPS = 32;

/**
 * Distance at which cards take over: `furthest`, or as much nearer as it takes
 * for no more than `most` trees to be meshes. Where the trees are in the way that
 * they are stored makes no difference.
 */
export function meshReach(distances: Iterable<number>, furthest: number, most: number): number {
	const counts = new Uint32Array(STEPS);
	for (const distance of distances) {
		if (distance < furthest) counts[Math.floor((distance / furthest) * STEPS)]!++;
	}
	let total = 0;
	for (let step = 0; step < STEPS; step++) {
		total += counts[step]!;
		if (total > most) return Math.max(step / STEPS, 1 / STEPS) * furthest;
	}
	return furthest;
}
