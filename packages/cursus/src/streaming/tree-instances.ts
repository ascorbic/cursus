import type { TreeKinds } from "../data/manifest.ts";
import { TREE_TYPES, type TreeChunk } from "../data/trees.ts";
import { kindOf, typeOf } from "./tree-kinds.ts";

/** Sizes of a tree as it is drawn and collided with, in metres. */
export interface TreeShape {
	crownRadius: number;
	trunkRadius: number;
	/** Height above the ground at which the crown starts. */
	crownBase: number;
}

const CONIFER = TREE_TYPES.indexOf("conifer");
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * Works out a tree's shape from its height and crown radius in metres, and its
 * type. A radius of 0 means that it was not measured, so one in proportion to
 * the height is used. An unknown type is taken to be broadleaved, as most are.
 */
export function treeShape(height: number, crownRadius: number, type: number): TreeShape {
	const conifer = type === CONIFER;
	return {
		crownRadius: crownRadius > 0 ? crownRadius : clamp(height * (conifer ? 0.18 : 0.3), 0.8, 8),
		trunkRadius: clamp(height * 0.02, 0.08, 0.6),
		crownBase: height * (conifer ? 0.1 : 0.2),
	};
}

export interface TreeInstances {
	/**
	 * Per tree: x, y and z of its foot, and its height. In metres, with x east
	 * and z south of the chunk's south-west corner and y above datum.
	 */
	feet: Float32Array<ArrayBuffer>;
	/**
	 * Per tree: crown radius, trunk radius, height of the crown's base, and a
	 * tint from 0 to 1, different for each tree, with 1 more for a conifer.
	 */
	shapes: Float32Array<ArrayBuffer>;
	count: number;
	sphere: [x: number, y: number, z: number, radius: number];
}

/**
 * Lays out a chunk's trees for drawing, given what their kinds mean if the world
 * says. `undefined` if there are none. Meant to run in a worker.
 */
export function buildTreeInstances(trees: TreeChunk, kinds?: TreeKinds): TreeInstances | undefined {
	const { count } = trees;
	if (count === 0) return undefined;
	const feet = new Float32Array(count * 4);
	const shapes = new Float32Array(count * 4);
	const low = [Infinity, Infinity, Infinity];
	const high = [-Infinity, -Infinity, -Infinity];
	for (let k = 0; k < count; k++) {
		const east = trees.east[k]!;
		const north = trees.north[k]!;
		const height = trees.height[k]! / 100;
		const type = typeOf(kindOf(kinds, trees.kind[k]!), trees.type[k]!);
		const shape = treeShape(height, trees.crown[k]! / 100, type);
		const foot = [east / 100, trees.ground[k]! / 100, -north / 100] as const;
		const isConifer = type === CONIFER;
		// Any fixed scramble of the position does, so that the tint never changes.
		const tint = ((Math.imul(east, 73856093) ^ Math.imul(north, 19349663)) >>> 0) / 2 ** 32;
		feet.set([...foot, height], k * 4);
		const { crownRadius, trunkRadius, crownBase } = shape;
		shapes.set([crownRadius, trunkRadius, crownBase, tint + (isConifer ? 1 : 0)], k * 4);
		for (let axis = 0; axis < 3; axis++) {
			const below = axis === 1 ? 0 : shape.crownRadius;
			const above = axis === 1 ? height : shape.crownRadius;
			low[axis] = Math.min(low[axis]!, foot[axis]! - below);
			high[axis] = Math.max(high[axis]!, foot[axis]! + above);
		}
	}
	const [x, y, z] = low.map((value, axis) => (value + high[axis]!) / 2) as [number, number, number];
	const radius = Math.hypot(high[0]! - x, high[1]! - y, high[2]! - z);
	return { feet, shapes, count, sphere: [x, y, z, radius] };
}
