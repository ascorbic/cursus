import { WORLD_PATH } from "./world-path.ts";

export interface Settings {
	/** Absolute URL of a manifest or release pointer. */
	world: string;
	/** Uses WebGL 2 even where WebGPU is available. */
	forceWebGL: boolean;
	/** Starting position; chosen by `startingPlace` if not given. */
	easting: number | undefined;
	northing: number | undefined;
	/** Degrees clockwise from north. */
	bearing: number;
	/** Multiplies walking and running speeds. */
	speed: number;
	/** Starts running forwards at once, for measuring. */
	autowalk: boolean;
	/** Fog density per metre near the ground; 0 for none. */
	fog: number;
	/** Highest ratio of drawn to CSS pixels. */
	pixelRatio: number;
}

/** Reads settings from the page's query string. */
export function readSettings(pageUrl: string): Settings {
	const page = new URL(pageUrl);
	const query = page.searchParams;
	const number = (name: string): number | undefined => {
		const text = query.get(name);
		if (text === null || text.trim() === "") return undefined;
		const value = Number(text);
		return Number.isFinite(value) ? value : undefined;
	};
	return {
		world: new URL(query.get("world") ?? `${WORLD_PATH}current/viewer/plain/present.json`, page)
			.href,
		forceWebGL: query.get("renderer") === "webgl",
		easting: number("e"),
		northing: number("n"),
		bearing: number("bearing") ?? 0,
		speed: Math.max(0.1, number("speed") ?? 1),
		autowalk: query.has("autowalk") && query.get("autowalk") !== "0",
		fog: Math.max(0, number("fog") ?? 0.00022),
		pixelRatio: Math.max(0.25, number("pixelratio") ?? 1.5),
	};
}
