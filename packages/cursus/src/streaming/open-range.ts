import { fullManifest } from "../data/chunks.ts";
import type { TileStreamer } from "./tile-streamer.ts";

/**
 * Where chalk grassland is open range and not fields. Nothing that is published
 * says what is grazed, so this is a guess from how much of it there is without a
 * break: downland that is grazed or mown lies between farmland in pieces of a few
 * square kilometres, and the training areas in one of tens.
 */
export interface OpenRange {
	/** Lattice position of the first value, and samples between values. */
	i: number;
	j: number;
	step: number;
	width: number;
	height: number;
	/** 255 on open range, 0 elsewhere. */
	values: Uint8Array<ArrayBuffer>;
}

/** Square metres of chalk grassland in one piece that make it open range. */
export const OPEN_AREA = 10e6;
/** Metres between the samples that it is worked out from, or as near as the world has. */
const SPACING = 64;

/** Finds the large pieces of a class, and spreads them by one sample so that their edges are whole. */
export function findOpenRange(
	isDown: (k: number) => boolean,
	width: number,
	height: number,
	leastSamples: number,
): Uint8Array<ArrayBuffer> {
	const values = new Uint8Array(width * height);
	const seen = new Uint8Array(width * height);
	for (let start = 0; start < seen.length; start++) {
		if (seen[start] || !isDown(start)) continue;
		const piece = [start];
		seen[start] = 1;
		for (const k of piece) {
			const x = k % width;
			for (const next of [
				x > 0 ? k - 1 : -1,
				x < width - 1 ? k + 1 : -1,
				k - width,
				k + width < seen.length ? k + width : -1,
			]) {
				if (next < 0 || seen[next] || !isDown(next)) continue;
				seen[next] = 1;
				piece.push(next);
			}
		}
		if (piece.length < leastSamples) continue;
		for (const k of piece) {
			const [x, y] = [k % width, Math.floor(k / width)];
			for (let b = Math.max(0, y - 1); b <= Math.min(height - 1, y + 1); b++) {
				for (let a = Math.max(0, x - 1); a <= Math.min(width - 1, x + 1); a++) {
					values[b * width + a] = 255;
				}
			}
		}
	}
	return values;
}

/**
 * Works it out for the whole world from a coarse level of its classes, or asks
 * for the tiles and gives `undefined` if any has yet to load. Call it between the
 * streamer's `beginFrame` and `endFrame`.
 */
export function readOpenRange(streamer: TileStreamer): OpenRange | undefined {
	const { grid, world } = streamer;
	const names = fullManifest(world)?.classes.table ?? {};
	const level = Math.max(
		0,
		Math.min(grid.levels - 1, Math.round(Math.log2(SPACING / grid.spacing))),
	);
	const tiles = world.tiles.filter((tile) => tile.level === level);
	if (tiles.length === 0)
		return { i: 0, j: 0, step: 1, width: 1, height: 1, values: new Uint8Array(1) };
	const [xs, ys] = [tiles.map(({ x }) => x), tiles.map(({ y }) => y)];
	const [west, south] = [Math.min(...xs), Math.min(...ys)];
	const n = grid.intervals;
	const width = (Math.max(...xs) - west + 1) * n;
	const height = (Math.max(...ys) - south + 1) * n;
	let ready = true;
	const codes = new Uint8Array(width * height);
	for (const { x, y } of tiles) {
		const entry = streamer.entry(level, x, y)!;
		if (!streamer.want(entry, 0.4)) ready = false;
		if (!ready || !entry.classes) continue;
		for (let b = 0; b < n; b++) {
			const from = grid.sampleIndex(0, b);
			const to = ((y - south) * n + b) * width + (x - west) * n;
			codes.set(entry.classes.codes.subarray(from, from + n), to);
		}
	}
	if (!ready) return undefined;
	const step = grid.step(level);
	const isDown = Array.from(
		{ length: 256 },
		(_, k) => names[String(k)]?.name === "chalk_grassland",
	);
	const least = OPEN_AREA / (step * grid.spacing) ** 2;
	const values = findOpenRange((k) => isDown[codes[k]!]!, width, height, least);
	return { i: west * n * step, j: south * n * step, step, width, height, values };
}

/** The part of it around a square of lattice samples, to send to a worker. */
export function cutOpenRange(from: OpenRange, i: number, j: number, span: number): OpenRange {
	const { step } = from;
	const a = Math.floor((i - from.i) / step);
	const b = Math.floor((j - from.j) / step);
	const width = Math.floor((i + span - from.i) / step) + 2 - a;
	const height = Math.floor((j + span - from.j) / step) + 2 - b;
	const values = new Uint8Array(width * height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const [u, v] = [a + x, b + y];
			if (u < 0 || v < 0 || u >= from.width || v >= from.height) continue;
			values[y * width + x] = from.values[v * from.width + u]!;
		}
	}
	return { i: from.i + a * step, j: from.j + b * step, step, width, height, values };
}

/** How far a place is on open range, 0 to 1, by its lattice position. */
export function openRangeAt(range: OpenRange | undefined, i: number, j: number): number {
	if (!range) return 0;
	const { width, height, values } = range;
	const x = (i - range.i) / range.step;
	const y = (j - range.j) / range.step;
	const [x0, y0] = [Math.floor(x), Math.floor(y)];
	const at = (a: number, b: number) =>
		a < 0 || b < 0 || a >= width || b >= height ? 0 : values[b * width + a]! / 255;
	const south = at(x0, y0) * (1 - x + x0) + at(x0 + 1, y0) * (x - x0);
	const north = at(x0, y0 + 1) * (1 - x + x0) + at(x0 + 1, y0 + 1) * (x - x0);
	return south * (1 - y + y0) + north * (y - y0);
}
