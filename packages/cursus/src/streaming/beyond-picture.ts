import type { CoverGrid } from "../data/land-beyond.ts";
import { type GroundPalette, PALETTE_FLOATS, patches, SRGB } from "./ground-colours.ts";

export interface BeyondPictureInput {
	/** A whole grid, or what has been cut from one. */
	grid: CoverGrid;
	palette: GroundPalette;
	/** Lattice position of the world's first sample, which the grid is from, in metres. */
	west: number;
	south: number;
}

/**
 * Turns a grid of classes into a picture of the ground, a pixel to a sample, with
 * the same colours as `buildGroundColours` gives the tiles. Where there is no
 * class it is clear. Meant to run in a worker.
 */
export function buildBeyondPicture(input: BeyondPictureInput): Uint8Array<ArrayBuffer> {
	const { palette, west, south } = input;
	const { codes, columns, rows, spacing, start } = input.grid;
	const picture = new Uint8Array(columns * rows * 4);
	for (let b = 0, k = 0; b < rows; b++) {
		for (let a = 0; a < columns; a++, k++) {
			const code = codes[k]!;
			if (code === 0) continue;
			const from = code * PALETTE_FLOATS;
			const second =
				palette[from + 7]! > 0
					? patches(west + start + a * spacing, south + start + b * spacing)
					: 0;
			for (let channel = 0; channel < 3; channel++) {
				const first = palette[from + channel]!;
				const value = first + (palette[from + 4 + channel]! - first) * second;
				picture[k * 4 + channel] = SRGB[Math.round(Math.min(1, value) * 4096)]!;
			}
			// How much it varies, but never 0, which is for where nothing is known.
			picture[k * 4 + 3] = Math.max(1, Math.round(palette[from + 3]! * 255));
		}
	}
	return picture;
}

/** A square of a grid, which can reach past it: there is no class there. */
export function cutGrid(grid: CoverGrid, a: number, b: number, size: number): CoverGrid {
	const codes = new Uint8Array(size * size);
	for (let y = 0; y < size; y++) {
		const row = b + y;
		if (row < 0 || row >= grid.rows) continue;
		const first = Math.max(0, -a);
		const last = Math.min(size, grid.columns - a);
		if (last <= first) continue;
		const from = row * grid.columns + a;
		codes.set(grid.codes.subarray(from + first, from + last), y * size + first);
	}
	// It is only ever used with where it was cut from.
	return { codes, columns: size, rows: size, spacing: grid.spacing, start: grid.start };
}
