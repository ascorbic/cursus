import { MODEL_COUNT, TREE_MODELS, type TreeLayout } from "./tree-forms.ts";
import { foliageOf, kept, MESH_SHARES, meshFor, meshReach } from "./tree-levels.ts";

/** A chunk's trees, and where its corner is from the viewer: x east, y up from datum and z south. */
export interface PlacedTrees {
	layout: TreeLayout;
	x: number;
	z: number;
}

/** Values for the instances of one mesh, which grow as they are needed. */
export class TreeBatch {
	feet = new Float32Array(0);
	shapes = new Float32Array(0);
	looks = new Uint8Array(0);
	woods = new Uint8Array(0);
	count = 0;

	add({ feet, shapes, looks, woods }: TreeLayout, k: number, x: number, z: number): void {
		const at = this.count * 4;
		if (at === this.feet.length) this.#grow();
		const from = k * 4;
		this.feet[at] = feet[from]! + x;
		this.feet[at + 1] = feet[from + 1]!;
		this.feet[at + 2] = feet[from + 2]! + z;
		this.feet[at + 3] = feet[from + 3]!;
		for (let n = 0; n < 4; n++) {
			this.shapes[at + n] = shapes[from + n]!;
			this.looks[at + n] = looks[from + n]!;
			this.woods[at + n] = woods[from + n]!;
		}
		this.count++;
	}

	#grow(): void {
		const length = Math.max(64, this.feet.length * 2);
		const { feet, shapes, looks, woods } = this;
		this.feet = new Float32Array(length);
		this.shapes = new Float32Array(length);
		this.looks = new Uint8Array(length);
		this.woods = new Uint8Array(length);
		this.feet.set(feet);
		this.shapes.set(shapes);
		this.looks.set(looks);
		this.woods.set(woods);
	}
}

export interface SelectionOptions {
	/** Metres to which trees have all their sprays, and beyond which they are cards. */
	full: number;
	reach: number;
	/** Most of its sprays that a tree ever has, 0 to 1. */
	share: number;
	/** Most trees that are meshes, in view or not. */
	most: number;
	/** Seconds since the last time, in which the reach can only change so far. Infinity for at once. */
	seconds: number;
}

interface Near {
	placed: PlacedTrees;
	k: number;
	distance: number;
}

/** Metres a second by which the distance to the cards changes, when there are too many trees. */
const SHIFT = 40;

/** Chooses the trees to be drawn as meshes, and with how much detail. */
export class TreeSelection {
	/** One for each of `MESH_SHARES`, for each model in turn. */
	readonly batches: readonly TreeBatch[] = Array.from(
		{ length: MODEL_COUNT * MESH_SHARES.length },
		() => new TreeBatch(),
	);
	/** Metres beyond which trees are cards now. */
	reach = 0;
	readonly #near: Near[] = [];
	readonly #order: Near[] = [];
	readonly #distances: number[] = [];

	/**
	 * `eye` is the viewer's height above datum; distances are from the viewer.
	 * `inView` is asked about each tree by its foot, from the viewer across but
	 * from datum upwards, and its size.
	 */
	update(
		chunks: Iterable<PlacedTrees>,
		eye: number,
		{ full, reach, share, most, seconds }: SelectionOptions,
		inView: (x: number, y: number, z: number, height: number, radius: number) => boolean,
	): void {
		for (const batch of this.batches) batch.count = 0;
		let found = 0;
		this.#distances.length = 0;
		for (const placed of chunks) {
			const { layout, x, z } = placed;
			const [cx, , cz, around] = layout.sphere;
			if (Math.hypot(cx + x, cz + z) > around + reach) continue;
			const { feet } = layout;
			for (let k = 0; k < layout.count; k++) {
				const [east, up, south] = [feet[k * 4]! + x, feet[k * 4 + 1]! - eye, feet[k * 4 + 2]! + z];
				const squared = east * east + up * up + south * south;
				if (squared >= reach * reach) continue;
				const distance = Math.sqrt(squared);
				const near = (this.#near[found] ??= { placed, k, distance });
				near.placed = placed;
				near.k = k;
				near.distance = distance;
				this.#distances.push(distance);
				found++;
			}
		}
		const wanted = meshReach(this.#distances, reach, most);
		// Coming nearer has to be at once, or there could be too many.
		const limit = this.reach + SHIFT * seconds;
		this.reach = this.reach === 0 ? wanted : Math.min(wanted, limit);
		// Nearest first, as leaves in front then save the work of drawing those behind them.
		this.#order.length = 0;
		for (let n = 0; n < found; n++) {
			if (this.#near[n]!.distance < this.reach) this.#order.push(this.#near[n]!);
		}
		this.#order.sort((a, b) => a.distance - b.distance);
		for (const near of this.#order) {
			const { placed, k, distance } = near;
			const { layout, x, z } = placed;
			const { feet, shapes } = layout;
			const at = k * 4;
			const visible = inView(
				feet[at]! + x,
				feet[at + 1]!,
				feet[at + 2]! + z,
				feet[at + 3]!,
				shapes[at]!,
			);
			if (!visible) continue;
			const model = Math.floor(shapes[at + 3]!);
			const own = foliageOf(TREE_MODELS[model]!, feet[at + 3]!, shapes[at]!).share;
			const mesh = meshFor(own * Math.min(share, kept(distance, full)));
			this.batches[model * MESH_SHARES.length + mesh]!.add(layout, k, x, z);
		}
	}
}
