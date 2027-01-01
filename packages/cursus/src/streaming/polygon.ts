import type { Polygon, Position } from "../data/vectors.ts";

/** Twice the area inside a ring, positive if it runs anticlockwise. */
export function ringArea(ring: readonly Position[]): number {
	let sum = 0;
	for (let k = 0; k < ring.length; k++) {
		const [x0, y0] = ring[k]!;
		const [x1, y1] = ring[(k + 1) % ring.length]!;
		sum += x0 * y1 - x1 * y0;
	}
	return sum;
}

/** Area of a polygon without its holes, in the square of its own units. */
export function polygonArea({ outer, holes }: Polygon): number {
	let area = Math.abs(ringArea(outer));
	for (const hole of holes) area -= Math.abs(ringArea(hole));
	return area / 2;
}

function inRing(ring: readonly Position[], x: number, y: number): boolean {
	let inside = false;
	for (let k = 0, before = ring.length - 1; k < ring.length; before = k++) {
		const [x0, y0] = ring[before]!;
		const [x1, y1] = ring[k]!;
		if (y0 > y !== y1 > y && x < x0 + ((y - y0) * (x1 - x0)) / (y1 - y0)) inside = !inside;
	}
	return inside;
}

/** Whether a position is inside a polygon and not in one of its holes. */
export function inPolygon({ outer, holes }: Polygon, x: number, y: number): boolean {
	return inRing(outer, x, y) && !holes.some((hole) => inRing(hole, x, y));
}

/** Distance from a position to the nearest point of a line segment. */
export function segmentDistance(
	x: number,
	y: number,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
): number {
	const dx = x1 - x0;
	const dy = y1 - y0;
	const length = dx * dx + dy * dy;
	const along = length === 0 ? 0 : ((x - x0) * dx + (y - y0) * dy) / length;
	const t = Math.min(1, Math.max(0, along));
	return Math.hypot(x - x0 - t * dx, y - y0 - t * dy);
}

/** Distance from a position to a polygon: 0 inside it. */
export function polygonDistance(polygon: Polygon, x: number, y: number): number {
	if (inPolygon(polygon, x, y)) return 0;
	let nearest = Infinity;
	for (const ring of [polygon.outer, ...polygon.holes]) {
		for (let k = 0; k < ring.length; k++) {
			const [x0, y0] = ring[k]!;
			const [x1, y1] = ring[(k + 1) % ring.length]!;
			nearest = Math.min(nearest, segmentDistance(x, y, x0, y0, x1, y1));
		}
	}
	return nearest;
}
