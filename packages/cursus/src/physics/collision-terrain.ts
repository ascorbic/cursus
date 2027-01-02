import RAPIER, { type Collider, type World as RapierWorld } from "@dimforge/rapier3d-compat";
import type { TerrainGrid } from "../data/grid.ts";
import { heightAt } from "../data/heights.ts";
import type { LandBeyond } from "../data/land-beyond.ts";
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
	/**
	 * Metres past the world's edge to which the land there is solid, once the streamer has
	 * any. It is coarse, with nothing standing on it, so it is for going a little way
	 * and turning back. Default 2,000.
	 */
	beyond?: number;
}

interface Chunk {
	/** Position in chunks from the lattice origin. */
	readonly ci: number;
	readonly cj: number;
	/** Height of each of its samples, south row first, or NaN where there is no ground. */
	readonly heights: Float32Array<ArrayBuffer>;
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
	readonly #reachBeyond: number;
	readonly #chunks = new Map<number, Chunk>();
	#land: LandBeyond | undefined;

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
		this.#reachBeyond = options.beyond ?? 2000;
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

		// Chunks by the edge have holes in them until it is known what is beyond it.
		const isNew = this.#streamer.beyond !== this.#land;
		this.#land = this.#streamer.beyond;
		let changed = isNew && this.#removeBroken();
		changed = this.#removeBeyond(i, j, (this.#radius * 1.5) / spacing) || changed;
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
				if (!this.#hasCell(chunk.heights, cellI - ci * this.#cells, cellJ - cj * this.#cells)) {
					return false;
				}
			}
		}
		return true;
	}

	/** Height of the collision surface, or `undefined` if its tile is not loaded or has no data. */
	heightAt(easting: number, northing: number): number | undefined {
		const found = heightAt(this.#streamer, easting, northing);
		if (found !== undefined || !this.#streamer.beyond) return found;
		// Past the edge the colliders join samples a metre apart, which cuts its corners.
		const i = this.#grid.toI(easting);
		const j = this.#grid.toJ(northing);
		const [a, b] = [Math.floor(i), Math.floor(j)];
		const corner = (x: number, y: number) => this.#sampleAt(a + x, b + y);
		const [sw, ne] = [corner(0, 0), corner(1, 1)];
		const [u, v] = [i - a, j - b];
		const side = u >= v ? corner(1, 0) : corner(0, 1);
		const height =
			u >= v ? sw + u * (side - sw) + v * (ne - side) : sw + v * (side - sw) + u * (ne - side);
		return Number.isNaN(height) ? undefined : height;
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

	#removeBroken(): boolean {
		let removed = false;
		for (const [id, { heights, collider }] of this.#chunks) {
			if (!heights.some(Number.isNaN)) continue;
			if (collider) this.#world.removeCollider(collider, false);
			this.#chunks.delete(id);
			removed = true;
		}
		return removed;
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
		const firstI = Math.floor((i - reach) / cells);
		const firstJ = Math.floor((j - reach) / cells);
		const lastI = Math.floor((i + reach) / cells);
		const lastJ = Math.floor((j + reach) / cells);
		let built = 0;
		while (built < limit) {
			let bestDistance = Infinity;
			let bestI = 0;
			let bestJ = 0;
			for (let cj = firstJ; cj <= lastJ; cj++) {
				for (let ci = firstI; ci <= lastI; ci++) {
					const distance = this.#chunkDistance(ci, cj, i, j);
					if (distance >= bestDistance || this.#chunks.has(cj * CHUNK_AXIS + ci)) continue;
					if (!this.#isKnown(Math.floor((ci * cells) / n), Math.floor((cj * cells) / n))) continue;
					bestDistance = distance;
					bestI = ci;
					bestJ = cj;
				}
			}
			if (bestDistance === Infinity) break;
			const heights = this.#read(bestI, bestJ);
			this.#chunks.set(bestJ * CHUNK_AXIS + bestI, {
				ci: bestI,
				cj: bestJ,
				heights,
				collider: this.#createCollider(heights, bestI, bestJ),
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

	/** Whether a tile's ground can be known now: it is in memory, or there is none and there is land instead. */
	#isKnown(x: number, y: number): boolean {
		if (x >= 0 && y >= 0) {
			if (this.#streamer.getTile(0, x, y)) return true;
			if (this.#streamer.entry(0, x, y)) return false;
		}
		return this.#streamer.beyond !== undefined;
	}

	/** Height at a lattice sample, from its tile or else from the land beyond the edge, or NaN. */
	#sampleAt(i: number, j: number): number {
		const n = this.#grid.intervals;
		// A sample on the edge of a tile is in the one before it too, which may be the only one.
		for (const [x, y] of [
			[Math.floor(i / n), Math.floor(j / n)],
			[Math.ceil(i / n) - 1, Math.ceil(j / n) - 1],
			[Math.floor(i / n), Math.ceil(j / n) - 1],
			[Math.ceil(i / n) - 1, Math.floor(j / n)],
		] as const) {
			if (x < 0 || y < 0) continue;
			const tile = this.#streamer.getTile(0, x, y);
			const height = tile?.heightAt(i - x * n, j - y * n);
			if (height !== undefined) return height;
		}
		return this.#beyondAt(i, j);
	}

	#beyondAt(i: number, j: number): number {
		const { beyond } = this.#streamer;
		const [x, y] = [i * this.#grid.spacing, j * this.#grid.spacing];
		if (!beyond || beyond.distance(x, y) > this.#reachBeyond) return NaN;
		return beyond.heightAt(x, y) ?? NaN;
	}

	#read(ci: number, cj: number): Float32Array<ArrayBuffer> {
		const row = this.#cells + 1;
		const n = this.#grid.intervals;
		const [i, j] = [ci * this.#cells, cj * this.#cells];
		const [x, y] = [Math.floor(i / n), Math.floor(j / n)];
		const tile = x < 0 || y < 0 ? undefined : this.#streamer.getTile(0, x, y);
		const heights = new Float32Array(row * row);
		for (let b = 0; b < row; b++) {
			for (let a = 0; a < row; a++) {
				heights[b * row + a] =
					tile?.heightAt(i + a - x * n, j + b - y * n) ?? this.#beyondAt(i + a, j + b);
			}
		}
		return heights;
	}

	/** Whether all four corners of a cell of a chunk have ground. */
	#hasCell(heights: Float32Array, a: number, b: number): boolean {
		const row = this.#cells + 1;
		const k = b * row + a;
		return !Number.isNaN(heights[k]! + heights[k + 1]! + heights[k + row]! + heights[k + row + 1]!);
	}

	#createCollider(heights: Float32Array, ci: number, cj: number): Collider | undefined {
		const cells = this.#cells;
		const { spacing } = this.#grid;
		const row = cells + 1;

		let solid = 0;
		for (let b = 0; b < cells; b++) {
			for (let a = 0; a < cells; a++) if (this.#hasCell(heights, a, b)) solid++;
		}
		if (solid === 0) return undefined;

		const size = cells * spacing;
		let description;
		if (solid === cells * cells) {
			// Rapier's rows run along z, which is southwards, and its columns
			// along x, stored a column at a time. It splits cells from south-west
			// to north-east in this arrangement, as the format's surface does.
			const columns = new Float32Array(row * row);
			for (let a = 0; a < row; a++) {
				for (let south = 0; south < row; south++) {
					columns[a * row + south] = heights[(cells - south) * row + a]!;
				}
			}
			description = RAPIER.ColliderDesc.heightfield(cells, cells, columns, {
				x: size,
				y: 1,
				z: size,
			});
		} else {
			const vertices = new Float32Array(row * row * 3);
			for (let b = 0; b < row; b++) {
				for (let a = 0; a < row; a++) {
					const k = b * row + a;
					vertices[k * 3] = a * spacing - size / 2;
					vertices[k * 3 + 1] = Number.isNaN(heights[k]!) ? 0 : heights[k]!;
					vertices[k * 3 + 2] = size / 2 - b * spacing;
				}
			}
			const index = new Uint32Array(solid * 6);
			let count = 0;
			for (let b = 0; b < cells; b++) {
				for (let a = 0; a < cells; a++) {
					if (!this.#hasCell(heights, a, b)) continue;
					const sw = b * row + a;
					index.set([sw, sw + 1, sw + row + 1, sw, sw + row + 1, sw + row], count);
					count += 6;
				}
			}
			description = RAPIER.ColliderDesc.trimesh(vertices, index);
		}
		const { x, y, z } = this.#centre(ci, cj);
		return this.#world.createCollider(description.setTranslation(x, y, z));
	}
}
