import {
	DETAIL_SIZE,
	nearest,
	packSheet,
	paint,
	ramp,
	type Sheet,
	wave,
	waves,
} from "./detail-textures.ts";
import { scatter } from "./scatter.ts";

/** Layers of the close-up texture of walls and roofs. Each repeats every `DETAIL_SIZE` metres. */
export const HOUSE_LAYERS = ["brick", "flint", "plaster", "tile", "slate", "thatch"] as const;

/** Where a place is in courses that are laid with every other one moved along by half. */
function course(u: number, v: number, across: number, rows: number, salt: number) {
	const y = v * rows;
	const row = Math.floor(y);
	const x = u * across + (row % 2) / 2;
	const column = Math.floor(x) % across;
	return {
		/** From 0 to 1 along it, and up it. */
		x: x - Math.floor(x),
		y: y - row,
		/** Different for each. */
		id: scatter(column, row, salt),
		other: scatter(column, row, salt + 1),
	};
}

/** Stretcher bond, of bricks 222 mm by 77 mm with their mortar. The second colour is mortar. */
function brick(size: number): Sheet {
	return paint(size, (u, v) => {
		const bend = wave(u, v, 40, 410) * 0.0012;
		const { x, y, id, other } = course(u + bend, v + bend, 9, 26, 400);
		const fine = waves(u, v, 90, 2, 420);
		const broad = waves(u, v, 4, 3, 424);
		// In metres to the nearest joint.
		const edge = Math.min(Math.min(x, 1 - x) * 0.222, Math.min(y, 1 - y) * 0.077);
		const face = ramp(0.003, 0.0075, edge);
		// A few are burnt dark.
		const burnt = other < 0.07 ? 0.35 : 0;
		return [
			face * ((id - 0.5) * 0.5 - burnt + fine * 0.3) + broad * 0.3,
			face * (0.004 + id * 0.0015) + fine * 0.0008,
			1 - face,
		];
	});
}

/**
 * Flints the size of a fist, broken across to show a dark face and set close, in rough courses.
 * The second colour is the flint.
 */
function flint(size: number): Sheet {
	return paint(size, (u, v) => {
		const bend = waves(u, v, 26, 2, 430) * 0.008;
		// Wider than they are high, as they are laid on their sides.
		const row = Math.floor(v * 30);
		const shift = scatter(row, 7, 431);
		const { first, second, id } = nearest(u + bend + shift, v - bend, 30, 435);
		const fine = waves(u, v, 90, 2, 440);
		const broad = waves(u, v, 5, 3, 443);
		const face = ramp(0.02, 0.13, second - first);
		// A third have a rind of chalk left on them, and a few are brown.
		const rind = id > 0.66 ? ramp(0.1, 0.5, first) * 0.5 + 0.18 : 0;
		const level = scatter(Math.floor(id * 997), 3, 441);
		return [
			face * ((level - 0.5) * 0.75 + rind) + fine * 0.22 + broad * 0.2,
			face * 0.006 + fine * 0.0008,
			face * (1 - rind * 0.7),
		];
	});
}

/** Render, limewash or anything else that is smooth. The second colour is damp. */
function plaster(size: number): Sheet {
	return paint(size, (u, v) => {
		const broad = waves(u, v, 3, 5, 450);
		const fine = waves(u, v, 120, 2, 456);
		return [broad * 0.6 + fine * 0.3, broad * 0.004 + fine * 0.0006, ramp(0.05, 0.5, broad)];
	});
}

/** Plain tiles, each row lapped over the one below. The second colour is lichen. */
function tile(size: number): Sheet {
	return paint(size, (u, v) => {
		const { x, y, id, other } = course(u, v, 12, 20, 460);
		const fine = waves(u, v, 70, 2, 466);
		const broad = waves(u, v, 4, 4, 470);
		const gap = ramp(0.05, 0.015, Math.min(x, 1 - x));
		// It is highest at its lower edge, beneath which it is dark.
		const shade = ramp(0.8, 1, y);
		const lift = (1 - y) * (0.011 + other * 0.004);
		return [
			(id - 0.5) * 0.5 + fine * 0.2 + broad * 0.15 - shade * 0.7 - gap * 0.6,
			lift - gap * 0.003,
			ramp(0.12, 0.45, broad + fine * 0.5),
		];
	});
}

/** Slates 250 mm wide, 200 mm of each showing. The second colour is lichen. */
function slate(size: number): Sheet {
	return paint(size, (u, v) => {
		const { x, y, id, other } = course(u, v, 8, 10, 480);
		const fine = wave(u, v, 30, 486, 90);
		const broad = waves(u, v, 4, 4, 490);
		const gap = ramp(0.03, 0.01, Math.min(x, 1 - x));
		const shade = ramp(0.9, 1, y);
		return [
			(id - 0.5) * 0.5 + fine * 0.15 + broad * 0.12 - shade * 0.6 - gap * 0.6,
			(1 - y) * (0.006 + other * 0.002) + fine * 0.0005,
			ramp(0.2, 0.5, broad),
		];
	});
}

/** The cut ends of straw or reed, dressed smooth, in short strokes. The second colour is moss. */
function thatch(size: number): Sheet {
	return paint(size, (u, v) => {
		const bend = waves(u, v, 9, 2, 500) * 0.007;
		// Each layer of straw is a hand's breadth further down, and starts anywhere.
		const strand = wave(u + bend, v, 150, 504, 26);
		const other = wave(u - bend, v, 96, 506, 40);
		const tuft = waves(u, v, 22, 3, 508);
		const broad = waves(u, v, 3, 4, 510);
		return [
			strand * 0.24 + other * 0.2 + tuft * 0.3 + broad * 0.35,
			strand * 0.0015 + tuft * 0.006 + broad * 0.014,
			ramp(0.1, 0.5, broad),
		];
	});
}

const SHEETS = { brick, flint, plaster, tile, slate, thatch };

/** How much lighter or darker the lightest and darkest parts are drawn; 127 steps to 1. */
const CONTRAST: Readonly<Record<(typeof HOUSE_LAYERS)[number], number>> = {
	brick: 0.42,
	flint: 0.36,
	plaster: 0.3,
	tile: 0.45,
	slate: 0.4,
	thatch: 0.34,
};

/**
 * Draws the close-up texture of walls and roofs: `size` by `size` pixels for each of
 * `HOUSE_LAYERS`, as `packSheet` lays them out. Meant to run in a worker.
 */
export function buildHouseTextures(size: number): Uint8Array<ArrayBuffer> {
	const pixels = new Uint8Array(size * size * 4 * HOUSE_LAYERS.length);
	for (const [layer, name] of HOUSE_LAYERS.entries()) {
		packSheet(
			SHEETS[name](size),
			CONTRAST[name],
			pixels,
			layer * size * size * 4,
			DETAIL_SIZE / size,
		);
	}
	return pixels;
}
