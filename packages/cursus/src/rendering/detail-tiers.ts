import type { StoneForm } from "../streaming/soft-stones.ts";
import type { ShadowTier } from "./daylight.ts";

/** How much is drawn close to the viewer. */
export interface DetailTier {
	/** Metres to the furthest plant. */
	reach: number;
	/** Share of the plants to have, 0 to 1. */
	density: number;
	/** What stands out of the grass, such as tussocks and bushes, which is seen from further off. */
	clumps: {
		/** Metres to the furthest. */
		reach: number;
		/** Share of them to have, 0 to 1. */
		density: number;
	};
	/** Plants that are cards with a picture, such as rape: see `PICTURED`. */
	pictured: {
		/** Metres to the furthest. They thin out all the way. */
		reach: number;
		/** Share of them to have, 0 to 1. */
		density: number;
		/** Pixels along a side of each picture. */
		textureSize: number;
	};
	/** Bushes, and what grows beneath trees. */
	shrubs: {
		/** Metres to the furthest. They thin out from a seventh of that. */
		reach: number;
		/** Share of them to have, 0 to 1. */
		density: number;
	};
	/** Pixels along a side of each layer of the close-up texture. */
	textureSize: number;
	/** The most samples that the GPU takes of it where the ground is seen at a slant. */
	anisotropy: number;
	/** Metres to which the ground has close-up texture. */
	surfaceRange: number;
	pattern: {
		/** Metres over which the pattern of the ground fades into the plain colour of its class. */
		fade: readonly [from: number, to: number];
		/** Whether the ground has streaks of grass beyond its close-up texture. */
		streaks: boolean;
	};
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
		/** Metres to the furthest walls, hedges and boards around gardens, and to where they have all their lumps. */
		gardens: {
			reach: number;
			near: number;
			/** Which shadow maps they cast into: one tier has only the one. */
			shadows: "near" | "everywhere";
		};
	};
	/** Gates, pylons and other single things: shares of the distances that each form has. */
	things: {
		/** To where a thing has its whole model. */
		near: number;
		/** To the furthest. */
		reach: number;
	};
	shadows: ShadowTier;
}

/** Metres from the nearest stone of a chunk within which its stones have each form. */
export type StoneRanges = Readonly<Record<StoneForm, number>>;

export type DetailLevel = "off" | "low" | "high";

export const DETAIL_TIERS: Readonly<Record<Exclude<DetailLevel, "off">, DetailTier>> = {
	low: {
		reach: 20,
		density: 0.27,
		clumps: { reach: 90, density: 0.26 },
		pictured: { reach: 50, density: 0.6, textureSize: 256 },
		shrubs: { reach: 45, density: 0.4 },
		textureSize: 256,
		anisotropy: 2,
		surfaceRange: 40,
		pattern: { fade: [140, 230], streaks: false },
		stones: { fine: -Infinity, coarse: 120 },
		houses: { textureSize: 256, bumps: false },
		trees: { full: 11, most: 0.4, reach: 90, count: 400 },
		barriers: { reach: 70, gardens: { reach: 160, near: 45, shadows: "everywhere" } },
		things: { near: 0.45, reach: 0.65 },
		shadows: { cascades: [{ to: 80, leaves: false }], mapSize: 1536 },
	},
	high: {
		reach: 45,
		density: 1,
		clumps: { reach: 200, density: 1 },
		pictured: { reach: 110, density: 1, textureSize: 512 },
		shrubs: { reach: 95, density: 0.9 },
		textureSize: 512,
		anisotropy: 8,
		surfaceRange: 80,
		pattern: { fade: [300, 480], streaks: true },
		stones: { fine: 25, coarse: 300 },
		houses: { textureSize: 512, bumps: true },
		trees: { full: 19, most: 1, reach: 200, count: 1800 },
		barriers: { reach: 160, gardens: { reach: 360, near: 90, shadows: "near" } },
		things: { near: 1, reach: 1 },
		shadows: {
			cascades: [
				{ to: 42, leaves: true },
				{ to: 220, leaves: false },
			],
			mapSize: 2048,
		},
	},
};
