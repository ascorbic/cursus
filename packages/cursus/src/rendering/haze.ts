import type { Node } from "three/webgpu";
import { exp, float, step, vec3 } from "three/tsl";

/** Haze lies thickest over the ground, and thins with height. */
export const HAZE = {
	/** Metres from the viewer at which it begins: beyond the trees that have leaves, which take most of the drawing. */
	from: 200,
	/** Metres above datum at which it has the density that is asked for, and in which it thins to a third. */
	level: 100,
	thins: 700,
	/** How much more it does to blue light than to red, which is why far land is blue. */
	tint: [0.68, 1, 1.45],
	/** Density by default, per metre: a clear day in spring, when one sees some 40 km. */
	density: 0.0001,
} as const;

/**
 * How much haze there is between two heights that are a distance apart: the natural logarithm of
 * how much it dims what is seen through it, in green light.
 */
export function hazeBetween(density: number, from: number, to: number, distance: number): number {
	const rise = (to - from) / HAZE.thins;
	const part = Math.abs(rise) < 1e-3 ? 1 - rise / 2 : (1 - Math.exp(-rise)) / rise;
	return (
		density * Math.max(0, distance - HAZE.from) * Math.exp((HAZE.level - from) / HAZE.thins) * part
	);
}

/**
 * Share of light in each colour that haze leaves of what is being drawn, as `hazeBetween` has
 * it. `from` goes there from a viewer at a height, and is `away` metres long.
 */
export function throughHaze(
	density: Node<"float">,
	from: Node<"vec3">,
	away: Node<"float">,
	height: Node<"float">,
): Node<"vec3"> {
	const rise = from.y.div(HAZE.thins);
	// Never quite level, so that it can be divided by.
	const safe = rise.abs().max(0.001).mul(step(0, rise).mul(2).sub(1)).toVar();
	const part = exp(safe.negate()).oneMinus().div(safe);
	const depth = density
		.mul(away.sub(HAZE.from))
		.mul(exp(float(HAZE.level).sub(height).div(HAZE.thins)))
		.mul(part);
	return exp(depth.negate().mul(vec3(...HAZE.tint)));
}
