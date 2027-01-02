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
	for (let at = from; at < to;) {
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
 * A length of steel angle, in metres across. It is a square tube on its edge, as what a material
 * makes wider from far off has to be round: a flat side only moves towards the viewer.
 */
export function addSteel(shape: Shape, from: Vector, to: Vector, across: number, look: Look): void {
	shape.tube([from, to], across * 0.55, look, { sides: 4, ends: false });
}

/** A thin plate that is seen from the side that it faces, along x. Without a thickness it never fades. */
export function addPlate(
	shape: Shape,
	[x, y, z]: Vector,
	[high, wide]: readonly [number, number],
	way: 1 | -1,
	look: Look,
): void {
	const at = (up: number, side: number): Vector => [
		x,
		y + (up * high) / 2,
		z + (side * way * wide) / 2,
	];
	shape.face([at(-1, 1), at(-1, -1), at(1, -1), at(1, 1)], look);
}

/** The legs of a tower and the crosses between them. */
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
	for (let k = 0; k < 4; k++) {
		for (let n = 1; n < taper.length; n++) {
			const [low, high] = [taper[n - 1]![0], taper[n]![0]];
			addSteel(shape, corner(k, low), corner(k, high), leg, look);
		}
		for (let n = 1; n < heights.length; n++) {
			const [low, high] = [heights[n - 1]!, heights[n]!];
			addSteel(shape, corner(k, low), corner(k + 1, high), brace, look);
			addSteel(shape, corner(k + 1, low), corner(k, high), brace, look);
			if (rails) addSteel(shape, corner(k, high), corner(k + 1, high), brace, look);
		}
	}
}
