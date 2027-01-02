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
 * class it is clear. Each pixel is blended with those around it, as the tiles' are,
 * or the edges of woods would be steps. Meant to run in a worker.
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
	return blended(picture, columns, rows);
}

/** Weights of 1, 2 and 1 each way, leaving out pixels that are clear. */
function blended(from: Uint8Array, columns: number, rows: number): Uint8Array<ArrayBuffer> {
	const made = new Uint8Array(from.length);
	const sum = [0, 0, 0, 0];
	for (let b = 0, k = 0; b < rows; b++) {
		for (let a = 0; a < columns; a++, k += 4) {
			if (from[k + 3] === 0) continue;
			sum.fill(0);
			let total = 0;
			for (let y = Math.max(0, b - 1); y <= Math.min(rows - 1, b + 1); y++) {
				for (let x = Math.max(0, a - 1); x <= Math.min(columns - 1, a + 1); x++) {
					const at = (y * columns + x) * 4;
					if (from[at + 3] === 0) continue;
					const weight = (y === b ? 2 : 1) * (x === a ? 2 : 1);
					total += weight;
					for (let n = 0; n < 4; n++) sum[n]! += from[at + n]! * weight;
				}
			}
			for (let n = 0; n < 4; n++) made[k + n] = Math.round(sum[n]! / total);
		}
	}
	return made;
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
