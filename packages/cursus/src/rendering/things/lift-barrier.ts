import type { Level } from "./form.ts";
import type { Look, Shape, Vector } from "./shape.ts";

const RED: Look = { finish: "paint", colour: [0.36, 0.022, 0.02] };
const WHITE: Look = { finish: "paint", colour: [0.6, 0.6, 0.57] };
const STEEL: Look = { finish: "galvanised", colour: [0.3, 0.31, 0.31] };

/** Metres: how high the pole is, how long each band of it, and how far its short end goes behind. */
const POLE = { high: 1.0, band: 0.62, radius: 0.038, behind: 0.75 } as const;

/**
 * A barrier that lifts: a pole in bands of red and white on a red post, with a brace under it and a
 * rest at its far end. `width` is the gap in metres, along x, with the post at its left.
 */
export function addLiftBarrier(shape: Shape, width: number, level: Level): void {
	const near = level === "near";
	const half = width / 2;
	const [from, to] = [-half - POLE.behind, half + 0.1];
	const sides = near ? 12 : 5;
	const count = Math.max(3, Math.round((to - from) / POLE.band));
	for (let k = 0; k < count; k++) {
		const at = (share: number): Vector => [from + (to - from) * share, POLE.high, 0];
		shape.tube([at(k / count), at((k + 1) / count)], POLE.radius, k % 2 ? WHITE : RED, {
			sides,
			ends: k === 0 || k === count - 1,
		});
	}
	const post = (x: number, high: number, look: Look) =>
		shape.tube(
			[
				[x, -0.6, 0.09],
				[x, high, 0.09],
			],
			0.05,
			look,
			{ sides },
		);
	post(-half, POLE.high + 0.16, RED);
	post(half, POLE.high - 0.05, RED);
	// From the foot of the short end to the middle of the pole.
	shape.tube(
		[
			[-half, 0.5, 0.02],
			[-half + width * 0.42, POLE.high - 0.04, 0.02],
		],
		0.022,
		WHITE,
		{ sides },
	);
	if (!near) return;
	shape.tube(
		[
			[-half, POLE.high, -0.06],
			[-half, POLE.high, 0.16],
		],
		0.03,
		STEEL,
		{ sides: 10 },
	);
	shape.box([from + 0.16, POLE.high - 0.14, 0], [0.3, 0.24, 0.16], RED);
	// The fork that its end rests in.
	for (const z of [-0.055, 0.055]) {
		shape.bar([half, POLE.high - 0.07, z], [half, POLE.high + 0.1, z], [0.05, 0.012], STEEL, {
			across: [1, 0, 0],
		});
	}
}
