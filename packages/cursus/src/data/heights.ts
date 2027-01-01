import type { TerrainGrid } from "./grid.ts";
import type { HeightTile } from "./tile.ts";

/** Anything that can supply decoded tiles already in memory. */
export interface TileSource {
	readonly grid: TerrainGrid;
	getTile(level: number, x: number, y: number): HeightTile | undefined;
}

function inCell(
	source: TileSource,
	level: number,
	p0: number,
	q0: number,
	u: number,
	v: number,
): number | undefined {
	const n = source.grid.intervals;
	const x = Math.floor(p0 / n);
	const y = Math.floor(q0 / n);
	return source.getTile(level, x, y)?.surfaceInCell(p0 - x * n, q0 - y * n, u, v);
}

/**
 * Ground height in metres at a British National Grid position, or `undefined`
 * where there is no data or the tile is not loaded. At level 0, the default,
 * this is the surface that the player collides with.
 */
export function heightAt(
	source: TileSource,
	easting: number,
	northing: number,
	level = 0,
): number | undefined {
	const { grid } = source;
	const step = grid.step(level);
	const p = grid.toI(easting) / step;
	const q = grid.toJ(northing) / step;
	const p0 = Math.floor(p);
	const q0 = Math.floor(q);
	const u = p - p0;
	const v = q - q0;
	// A position exactly on a cell's edge also belongs to the cell before it,
	// which matters on the last row and column that have data.
	return (
		inCell(source, level, p0, q0, u, v) ??
		(u === 0 ? inCell(source, level, p0 - 1, q0, 1, v) : undefined) ??
		(v === 0 ? inCell(source, level, p0, q0 - 1, u, 1) : undefined) ??
		(u === 0 && v === 0 ? inCell(source, level, p0 - 1, q0 - 1, 1, 1) : undefined)
	);
}
