import earcut from "earcut";
import type { Position } from "../data/vectors.ts";
import {
	bends,
	heightOn,
	type RoofPart,
	roofHeight,
	roofParts,
	type Roofed,
	underSlope,
} from "./roof-shape.ts";

/** Triangles that run anticlockwise from above, over a ring that does. */
export function fill(ring: readonly Position[]): number[] {
	return ring.length === 3 ? [0, 1, 2] : earcut(ring.flat());
}

/** Places along a wall where the roof above it bends, with its two ends. */
export function wallTop(part: RoofPart, from: Position, to: Position): Position[] {
	const between = bends(part.slopes, from, to).map((t): Position => [
		from[0] + (to[0] - from[0]) * t,
		from[1] + (to[1] - from[1]) * t,
	]);
	return [from, ...between, to];
}

/**
 * The walls and the roofs of a building as triangles, in metres with x east, y up and z south,
 * for colliding with and pointing at. Its walls go `footing` centimetres below its base.
 */
export function roofShell(
	building: Roofed & { base: number },
	footing: number,
): { positions: Float32Array<ArrayBuffer>; index: Uint32Array<ArrayBuffer> } {
	const positions: number[] = [];
	const index: number[] = [];
	const add = ([east, north]: Position, height: number) => {
		positions.push(east / 100, (building.base + height) / 100, -north / 100);
		return positions.length / 3 - 1;
	};
	for (const part of roofParts(building)) {
		for (const ring of part.rings) {
			for (let k = 0; k < ring.length; k++) {
				const [from, to] = [ring[k]!, ring[(k + 1) % ring.length]!];
				const first = add(from, -footing);
				const second = add(to, -footing);
				const tops = wallTop(part, from, to).map((at) => add(at, roofHeight(part, at)));
				index.push(first, second, tops.at(-1)!);
				for (let n = tops.length - 1; n > 0; n--) index.push(first, tops[n]!, tops[n - 1]!);
			}
		}
		for (const [k, slope] of part.slopes.entries()) {
			const face = underSlope(part.rings[0]!, part.slopes, k);
			if (face.length < 3) continue;
			const corners = face.map((at) => add(at, heightOn(slope, at)));
			for (const corner of fill(face)) index.push(corners[corner]!);
		}
	}
	return { positions: new Float32Array(positions), index: new Uint32Array(index) };
}
