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
// which can hold up frames for seconds. So whatever makes a material also draws an example with it at
// once, too small to be seen, and not only when the viewer first comes to where there is such a thing.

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
/** The frame in which each was first drawn. */
const since = new WeakMap<Object3D, number>();

export function isExample(object: Object3D): boolean {
	return examples.has(object);
}

/** Draws an example in the next few frames. Add what this gives to the scene, and keep it there. */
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

/** Draws every example in an object again, for when something has changed that is part of all materials. */
export function showExamples(object: Object3D): void {
	object.traverse((each) => {
		if (!examples.has(each)) return;
		since.delete(each);
		each.visible = true;
	});
}
