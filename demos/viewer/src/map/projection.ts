/** A place on the National Grid, in metres. */
export interface Spot {
	easting: number;
	northing: number;
}

/** What a map shows: its middle, its scale, and what is at the top. Sizes are in CSS pixels. */
export interface MapView extends Spot {
	metresPerPixel: number;
	/** Bearing that is at the top, in radians clockwise from north: 0 with north up. */
	turn: number;
	width: number;
	height: number;
}

export interface Point {
	x: number;
	y: number;
}

/** A place's position in pixels, rightwards and down from the map's top left corner. */
export function toScreen(view: MapView, { easting, northing }: Spot): Point {
	const { x, y } = turned(easting - view.easting, northing - view.northing, view.turn);
	return {
		x: view.width / 2 + x / view.metresPerPixel,
		y: view.height / 2 + y / view.metresPerPixel,
	};
}

/** The place at a position on the map. */
export function toSpot(view: MapView, { x, y }: Point): Spot {
	const right = (x - view.width / 2) * view.metresPerPixel;
	const up = (view.height / 2 - y) * view.metresPerPixel;
	const sin = Math.sin(view.turn);
	const cos = Math.cos(view.turn);
	return {
		easting: view.easting + right * cos + up * sin,
		northing: view.northing + up * cos - right * sin,
	};
}

/** Metres rightwards and down on a map turned by some radians, of a step east and north. */
export function turned(east: number, north: number, turn: number): Point {
	const sin = Math.sin(turn);
	const cos = Math.cos(turn);
	return { x: east * cos - north * sin, y: -(east * sin + north * cos) };
}

/** The same view with a place moved to a position on the map. */
export function withSpotAt(view: MapView, spot: Spot, point: Point): MapView {
	const there = toSpot(view, point);
	return {
		...view,
		easting: view.easting + spot.easting - there.easting,
		northing: view.northing + spot.northing - there.northing,
	};
}

// Maps are drawn at fixed scales, each showing 1.41 times as much as the one before. Between them
// what was drawn is stretched, and a map that comes to rest is always at one of them.

export const CLOSEST = -2;
export const WIDEST = 15;

/** Metres in a CSS pixel at a level, which need not be whole. */
export function metresAt(level: number): number {
	return 2 ** (level / 2);
}

export function levelOf(metresPerPixel: number): number {
	return 2 * Math.log2(metresPerPixel);
}

export function clampLevel(level: number, widest = WIDEST): number {
	return Math.min(widest, Math.max(CLOSEST, level));
}

/** The first level at which all of an area is on a map of some size. */
export function levelToFit(
	area: { width: number; height: number },
	map: { width: number; height: number },
): number {
	const metres = Math.max(area.width / map.width, area.height / map.height);
	return clampLevel(Math.ceil(levelOf(metres)));
}

/** Metres across the small map for someone on foot. */
export const ACROSS = 1000;

/** How much more it shows to someone high up, in metres above the ground, or fast, per second. */
export function reach(height: number, speed: number): number {
	const more = Math.max((height - 10) / 200, (speed - 8) / 60, 0);
	return Math.min(8, 1 + more);
}

/**
 * The level to show a distance across a map, and some steps in or out from that. It stays as it is
 * while that is near enough, so that it does not go back and forth.
 */
export function settledLevel(metres: number, width: number, steps: number, now?: number): number {
	const exact = levelOf(metres / width) + steps;
	if (now !== undefined && Math.abs(exact - now) < 0.8) return now;
	return clampLevel(Math.round(exact));
}

/** The longest round distance that fits in some pixels, for a scale bar. */
export function scaleBar(
	metresPerPixel: number,
	pixels: number,
): { metres: number; pixels: number; text: string } {
	const most = metresPerPixel * pixels;
	const unit = 10 ** Math.floor(Math.log10(most));
	const metres = unit * ([5, 2].find((step) => step * unit <= most) ?? 1);
	const text = metres >= 1000 ? `${metres / 1000} km` : `${metres} m`;
	return { metres, pixels: metres / metresPerPixel, text };
}
