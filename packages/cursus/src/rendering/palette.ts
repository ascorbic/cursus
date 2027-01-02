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

/**
 * Spring on chalk downland: a colour for each ground class, by name. Each is the share of
 * light that the thing itself gives back, which is darker than it looks in a photograph: how
 * bright it is there is for `DAYLIGHT` to say. Grass gives back about an eighth, and chalk half.
 */
export const GROUND_COLOURS: Readonly<Record<string, GroundColour>> = {
	// Old turf on chalk is paler and yellower than grass that is sown and fed.
	chalk_grassland: { colour: "#6e7246", varies: 1 },
	grassland: { colour: "#5a6733", varies: 1 },
	arable: { colour: "#626f3a", varies: 0.6, patches: "#73604b" },
	// In spring, autumn-sown corn is a dense, even green, and spring-sown corn is thin over soil.
	winter_cereal: { colour: "#50632f", varies: 0.3 },
	spring_cereal: { colour: "#666e42", varies: 0.5, patches: "#73604b" },
	// In flower.
	oilseed_rape: { colour: "#bbaa30", varies: 0.4, patches: "#657538" },
	temporary_grass: { colour: "#556834", varies: 0.5 },
	rough_grassland: { colour: "#6c6d48", varies: 1 },
	scrub: { colour: "#47522f", varies: 0.9 },
	woodland: { colour: "#384526", varies: 0.8 },
	chalk_track: { colour: "#aeaa9c", varies: 0.3 },
	// Two wheel lines and the grass between them, as they are together from further off.
	grassy_track: { colour: "#999782", varies: 0.5 },
	path: { colour: "#8e8569", varies: 0.5 },
	// Main roads and streets are in good repair, but have been there for years and are bleached to a
	// warm grey. The rest are paler still, broken and patched.
	tarmac: { colour: "#5d5c5a", varies: 0.15 },
	// The A303, which is laid again oftener.
	dark_tarmac: { colour: "#48494b", varies: 0.1 },
	worn_tarmac: { colour: "#706d68", varies: 0.25 },
	// Worn ground on the chalk is pale and chalky, not the brown of ploughed soil.
	bare_ground: { colour: "#9e9580", varies: 0.35 },
	built_up: { colour: "#696c52", varies: 0.5 },
	// Hard ground that goes with buildings, and what is between it.
	yard_tarmac: { colour: "#67655f", varies: 0.2 },
	yard_concrete: { colour: "#97928a", varies: 0.2 },
	yard_gravel: { colour: "#a59881", varies: 0.2 },
	yard_paving: { colour: "#8a7569", varies: 0.15 },
	garden: { colour: "#55692f", varies: 0.45 },
	flower_bed: { colour: "#4d4b2f", varies: 0.4 },
	churchyard: { colour: "#5c6a37", varies: 0.8 },
	building: { colour: "#79756e", varies: 0.1 },
	// Where it has no surface of its own: some of the sky, and some of the bed.
	water: { colour: "#3b4c4b", varies: 0 },
};

/** The mud and weed beneath water that `WaterRenderer` draws, and right beside it. */
const BED: GroundColour = { colour: "#474d38", varies: 0.3 };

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
		const bed = found?.surface && found.name === "water" ? BED : undefined;
		const entry = bed ?? (found && forClass(found, colours)) ?? OTHERWISE;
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
