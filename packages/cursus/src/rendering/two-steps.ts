import {
	type BufferGeometry,
	EqualDepth,
	Mesh,
	type MeshLambertNodeMaterial,
	type Node,
	type NodeMaterial,
} from "three/webgpu";
import { Discard, Fn, vec3 } from "three/tsl";
import { DRAW_ORDER } from "./draw-order.ts";
import { quickShadows } from "./shadow-filters.ts";

/** Materials that draw the same thing one after the other. */
export interface TwoSteps {
	depths: MeshLambertNodeMaterial;
	lit: MeshLambertNodeMaterial;
}

/**
 * Leaves lie many deep, and most of a card of them is gaps, so a GPU cannot tell what is hidden
 * before it has worked it out, light and all. It is much less work to find out first which are in front,
 * with `depths`, and then light only those, with `lit`. What is seen is the same.
 *
 * `make` makes the material for both, and has to do so twice. Where `missing` is true there is nothing
 * of it, which its colour may have been what said.
 */
export function inTwoSteps(
	make: () => MeshLambertNodeMaterial,
	missing?: () => Node<"bool">,
): TwoSteps {
	const [depths, lit] = [make(), make()];
	// Both have to come to the very same depths.
	depths.contextNode = lit.contextNode = quickShadows({ invariant: true });
	depths.lights = false;
	depths.fog = false;
	depths.colorWrite = false;
	depths.normalNode = depths.receivedShadowPositionNode = null;
	depths.aoNode = depths.emissiveNode = null;
	depths.colorNode = Fn(() => {
		if (missing) Discard(missing());
		return vec3(0);
	})();
	// Every sample of a pixel that is a leaf's already is one that the leaf covers.
	lit.depthFunc = EqualDepth;
	lit.depthWrite = false;
	lit.alphaToCoverage = false;
	lit.alphaTestNode = null;
	lit.opacityNode = null;
	return { depths, lit };
}

/**
 * Has what a mesh with `depths` draws lit after it, by another that it takes along with it. They
 * have the same buffers, so one that is given others has to pass them on to what this gives.
 */
export function lightAfter<T extends BufferGeometry, M extends NodeMaterial>(
	drawn: Mesh<T, M>,
	lit: M,
): Mesh<T, M> {
	const mesh = new Mesh(drawn.geometry as BufferGeometry, lit) as unknown as typeof drawn;
	mesh.name = drawn.name;
	mesh.receiveShadow = true;
	mesh.renderOrder = DRAW_ORDER.litLeaves;
	drawn.add(mesh);
	return mesh;
}
