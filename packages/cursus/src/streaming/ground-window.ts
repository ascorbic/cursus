import { type TerrainGrid, tileId } from "../data/grid.ts";
import type { TileEntry, TileStreamer } from "./tile-streamer.ts";

/** A square of samples of one level, which can lie across several tiles. */
export interface GroundWindow {
	/** Position of its south-west sample, in its own level's samples, and samples along a side. */
	i: number;
	j: number;
	size: number;
	/** Class codes and encoded heights, south row first; no data where there is no tile. */
	codes: Uint8Array<ArrayBuffer>;
	samples: Uint16Array<ArrayBuffer>;
}

/**
 * Copies a square of samples out of the tiles of a level, or asks for the tiles
 * and gives `undefined` if any that is published has yet to load. What is made
 * from a window therefore never depends on which tile came first.
 */
export function readGroundWindow(
	streamer: TileStreamer,
	i: number,
	j: number,
	size: number,
	priority: number,
	level = 0,
): GroundWindow | undefined {
	const { grid } = streamer;
	const n = grid.intervals;
	const entries = new Map<number, TileEntry>();
	let ready = true;
	for (let y = Math.floor(j / n); y <= Math.floor((j + size - 1) / n); y++) {
		for (let x = Math.floor(i / n); x <= Math.floor((i + size - 1) / n); x++) {
			if (x < 0 || y < 0) continue;
			const entry = streamer.entry(level, x, y);
			if (!entry) continue;
			entries.set(tileId(0, x, y), entry);
			if (!streamer.want(entry, priority)) ready = false;
		}
	}
	if (!ready) return undefined;
	const window = copyWindow(grid, entries, i, j, size);
	// What a world has is always what is there, and never the land that is made to meet it.
	streamer.beyond?.fill(
		{ i, j, size, step: grid.step(level), metres: grid.spacing },
		window.codes,
		{
			samples: window.samples,
			encode: (height) => Math.round((height - grid.offset) / grid.scale),
		},
	);
	return window;
}

function copyWindow(
	grid: TerrainGrid,
	entries: ReadonlyMap<number, TileEntry>,
	i: number,
	j: number,
	size: number,
): GroundWindow {
	const n = grid.intervals;
	const codes = new Uint8Array(size * size);
	const samples = new Uint16Array(size * size).fill(grid.noData);
	for (let b = 0; b < size; b++) {
		const y = Math.floor((j + b) / n);
		for (let a = 0; a < size;) {
			const x = Math.floor((i + a) / n);
			const from = i + a - x * n;
			const count = Math.min(size - a, n - from);
			const entry = x < 0 || y < 0 ? undefined : entries.get(tileId(0, x, y));
			if (entry?.tile) {
				const k = grid.sampleIndex(from, j + b - y * n);
				samples.set(entry.tile.samples.subarray(k, k + count), b * size + a);
				if (entry.classes) codes.set(entry.classes.codes.subarray(k, k + count), b * size + a);
			}
			a += count;
		}
	}
	return { i, j, size, codes, samples };
}
