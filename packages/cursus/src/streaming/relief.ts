import { tileLayout } from "../data/tile.ts";
import { readGroundWindow } from "./ground-window.ts";
import { smoothScatter } from "./scatter.ts";
import { NUMBERS } from "./sward.ts";
import type { TileStreamer } from "./tile-streamer.ts";

/**
 * What the shape of the ground does to the grass on it. Old earthworks are seen by
 * this more than by their height: the soil of a mound or a steep bank is thin and
 * nothing cuts it, so its grass is long and tawny, and a ditch is damp and green.
 */
export interface Relief {
	/** How far a place is a mound or a steep bank, 0 to 1. */
	mound: number;
	/** How far it is a ditch or the foot of a bank, 0 to 1. */
	ditch: number;
	/** How far it is the sharp top or the side of a heap a few metres across, such as of spoil, 0 to 1. */
	heap: number;
	/** How far it is too steep to plough, whatever the crop map says is grown there, 0 to 1. */
	bank: number;
}

/** Level of the heights that it is worked out from, so that it is the same for plants and for the ground. */
export const RELIEF_LEVEL = 1;
/** Samples of that level from a place to those that it is compared with, and so how many are needed around one. */
export const RELIEF_REACH = 5;
/** Metres that a place is above or below those around it, where it starts to count and where it is all there is. */
const STANDS = { mound: [0.1, 0.5], ditch: [0.12, 0.6] } as const;
/** The same for a heap, against a ring of fewer samples. No barrow is as sharp: 2.5 m of one over 12 m is 0.3 m here. */
const HEAP = { reach: 2, stands: [0.7, 1.05] } as const;
/** Metres across the breaks in the lush grass of a ditch, which has silted up unevenly, and how much is left in one. */
const BREAKS = { across: 7, left: 0.15 } as const;
/** Rise over run of a bank that is too steep to cut. Little natural ground here is as steep. */
const BANK = [0.2, 0.42] as const;
const UNPLOUGHED = [0.34, 0.5] as const;

const DIAGONAL = Math.round(RELIEF_REACH * Math.SQRT1_2);
/** Opposite pairs around a place, so that an even slope comes to nothing. */
const AROUND = [
	[RELIEF_REACH, 0],
	[DIAGONAL, DIAGONAL],
	[0, RELIEF_REACH],
	[-DIAGONAL, DIAGONAL],
] as const;

export interface ReliefWindow {
	/** Lattice position of its south-west sample, in its own level's samples. */
	i: number;
	j: number;
	size: number;
	samples: Uint16Array<ArrayBuffer>;
	/** Metres for one step of a sample's value, and for one from a sample to the next. */
	scale: number;
	metres: number;
	noData: number;
}

/** Reads a square of heights of `RELIEF_LEVEL`, or gives `undefined` until they have loaded. */
export function readRelief(
	streamer: TileStreamer,
	i: number,
	j: number,
	size: number,
	priority: number,
): ReliefWindow | undefined {
	const window = readGroundWindow(streamer, i, j, size, priority, RELIEF_LEVEL);
	return window && reliefWindow(streamer, window);
}

/** What `reliefAt` needs of a window that has been read. */
export function reliefWindow(
	{ grid }: TileStreamer,
	{ i, j, size, samples }: Omit<ReliefWindow, "scale" | "metres" | "noData">,
): ReliefWindow {
	const { scale, noData } = tileLayout(grid);
	return { i, j, size, samples, scale, noData, metres: grid.step(RELIEF_LEVEL) * grid.spacing };
}

const LEVEL_GROUND: Relief = { mound: 0, ditch: 0, heap: 0, bank: 0 };

/** The relief at a sample of a window. At its edges the nearest samples stand in for those beyond. */
export function reliefAt(window: ReliefWindow, x: number, y: number): Relief {
	const { samples, size, scale, metres, noData } = window;
	const read = (a: number, b: number) =>
		samples[Math.min(size - 1, Math.max(0, b)) * size + Math.min(size - 1, Math.max(0, a))]!;
	const here = read(x, y);
	if (here === noData) return LEVEL_GROUND;
	let around = 0;
	for (const [a, b] of AROUND) {
		const [one, other] = [read(x + a, y + b), read(x - a, y - b)];
		if (one === noData || other === noData) return LEVEL_GROUND;
		around += one + other;
	}
	const beside = [read(x + 1, y), read(x - 1, y), read(x, y + 1), read(x, y - 1)] as const;
	if (beside.includes(noData)) return LEVEL_GROUND;
	const above = (here - around / (AROUND.length * 2)) * scale;
	const steep = (Math.hypot(beside[0] - beside[1], beside[2] - beside[3]) * scale) / (2 * metres);
	const [u, v] = [
		((window.i + x) * metres) / BREAKS.across,
		((window.j + y) * metres) / BREAKS.across,
	];
	const whole = NUMBERS.ramp(0.3, 0.7, smoothScatter(u, v, 110));
	const ditch = NUMBERS.ramp(...STANDS.ditch, -above) * (BREAKS.left + (1 - BREAKS.left) * whole);
	const near = [
		read(x + HEAP.reach, y),
		read(x - HEAP.reach, y),
		read(x, y + HEAP.reach),
		read(x, y - HEAP.reach),
	];
	const sharp = near.includes(noData)
		? 0
		: (here - near.reduce((sum, each) => sum + each, 0) / near.length) * scale;
	const mound = Math.max(
		NUMBERS.ramp(...STANDS.mound, above),
		NUMBERS.ramp(...BANK, steep) * (1 - ditch),
	);
	return {
		mound,
		ditch,
		heap: NUMBERS.ramp(...HEAP.stands, sharp),
		bank: NUMBERS.ramp(...UNPLOUGHED, steep),
	};
}

/** The relief anywhere on the lattice, blended between the samples of a window. */
export function reliefBetween(window: ReliefWindow, east: number, north: number): Relief {
	const x = east / window.metres - window.i;
	const y = north / window.metres - window.j;
	const [a, b] = [Math.floor(x), Math.floor(y)];
	const [u, v] = [x - a, y - b];
	const corners = [
		[reliefAt(window, a, b), (1 - u) * (1 - v)],
		[reliefAt(window, a + 1, b), u * (1 - v)],
		[reliefAt(window, a, b + 1), (1 - u) * v],
		[reliefAt(window, a + 1, b + 1), u * v],
	] as const;
	let [mound, ditch, heap, bank] = [0, 0, 0, 0];
	for (const [relief, share] of corners) {
		mound += relief.mound * share;
		ditch += relief.ditch * share;
		heap += relief.heap * share;
		bank += relief.bank * share;
	}
	return { mound, ditch, heap, bank };
}
