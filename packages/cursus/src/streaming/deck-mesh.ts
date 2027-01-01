import earcut from "earcut";
import type { Deck, DeckPoint } from "../data/deck.ts";

/** Triangles of a deck, in metres from its south-west sample, with x east, y up from datum and z south. */
export interface DeckMeshData {
	/** The surface that ways run on. */
	top: {
		positions: Float32Array<ArrayBuffer>;
		normals: Float32Array<ArrayBuffer>;
		/** Where each vertex is, in samples east and north, for reading what goes with the samples. */
		samples: Float32Array<ArrayBuffer>;
		index: Uint32Array<ArrayBuffer>;
	};
	/** Its sides and its underside. */
	body: {
		positions: Float32Array<ArrayBuffer>;
		normals: Float32Array<ArrayBuffer>;
		index: Uint32Array<ArrayBuffer>;
	};
}

/**
 * Metres that the top of a side is below the surface where the ground is at the
 * same height, or its edge would show as a line across the road.
 */
const TUCKED = 0.05;

/** Twice the area of a ring, which is above 0 if it runs anticlockwise. */
function twiceArea(ring: readonly DeckPoint[]): number {
	let area = 0;
	for (const [k, [x1, y1]] of ring.entries()) {
		const [x0, y0] = ring.at(k - 1)!;
		area += x0 * y1 - x1 * y0;
	}
	return area;
}

/** The part of a ring to the left of the line from one point to another. */
function clip(ring: readonly DeckPoint[], [ax, ay]: DeckPoint, [bx, by]: DeckPoint): DeckPoint[] {
	const side = ([x, y]: DeckPoint) => (bx - ax) * (y - ay) - (by - ay) * (x - ax);
	const kept: DeckPoint[] = [];
	for (const [k, to] of ring.entries()) {
		const from = ring.at(k - 1)!;
		const [before, after] = [side(from), side(to)];
		if (before < 0 !== after < 0) {
			const t = before / (before - after);
			kept.push([from[0] + t * (to[0] - from[0]), from[1] + t * (to[1] - from[1])]);
		}
		if (after >= 0) kept.push(to);
	}
	return kept;
}

/** The two triangles of a cell, as the terrain has them. */
const HALVES: readonly (readonly DeckPoint[])[] = [
	[
		[0, 0],
		[1, 0],
		[1, 1],
	],
	[
		[0, 0],
		[1, 1],
		[0, 1],
	],
];

/** Where a side crosses the edges of cells and the diagonals across them, as shares of it, in order. */
function breaks([x0, y0]: DeckPoint, [x1, y1]: DeckPoint): number[] {
	const shares = [0, 1];
	for (const [from, to] of [
		[x0, x1],
		[y0, y1],
		[x0 - y0, x1 - y1],
	] as const) {
		if (from === to) continue;
		for (let n = Math.ceil(Math.min(from, to)); n <= Math.max(from, to); n++) {
			const share = (n - from) / (to - from);
			if (share > 0 && share < 1) shares.push(share);
		}
	}
	return shares.sort((a, b) => a - b);
}

/**
 * Builds a deck as a slab: its surface cut to its outline, with sides and an
 * underside. With `onlyOpen` it has only the cells where the ground is lower,
 * and no sides at the ends, where it goes into the ground. That is for
 * colliding with.
 */
export function buildDeckMesh(deck: Deck, onlyOpen = false): DeckMeshData {
	const { spacing } = deck.grid;
	const { thickness, outline, columns, rows } = deck;
	const wanted = (a: number, b: number) => (onlyOpen ? deck.isOpenCell(a, b) : deck.hasCell(a, b));
	const top = {
		positions: [] as number[],
		normals: [] as number[],
		samples: [] as number[],
		index: [] as number[],
	};
	const body = { positions: [] as number[], normals: [] as number[], index: [] as number[] };

	// Every piece of the surface first, so that slopes are only taken between samples in use: past
	// an open side the samples go on as the ground, far below.
	const pieces: { a: number; b: number; half: number; ring: DeckPoint[] }[] = [];
	const used = new Uint8Array(columns * rows);
	for (let b = 0; b < rows - 1; b++) {
		for (let a = 0; a < columns - 1; a++) {
			if (!wanted(a, b)) continue;
			for (const [half, corners] of HALVES.entries()) {
				const triangle = corners.map(([x, y]): DeckPoint => [a + x, b + y]);
				let ring: DeckPoint[] = [...outline];
				for (let k = 0; k < 3 && ring.length > 2; k++) {
					ring = clip(ring, triangle[k]!, triangle[(k + 1) % 3]!);
				}
				if (ring.length < 3 || twiceArea(ring) < 1e-9) continue;
				pieces.push({ a, b, half, ring });
				for (const [x, y] of triangle) used[y * columns + x] = 1;
			}
		}
	}
	const slope = (k: number, step: number, fits: boolean[]): number => {
		const [before, after] = [fits[0] && used[k - step], fits[1] && used[k + step]];
		const { heights } = deck;
		if (before && after) return (heights[k + step]! - heights[k - step]!) / (2 * spacing);
		if (after) return (heights[k + step]! - heights[k]!) / spacing;
		return before ? (heights[k]! - heights[k - step]!) / spacing : 0;
	};
	const slopeAt = (a: number, b: number): [number, number] => {
		const k = b * columns + a;
		return [slope(k, 1, [a > 0, a < columns - 1]), slope(k, columns, [b > 0, b < rows - 1])];
	};

	const vertices = new Map<string, number>();
	const surfaceVertex = (x: number, y: number, a: number, b: number): number => {
		const key = `${x},${y}`;
		const known = vertices.get(key);
		if (known !== undefined) return known;
		const vertex = top.positions.length / 3;
		vertices.set(key, vertex);
		const [u, v] = [x - a, y - b];
		const low = u >= v ? slopeAt(a + 1, b) : slopeAt(a, b + 1);
		const [sw, ne] = [slopeAt(a, b), slopeAt(a + 1, b + 1)];
		// The share of each of the triangle's corners.
		const shares = [1 - Math.max(u, v), Math.abs(u - v), Math.min(u, v)] as const;
		const [east, north] = ([0, 1] as const).map(
			(n) => sw[n] * shares[0] + low[n] * shares[1] + ne[n] * shares[2],
		) as [number, number];
		const length = Math.hypot(east, 1, north);
		top.positions.push(x * spacing, deck.surfaceInCell(a, b, u, v), -y * spacing);
		top.normals.push(-east / length, 1 / length, north / length);
		top.samples.push(x, y);
		return vertex;
	};
	for (const { a, b, ring } of pieces) {
		const corners = ring.map(([x, y]) => surfaceVertex(x, y, a, b));
		const cut = ring.length === 3 ? [0, 1, 2] : earcut(ring.flat());
		for (let k = 0; k < cut.length; k += 3) {
			const three = [cut[k]!, cut[k + 1]!, cut[k + 2]!];
			const turned = twiceArea(three.map((n) => ring[n]!));
			if (Math.abs(turned) < 1e-9) continue;
			if (turned < 0) three.reverse();
			top.index.push(...three.map((n) => corners[n]!));
		}
	}

	// The underside is the same again, lower and facing down.
	for (let k = 0; k < top.positions.length; k += 3) {
		body.positions.push(
			top.positions[k]!,
			top.positions[k + 1]! - thickness,
			top.positions[k + 2]!,
		);
		body.normals.push(-top.normals[k]!, -top.normals[k + 1]!, -top.normals[k + 2]!);
	}
	body.index.push(...top.index.toReversed());

	const anticlockwise = twiceArea(outline) >= 0;
	for (const [k, point] of outline.entries()) {
		const before = outline.at(k - 1)!;
		const [from, to] = anticlockwise ? [before, point] : [point, before];
		const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
		const length = Math.hypot(dx, dy);
		if (length === 0) continue;
		const at = (share: number): DeckPoint => [from[0] + share * dx, from[1] + share * dy];
		const shares = breaks(from, to);
		for (let n = 1; n < shares.length; n++) {
			const [start, end] = [shares[n - 1]!, shares[n]!];
			const middle = at((start + end) / 2);
			const [a, b] = [Math.floor(middle[0]), Math.floor(middle[1])];
			if (!wanted(a, b)) continue;
			const edge = deck.isOpenCell(a, b) ? 0 : TUCKED;
			const first = body.positions.length / 3;
			for (const [x, y] of [at(start), at(end)]) {
				const height = deck.surfaceInCell(a, b, x - a, y - b);
				for (const level of [height - thickness, height - edge]) {
					body.positions.push(x * spacing, level, -y * spacing);
					body.normals.push(dy / length, 0, dx / length);
				}
			}
			body.index.push(first, first + 2, first + 3, first, first + 3, first + 1);
		}
	}
	return {
		top: {
			positions: new Float32Array(top.positions),
			normals: new Float32Array(top.normals),
			samples: new Float32Array(top.samples),
			index: new Uint32Array(top.index),
		},
		body: {
			positions: new Float32Array(body.positions),
			normals: new Float32Array(body.normals),
			index: new Uint32Array(body.index),
		},
	};
}
