import type { GroundClass } from "@ascorbic/cursus/data";
import type { Line } from "./digest.ts";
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
			const [colour, most, by] = lit < 0 ? [SHADE, 0.5, -0.85] : [LIGHT, 0.55, 1.15];
			pixels[k] = colour[0];
			pixels[k + 1] = colour[1];
			pixels[k + 2] = colour[2];
			pixels[k + 3] = 255 * Math.min(most, lit * by);
		}
	}
	return pixels;
}

/**
 * Lines along which a surface has some value, as pairs of points: east and north of each end, in
 * samples. Each cell of the grid is looked at as two triangles, so that no line ever breaks off.
 */
export function contour(values: ArrayLike<number>, size: number, level: number): Line {
	const found: number[] = [];
	const cross = (a0: number, b0: number, v0: number, a1: number, b1: number, v1: number) => {
		const t = (level - v0) / (v1 - v0);
		found.push(a0 + t * (a1 - a0), b0 + t * (b1 - b0));
	};
	const triangle = (
		a0: number,
		b0: number,
		v0: number,
		a1: number,
		b1: number,
		v1: number,
		a2: number,
		b2: number,
		v2: number,
	) => {
		const [p, q, r] = [v0 >= level, v1 >= level, v2 >= level];
		if (p === q && q === r) return;
		if (p !== q) cross(a0, b0, v0, a1, b1, v1);
		if (q !== r) cross(a1, b1, v1, a2, b2, v2);
		if (r !== p) cross(a2, b2, v2, a0, b0, v0);
	};
	for (let b = 0; b < size - 1; b++) {
		for (let a = 0; a < size - 1; a++) {
			const k = b * size + a;
			const [sw, se, nw, ne] = [
				values[k]!,
				values[k + 1]!,
				values[k + size]!,
				values[k + size + 1]!,
			];
			const over =
				Number(sw >= level) + Number(se >= level) + Number(nw >= level) + Number(ne >= level);
			if (over === 0 || over === 4 || !(sw + se + nw + ne === sw + se + nw + ne)) continue;
			triangle(a, b, sw, a + 1, b, se, a + 1, b + 1, ne);
			triangle(a, b, sw, a + 1, b + 1, ne, a, b + 1, nw);
		}
	}
	return Float32Array.from(found);
}
