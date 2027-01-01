import type { StoneForm } from "../streaming/soft-stones.ts";

/** How much is drawn close to the viewer. */
export interface DetailTier {
	/** Metres to the furthest plant. */
	reach: number;
	/** Share of the plants to have, 0 to 1. */
	density: number;
	/** Pixels along a side of each layer of the close-up texture. */
	textureSize: number;
	/** Metres to which the ground has close-up texture. */
	surfaceRange: number;
	stones: StoneRanges;
	houses: {
		/** Pixels along a side of each layer of the texture of walls and roofs. */
		textureSize: number;
		/** Whether light picks out the bricks and tiles. */
		bumps: boolean;
	};
	trees: {
		/** Metres to which a tree has all the sprays of leaves that it ever has. */
		full: number;
		/** Most of a model's sprays that a tree has, 0 to 1. */
		most: number;
		/** Metres beyond which trees are cards. */
		reach: number;
		/** Most trees with leaves and boughs, in view or not. With more, cards start nearer. */
		count: number;
	};
	barriers: {
		/** Metres to the furthest leaves on hedges and the furthest fences. */
		reach: number;
	};
}

/** Metres from the nearest stone of a chunk within which its stones have each form. */
export type StoneRanges = Readonly<Record<StoneForm, number>>;

export type DetailLevel = "off" | "low" | "high";

export const DETAIL_TIERS: Readonly<Record<Exclude<DetailLevel, "off">, DetailTier>> = {
	low: {
		reach: 20,
		density: 0.4,
		textureSize: 256,
		surfaceRange: 40,
		stones: { fine: -Infinity, coarse: 120 },
		houses: { textureSize: 256, bumps: false },
		trees: { full: 11, most: 0.4, reach: 90, count: 400 },
		barriers: { reach: 70 },
	},
	high: {
		reach: 45,
		density: 1,
		textureSize: 512,
		surfaceRange: 80,
		stones: { fine: 25, coarse: 300 },
		houses: { textureSize: 512, bumps: true },
		trees: { full: 19, most: 1, reach: 200, count: 1800 },
		barriers: { reach: 160 },
	},
};
