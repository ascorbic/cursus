/**
 * What is drawn after what. Nothing here is see-through, so a picture is the same in any order, but not
 * the work: what is behind something that is there already is not worked out at all. Leaves have
 * holes in them, so a GPU only knows what they hide once they have been drawn.
 * They come first, before the ground, which takes the most work of all. They leave the alpha that they find,
 * so it has to be 1 from the start: see `Daylight.prepare`.
 *
 * Wires and steel that are thinner than a pixel do mix with what is behind them, so three.js draws
 * them after all of these: see `seeThrough`.
 *
 * The ground goes by its distance in metres, from 0 up.
 */
export const DRAW_ORDER = {
	/** Bushes and hedges are mostly nearer than trees. These are depths alone; see `inTwoSteps`. */
	bushes: -300,
	/** And up to 99 more, as they have less detail. */
	nearTrees: -200,
	/** The light of all of those. */
	litLeaves: -100,
	plants: -50,
	/** Buildings, stones and so on. */
	solids: 1e6,
	/** These can be behind hills, whole woods at a time. */
	farTrees: 1e6 + 9,
	/** Last, as it is behind everything. */
	sky: 1e6 + 20,
} as const;
