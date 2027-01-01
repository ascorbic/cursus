import type { ChunkGrid } from "./chunks.ts";
import type { TerrainGrid } from "./grid.ts";
import type { DeckRecord } from "./vectors.ts";

/** A corner of an outline, in samples east and north of the deck's first sample. */
export type DeckPoint = readonly [x: number, y: number];

/**
 * A surface that carries a way over a gap in the ground. Its samples are on the
 * terrain's lattice, and its cells are split as the terrain's are. It is the
 * same whichever of the chunks that have it gave the record.
 */
export class Deck {
	readonly record: DeckRecord;
	readonly grid: TerrainGrid;
	/** Lattice position of its south-west sample. */
	readonly i: number;
	readonly j: number;
	readonly columns: number;
	readonly rows: number;
	/** Metres above datum, south row first; NaN where there is no data. */
	readonly heights: Float64Array;
	/** In metres, from the surface down to the underside. */
	readonly thickness: number;
	/** Anticlockwise. */
	readonly outline: readonly DeckPoint[];
	/** Bounds of the outline. */
	readonly #low: DeckPoint;
	readonly #high: DeckPoint;

	constructor(
		record: DeckRecord,
		chunk: { x: number; y: number },
		chunks: ChunkGrid,
		grid: TerrainGrid,
	) {
		this.record = record;
		this.grid = grid;
		[this.i, this.j] = record.origin;
		this.columns = record.columns;
		this.rows = record.heights.length / record.columns;
		this.thickness = record.thickness / 100;
		this.heights = new Float64Array(record.heights.length);
		let code = 0;
		for (const [k, step] of record.heights.entries()) {
			code += step;
			this.heights[k] = code === grid.noData ? Number.NaN : grid.decode(code);
		}
		this.outline = record.outline.outer.map(([east, north]) => [
			grid.toI(chunks.toEasting(chunk.x, east)) - this.i,
			grid.toJ(chunks.toNorthing(chunk.y, north)) - this.j,
		]);
		const axis = (n: 0 | 1) => this.outline.map((point) => point[n]);
		this.#low = [Math.min(...axis(0)), Math.min(...axis(1))];
		this.#high = [Math.max(...axis(0)), Math.max(...axis(1))];
	}

	/** Whether all four corners of a cell have data. */
	hasCell(a: number, b: number): boolean {
		if (a < 0 || b < 0 || a >= this.columns - 1 || b >= this.rows - 1) return false;
		const k = b * this.columns + a;
		const { heights, columns } = this;
		return !Number.isNaN(
			heights[k]! + heights[k + 1]! + heights[k + columns]! + heights[k + columns + 1]!,
		);
	}

	/**
	 * Whether the ground is lower anywhere in a cell. Elsewhere the two are the
	 * same surface, and the ground carries whatever is there.
	 */
	isOpenCell(a: number, b: number): boolean {
		if (!this.hasCell(a, b)) return false;
		const { open } = this.record;
		const k = b * this.columns + a;
		return open[k]! + open[k + 1]! + open[k + this.columns]! + open[k + this.columns + 1]! > 0;
	}

	/** Height of the surface at a position in samples, whether or not that is inside the outline. */
	surface(x: number, y: number): number | undefined {
		// The last row and column of samples belong to the cells before them.
		const a = Math.min(Math.floor(x), this.columns - 2);
		const b = Math.min(Math.floor(y), this.rows - 2);
		return this.hasCell(a, b) ? this.surfaceInCell(a, b, x - a, y - b) : undefined;
	}

	/** Height in a cell that has data, as `HeightTile.surfaceInCell` has it. */
	surfaceInCell(a: number, b: number, u: number, v: number): number {
		const { heights, columns } = this;
		const k = b * columns + a;
		const sw = heights[k]!;
		const ne = heights[k + columns + 1]!;
		if (u >= v) {
			const se = heights[k + 1]!;
			return sw + u * (se - sw) + v * (ne - se);
		}
		const nw = heights[k + columns]!;
		return sw + v * (nw - sw) + u * (ne - nw);
	}

	/** Metres on the level from a position to the outline: 0 inside it. */
	distanceTo(easting: number, northing: number): number {
		const x = this.grid.toI(easting) - this.i;
		const y = this.grid.toJ(northing) - this.j;
		if (this.#contains(x, y)) return 0;
		let nearest = Infinity;
		for (const [k, [x1, y1]] of this.outline.entries()) {
			const [x0, y0] = this.outline.at(k - 1)!;
			const [dx, dy] = [x1 - x0, y1 - y0];
			const t = Math.min(
				1,
				Math.max(0, ((x - x0) * dx + (y - y0) * dy) / (dx * dx + dy * dy || 1)),
			);
			nearest = Math.min(nearest, Math.hypot(x0 + t * dx - x, y0 + t * dy - y));
		}
		return nearest * this.grid.spacing;
	}

	/** Height of the deck in metres at a position, or `undefined` where the ground carries the way. */
	heightAt(easting: number, northing: number): number | undefined {
		const x = this.grid.toI(easting) - this.i;
		const y = this.grid.toJ(northing) - this.j;
		if (!this.#contains(x, y) || !this.isOpenCell(Math.floor(x), Math.floor(y))) return undefined;
		return this.surface(x, y);
	}

	#contains(x: number, y: number): boolean {
		if (x < this.#low[0] || y < this.#low[1] || x > this.#high[0] || y > this.#high[1])
			return false;
		let inside = false;
		for (const [k, [x1, y1]] of this.outline.entries()) {
			const [x0, y0] = this.outline.at(k - 1)!;
			if (y0 > y !== y1 > y && x < x0 + ((y - y0) / (y1 - y0)) * (x1 - x0)) inside = !inside;
		}
		return inside;
	}
}
