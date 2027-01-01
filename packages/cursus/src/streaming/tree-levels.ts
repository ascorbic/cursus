/**
 * How much of a tree is drawn at a distance. Close to, it has all its sprays of
 * leaves. Further off they shrink away one by one while those that are left grow
 * to cover for them, and in the end a card takes over, pixel by pixel.
 */

/** Least share of a model's sprays that it has while it is still a mesh. */
const LEAST = 0.1;
/** How quickly sprays go: each one over this share of `kept`. */
const GOING = 0.2;
/** Share of the sprays that each mesh of a model has, and so how far out it can be used. */
export const MESH_SHARES = [1, 0.45, 0.2] as const;
/** Share of the distance to the cards at which they start to show. */
export const CARD_FADE = 0.82;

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

/** The mesh with the fewest sprays that has all of those that show. */
export function meshFor(distance: number, full: number): number {
	const needed = kept(distance, full) * (1 + GOING);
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
