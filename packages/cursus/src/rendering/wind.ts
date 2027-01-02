import type { Node } from "three/webgpu";
import { sin, smoothstep, time } from "three/tsl";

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

/** Metres between gusts, and metres a second that they travel. */
const GUSTS = { apart: 74, speed: 9 } as const;
/** Waves of gusts east and north across `gustFront`'s wrap, which say which way the wind blows. */
const FRONT = [19, 7] as const;

/** Where the wind blows to, as a unit vector, and metres a second. Gusts and clouds both go by it. */
export const WIND = {
	east: FRONT[0] / Math.hypot(...FRONT),
	north: FRONT[1] / Math.hypot(...FRONT),
	speed: GUSTS.speed,
} as const;

/**
 * How much of a gust is passing over a place now, 0 to 1, as `gustAt` has places.
 * Gusts cross the ground as broad ragged fronts, which show as waves in tall grass.
 */
export function gustFront(at: Node<"vec3">, origin: Node<"vec2">): Node<"float"> {
	// The waves below fit a whole number of times into this, so that there is no jump where it wraps.
	const wrap = GUSTS.apart * 20;
	const east = at.x.add(origin.x.mod(wrap));
	const north = origin.y.mod(wrap).sub(at.z);
	const turns = (x: number, y: number) =>
		east
			.mul(x)
			.add(north.mul(y))
			.mul((2 * Math.PI) / wrap);
	const ragged = sin(turns(-14, 31))
		.mul(0.9)
		.add(sin(turns(43, 52)).mul(0.5));
	const along = turns(...FRONT).sub(time.mul((2 * Math.PI * GUSTS.speed) / GUSTS.apart));
	return smoothstep(0.1, 1, sin(along.add(ragged)));
}
