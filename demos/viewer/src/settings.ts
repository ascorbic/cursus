import type { CloudCover, DetailLevel } from "@ascorbic/cursus/rendering";
import type { MapSetting } from "./map/memory.ts";
import { WORLD_PATH } from "./world-path.ts";

export interface Settings {
	/** Absolute URL of a manifest or release pointer. */
	world: string;
	/** Uses WebGL 2 even where WebGPU is available. */
	forceWebGL: boolean;
	/** Starting position; chosen by `startingPlace` if not given. */
	easting: number | undefined;
	northing: number | undefined;
	/** Metres above datum, to start on the ground under a bridge and not on top; see `Walker.teleport`. */
	height: number | undefined;
	/** Degrees clockwise from north. */
	/** Degrees clockwise from north; the starting place's own if not given. */
	bearing: number | undefined;
	/** Multiplies walking and running speeds. */
	speed: number;
	/** Starts running forwards at once, for measuring. */
	autowalk: boolean;
	/** Density of haze per metre near the ground, or 0 for none; the sky's own if not given. */
	fog: number | undefined;
	/** How much cloud there is. */
	clouds: CloudCover;
	/** Highest ratio of drawn to CSS pixels. */
	pixelRatio: number;
	/** How much is drawn close up; chosen to suit the device if not given. */
	detail: DetailLevel | undefined;
	/** Measures the GPU's time from the start; otherwise a key turns that on. */
	gpu: boolean;
	/** Whether there is a small map, and what is at the top of it; as it was last time if not given. */
	map: MapSetting | undefined;
}

const MAPS: Readonly<Record<string, MapSetting>> = {
	"0": "off",
	off: "off",
	"1": "north",
	north: "north",
	heading: "heading",
};

/** What `world` is made from, and the values that it has if the address does not say. */
const WORLD = { game: "patch", style: "plain", reconstruction: "present" } as const;
const NAME = /^[a-z0-9][a-z0-9_-]*$/i;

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
	const flag = (name: string): boolean => query.has(name) && query.get(name) !== "0";
	// A name that could not be one is ignored, so that it cannot lead out of the world's directory.
	const name = (part: keyof typeof WORLD): string => {
		const text = query.get(part);
		return text !== null && NAME.test(text) ? text : WORLD[part];
	};
	const detail = query.get("detail");
	const clouds = query.get("clouds");
	const fog = number("fog");
	const pointer = `${WORLD_PATH}current/${name("game")}/${name("style")}/${name("reconstruction")}.json`;
	return {
		world: new URL(query.get("world") ?? pointer, page).href,
		forceWebGL: query.get("renderer") === "webgl",
		easting: number("e"),
		northing: number("n"),
		height: number("h"),
		bearing: number("bearing"),
		speed: Math.max(0.1, number("speed") ?? 1),
		autowalk: flag("autowalk"),
		fog: fog === undefined ? undefined : Math.max(0, fog),
		clouds: clouds === "clear" || clouds === "cloudy" ? clouds : "fair",
		pixelRatio: Math.max(0.25, number("pixelratio") ?? 1.5),
		detail: detail === "off" || detail === "low" || detail === "high" ? detail : undefined,
		gpu: flag("gpu"),
		map: MAPS[query.get("map") ?? ""],
	};
}
