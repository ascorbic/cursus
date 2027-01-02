import {
	type Colour,
	GALVANISED,
	type Look,
	OLD_TIMBER,
	RUST,
	type Shape,
	TIMBER,
	type Vector,
} from "./shape.ts";

/** Metres that posts go on below the ground, which may fall away to one side. */
export const FOOT = 0.75;

export const shaded = (look: Look, by: number): Look => ({
	...look,
	colour: look.colour.map((each) => each * by) as unknown as Colour,
});

/** Red-brown paint on old farm steel, which is half of it rust. */
export const OXIDE: Look = { finish: "paint", colour: [0.17, 0.062, 0.04] };
export const WHITE: Look = { finish: "paint", colour: [0.66, 0.655, 0.62] };
export const RED: Look = { finish: "paint", colour: [0.44, 0.032, 0.026] };
export const BLACK: Look = { finish: "paint", colour: [0.022, 0.023, 0.024] };
export const CONCRETE: Look = { finish: "concrete", colour: [0.36, 0.35, 0.32] };

export const woodOf = (aged: boolean): Look => (aged ? OLD_TIMBER : TIMBER);

/** A square post whose top is cut to four slopes, so that the rain runs off. */
export function squarePost(
	shape: Shape,
	[x, z]: readonly [number, number],
	wide: number,
	high: number,
	look: Look,
	point = wide * 0.28,
): void {
	shape.bar([x, -FOOT, z], [x, high, z], [wide, wide], look, { ends: false });
	const half = wide / 2;
	const top: Look = look.finish === "timber" ? { ...look, finish: "endGrain" } : look;
	const corners: Vector[] = [
		[x + half, high, z + half],
		[x + half, high, z - half],
		[x - half, high, z - half],
		[x - half, high, z + half],
	];
	for (const [k, corner] of corners.entries()) {
		shape.face([corner, corners[(k + 1) % 4]!, [x, high + point, z]], top, half);
	}
}

/** A frame of bent tube with upright ends, as gates and hoops have: corners of a rectangle, rounded. */
export function roundedFrame(
	from: readonly [number, number],
	to: readonly [number, number],
	corner: number,
	steps: number,
): [number, number][] {
	const [[west, low], [east, high]] = [from, to];
	const found: [number, number][] = [];
	for (const [x, y, start] of [
		[east - corner, low + corner, -90],
		[east - corner, high - corner, 0],
		[west + corner, high - corner, 90],
		[west + corner, low + corner, 180],
	] as const) {
		for (let k = 0; k <= steps; k++) {
			const turn = ((start + (90 * k) / steps) * Math.PI) / 180;
			found.push([x + Math.cos(turn) * corner, y + Math.sin(turn) * corner]);
		}
	}
	return [...found, found[0]!];
}

/** A strap hinge along the top of a leaf and the hook that it hangs on. */
export function hinge(
	shape: Shape,
	put: (place: Vector) => Vector,
	at: number,
	way: number,
	y: number,
	long: number,
	galvanised: boolean,
	/** Metres through the strap, and how far beyond the hinge its hook starts, which is in the post. */
	deep = 0.078,
	hook = 0.1,
): void {
	const look = galvanised ? GALVANISED : RUST;
	shape.tube(
		[
			[at - way * hook, y - 0.035, 0],
			[at, y - 0.035, 0],
			[at, y + 0.05, 0],
		],
		0.011,
		look,
		{ sides: 6 },
	);
	shape.bar(put([at - way * 0.01, y, 0]), put([at + way * long, y, 0]), [0.045, deep], look, {
		across: [0, 1, 0],
	});
}
