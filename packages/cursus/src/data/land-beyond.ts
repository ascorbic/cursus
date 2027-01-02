import {
	type Backdrop,
	BACKDROP_SIDES,
	type BackdropLayout,
	backdropLayout,
	type BackdropSide,
	backdropStops,
	decodeBackdrop,
} from "./backdrop.ts";
import type { BackdropGrid } from "./manifest.ts";
import { TileDecodeError } from "./tile.ts";
import { fetchBlob, type LoadOptions, type World } from "./world.ts";

/** A grid of ground classes, without where it was published. */
export interface CoverGrid extends Omit<BackdropGrid, "hash"> {
	codes: Uint8Array<ArrayBuffer>;
}

/** A road, a railway or a river on the land beyond. */
export interface BeyondLine {
	/** Code of the ground class that it is made of. */
	ground: number;
	/** In metres, like its points. */
	width: number;
	/** East and north in turn, from the world's first sample. */
	points: Float32Array<ArrayBuffer>;
	bounds: readonly [west: number, south: number, east: number, north: number];
}

/** Everything there is of the land beyond a world, as plain values. */
export interface BeyondData {
	backdrop: Backdrop;
	/** Without these it is only a shape. */
	near?: CoverGrid;
	far?: CoverGrid;
	lines: BeyondLine[];
}

/** Reads the file of lines: each has its points in tenths of a metre, as the step from the one before. */
export function decodeBeyondLines(buffer: ArrayBuffer): BeyondLine[] {
	const { lines } = JSON.parse(new TextDecoder().decode(buffer)) as {
		lines: { ground: number; width: number; points: number[] }[];
	};
	return lines.map(({ ground, width, points: steps }) => {
		const points = new Float32Array(steps.length);
		const at = [0, 0];
		const bounds: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
		for (const [k, step] of steps.entries()) {
			const axis = k % 2;
			at[axis]! += step;
			const place = at[axis]! / 10;
			points[k] = place;
			bounds[axis] = Math.min(bounds[axis]!, place);
			bounds[axis + 2] = Math.max(bounds[axis + 2]!, place);
		}
		return { ground, width: width / 100, points, bounds };
	});
}

/** The files of the land beyond a world, as they come, and what is needed to read them. */
export interface BeyondFiles {
	edge: ArrayBuffer;
	land: ArrayBuffer;
	layout: BackdropLayout;
	cover?: {
		near: ArrayBuffer;
		far: ArrayBuffer;
		grids: { near: BackdropGrid; far: BackdropGrid };
	};
	lines?: ArrayBuffer;
}

/** Downloads the files of the land beyond a world's edge, or `undefined` if the world has none. */
export async function fetchBeyond(
	world: World,
	options: LoadOptions = {},
): Promise<BeyondFiles | undefined> {
	const { backdrop } = world.manifest;
	const layout = backdropLayout(world.manifest);
	if (!backdrop || !layout) return undefined;
	const { blobSuffix, ground, lines: roads } = backdrop;
	const [edge, land, near, far, lines] = await Promise.all([
		fetchBlob(world, backdrop.edge.hash, blobSuffix, options),
		fetchBlob(world, backdrop.land.hash, blobSuffix, options),
		ground && fetchBlob(world, ground.near.hash, ground.blobSuffix, options),
		ground && fetchBlob(world, ground.far.hash, ground.blobSuffix, options),
		roads && fetchBlob(world, roads.hash, roads.blobSuffix, options),
	]);
	return {
		edge,
		land,
		layout,
		...(ground && near && far && { cover: { near, far, grids: ground } }),
		...(lines && { lines }),
	};
}

/** Decodes those files. Takes ownership of them. */
export function decodeBeyond({ edge, land, layout, cover, lines }: BeyondFiles): BeyondData {
	const grid = (name: "near" | "far"): CoverGrid | undefined => {
		if (!cover) return undefined;
		const { spacing, start, columns, rows } = cover.grids[name];
		const codes = new Uint8Array(cover[name]);
		if (codes.length !== columns * rows) {
			throw new TileDecodeError(`The ${name} ground of the backdrop is the wrong size`);
		}
		return { spacing, start, columns, rows, codes };
	};
	const [near, far] = [grid("near"), grid("far")];
	return {
		backdrop: decodeBackdrop(edge, land, layout),
		...(near && { near }),
		...(far && { far }),
		lines: lines ? decodeBeyondLines(lines) : [],
	};
}

/**
 * Loads the land beyond a world's edge on the calling thread, to ask what is there: for a map, say.
 * To draw it, use `loadBackdrop`. `undefined` if the world has none.
 */
export async function loadLandBeyond(
	world: World,
	options: LoadOptions = {},
): Promise<LandBeyond | undefined> {
	const files = await fetchBeyond(world, options);
	return files && new LandBeyond(decodeBeyond(files));
}

/** The three corners of a triangle: how far along a side and how far out each is, and its height. */
type Corner = readonly [along: number, out: number, height: number];

/** Height within a triangle, or `undefined` outside it. */
function within([a, b, c]: readonly [Corner, Corner, Corner], along: number, out: number) {
	const [u0, v0] = [b[0] - a[0], b[1] - a[1]];
	const [u1, v1] = [c[0] - a[0], c[1] - a[1]];
	const [u, v] = [along - a[0], out - a[1]];
	const whole = u0 * v1 - u1 * v0;
	if (whole === 0) return undefined;
	const s = (u * v1 - u1 * v) / whole;
	const t = (u0 * v - u * v0) / whole;
	const nearly = -1e-6;
	if (s < nearly || t < nearly || s + t > 1 - nearly) return undefined;
	return a[2] + s * (b[2] - a[2]) + t * (c[2] - a[2]);
}

/**
 * The land beyond a world's edge, for those who stand on it or look at it from
 * near by: how high it is, exactly as `buildBackdropMesh` draws it, and what is on
 * it. Positions are in metres on the lattice, as `TerrainGrid` has them, and nothing
 * is known of any that is inside the edge.
 */
export class LandBeyond {
	readonly data: BeyondData;
	readonly #layout: BackdropLayout;
	readonly #sides: { side: BackdropSide; stops: number[]; edge: Float32Array; start: number }[] =
		[];
	/** Heights in a row of the land, and which row is the first outside. */
	readonly #total: number;
	readonly #first: number;

	constructor(data: BeyondData) {
		this.data = data;
		const { layout, edge, land } = data.backdrop;
		this.#layout = layout;
		this.#total = land.length / layout.land.rows.length;
		this.#first = layout.land.rows.indexOf(0) + 1;
		let edgeStart = 0;
		let start = 0;
		for (const side of BACKDROP_SIDES) {
			const length = side.upright ? layout.height : layout.width;
			const count = Math.ceil(length / layout.edge.spacing) + 1;
			const stops = backdropStops(length, layout.land.spacing);
			this.#sides.push({
				side,
				stops,
				edge: edge.subarray(edgeStart, edgeStart + count),
				start,
			});
			edgeStart += count;
			start += stops.length;
		}
	}

	/** Metres beyond the edge, as the rows of the land are measured. Below 0 inside it. */
	distance(x: number, y: number): number {
		const { west, south, width, height } = this.#layout;
		return Math.max(west - x, x - west - width, south - y, y - south - height);
	}

	/** Height of the land in metres, or `undefined` inside the edge and past the end of it. */
	heightAt(x: number, y: number): number | undefined {
		const { west, south, width, height, land, edge } = this.#layout;
		const [u, v] = [x - west, y - south];
		const outs = [-v, v - height, -u, u - width];
		const out = Math.max(...outs);
		const { rows, spacing } = land;
		if (!(out > 0) || out >= rows.at(-1)!) return undefined;
		const { side, stops, edge: heights, start } = this.#sides[outs.indexOf(out)]!;
		const length = side.upright ? height : width;
		const along = side.upright ? v : u;
		// Each column of the land runs straight out from its stop.
		const stop = (along + out) / (1 + (2 * out) / length);
		const column = Math.min(Math.floor(stop / spacing), stops.length - 2);
		let row = this.#first;
		while (rows[row]! < out) row++;
		const at = (r: number, c: number): Corner => {
			const d = rows[r]!;
			const t = stops[c]!;
			return [
				t + d * ((2 * t) / length - 1),
				d,
				this.data.backdrop.land[r * this.#total + start + c]!,
			];
		};
		if (row > this.#first) {
			const [a, b, c, d] = [
				at(row - 1, column),
				at(row - 1, column + 1),
				at(row, column + 1),
				at(row, column),
			];
			return within([a, b, c], along, out) ?? within([a, c, d], along, out) ?? (a[2] + c[2]) / 2;
		}
		// Next to the edge, which has more heights, as `buildBackdropMesh` joins the two.
		const ratio = spacing / edge.spacing;
		const last = heights.length - 1;
		const on = (k: number): Corner => [Math.min(k * edge.spacing, length), 0, heights[k]!];
		const from = Math.min(column * ratio, last);
		const to = Math.min((column + 1) * ratio, last);
		const middle = (from + to) >> 1;
		const [near, far] = [at(row, column), at(row, column + 1)];
		for (let k = from; k < to; k++) {
			const found = within([on(k), on(k + 1), k < middle ? near : far], along, out);
			if (found !== undefined) return found;
		}
		return within([on(middle), far, near], along, out) ?? on(middle)[2];
	}

	/** Code of the ground class at a place, apart from any line, or 0 if it is not known. */
	codeAt(x: number, y: number): number {
		const { near, far } = this.data;
		const [u, v] = [x - this.#layout.west, y - this.#layout.south];
		return (near && smoothCode(near, u, v)) || (far ? smoothCode(far, u, v) : 0);
	}

	/**
	 * Fills in what a square of samples has beyond the edge: `i`, `j`, `size` and
	 * `step` are as those of a window of the ground, in lattice samples of `metres`.
	 */
	fill(
		square: { i: number; j: number; size: number; step: number; metres: number },
		codes: Uint8Array,
		heights: { samples: Uint16Array; encode: (height: number) => number },
	): void {
		const { i, j, size, step, metres } = square;
		const apart = step * metres;
		const [west, south] = [i * apart, j * apart];
		const reach = (size - 1) * apart;
		const corners = [
			[west, south],
			[west + reach, south],
			[west, south + reach],
			[west + reach, south + reach],
		] as const;
		if (corners.every(([x, y]) => this.distance(x, y) <= 0)) return;
		for (let b = 0; b < size; b++) {
			for (let a = 0; a < size; a++) {
				const [x, y] = [west + a * apart, south + b * apart];
				const height = this.heightAt(x, y);
				if (height === undefined) continue;
				heights.samples[b * size + a] = heights.encode(height);
				codes[b * size + a] = this.codeAt(x, y);
			}
		}
		this.#drawLines(west, south, apart, size, codes);
	}

	#drawLines(west: number, south: number, apart: number, size: number, codes: Uint8Array): void {
		const [x0, y0] = [west - this.#layout.west, south - this.#layout.south];
		const reach = (size - 1) * apart;
		for (const { bounds, points, width, ground } of this.data.lines) {
			const half = width / 2;
			if (bounds[0] > x0 + reach + half || bounds[2] < x0 - half) continue;
			if (bounds[1] > y0 + reach + half || bounds[3] < y0 - half) continue;
			for (let k = 0; k + 3 < points.length; k += 2) {
				const [ax, ay] = [(points[k]! - x0) / apart, (points[k + 1]! - y0) / apart];
				const [dx, dy] = [(points[k + 2]! - x0) / apart - ax, (points[k + 3]! - y0) / apart - ay];
				const r = half / apart;
				const a1 = Math.min(size - 1, Math.floor(Math.max(ax, ax + dx) + r));
				const b1 = Math.min(size - 1, Math.floor(Math.max(ay, ay + dy) + r));
				const long = dx * dx + dy * dy || 1;
				for (let b = Math.max(0, Math.ceil(Math.min(ay, ay + dy) - r)); b <= b1; b++) {
					for (let a = Math.max(0, Math.ceil(Math.min(ax, ax + dx) - r)); a <= a1; a++) {
						const t = Math.min(1, Math.max(0, ((a - ax) * dx + (b - ay) * dy) / long));
						if ((a - ax - t * dx) ** 2 + (b - ay - t * dy) ** 2 > r * r) continue;
						if (this.distance(west + a * apart, south + b * apart) <= 0) continue;
						codes[b * size + a] = ground;
					}
				}
			}
		}
	}
}

/** The class that weighs most among the four samples around a place, so that edges are not steps. */
function smoothCode(
	{ codes, columns, rows, spacing, start }: CoverGrid,
	u: number,
	v: number,
): number {
	const [x, y] = [(u - start) / spacing, (v - start) / spacing];
	const [a, b] = [Math.floor(x), Math.floor(y)];
	if (a < 0 || b < 0 || a >= columns - 1 || b >= rows - 1) return 0;
	const k = b * columns + a;
	const four = [codes[k]!, codes[k + 1]!, codes[k + columns]!, codes[k + columns + 1]!];
	if (four[0] === four[1] && four[0] === four[2] && four[0] === four[3]) return four[0]!;
	const [s, t] = [x - a, y - b];
	const weights = [(1 - s) * (1 - t), s * (1 - t), (1 - s) * t, s * t];
	let [best, most] = [0, -1];
	for (const code of four) {
		let weight = 0;
		for (let n = 0; n < 4; n++) if (four[n] === code) weight += weights[n]!;
		if (weight > most) [best, most] = [code, weight];
	}
	return best;
}
