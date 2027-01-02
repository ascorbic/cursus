import {
	BLOCK_VALUES,
	blockCells,
	blockDoublings,
	firstBlock,
} from "../streaming/terrain-blocks.ts";
import { EAST, type LodNode, NORTH, SOUTH, WEST } from "./lod.ts";

/** What a block that is not drawn has in place of how many times its step is doubled. */
const NOT_DRAWN = 255;
/** What tells apart the four edges of a block, which are all in one number. Each says how many times coarser it is, or 0. */
export const EDGE_BASE = 32;

/** Where a tile is in the scene, and how large. */
export interface TileFrame {
	/** Of its south-west corner; z falls to the north. */
	x: number;
	z: number;
	/** Metres between its samples. */
	step: number;
}

export interface BlockView {
	/** The eye, in the scene. */
	x: number;
	y: number;
	z: number;
	/** Pixels covered by 1 m at a distance of 1 m. */
	pixelScale: number;
	/** Most pixels that the ground may be off by, or 0 to draw every sample. */
	tolerance: number;
}

/** Whether a block has to be drawn, from the middle and the radius of a ball around it, and how far off it is. */
export type BlockWanted = (
	x: number,
	y: number,
	z: number,
	radius: number,
	distance: number,
) => boolean;

/**
 * The blocks of one tile that are drawn. Those that are out of view are left out, and
 * others have as few samples as look the same: see `select`. Where two meet, the finer one keeps
 * to the samples of the coarser along their edge, so that there is no crack; see `stitch`.
 */
export class TileBlocks {
	/** For each block: its west and south sample, its step, and how much coarser each edge is. */
	readonly values: Float32Array<ArrayBuffer>;
	count = 0;
	/** Whether the values have changed since this was last set to false. */
	changed = false;
	/** Whether any of it has no data. Blocks with such holes are drawn by an index of their own. */
	readonly holes: boolean;
	/** Whether any blocks with holes are to be drawn. */
	holesShown = false;
	readonly #measured: Float32Array;
	readonly #intervals: number;
	readonly #cells: number;
	readonly #doublings: number;
	/** How many times over each smallest block's step is doubled. */
	readonly #steps: Uint8Array;
	readonly #across: number;
	readonly #next: Float32Array<ArrayBuffer>;
	#found = 0;
	#drawn = false;

	constructor(intervals: number, measured: Float32Array, holes: boolean) {
		this.#intervals = intervals;
		this.#measured = measured;
		this.holes = holes;
		this.#cells = blockCells(intervals);
		this.#doublings = blockDoublings(intervals);
		this.#across = intervals / this.#cells;
		this.#steps = new Uint8Array(this.#across ** 2).fill(NOT_DRAWN);
		this.values = new Float32Array(this.#across ** 2 * 4);
		this.#next = new Float32Array(this.#across ** 2 * 4);
	}

	/**
	 * Chooses blocks for a view. `fine` says along which sides of the tile there is one with
	 * holes, beside which only the finest blocks fit.
	 */
	select(frame: TileFrame, view: BlockView, fine: readonly boolean[], wanted: BlockWanted): void {
		this.#found = 0;
		this.#drawn = true;
		this.holesShown = false;
		this.#steps.fill(NOT_DRAWN);
		const m = this.#doublings;
		const many = this.#across >> m;
		for (let j = 0; j < many; j++) {
			for (let i = 0; i < many; i++) this.#visit(m, i, j, frame, view, fine, wanted);
		}
	}

	#visit(
		m: number,
		i: number,
		j: number,
		frame: TileFrame,
		view: BlockView,
		fine: readonly boolean[],
		wanted: BlockWanted,
	): void {
		const many = this.#across >> m;
		const at = (firstBlock(this.#intervals, m) + j * many + i) * BLOCK_VALUES;
		const low = this.#measured[at]!;
		const high = this.#measured[at + 1]!;
		const size = (this.#cells << m) * frame.step;
		const west = frame.x + i * size;
		const south = frame.z - j * size;
		const dx = Math.max(west - view.x, 0, view.x - west - size);
		const dy = Math.max(low - view.y, 0, view.y - high);
		const dz = Math.max(south - size - view.z, 0, view.z - south);
		const distance = Math.hypot(dx, dy, dz);
		const radius = Math.hypot(size, size, high - low) / 2;
		if (!wanted(west + size / 2, (low + high) / 2, south - size / 2, radius, distance)) return;
		if (m > 0) {
			const close =
				(fine[WEST]! && i === 0) ||
				(fine[EAST]! && i === many - 1) ||
				(fine[SOUTH]! && j === 0) ||
				(fine[NORTH]! && j === many - 1);
			const off = this.#measured[at + 2]!;
			if (close || !(off * view.pixelScale <= view.tolerance * distance)) {
				for (let n = 0; n < 4; n++) {
					this.#visit(m - 1, i * 2 + (n & 1), j * 2 + (n >> 1), frame, view, fine, wanted);
				}
				return;
			}
		}
		for (let b = j << m; b < (j + 1) << m; b++) {
			this.#steps.fill(m, b * this.#across + (i << m), b * this.#across + ((i + 1) << m));
		}
		if (m === 0 && this.#measured[at + 2] === Infinity) {
			this.holesShown = true;
			return;
		}
		const to = this.#found++ * 4;
		this.#next[to] = (i << m) * this.#cells;
		this.#next[to + 1] = (j << m) * this.#cells;
		this.#next[to + 2] = 1 << m;
	}

	/** Forgets what was drawn, so that the tiles beside it take no notice of it. */
	clear(): void {
		this.#drawn = false;
	}

	/** How many times over a smallest block's step is doubled, or `undefined` if it is not drawn. */
	doublings(i: number, j: number): number | undefined {
		if (!this.#drawn) return undefined;
		const found = this.#steps[j * this.#across + i]!;
		return found === NOT_DRAWN ? undefined : found;
	}

	/**
	 * Fits the edges of blocks to those of coarser ones beside them, once those of every tile
	 * have been chosen. `beside` gives how many times over the step is doubled of a
	 * smallest block just outside the tile, in steps of this tile's.
	 */
	stitch(beside: (side: number, along: number) => number | undefined): void {
		const across = this.#across;
		const next = this.#next;
		for (let n = 0; n < this.#found; n++) {
			const step = next[n * 4 + 2]!;
			const m = 31 - Math.clz32(step);
			const i = next[n * 4]! / this.#cells;
			const j = next[n * 4 + 1]! / this.#cells;
			let edges = 0;
			let scale = 1;
			for (const side of [WEST, EAST, SOUTH, NORTH]) {
				const level = side === WEST || side === EAST;
				const a = side === WEST ? i - 1 : side === EAST ? i + step : i;
				const b = side === SOUTH ? j - 1 : side === NORTH ? j + step : j;
				const outside = a < 0 || b < 0 || a >= across || b >= across;
				const other = outside ? beside(side, level ? b : a) : this.doublings(a, b);
				if (other !== undefined && other > m) edges += (1 << (other - m)) * scale;
				scale *= EDGE_BASE;
			}
			next[n * 4 + 3] = edges;
		}
		const size = this.#found * 4;
		let same = this.count === this.#found;
		for (let n = 0; same && n < size; n++) same = this.values[n] === next[n];
		if (same) return;
		this.values.set(next.subarray(0, size));
		this.count = this.#found;
		this.changed = true;
	}
}

/**
 * How many times over the step is doubled of a smallest block just beyond a side of a shown
 * tile, in steps of that tile's. Tiles side by side are of the same level or one apart, but
 * either can have the coarser blocks.
 */
export function doublingsBeside(
	node: LodNode,
	side: number,
	along: number,
	across: number,
	blocksOf: (node: LodNode) => TileBlocks | undefined,
): number | undefined {
	const other = node.neighbours[side];
	if (!other) return undefined;
	const near = side === WEST || side === SOUTH ? across - 1 : 0;
	const level = side === WEST || side === EAST;
	if (other.split) {
		// Two finer tiles lie along the side. Blocks as coarse as this tile's own are all in one of them.
		const half = along * 2 >= across ? 1 : 0;
		const end = near > 0 ? 1 : 0;
		const x = other.x * 2 + (level ? end : half);
		const y = other.y * 2 + (level ? half : end);
		const child = other.children.find((each) => each.x === x && each.y === y);
		const at = along * 2 - half * across;
		const found = child && blocksOf(child)?.doublings(level ? near : at, level ? at : near);
		return found === undefined ? undefined : found - 1;
	}
	if (!other.parent || other.parent.split) {
		return blocksOf(other)?.doublings(level ? near : along, level ? along : near);
	}
	// The one that is shown there is coarser, and this tile lies along half of its side.
	const a = ((other.x & 1) * across + (level ? near : along)) / 2;
	const b = ((other.y & 1) * across + (level ? along : near)) / 2;
	return (blocksOf(other.parent)?.doublings(Math.floor(a), Math.floor(b)) ?? 0) + 1;
}

/** Along which sides of a shown tile there is one with holes. */
export function holesBeside(
	node: LodNode,
	hasHoles: (node: LodNode) => boolean,
	found: boolean[],
): readonly boolean[] {
	for (const side of [WEST, EAST, SOUTH, NORTH]) {
		const other = node.neighbours[side];
		const shown = other?.parent && !other.parent.split ? other.parent : other;
		found[side] =
			shown !== undefined && (shown.split ? shown.children.some(hasHoles) : hasHoles(shown));
	}
	return found;
}
