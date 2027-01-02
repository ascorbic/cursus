import type { Look, Shape, Vector } from "./shape.ts";

/** Half the width of a tower that is square from above, at each height, from its foot up. */
export type Taper = readonly (readonly [height: number, half: number])[];

export function halfAt(taper: Taper, height: number): number {
	for (let k = 1; k < taper.length; k++) {
		const [[low, wide], [high, narrow]] = [taper[k - 1]!, taper[k]!];
		if (height <= high) return wide + ((narrow - wide) * (height - low)) / (high - low);
	}
	return taper.at(-1)![1];
}

/** Heights that cut a tower into panels about as tall as they are wide, times `tall`. */
export function panelsOf(taper: Taper, from: number, to: number, tall: number): number[] {
	const heights = [from];
	for (let at = from; at < to; ) {
		const wide = halfAt(taper, at) * 2;
		at += Math.max(0.5, wide * tall);
		// What is left over goes to the last of them.
		if (to - at < wide * tall * 0.5) at = to;
		heights.push(at);
	}
	return heights;
}

/** Corners of a square tower, in order around it. */
const CORNERS = [
	[1, 1],
	[1, -1],
	[-1, -1],
	[-1, 1],
] as const;

export interface LatticeLooks {
	leg: number;
	brace: number;
	look: Look;
}

/**
 * The legs of a tower and the crosses between them, which are all of steel angle: a flat side
 * seen from any way, with nothing behind it.
 */
export function addLattice(
	shape: Shape,
	taper: Taper,
	heights: readonly number[],
	{ leg, brace, look }: LatticeLooks,
	{ rails = false }: { rails?: boolean } = {},
): void {
	const corner = (k: number, y: number): Vector => {
		const half = halfAt(taper, y);
		const [x, z] = CORNERS[k % 4]!;
		return [x * half, y, z * half];
	};
	const thin = { ends: false };
	for (let k = 0; k < 4; k++) {
		for (let n = 1; n < taper.length; n++) {
			const [low, high] = [taper[n - 1]![0], taper[n]![0]];
			shape.bar(corner(k, low), corner(k, high), [leg, leg], look, thin);
		}
		for (let n = 1; n < heights.length; n++) {
			const [low, high] = [heights[n - 1]!, heights[n]!];
			shape.bar(corner(k, low), corner(k + 1, high), [brace, brace * 0.5], look, thin);
			shape.bar(corner(k + 1, low), corner(k, high), [brace, brace * 0.5], look, thin);
			if (rails) shape.bar(corner(k, high), corner(k + 1, high), [brace, brace * 0.5], look, thin);
		}
	}
}
