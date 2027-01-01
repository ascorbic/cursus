import { Color } from "three/webgpu";
import { forClass } from "../data/classes.ts";
import type { GroundClass } from "../data/manifest.ts";
import { type GroundPalette, PALETTE_FLOATS } from "../streaming/ground-colours.ts";

export interface GroundColour {
	/** As in CSS, such as `#5f8f3c`. */
	colour: string;
	/** How much it is mottled, and paler where steep, as grass is: 0 to 1. */
	varies: number;
	/** A second colour, which shows through in broad patches. */
	patches?: string;
}

/** Spring on chalk downland: a colour for each ground class, by name. */
export const GROUND_COLOURS: Readonly<Record<string, GroundColour>> = {
	// Old turf on chalk is paler and yellower than grass that is sown and fed.
	chalk_grassland: { colour: "#9ba56f", varies: 1 },
	grassland: { colour: "#6e8e4c", varies: 1 },
	arable: { colour: "#86a355", varies: 0.6, patches: "#8d7355" },
	// In spring, autumn-sown corn is a dense, even green, and spring-sown corn is thin over soil.
	winter_cereal: { colour: "#6f9a45", varies: 0.3 },
	spring_cereal: { colour: "#93a463", varies: 0.5, patches: "#8d7355" },
	// In flower.
	oilseed_rape: { colour: "#d8c83c", varies: 0.4, patches: "#8fa348" },
	temporary_grass: { colour: "#79a052", varies: 0.5 },
	rough_grassland: { colour: "#8a9460", varies: 1 },
	scrub: { colour: "#5f7440", varies: 0.9 },
	woodland: { colour: "#48592f", varies: 0.8 },
	chalk_track: { colour: "#ebe6d6", varies: 0.3 },
	path: { colour: "#b3a67f", varies: 0.5 },
	// Main roads and streets are in good repair, but have been there for years and are bleached to a
	// warm grey. The rest are paler still, broken and patched.
	tarmac: { colour: "#8a877f", varies: 0.15 },
	worn_tarmac: { colour: "#9d9a90", varies: 0.25 },
	// Worn ground on the chalk is pale and chalky, not the brown of ploughed soil.
	bare_ground: { colour: "#c2b698", varies: 0.35 },
	built_up: { colour: "#8f9678", varies: 0.5 },
	building: { colour: "#98938a", varies: 0.1 },
	water: { colour: "#50738a", varies: 0 },
};

/** For ground that has no class, or one that this client does not know. */
const OTHERWISE = GROUND_COLOURS.grassland!;

/** Lays out the colours for a manifest's table of classes, for `buildGroundColours`. */
export function groundPalette(
	table: Readonly<Record<string, GroundClass>>,
	colours: Readonly<Record<string, GroundColour>> = GROUND_COLOURS,
): GroundPalette {
	const palette = new Float32Array(256 * PALETTE_FLOATS);
	const colour = new Color();
	for (let code = 0; code < 256; code++) {
		const found = table[String(code)];
		const entry = (found && forClass(found, colours)) ?? OTHERWISE;
		const at = code * PALETTE_FLOATS;
		// `Color` converts to linear light, which is what colours are mixed in.
		colour.set(entry.colour).toArray(palette, at);
		palette[at + 3] = entry.varies;
		if (entry.patches === undefined) continue;
		colour.set(entry.patches).toArray(palette, at + 4);
		palette[at + 7] = 1;
	}
	return palette;
}
