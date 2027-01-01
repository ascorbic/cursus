import { type TerrainGrid, tileId } from "../data/grid.ts";
import type { TileAddress } from "../data/world.ts";

/** Sides of a tile, in the order used for neighbours and edges. */
export const WEST = 0;
export const EAST = 1;
export const SOUTH = 2;
export const NORTH = 3;

/** A tile in the quadtree. Nodes are created once and then only updated. */
export interface LodNode {
	readonly level: number;
	readonly x: number;
	readonly y: number;
	/**
	 * Whether the tile is published. A coarse tile can be missing although finer
	 * tiles below it exist, if none of their samples falls on its lattice.
	 */
	readonly published: boolean;
	readonly parent: LodNode | undefined;
	/** The up to four finer tiles that exist. */
	readonly children: LodNode[];
	/** Tiles of the same level to the west, east, south and north, where they exist. */
	readonly neighbours: (LodNode | undefined)[];
	/** Set by the owner: whether the tile can be drawn now. */
	ready: boolean;
	/** Set by the owner: height range in metres; infinite while unknown. */
	min: number;
	max: number;
	/** Set by the owner: distance from this surface to the parent's; negative if unknown. */
	error: number;
	/** Whether the children are shown in place of this tile. */
	split: boolean;
	/** How far this node's children are morphed towards this tile's shape, 0 to 1. */
	childMorph: number;
	/** For shown tiles, how far the interior and each edge is morphed to the parent level. */
	morph: number;
	readonly edgeMorph: number[];
	/** Metres from the viewer, for nodes visited in the last update. */
	distance: number;
	wantedFrame: number;
	requiredFrame: number;
}

export interface LodOptions {
	/** Greatest height error, in pixels, before a tile is split. Default 1. */
	pixelError?: number;
	/** Tiles always split within this many of their own widths. Default 0.5. */
	nearFactor?: number;
	/** Tiles never split beyond this many of their own widths. Default 1. */
	farFactor?: number;
	/** How much further away tiles merge than they split. Default 1.2. */
	hysteresis?: number;
	/** Seconds taken to blend between levels. Default 0.4. */
	morphSeconds?: number;
}

export interface LodView {
	easting: number;
	northing: number;
	height: number;
	/** Pixels covered by 1 m at a distance of 1 m. */
	pixelScale: number;
}

/**
 * Chooses which tiles to draw.
 *
 * Two shown tiles that share an edge differ by at most one level. Tiles carry
 * the shape of their parent level as a morph target, and each edge has its own
 * morph factor that both sides work out identically:
 *
 * - next to a coarser tile, 1: the edge takes the coarser tile's shape;
 * - next to finer tiles, 0: the edge keeps the shape that they morph to;
 * - next to the same level, the greater of the two tiles' factors.
 *
 * A tile splits into children that start fully morphed, so look the same, and
 * then relax. Merging runs the other way. Tiles wait for their neighbours to
 * finish blending, so that no edge jumps.
 */
export class TerrainLod {
	readonly grid: TerrainGrid;
	readonly roots: readonly LodNode[];
	readonly nodes: readonly LodNode[];
	/** Tiles to show; the first `shownCount` entries are current. */
	readonly shown: LodNode[] = [];
	shownCount = 0;
	/** Tiles needed in memory; the first `requiredCount` entries are current. */
	readonly required: LodNode[] = [];
	requiredCount = 0;
	/** Increases with every update. */
	frame = 0;
	readonly #pixelError: number;
	readonly #nearFactor: number;
	readonly #farFactor: number;
	readonly #hysteresis: number;
	readonly #morphSeconds: number;
	readonly #wanted: LodNode[][] = [];
	readonly #wantedCount: number[] = [];
	readonly #split: LodNode[][] = [];
	#easting = 0;
	#northing = 0;
	#height = 0;
	#pixelScale = 1;

	constructor(grid: TerrainGrid, tiles: Iterable<TileAddress>, options: LodOptions = {}) {
		this.grid = grid;
		this.#pixelError = options.pixelError ?? 1;
		this.#nearFactor = options.nearFactor ?? 0.5;
		this.#farFactor = options.farFactor ?? 1;
		this.#hysteresis = options.hysteresis ?? 1.2;
		this.#morphSeconds = options.morphSeconds ?? 0.4;

		const published = new Set<number>();
		const exists: Map<number, TileAddress>[] = [];
		for (let level = 0; level < grid.levels; level++) {
			exists.push(new Map());
			this.#wanted.push([]);
			this.#wantedCount.push(0);
			this.#split.push([]);
		}
		for (const { level, x, y } of tiles) {
			const id = tileId(level, x, y);
			published.add(id);
			exists[level]!.set(id, { level, x, y });
		}
		const roots: LodNode[] = [];
		const nodes = new Map<number, LodNode>();
		for (let level = grid.levels - 1; level >= 0; level--) {
			// Parents of existing tiles are needed in the tree even if unpublished.
			for (let below = 0; below < level; below++) {
				const shift = 2 ** (level - below);
				for (const tile of exists[below]!.values()) {
					const x = Math.floor(tile.x / shift);
					const y = Math.floor(tile.y / shift);
					exists[level]!.set(tileId(level, x, y), { level, x, y });
				}
			}
			for (const [id, { x, y }] of exists[level]!) {
				const parent = nodes.get(tileId(level + 1, Math.floor(x / 2), Math.floor(y / 2)));
				const isPublished = published.has(id);
				const node: LodNode = {
					level,
					x,
					y,
					published: isPublished,
					parent,
					children: [],
					neighbours: [undefined, undefined, undefined, undefined],
					ready: !isPublished,
					min: -Infinity,
					max: Infinity,
					error: -1,
					split: false,
					childMorph: 0,
					morph: 0,
					edgeMorph: [0, 0, 0, 0],
					distance: 0,
					wantedFrame: -1,
					requiredFrame: -1,
				};
				nodes.set(id, node);
				if (parent) parent.children.push(node);
				else roots.push(node);
			}
		}
		for (const node of nodes.values()) {
			const { level, x, y } = node;
			if (x > 0) node.neighbours[WEST] = nodes.get(tileId(level, x - 1, y));
			node.neighbours[EAST] = nodes.get(tileId(level, x + 1, y));
			if (y > 0) node.neighbours[SOUTH] = nodes.get(tileId(level, x, y - 1));
			node.neighbours[NORTH] = nodes.get(tileId(level, x, y + 1));
		}
		this.roots = roots;
		this.nodes = [...nodes.values()];
	}

	/**
	 * Updates the selection. `seconds` is the time since the last update.
	 * With `immediate`, levels change without blending, for use when nothing
	 * has been shown yet or after a jump to somewhere else.
	 */
	update(view: LodView, seconds: number, immediate = false): void {
		this.frame++;
		this.#easting = view.easting;
		this.#northing = view.northing;
		this.#height = view.height;
		this.#pixelScale = view.pixelScale;
		this.requiredCount = 0;
		this.#wantedCount.fill(0);

		for (let k = 0; k < this.roots.length; k++) {
			this.#require(this.roots[k]!);
			this.#visit(this.roots[k]!);
		}
		this.#balance();
		for (let level = 1; level < this.grid.levels; level++) {
			const split = this.#split[level]!;
			for (let k = 0; k < split.length; k++) this.#requireChildren(split[k]!);
			const wanted = this.#wanted[level]!;
			for (let k = 0; k < this.#wantedCount[level]!; k++) this.#requireChildren(wanted[k]!);
		}

		const change = immediate ? 1 : seconds / this.#morphSeconds;
		for (let level = 1; level < this.grid.levels; level++) this.#mergeLevel(level, change);
		for (let level = this.grid.levels - 1; level > 0; level--) this.#splitLevel(level, immediate);

		this.shownCount = 0;
		for (let k = 0; k < this.roots.length; k++) this.#show(this.roots[k]!);
		for (let k = 0; k < this.shownCount; k++) this.#setEdges(this.shown[k]!);
	}

	/** Whether every wanted split has been made and all blending has finished. */
	get settled(): boolean {
		for (let level = 1; level < this.grid.levels; level++) {
			const wanted = this.#wanted[level]!;
			for (let k = 0; k < this.#wantedCount[level]!; k++) if (!wanted[k]!.split) return false;
			const split = this.#split[level]!;
			for (let k = 0; k < split.length; k++) if (split[k]!.childMorph !== 0) return false;
		}
		for (let k = 0; k < this.roots.length; k++) if (!this.roots[k]!.ready) return false;
		return true;
	}

	#measure(node: LodNode): void {
		const { grid } = this;
		const size = grid.span(node.level) * grid.spacing;
		const west = grid.originE + node.x * size;
		const south = grid.originN + node.y * size;
		const e = this.#easting;
		const n = this.#northing;
		const h = this.#height;
		const dx = e < west ? west - e : e > west + size ? e - west - size : 0;
		const dy = n < south ? south - n : n > south + size ? n - south - size : 0;
		// Until a tile has loaded, guess its heights from the coarser tile above it.
		// Otherwise everything below a viewer high up would seem to be at their feet.
		let known: LodNode | undefined = node;
		while (known && known.max === Infinity) known = known.parent;
		const dz = !known ? 0 : h < known.min ? known.min - h : h > known.max ? h - known.max : 0;
		node.distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
	}

	#visit(node: LodNode): void {
		this.#measure(node);
		if (node.children.length === 0 || !this.#shouldSplit(node)) return;
		this.#want(node);
		for (let k = 0; k < node.children.length; k++) this.#visit(node.children[k]!);
	}

	#shouldSplit(node: LodNode): boolean {
		const size = this.grid.span(node.level) * this.grid.spacing;
		const slack = node.split ? this.#hysteresis : 1;
		if (node.distance <= this.#nearFactor * size * slack) return true;
		if (node.distance > this.#farFactor * size * slack) return false;
		if (!node.published) return true;
		// The children measure the error of showing this tile instead of them.
		// Until one has loaded, guess from this tile's own error.
		let error = -1;
		for (let k = 0; k < node.children.length; k++) {
			error = Math.max(error, node.children[k]!.error);
		}
		if (error < 0) error = node.error * 0.6;
		return error > 0 && (error * this.#pixelScale * slack) / node.distance > this.#pixelError;
	}

	#want(node: LodNode): void {
		if (node.wantedFrame === this.frame) return;
		node.wantedFrame = this.frame;
		this.#wanted[node.level]![this.#wantedCount[node.level]!++] = node;
	}

	/** Also wants the splits without which neighbours would be two levels apart. */
	#balance(): void {
		for (let level = 1; level < this.grid.levels - 1; level++) {
			const wanted = this.#wanted[level]!;
			for (let k = 0; k < this.#wantedCount[level]!; k++) {
				const node = wanted[k]!;
				if (node.parent) this.#want(node.parent);
				for (let side = 0; side < 4; side++) {
					const parent = node.neighbours[side]?.parent;
					if (parent) this.#want(parent);
				}
			}
		}
	}

	#require(node: LodNode): void {
		if (node.requiredFrame === this.frame) return;
		node.requiredFrame = this.frame;
		this.#measure(node);
		this.required[this.requiredCount++] = node;
	}

	#requireChildren(node: LodNode): void {
		for (let k = 0; k < node.children.length; k++) this.#require(node.children[k]!);
	}

	/** Whether the node is drawn itself, rather than an ancestor or its children. */
	#isShown(node: LodNode): boolean {
		return !node.split && (node.parent === undefined || node.parent.split);
	}

	/** Whether any same-level neighbour is shown and part-way through blending. */
	#neighboursBlending(node: LodNode): boolean {
		for (let side = 0; side < 4; side++) {
			const other = node.neighbours[side];
			if (other && this.#isShown(other) && other.parent && other.parent.childMorph !== 0) {
				return true;
			}
		}
		return false;
	}

	#canMerge(node: LodNode): boolean {
		if (!node.ready) return false;
		for (let k = 0; k < node.children.length; k++) {
			const child = node.children[k]!;
			if (child.split) return false;
			for (let side = 0; side < 4; side++) {
				const other = child.neighbours[side];
				if (other && other.parent !== node && other.split) return false;
			}
		}
		return true;
	}

	#mergeLevel(level: number, change: number): void {
		const split = this.#split[level]!;
		for (let k = split.length - 1; k >= 0; k--) {
			const node = split[k]!;
			const merging = node.wantedFrame !== this.frame && this.#canMerge(node);
			if (!merging) {
				node.childMorph = Math.max(0, node.childMorph - change);
				continue;
			}
			node.childMorph = Math.min(1, node.childMorph + change);
			if (node.childMorph < 1 || this.#neighboursBlending(node)) continue;
			node.split = false;
			node.childMorph = 0;
			split[k] = split[split.length - 1]!;
			split.pop();
		}
	}

	#splitLevel(level: number, immediate: boolean): void {
		const wanted = this.#wanted[level]!;
		for (let k = 0; k < this.#wantedCount[level]!; k++) {
			const node = wanted[k]!;
			if (node.split || !this.#canSplit(node)) continue;
			node.split = true;
			node.childMorph = immediate || !node.published || !node.ready ? 0 : 1;
			this.#split[level]!.push(node);
		}
	}

	#canSplit(node: LodNode): boolean {
		if (node.parent && (!node.parent.split || node.parent.childMorph !== 0)) return false;
		for (let k = 0; k < node.children.length; k++) if (!node.children[k]!.ready) return false;
		for (let side = 0; side < 4; side++) {
			const parent = node.neighbours[side]?.parent;
			if (parent && !parent.split) return false;
		}
		return !this.#neighboursBlending(node);
	}

	#show(node: LodNode): void {
		if (!node.split) {
			this.shown[this.shownCount++] = node;
			return;
		}
		for (let k = 0; k < node.children.length; k++) this.#show(node.children[k]!);
	}

	#setEdges(node: LodNode): void {
		const morph = node.parent ? node.parent.childMorph : 0;
		node.morph = morph;
		for (let side = 0; side < 4; side++) {
			const other = node.neighbours[side];
			let edge = morph;
			if (other) {
				if (other.parent && !other.parent.split) edge = 1;
				else if (other.split) edge = 0;
				else if (other.parent) edge = Math.max(morph, other.parent.childMorph);
			}
			node.edgeMorph[side] = edge;
		}
	}
}
