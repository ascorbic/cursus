import {
	BufferAttribute,
	BufferGeometry,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	Mesh,
	type MeshLambertNodeMaterial,
	type NodeMaterial,
	type Object3D,
	type TypedArray,
	type WebGPURenderer,
} from "three/webgpu";
import { lightAfter, type TwoSteps } from "./two-steps.ts";

// The first time that something is drawn with a material, the GPU's program for it has to be made,
// which can hold up frames for seconds. So whatever makes a material also makes an example of what is
// drawn with it, too small to be seen, which can be drawn before the viewer comes to where there is one.

/** Frames that an example is drawn in: shadow maps are drawn in turns, and it has to be in them all. */
const FRAMES = 8;

/** Numbers in each value of a buffer, what they are kept as, and whether integers stand for 0 to 1. */
export type Values = readonly [
	size: number,
	kept: new (length: number) => TypedArray,
	normalised?: boolean,
];
export const FLOATS = (size: number): Values => [size, Float32Array];
export const BYTES: Values = [4, Uint8Array, true];
export const SIGNED_BYTES: Values = [4, Int8Array, true];

export interface ExampleOptions {
	/** What there is for each vertex, which has to be as it is for the real thing. */
	each: Readonly<Record<string, Values>>;
	/** What there is for each instance, if there are any. */
	instances?: Readonly<Record<string, Values>>;
	material: NodeMaterial | TwoSteps;
	/** Sets what shadows it casts and takes. */
	light: (mesh: Mesh) => void;
	order?: number;
}

const examples = new WeakSet<Object3D>();
/** The frame in which each was first drawn, or nothing until it is. */
const since = new WeakMap<Object3D, number | undefined>();

export function isExample(object: Object3D): boolean {
	return examples.has(object);
}

/** Makes an example, for `drawExamples`. Add what this gives to the scene, and keep it there. */
export function example({ each, instances, material, light, order }: ExampleOptions): Mesh {
	const geometry = instances ? new InstancedBufferGeometry() : new BufferGeometry();
	for (const [name, [size, Kept, normalised]] of Object.entries(each)) {
		geometry.setAttribute(name, new BufferAttribute(new Kept(size * 3), size, normalised));
	}
	for (const [name, [size, Kept, normalised]] of Object.entries(instances ?? {})) {
		geometry.setAttribute(name, new InstancedBufferAttribute(new Kept(size), size, normalised));
	}
	if (geometry instanceof InstancedBufferGeometry) geometry.instanceCount = 1;
	geometry.setIndex([0, 1, 2]);
	const isLeaves = "lit" in material;
	const mesh = new Mesh(geometry as BufferGeometry, isLeaves ? material.depths : material);
	const all = [mesh];
	if (isLeaves) {
		const drawn = mesh as Mesh<BufferGeometry, MeshLambertNodeMaterial>;
		all.push(lightAfter(drawn, material.lit));
	}
	light(mesh);
	mesh.visible = false;
	if (order !== undefined) mesh.renderOrder = order;
	for (const one of all) {
		one.frustumCulled = false;
		examples.add(one);
	}
	mesh.onBeforeRender = (renderer) => {
		const { frame } = (renderer as unknown as WebGPURenderer).info;
		const first = since.get(mesh) ?? frame;
		since.set(mesh, first);
		// It is not let go of, as the program would go with it.
		if (frame - first >= FRAMES) mesh.visible = false;
	};
	return mesh;
}

/** Has every example in an object still to be drawn, for when something changes that is part of all materials. */
export function resetExamples(object: Object3D): void {
	object.traverse((each) => since.delete(each));
}

/**
 * Draws some more of the examples in an object over the next few frames, and says how many have been
 * and how many there are. All at once would leave a browser that makes one program at a time with
 * seconds of work that cannot be called off.
 */
export function drawExamples(object: Object3D, count: number): { drawn: number; total: number } {
	let [drawn, total] = [0, 0];
	object.traverse((each) => {
		// What lights leaves goes with their depths.
		if (!examples.has(each) || examples.has(each.parent!)) return;
		total++;
		if (!since.has(each)) {
			if (count-- <= 0) return;
			since.set(each, undefined);
			each.visible = true;
		}
		drawn++;
	});
	return { drawn, total };
}
