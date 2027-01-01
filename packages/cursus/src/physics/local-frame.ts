import type { TerrainGrid } from "../data/grid.ts";

/**
 * The frame that physics runs in: metres from an origin near the player, with
 * x east, y up (metres above datum) and z south. The origin is always a
 * lattice sample, so that moving it shifts everything by whole samples, which
 * 32-bit floats represent exactly.
 */
export class LocalFrame {
	readonly #grid: TerrainGrid;
	readonly #shiftDistance: number;
	/** Lattice sample at the origin. */
	originI = 0;
	originJ = 0;

	/** `shiftDistance` is how far from the origin, in metres, a position may be. */
	constructor(grid: TerrainGrid, shiftDistance = 512) {
		this.#grid = grid;
		this.#shiftDistance = shiftDistance;
	}

	toX(easting: number): number {
		return (this.#grid.toI(easting) - this.originI) * this.#grid.spacing;
	}

	toZ(northing: number): number {
		return -(this.#grid.toJ(northing) - this.originJ) * this.#grid.spacing;
	}

	/** Moves the origin next to a position if that is too far away. Returns whether it moved. */
	recentre(easting: number, northing: number): boolean {
		if (
			Math.abs(this.toX(easting)) <= this.#shiftDistance &&
			Math.abs(this.toZ(northing)) <= this.#shiftDistance
		) {
			return false;
		}
		this.originI = Math.round(this.#grid.toI(easting));
		this.originJ = Math.round(this.#grid.toJ(northing));
		return true;
	}
}
