import type { Node } from "three/webgpu";
import { float, mix, smoothstep } from "three/tsl";
import type { Maths } from "../streaming/sward.ts";

/** What the pattern of the ground is worked out with in a shader. */
export const NODES: Maths<Node<"float">> = {
	value: (number) => float(number),
	add: (a, b) => a.add(b),
	mul: (a, b) => a.mul(b),
	ramp: (low, high, at) => smoothstep(low, high, at),
	mix: (a, b, much) => mix(a, b, much),
	keep: (value) => value.toVar(),
};
