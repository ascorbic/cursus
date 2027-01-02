import type { GroundClass } from "@ascorbic/cursus/data";
import { type Colour, GROUND, LIGHT, OTHER_GROUND, SHADE, SHAPED } from "./style.ts";

/** What each class code looks like, and whether it has a shape of its own over the ground. */
export interface GroundTable {
	colours: Colour[];
	shaped: boolean[];
	/** Codes of woodland. */
	wood: Set<number>;
}

export function groundTable(table: Readonly<Record<string, GroundClass>>): GroundTable {
	const found: GroundTable = { colours: [], shaped: [], wood: new Set() };
	for (const [code, { name, variant }] of Object.entries(table)) {
		const k = Number(code);
		found.colours[k] = GROUND[variant ?? name] ?? GROUND[name] ?? OTHER_GROUND;
		found.shaped[k] = SHAPED.has(name);
		if (name === "woodland") found.wood.add(k);
	}
	return found;
}

/**
 * Gives roads and buildings the class of what is next to them, as they are drawn by themselves. Works
 * in from their edges, and changes `codes`.
 */
export function fillShaped(codes: Uint8Array, size: number, shaped: readonly boolean[]): void {
	let left: number[] = [];
	for (let k = 0; k < codes.length; k++) if (shaped[codes[k]!]) left.push(k);
	for (let pass = 0; pass < 24 && left.length > 0; pass++) {
		const found: [number, number][] = [];
		const still: number[] = [];
		for (const k of left) {
			const a = k % size;
			const near = [
				a > 0 ? codes[k - 1] : 0,
				a < size - 1 ? codes[k + 1] : 0,
				codes[k - size] ?? 0,
				codes[k + size] ?? 0,
			].find((code) => code && !shaped[code]);
			if (near) found.push([k, near]);
			else still.push(k);
		}
		for (const [k, code] of found) codes[k] = code;
		if (found.length === 0) break;
		left = still;
	}
	for (const k of left) codes[k] = 0;
}

/** A picture of the ground's colours, a pixel for each sample, with the north row first. */
export function tint(
	codes: Uint8Array,
	size: number,
	{ colours }: GroundTable,
): Uint8ClampedArray<ArrayBuffer> {
	const pixels = new Uint8ClampedArray(size * size * 4);
	for (let b = 0; b < size; b++) {
		for (let a = 0; a < size; a++) {
			const colour = colours[codes[b * size + a]!];
			if (!colour) continue;
			const k = ((size - 1 - b) * size + a) * 4;
			pixels[k] = colour[0];
			pixels[k + 1] = colour[1];
			pixels[k + 2] = colour[2];
			pixels[k + 3] = 255;
		}
	}
	return pixels;
}

/** Evens out what a survey has of furrows and tussocks, so that lines drawn from it are smooth. */
export function smooth(
	heights: Float32Array,
	size: number,
	times: number,
): Float32Array<ArrayBuffer> {
	let from = Float32Array.from(heights);
	for (let pass = 0; pass < times * 2; pass++) {
		const step = pass % 2 ? size : 1;
		const to = Float32Array.from(from);
		for (let b = 0; b < size; b++) {
			for (let a = 0; a < size; a++) {
				if (pass % 2 ? b === 0 || b === size - 1 : a === 0 || a === size - 1) continue;
				const k = b * size + a;
				const value = (from[k - step]! + 2 * from[k]! + from[k + step]!) / 4;
				if (value === value) to[k] = value;
			}
		}
		from = to;
	}
	return from;
}

/** The sun of old maps, in the north-west. */
const SUN = [-0.5, 0.5, Math.SQRT1_2] as const;

/**
 * A picture of light and shade over the land, a pixel for each sample, with the north row first.
 * `steepen` is how many times as steep as it is the land is taken to be.
 */
export function hillShade(
	heights: Float32Array,
	size: number,
	spacing: number,
	steepen: number,
): Uint8ClampedArray<ArrayBuffer> {
	const pixels = new Uint8ClampedArray(size * size * 4);
	const scale = steepen / (2 * spacing);
	for (let b = 1; b < size - 1; b++) {
		for (let a = 1; a < size - 1; a++) {
			const at = b * size + a;
			const east = (heights[at + 1]! - heights[at - 1]!) * scale;
			const north = (heights[at + size]! - heights[at - size]!) * scale;
			if (!(east === east && north === north)) continue;
			const lit = (SUN[2] - east * SUN[0] - north * SUN[1]) / Math.hypot(east, north, 1) - SUN[2];
			const k = ((size - 1 - b) * size + a) * 4;
			const colour = lit < 0 ? SHADE : LIGHT;
			pixels[k] = colour[0];
			pixels[k + 1] = colour[1];
			pixels[k + 2] = colour[2];
			pixels[k + 3] = 255 * (lit < 0 ? Math.min(0.5, lit * -0.85) : Math.min(0.55, lit * 1.15));
		}
	}
	return pixels;
}

/**
 * Lines along which a surface is at each of some values, which are `every` apart from `first`. Each
 * is pairs of points: east and north of both ends, in samples. Each cell of the grid is looked at as
 * two triangles, so that no line ever breaks off.
 */
export function contours(
	values: Float32Array,
	size: number,
	first: number,
	every: number,
): Map<number, number[]> {
	const found = new Map<number, number[]>();
	for (let b = 0; b < size - 1; b++) {
		for (let a = 0; a < size - 1; a++) {
			const k = b * size + a;
			const sw = values[k]!;
			const se = values[k + 1]!;
			const nw = values[k + size]!;
			const ne = values[k + size + 1]!;
			const least = Math.min(sw, se, nw, ne);
			const most = Math.max(sw, se, nw, ne);
			// Most cells have none. One with a corner that is not known is not a number here.
			const last = Math.floor((most - first) / every);
			for (let n = Math.floor((least - first) / every) + 1; n <= last; n++) {
				const level = first + n * every;
				let line = found.get(level);
				if (!line) found.set(level, (line = []));
				triangle(line, level, a, b, sw, a + 1, b, se, a + 1, b + 1, ne);
				triangle(line, level, a, b, sw, a + 1, b + 1, ne, a, b + 1, nw);
			}
		}
	}
	return found;
}

function triangle(
	line: number[],
	level: number,
	a0: number,
	b0: number,
	v0: number,
	a1: number,
	b1: number,
	v1: number,
	a2: number,
	b2: number,
	v2: number,
): void {
	const p = v0 >= level;
	const q = v1 >= level;
	const r = v2 >= level;
	if (p !== q) cross(line, level, a0, b0, v0, a1, b1, v1);
	if (q !== r) cross(line, level, a1, b1, v1, a2, b2, v2);
	if (r !== p) cross(line, level, a2, b2, v2, a0, b0, v0);
}

function cross(
	line: number[],
	level: number,
	a0: number,
	b0: number,
	v0: number,
	a1: number,
	b1: number,
	v1: number,
): void {
	const t = (level - v0) / (v1 - v0);
	line.push(a0 + t * (a1 - a0), b0 + t * (b1 - b0));
}
