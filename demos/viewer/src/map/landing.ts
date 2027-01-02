import type { Digest, Line } from "./digest.ts";
import { WATER_CELL, waterCell } from "./digest.ts";

/** Metres to stay clear of walls and stones, and how far to look for somewhere clear. */
const CLEAR = 1.5;
const FURTHEST = 60;

/**
 * The nearest place to one that was chosen where somebody can be set down: not in a building, a stone
 * or a river. Positions are as in a `Digest`. If there is none near by, it is the place itself.
 */
export function landing(x: number, y: number, chunks: Iterable<Digest>): { x: number; y: number } {
	const solid: Line[] = [];
	const water: Digest["waters"] = [];
	const reach = FURTHEST + 20;
	const near = (ring: Line) => {
		for (let k = 0; k < ring.length; k += 2) {
			if (Math.abs(ring[k]! - x) < reach && Math.abs(ring[k + 1]! - y) < reach) return true;
		}
		return contains(ring, x, y);
	};
	for (const { buildings, stones, waters } of chunks) {
		for (const { rings } of buildings) if (near(rings[0]!)) solid.push(rings[0]!);
		for (const ring of stones) if (near(ring)) solid.push(ring);
		water.push(...waters);
	}
	const free = (px: number, py: number) =>
		!solid.some((ring) => contains(ring, px, py) || distanceTo(ring, px, py) < CLEAR) &&
		!water.some((each) => isWet(each, px, py));
	if (free(x, y)) return { x, y };
	for (let radius = 2; radius <= FURTHEST; radius += 2) {
		const around = Math.max(8, Math.ceil(radius * 2));
		for (let k = 0; k < around; k++) {
			const angle = (k / around) * 2 * Math.PI;
			const [px, py] = [x + Math.sin(angle) * radius, y + Math.cos(angle) * radius];
			if (free(px, py)) return { x: px, y: py };
		}
	}
	return { x, y };
}

function isWet({ rows, cells }: Digest["waters"][number], x: number, y: number): boolean {
	const [a, b] = [Math.floor(x / WATER_CELL), Math.floor(y / WATER_CELL)];
	let here = false;
	for (let db = -1; db <= 1 && !here; db++) {
		for (let da = -1; da <= 1; da++) here ||= cells.has(waterCell(a + da, b + db));
	}
	if (!here) return false;
	for (let k = 0; k < rows.length; k += 3) {
		const south = rows[k + 2]!;
		if (y >= south - 1 && y <= south + 2 && x >= rows[k]! - 1 && x <= rows[k + 1]! + 1) return true;
	}
	return false;
}

export function contains(ring: Line, x: number, y: number): boolean {
	let inside = false;
	const n = ring.length;
	for (let k = 0, j = n - 2; k < n; j = k, k += 2) {
		const [ax, ay, bx, by] = [ring[k]!, ring[k + 1]!, ring[j]!, ring[j + 1]!];
		if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
	}
	return inside;
}

function distanceTo(ring: Line, x: number, y: number): number {
	let least = Infinity;
	const n = ring.length;
	for (let k = 0, j = n - 2; k < n; j = k, k += 2) {
		const [ax, ay] = [ring[j]!, ring[j + 1]!];
		const [dx, dy] = [ring[k]! - ax, ring[k + 1]! - ay];
		const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
		least = Math.min(least, Math.hypot(x - ax - t * dx, y - ay - t * dy));
	}
	return least;
}
