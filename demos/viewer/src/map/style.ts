import type { WayKind } from "./digest.ts";

// The look of the map: pale downland on paper, with warm roads and dark ink. Sizes are in CSS pixels,
// and scales in metres to a pixel.

export type Colour = readonly [red: number, green: number, blue: number];

export const PAPER = "#efeddc";
export const INK = "#33302a";
export const HALO = "rgb(247 245 232 / 88%)";

/** Ground, by the variant or else the name of its class. */
export const GROUND: Readonly<Record<string, Colour>> = {
	chalk_grassland: [233, 235, 209],
	rough_grassland: [224, 229, 196],
	grassland: [222, 231, 198],
	temporary_grass: [225, 233, 200],
	arable: [244, 236, 211],
	winter_cereal: [240, 235, 207],
	spring_cereal: [245, 236, 213],
	oilseed_rape: [245, 237, 203],
	scrub: [208, 220, 180],
	woodland: [184, 208, 160],
	bare_ground: [236, 229, 214],
	built_up: [229, 220, 209],
	garden: [225, 224, 203],
	flower_bed: [225, 224, 203],
	churchyard: [214, 226, 188],
	water: [165, 201, 218],
};
/** For a class that is not known. */
export const OTHER_GROUND: Colour = [230, 232, 206];
/** Classes that have a shape of their own, drawn over whatever is around them. */
export const SHAPED = new Set(["building", "tarmac", "chalk_track", "path"]);

export const SHADE: Colour = [84, 72, 58];
export const LIGHT: Colour = [255, 253, 240];
export const CONTOUR = "rgb(168 122 78 / 34%)";
export const INDEX_CONTOUR = "rgb(168 122 78 / 60%)";
export const WOOD_EDGE = "rgb(112 148 92 / 75%)";
export const HEDGE = "#9db583";
export const WATER = "#8fbcd2";
export const BUILDING = "#7d7066";
export const CHURCH = "#4b423c";
export const STONE = "#5d5a54";
export const THING = "#5b4a35";
/** Lines on pylons: in pixels, and the widest scale that they are drawn at, in metres to a pixel. */
export const PYLONS = { colour: "#77708a", width: 0.9, tick: 3, until: 12 } as const;
export const WARNING = "#c23a2b";
/** The edge of a danger area, and a band along the inside of it. */
export const DANGER = "rgb(194 58 43 / 62%)";
export const DANGER_BAND = "rgb(194 58 43 / 11%)";
export const EARTHWORK = "#9a6a3c";
/** Over what is beyond the world's edge. */
export const BEYOND = "rgb(239 237 220 / 46%)";
export const EDGE = "rgb(88 78 66 / 55%)";

export interface WayStyle {
	/** Widest scale at which it is drawn. */
	until: number;
	/** Least width. A road that is wider than that on the map is drawn as wide as it is. */
	least: number;
	fill: string;
	casing?: string;
	dash?: readonly number[];
}

export const WAY_STYLES: Readonly<Record<WayKind, WayStyle>> = {
	path: { until: 4.1, least: 1, fill: "#8a7a52", dash: [3, 2.5] },
	track: { until: 11.5, least: 1.1, fill: "#a5855a", dash: [6, 2] },
	service: { until: 5.7, least: 1.3, fill: "#fdfcf6", casing: "#b7aea0" },
	minor: { until: 46, least: 1.9, fill: "#fffefa", casing: "#9f9588" },
	tertiary: { until: 91, least: 2.2, fill: "#fbf3c4", casing: "#9f9070" },
	secondary: { until: 200, least: 2.7, fill: "#f0c579", casing: "#a07c3f" },
	primary: { until: 200, least: 3.1, fill: "#e39a6b", casing: "#a35f35" },
	trunk: { until: 200, least: 3.5, fill: "#c9604f", casing: "#8b382b" },
};

/** Roads are finer on a map of a wide area. */
export function wayWidth(kind: WayKind, metres: number, metresPerPixel: number): number {
	const { least } = WAY_STYLES[kind];
	const finer = metresPerPixel > 11.5 ? 0.72 : metresPerPixel > 5.7 ? 0.86 : 1;
	return Math.max(least * finer, metres / metresPerPixel);
}

/** What a road of the land beyond is, which comes with only a ground class and a width. */
export function beyondWay(ground: string, width: number): WayKind {
	if (ground === "dark_tarmac") return "trunk";
	return width >= 6.5 ? "primary" : "minor";
}

const SANS = 'system-ui, "Segoe UI", Roboto, sans-serif';
const SERIF = 'Georgia, "Iowan Old Style", "Times New Roman", serif';

export interface TextStyle {
	font: string;
	size: number;
	colour: string;
	/** In pixels between letters. */
	spacing?: number;
	/** Colour of a box behind the text, as road numbers have. */
	box?: string;
}

export const TEXT = {
	town: { font: `600 15px ${SANS}`, size: 15, colour: INK },
	village: { font: `600 12.5px ${SANS}`, size: 12.5, colour: INK },
	hamlet: { font: `500 11px ${SANS}`, size: 11, colour: INK },
	farm: { font: `400 10.5px ${SANS}`, size: 10.5, colour: "#4d473e" },
	down: { font: `italic 400 11.5px ${SERIF}`, size: 11.5, colour: "#6b6a3f", spacing: 0.5 },
	wood: { font: `italic 400 10.5px ${SERIF}`, size: 10.5, colour: "#47693a" },
	great: { font: `italic 700 14px ${SERIF}`, size: 14, colour: "#7a4318" },
	site: { font: `italic 600 11.5px ${SERIF}`, size: 11.5, colour: "#7f4a20" },
	small: { font: `italic 400 10.5px ${SERIF}`, size: 10.5, colour: "#7f4a20" },
	water: { font: `italic 400 11px ${SERIF}`, size: 11, colour: "#3b7391" },
	street: { font: `500 10px ${SANS}`, size: 10, colour: "#4a443b" },
	building: { font: `400 10px ${SANS}`, size: 10, colour: "#4d443d" },
	trunk: { font: `700 9.5px ${SANS}`, size: 9.5, colour: "#fff", box: "#a8473a" },
	primary: { font: `700 9.5px ${SANS}`, size: 9.5, colour: "#fff", box: "#b0653a" },
	secondary: { font: `700 9.5px ${SANS}`, size: 9.5, colour: "#3d2c0c", box: "#efc272" },
} as const satisfies Record<string, TextStyle>;
export type TextKind = keyof typeof TEXT;
