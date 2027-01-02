/**
 * What is drawn after what. Nothing is see-through, so a picture is the same in any order, but not
 * the work: what is behind something that is there already is not worked out at all. Leaves have
 * holes in them, so a GPU only knows what they hide once they have been drawn.
 * They come first, before the ground, which takes the most work of all. They leave the alpha that they find,
 * so it has to be 1 from the start: see `Daylight.prepare`.
 *
 * The ground goes by its distance in metres, from 0 up.
 */
export const DRAW_ORDER = {
	/** And up to 99 more, as they have less detail, and then again to light them. */
	nearTrees: -200,
	hedgeLeaves: -100,
	plants: -50,
	/** Buildings, stones and so on. */
	solids: 1e6,
	/** These can be behind hills, whole woods at a time. */
	farTrees: 1e6 + 9,
	/** Last, as it is behind everything. */
	sky: 1e6 + 20,
} as const;
