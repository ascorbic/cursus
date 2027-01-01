import RAPIER, { type Collider, type World as RapierWorld } from "@dimforge/rapier3d-compat";
import type { TerrainGrid } from "../data/grid.ts";
import { heightAt } from "../data/heights.ts";
import type { HeightTile } from "../data/tile.ts";
import type { TileStreamer } from "../streaming/tile-streamer.ts";
import type { LocalFrame } from "./local-frame.ts";

export interface CollisionTerrainOptions {
	streamer: TileStreamer;
	frame: LocalFrame;
	world: RapierWorld;
	/** Cells along each side of a collider. Must divide the tile size. Default 32. */
	chunkCells?: number;
	/** Metres around the player within which colliders are built. Default 64. */
	radius?: number;
	/** Metres around the player within which level 0 tiles are kept loaded. Default 192. */
	prefetchRadius?: number;
	/** Colliders built per update, besides any the player is touching. Default 2. */
	chunksPerUpdate?: number;
}

interface Chunk {
	/** Position in chunks from the lattice origin. */
	readonly ci: number;
	readonly cj: number;
	readonly tile: HeightTile;
	/** `undefined` when no cell of the chunk has data. */
	readonly collider: Collider | undefined;
}

const CHUNK_AXIS = 2 ** 24;

/** Collision tiles are more urgent than any tile wanted for drawing. */
const PRIORITY = -1e6;

/**
 * The solid ground near the player: level 0 heights, whatever level is drawn.
 * It is made of small square colliders that follow the player.
 */
export class CollisionTerrain {
	readonly #grid: TerrainGrid;
	readonly #streamer: TileStreamer;
	readonly #frame: LocalFrame;
	readonly #world: RapierWorld;
	readonly #cells: number;
	readonly #radius: number;
	readonly #prefetch: number;
	readonly #perUpdate: number;
	readonly #chunks = new Map<number, Chunk>();

	constructor(options: CollisionTerrainOptions) {
		this.#streamer = options.streamer;
		this.#grid = options.streamer.grid;
		this.#frame = options.frame;
		this.#world = options.world;
		this.#cells = options.chunkCells ?? 32;
		if (this.#grid.intervals % this.#cells !== 0) {
			throw new RangeError("chunkCells must divide the tile size");
		}
		this.#radius = options.radius ?? 64;
		this.#prefetch = Math.max(options.prefetchRadius ?? 192, this.#radius);
		this.#perUpdate = options.chunksPerUpdate ?? 2;
	}

	get chunkCount(): number {
		return this.#chunks.size;
	}

	/**
	 * Requests tiles and builds colliders around a position. Call between the
	 * streamer's `beginFrame` and `endFrame`.
	 */
	update(easting: number, northing: number): void {
		const { spacing } = this.#grid;
		const i = this.#grid.toI(easting);
		const j = this.#grid.toJ(northing);
		this.#wantTiles(i, j, this.#prefetch / spacing);

		let changed = this.#removeBeyond(i, j, (this.#radius * 1.5) / spacing);
		// First whatever is underfoot, then a few of the rest.
		if (this.#build(i, j, 1 / spacing, Infinity)) changed = true;
		if (this.#build(i, j, this.#radius / spacing, this.#perUpdate)) changed = true;
		if (changed) this.#world.step();
	}

	/** Moves the colliders after the local frame's origin has changed. */
	reposition(): void {
		for (const { ci, cj, collider } of this.#chunks.values()) {
			collider?.setTranslation(this.#centre(ci, cj));
		}
		this.#world.step();
	}

	/**
	 * Whether there is solid ground, loaded, everywhere within `margin` metres
	 * east, west, north and south of a position.
	 */
	covers(easting: number, northing: number, margin: number): boolean {
		const { spacing } = this.#grid;
		const i = this.#grid.toI(easting);
		const j = this.#grid.toJ(northing);
		const reach = margin / spacing;
		const lastI = Math.floor(i + reach);
		const lastJ = Math.floor(j + reach);
		for (let cellJ = Math.floor(j - reach); cellJ <= lastJ; cellJ++) {
			for (let cellI = Math.floor(i - reach); cellI <= lastI; cellI++) {
				const ci = Math.floor(cellI / this.#cells);
				const cj = Math.floor(cellJ / this.#cells);
				const chunk = this.#chunks.get(cj * CHUNK_AXIS + ci);
				if (!chunk?.collider) return false;
				const { tile } = chunk;
				const n = this.#grid.intervals;
				if (!tile.hasCell(cellI - tile.x * n, cellJ - tile.y * n)) return false;
			}
		}
		return true;
	}

	/** Height of the collision surface, or `undefined` if its tile is not loaded or has no data. */
	heightAt(easting: number, northing: number): number | undefined {
		return heightAt(this.#streamer, easting, northing);
	}

	clear(): void {
		for (const { collider } of this.#chunks.values()) {
			if (collider) this.#world.removeCollider(collider, false);
		}
		this.#chunks.clear();
		this.#world.step();
	}

	#wantTiles(i: number, j: number, reach: number): void {
		const span = this.#grid.intervals;
		const lastX = Math.floor((i + reach) / span);
		const lastY = Math.floor((j + reach) / span);
		for (let y = Math.max(0, Math.floor((j - reach) / span)); y <= lastY; y++) {
			for (let x = Math.max(0, Math.floor((i - reach) / span)); x <= lastX; x++) {
				const entry = this.#streamer.entry(0, x, y);
				if (!entry) continue;
				const di = Math.max(x * span - i, i - (x + 1) * span, 0);
				const dj = Math.max(y * span - j, j - (y + 1) * span, 0);
				this.#streamer.want(entry, PRIORITY + Math.max(di, dj));
			}
		}
	}

	#removeBeyond(i: number, j: number, reach: number): boolean {
		let removed = false;
		for (const [id, { ci, cj, collider }] of this.#chunks) {
			if (this.#chunkDistance(ci, cj, i, j) <= reach) continue;
			if (collider) this.#world.removeCollider(collider, false);
			this.#chunks.delete(id);
			removed = true;
		}
		return removed;
	}

	#chunkDistance(ci: number, cj: number, i: number, j: number): number {
		const cells = this.#cells;
		return Math.max(ci * cells - i, i - (ci + 1) * cells, cj * cells - j, j - (cj + 1) * cells, 0);
	}

	/** Builds missing chunks within reach, nearest first. */
	#build(i: number, j: number, reach: number, limit: number): boolean {
		const cells = this.#cells;
		const n = this.#grid.intervals;
		const firstI = Math.max(0, Math.floor((i - reach) / cells));
		const firstJ = Math.max(0, Math.floor((j - reach) / cells));
		const lastI = Math.floor((i + reach) / cells);
		const lastJ = Math.floor((j + reach) / cells);
		let built = 0;
		while (built < limit) {
			let best: HeightTile | undefined;
			let bestDistance = Infinity;
			let bestI = 0;
			let bestJ = 0;
			for (let cj = firstJ; cj <= lastJ; cj++) {
				for (let ci = firstI; ci <= lastI; ci++) {
					const distance = this.#chunkDistance(ci, cj, i, j);
					if (distance >= bestDistance || this.#chunks.has(cj * CHUNK_AXIS + ci)) continue;
					const tile = this.#streamer.getTile(
						0,
						Math.floor((ci * cells) / n),
						Math.floor((cj * cells) / n),
					);
					if (!tile) continue;
					best = tile;
					bestDistance = distance;
					bestI = ci;
					bestJ = cj;
				}
			}
			if (!best) break;
			this.#chunks.set(bestJ * CHUNK_AXIS + bestI, {
				ci: bestI,
				cj: bestJ,
				tile: best,
				collider: this.#createCollider(best, bestI, bestJ),
			});
			built++;
		}
		return built > 0;
	}

	#centre(ci: number, cj: number): { x: number; y: number; z: number } {
		const { spacing } = this.#grid;
		const half = this.#cells / 2;
		return {
			x: (ci * this.#cells + half - this.#frame.originI) * spacing,
			y: 0,
			z: -(cj * this.#cells + half - this.#frame.originJ) * spacing,
		};
	}

	#createCollider(tile: HeightTile, ci: number, cj: number): Collider | undefined {
		const cells = this.#cells;
		const { spacing } = this.#grid;
		const a0 = ci * cells - tile.x * this.#grid.intervals;
		const b0 = cj * cells - tile.y * this.#grid.intervals;
		const row = cells + 1;

		let solid = cells * cells;
		if (tile.hasNoData) {
			solid = 0;
			for (let b = 0; b < cells; b++) {
				for (let a = 0; a < cells; a++) if (tile.hasCell(a0 + a, b0 + b)) solid++;
			}
			if (solid === 0) return undefined;
		}

		const size = cells * spacing;
		let description;
		if (solid === cells * cells) {
			// Rapier's rows run along z, which is southwards, and its columns
			// along x, stored a column at a time. It splits cells from south-west
			// to north-east in this arrangement, as the format's surface does.
			const heights = new Float32Array(row * row);
			for (let a = 0; a < row; a++) {
				for (let south = 0; south < row; south++) {
					heights[a * row + south] = tile.heightAt(a0 + a, b0 + cells - south)!;
				}
			}
			description = RAPIER.ColliderDesc.heightfield(cells, cells, heights, {
				x: size,
				y: 1,
				z: size,
			});
		} else {
			const vertices = new Float32Array(row * row * 3);
			for (let b = 0; b < row; b++) {
				for (let a = 0; a < row; a++) {
					const vertex = (b * row + a) * 3;
					vertices[vertex] = a * spacing - size / 2;
					vertices[vertex + 1] = tile.heightAt(a0 + a, b0 + b) ?? 0;
					vertices[vertex + 2] = size / 2 - b * spacing;
				}
			}
			const index = new Uint32Array(solid * 6);
			let count = 0;
			for (let b = 0; b < cells; b++) {
				for (let a = 0; a < cells; a++) {
					if (!tile.hasCell(a0 + a, b0 + b)) continue;
					const sw = b * row + a;
					index[count++] = sw;
					index[count++] = sw + 1;
					index[count++] = sw + row + 1;
					index[count++] = sw;
					index[count++] = sw + row + 1;
					index[count++] = sw + row;
				}
			}
			description = RAPIER.ColliderDesc.trimesh(vertices, index);
		}
		const { x, y, z } = this.#centre(ci, cj);
		return this.#world.createCollider(description.setTranslation(x, y, z));
	}
}
