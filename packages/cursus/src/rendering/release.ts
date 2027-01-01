import type { BufferAttribute } from "three/webgpu";

/**
 * Lets go of an attribute's values once the GPU has a copy. What is left is empty,
 * but of the same type: three.js works out how the GPU should read a buffer from
 * the type of this array, and does so again whenever the mesh's material changes.
 */
export function releaseValues(attribute: BufferAttribute): void {
	const Type = attribute.array.constructor as new (length: number) => BufferAttribute["array"];
	attribute.array = new Type(0);
}
