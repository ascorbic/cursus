import type { WorldManifest } from "@ascorbic/cursus/data";
import type { MapView, Point, Spot } from "./projection.ts";

/** There are two maps on the page: the small one and the large one. */
export type MapName = "small" | "large";

/** Where the viewer is, for a map that is not always centred there. */
export interface Viewer extends Spot {
	/** Radians clockwise from north, and how wide the view is. */
	bearing: number;
	field: number;
}

/** What the page tells the worker that draws the maps. */
export type ToWorker =
	| { type: "start"; manifest: WorldManifest; baseUrl: string; still: boolean }
	| { type: "canvas"; map: MapName; canvas: OffscreenCanvas }
	| { type: "view"; map: MapName; view: MapView; ratio: number; viewer?: Viewer }
	| { type: "hide"; map: MapName }
	| { type: "pick"; map: MapName; id: number; at: Point }
	| { type: "land"; id: number; spot: Spot }
	| { type: "stats"; id: number };

/** What is at a place that was pointed at. */
export interface Picked {
	name: string;
	/** In words. */
	what: string;
	/** Where it is, if its name or its symbol was pointed at, and not only the land inside it. */
	spot?: Spot;
}

export interface MapStats {
	tiles: number;
	/** Of what is drawn and kept. */
	megabytes: number;
	painted: number;
	/** Milliseconds of the worker's time in all. */
	painting: number;
	composing: number;
	frames: number;
}

/** What the worker answers. */
export type FromWorker =
	| { type: "picked"; id: number; picked: Picked | undefined }
	| { type: "landing"; id: number; spot: Spot }
	| { type: "stats"; id: number; stats: MapStats };
