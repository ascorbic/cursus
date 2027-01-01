import type { Node } from "three/webgpu";
import { sin, time } from "three/tsl";

/**
 * How hard the wind blows now at a place, from -1 to 1, for everything that moves
 * in it. `at` is in the scene and `origin` is the lattice position of the scene's
 * origin, both in metres, and `own` is an offset that sets neighbours apart.
 */
export function gustAt(at: Node<"vec3">, origin: Node<"vec2">, own: Node<"float">): Node<"float"> {
	const phase = at.x
		.add(origin.x.mod(1000))
		.mul(0.7)
		.add(at.z.sub(origin.y.mod(1000)).mul(0.4))
		.add(own);
	return sin(phase.add(time.mul(1.7)))
		.mul(0.6)
		.add(sin(phase.mul(2.3).add(time.mul(3.1))).mul(0.4));
}
