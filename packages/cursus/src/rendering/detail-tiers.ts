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
	},
	high: {
		reach: 45,
		density: 1,
		textureSize: 512,
		surfaceRange: 80,
		stones: { fine: 25, coarse: 300 },
	},
};
