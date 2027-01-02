import {
	type Backdrop,
	BACKDROP_SIDES,
	type BackdropSide,
	backdropStops,
} from "../data/backdrop.ts";
import type { BeyondLinesMesh } from "./beyond-lines.ts";

/** Land beyond one side of the world. */
export interface BackdropSideMesh {
	/** Metres east of the middle of the world, up from the datum, and south of the middle. */
	positions: Float32Array<ArrayBuffer>;
	/**
	 * Per vertex: its unit normal, then its distance from the edge as a share of
	 * the furthest, as signed normalised 16-bit integers.
	 */
	normals: Int16Array<ArrayBuffer>;
	/** Triangles, which wind anticlockwise from above. */
	index: Uint32Array<ArrayBuffer>;
}

export interface BackdropMeshData {
	sides: BackdropSideMesh[];
	/** The roads, railways and rivers on the land, if the world says what there are. */
	lines?: BeyondLinesMesh | undefined;
}

/** A side as it is being built, with normals as plain numbers. */
interface Draft {
	side: BackdropSide;
	positions: Float32Array<ArrayBuffer>;
	normals: Float32Array;
	index: number[];
	/** Vertices before the edge, along it, and in a row of the land. */
	floor: number;
	along: number;
	columns: number;
}

/** How many heights to look either way along the edge for its slope: about as coarse as the land. */
const EDGE_REACH = 4;

/**
 * Builds the meshes of a backdrop, one for each side of the world. Each is a
 * sheet, from the rows that lie under the terrain, straight up at the edge to
 * the terrain's own heights, and then out over the land. The sheet under the
 * terrain shows only where a coarse level of it stops short of the edge, and
 * the upright part closes the chinks where its edge is lower than the finest.
 * Meant to run in a worker.
 */
export function buildBackdropMesh(backdrop: Backdrop): BackdropMeshData {
	const { layout } = backdrop;
	const { rows } = layout.land;
	const total = backdrop.land.length / rows.length;
	const furthest = rows.at(-1)!;
	const drafts: Draft[] = [];
	let edgeStart = 0;
	let landStart = 0;
	for (const side of BACKDROP_SIDES) {
		const length = side.upright ? layout.height : layout.width;
		const edgeStops = backdropStops(length, layout.edge.spacing);
		const stops = backdropStops(length, layout.land.spacing);
		const edge = backdrop.edge.subarray(edgeStart, edgeStart + edgeStops.length);
		drafts.push(
			draftSide(side, backdrop, edgeStops, edge, stops, (row, column) => {
				return backdrop.land[row * total + landStart + column]!;
			}),
		);
		edgeStart += edgeStops.length;
		landStart += stops.length;
	}
	joinCorners(drafts, rows.length);

	return {
		sides: drafts.map(({ positions, normals, index, floor, along, columns }) => {
			const packed = new Int16Array(normals.length);
			for (let vertex = 0; vertex < packed.length / 4; vertex++) {
				for (let axis = 0; axis < 3; axis++) {
					packed[vertex * 4 + axis] = Math.round(normals[vertex * 4 + axis]! * 32767);
				}
				const outside = vertex - floor - along;
				if (outside < 0) continue;
				const row = floor / columns + Math.floor(outside / columns);
				packed[vertex * 4 + 3] = Math.round((rows[row]! / furthest) * 32767);
			}
			return { positions, normals: packed, index: Uint32Array.from(index) };
		}),
	};
}

function draftSide(
	side: BackdropSide,
	{ layout }: Backdrop,
	edgeStops: number[],
	edge: Float32Array,
	stops: number[],
	heightOf: (row: number, column: number) => number,
): Draft {
	const { rows, spacing } = layout.land;
	const length = side.upright ? layout.height : layout.width;
	const columns = stops.length;
	const along = edgeStops.length;
	// The row at the edge itself is the last of those below the terrain.
	const under = rows.indexOf(0) + 1;
	const floor = under * columns;
	const count = floor + along + (rows.length - under) * columns;
	const positions = new Float32Array(count * 3);
	const normals = new Float32Array(count * 4);

	const place = (vertex: number, stop: number, offset: number, height: number) => {
		// A row is a rectangle that is `offset` further out than the edge on every side.
		const run = stop + offset * ((2 * stop) / length - 1);
		const other = side.upright ? layout.width : layout.height;
		const across = side.far ? other + offset : -offset;
		const east = side.upright ? across : run;
		const north = side.upright ? run : across;
		positions[vertex * 3] = east - layout.width / 2;
		positions[vertex * 3 + 1] = height;
		positions[vertex * 3 + 2] = layout.height / 2 - north;
	};
	const rowStart = (row: number) => row * columns + (row < under ? 0 : along);
	for (const [row, offset] of rows.entries()) {
		for (const [column, stop] of stops.entries()) {
			place(rowStart(row) + column, stop, offset, heightOf(row, column));
		}
	}
	for (const [k, stop] of edgeStops.entries()) place(floor + k, stop, 0, edge[k]!);

	const index: number[] = [];
	// Looking out with the sides of a row to the left and right, the order depends on the side.
	const flipped = side.upright === side.far;
	const triangle = (a: number, b: number, c: number) => {
		if (flipped) index.push(a, c, b);
		else index.push(a, b, c);
	};
	/** The vertex along the edge that is at a column of the land. */
	const ratio = spacing / layout.edge.spacing;
	const edgeAt = (column: number) => floor + Math.min(column * ratio, along - 1);
	/** Fills in between the edge and a row of the land, which is inside or outside it. */
	const fan = (row: number, outside: boolean) => {
		const start = rowStart(row);
		const add = (a: number, b: number, c: number) =>
			outside ? triangle(a, b, c) : triangle(a, c, b);
		for (let column = 0; column < columns - 1; column++) {
			const from = edgeAt(column);
			const to = edgeAt(column + 1);
			const middle = (from + to) >> 1;
			for (let k = from; k < to; k++) add(k, k + 1, start + column + (k < middle ? 0 : 1));
			add(middle, start + column + 1, start + column);
		}
	};
	for (let row = 0; row < rows.length - 1; row++) {
		if (row === under - 1) {
			fan(row, false);
			fan(row + 1, true);
			continue;
		}
		const inner = rowStart(row);
		const outer = rowStart(row + 1);
		for (let column = 0; column < columns - 1; column++) {
			triangle(inner + column, inner + column + 1, outer + column + 1);
			triangle(inner + column, outer + column + 1, outer + column);
		}
	}

	/** Sets a normal from two vertices along a row and two across it. */
	const slope = (vertex: number, a: number, b: number, c: number, d: number) => {
		const from = (p: number, q: number, axis: number) =>
			positions[q * 3 + axis]! - positions[p * 3 + axis]!;
		let x = from(a, b, 1) * from(c, d, 2) - from(a, b, 2) * from(c, d, 1);
		let y = from(a, b, 2) * from(c, d, 0) - from(a, b, 0) * from(c, d, 2);
		let z = from(a, b, 0) * from(c, d, 1) - from(a, b, 1) * from(c, d, 0);
		const size = Math.hypot(x, y, z) * (y < 0 ? -1 : 1);
		normals[vertex * 4] = x / size;
		normals[vertex * 4 + 1] = y / size;
		normals[vertex * 4 + 2] = z / size;
	};
	const first = rowStart(under);
	for (let k = 0; k < along; k++) {
		const column = Math.min(Math.round(k / ratio), columns - 1);
		slope(
			floor + k,
			floor + Math.max(0, k - EDGE_REACH),
			floor + Math.min(along - 1, k + EDGE_REACH),
			floor + k,
			first + column,
		);
	}
	for (let row = under; row < rows.length; row++) {
		const start = rowStart(row);
		for (let column = 0; column < columns; column++) {
			slope(
				start + column,
				start + Math.max(0, column - 1),
				start + Math.min(columns - 1, column + 1),
				row === under ? edgeAt(column) : rowStart(row - 1) + column,
				rowStart(Math.min(row + 1, rows.length - 1)) + column,
			);
		}
	}
	// Lit as the ground above it is, so that what shows of it is not a dark line.
	for (let vertex = 0; vertex < floor; vertex++) {
		const above = edgeAt(vertex % columns) * 4;
		normals.copyWithin(vertex * 4, above, above + 3);
	}
	return { side, positions, normals, index, floor, along, columns };
}

/** Makes the normals of two sides agree where they meet, so that no crease shows there. */
function joinCorners([south, north, west, east]: Draft[], rows: number): void {
	const ends = [
		[south!, false, west!, false],
		[south!, true, east!, false],
		[north!, false, west!, true],
		[north!, true, east!, true],
	] as const;
	for (const [first, firstEnd, second, secondEnd] of ends) {
		// Every row of the land, then the edge.
		for (let row = 0; row <= rows; row++) {
			const [a, b] = (
				[
					[first, firstEnd],
					[second, secondEnd],
				] as const
			).map(([{ floor, along, columns }, end]) => {
				if (row === rows) return (floor + (end ? along - 1 : 0)) * 4;
				const start = row * columns + (row * columns < floor ? 0 : along);
				return (start + (end ? columns - 1 : 0)) * 4;
			}) as [number, number];
			const sum = [0, 1, 2].map((axis) => first.normals[a + axis]! + second.normals[b + axis]!);
			const size = Math.hypot(...sum);
			for (const [axis, value] of sum.entries()) {
				first.normals[a + axis] = value / size;
				second.normals[b + axis] = value / size;
			}
		}
	}
}
