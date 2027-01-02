import { chance, choose, defineForm, type Level, type Stance, wordOf } from "./form.ts";
import { type Colour, type Look, Shape, type Vector } from "./shape.ts";
import type { ThingRecord } from "../../data/vectors.ts";

/**
 * Hulks of armoured vehicles that lie on the ranges. The lidar shows how big each is, how high, and
 * which way it lies, and no more. So they are of two plain sorts, by size, and what has become of each is made up.
 */
interface HulkModel {
	kind: "large" | "small";
	/** One that is too low for it has lost its turret. */
	turret: boolean;
	/** Degrees clockwise that the turret is turned from the front, and that the gun is raised. */
	traverse: number;
	raised: number;
	gun: boolean;
	/** What is left of its tracks, on its left and its right. */
	tracks: readonly [TrackState, TrackState];
	/** Which wheels are gone on each side, a bit for each. */
	gone: readonly [number, number];
	/** Whether its doors or its hatches stand open. */
	open: boolean;
	/** Which of the skirts along its sides are still there. */
	skirts: number;
	/** Which set of holes it has. */
	holes: number;
	rust: number;
}
type TrackState = "whole" | "top" | "none";

const RUSTS: readonly Colour[] = [
	[0.17, 0.086, 0.047],
	[0.14, 0.076, 0.046],
	[0.195, 0.112, 0.064],
];
const DARK: Look = { finish: "rust", colour: [0.055, 0.034, 0.024] };
const HOLE: Look = { finish: "plain", colour: [0.008, 0.007, 0.006] };
const TREAD: Look = { finish: "rust", colour: [0.085, 0.05, 0.034] };
/** What is left of its paint, which the material wears through. */
const PAINT: Colour = [0.1, 0.1, 0.062];
const TYRE: Look = { finish: "plain", colour: [0.045, 0.04, 0.036] };

const LARGE = {
	/** Half its length and half its width, without the gun. */
	half: [3.76, 1.72],
	deck: 1.5,
	roof: 2.28,
	top: 2.62,
	ring: 0.32,
	wheels: [-2.3, -1.38, -0.46, 0.46, 1.38, 2.3],
} as const;
const SMALL = {
	half: [2.63, 1.4],
	roof: 1.86,
	top: 2.02,
	wheels: [-1.72, -0.86, 0, 0.86, 1.72],
} as const;
/** A large one whose lump is lower than this, in metres, has no turret. */
const TURRET_FROM = 2.05;
/** The deepest that one is taken to have sunk, in metres. */
const SUNK = 0.42;

/** Where a piece of a model is, out of a place in axes of its own. */
type Frame = (place: Vector) => Vector;
const WHOLE: Frame = (place) => place;

/** Axes turned clockwise about an upright line through x, seen from above, and then raised at the front. */
function turned(x0: number, degrees: number, raised = 0, pivot: Vector = [0, 0, 0]): Frame {
	const [turn, lift] = [(degrees * Math.PI) / 180, (raised * Math.PI) / 180];
	const [cosine, sine] = [Math.cos(turn), Math.sin(turn)];
	return ([x, y, z]) => {
		const [a, b] = [x - pivot[0], y - pivot[1]];
		const [u, v] = [
			pivot[0] + a * Math.cos(lift) - b * Math.sin(lift),
			pivot[1] + a * Math.sin(lift) + b * Math.cos(lift),
		];
		return [x0 + u * cosine - z * sine, v, u * sine + z * cosine];
	};
}

/** A closed solid with flat faces between two outlines of as many corners, `low` beneath `high`. */
function loft(
	shape: Shape,
	low: readonly Vector[],
	high: readonly Vector[],
	look: Look,
	at: Frame = WHOLE,
): void {
	const [below, above] = [low.map(at), high.map(at)];
	const count = low.length;
	for (let k = 0; k < count; k++) {
		const next = (k + 1) % count;
		shape.face([below[k]!, below[next]!, above[next]!, above[k]!], look);
	}
	shape.face(above, look);
	shape.face([...below].reverse(), look);
}

/** The corners of a plan that is the same on both sides, out of those to its right from front to back. */
function plan(right: readonly (readonly [x: number, z: number])[], y: number): Vector[] {
	// Anticlockwise from above, where z is to the right of x.
	return [
		...right.map(([x, z]): Vector => [x, y, z]).reverse(),
		...right.map(([x, z]): Vector => [x, y, -z]),
	];
}

/** A solid as wide as it says, out of its side, whose corners go anticlockwise seen with x to the right. */
function side(
	shape: Shape,
	outline: readonly (readonly [number, number])[],
	[from, to]: readonly [number, number],
	look: Look,
): void {
	shape.board([0, 0, (from + to) / 2], [1, 0, 0], [0, 1, 0], outline, to - from, look);
}

/** A wheel, with its tyre and its hub. */
function wheel(
	shape: Shape,
	[x, y, z]: Vector,
	radius: number,
	wide: number,
	look: Look,
	level: Level,
): void {
	const near = level === "near";
	const out = Math.sign(z);
	const sides = near ? 18 : 7;
	shape.tube(
		[
			[x, y, z - wide / 2],
			[x, y, z + wide / 2],
		],
		radius,
		TYRE,
		{ sides },
	);
	if (!near) return;
	const face = z + (out * wide) / 2;
	shape.tube(
		[
			[x, y, face - out * 0.03],
			[x, y, face + out * 0.012],
		],
		radius * 0.82,
		look,
		{ sides },
	);
	shape.tube(
		[
			[x, y, face],
			[x, y, face + out * 0.05],
		],
		[radius * 0.34, radius * 0.26],
		look,
		{
			sides: 10,
		},
	);
}

/** Links along a line, each a plate with a bar across it. */
function track(
	shape: Shape,
	path: readonly (readonly [number, number])[],
	z: number,
	wide: number,
	level: Level,
): void {
	const near = level === "near";
	const link = near ? 0.17 : 10;
	for (const [k, [x, y]] of path.entries()) {
		const next = path[k + 1];
		if (!next) continue;
		const [dx, dy] = [next[0] - x, next[1] - y];
		const long = Math.hypot(dx, dy);
		if (long < 1e-6) continue;
		const count = Math.max(1, Math.round(long / link));
		for (let n = 0; n < count; n++) {
			const at = (share: number, up = 0): Vector => [
				x + (dx * (n + share)) / count - (dy / long) * up,
				y + (dy * (n + share)) / count + (dx / long) * up,
				z,
			];
			shape.bar(at(near ? 0.06 : 0), at(near ? 0.94 : 1), [wide, 0.045], TREAD, { ends: near });
			if (near) shape.bar(at(0.38, 0.035), at(0.62, 0.035), [wide * 0.92, 0.035], DARK);
		}
	}
}

/** Everything that a side runs on. `out` is 1 for its right and -1 for its left. */
function runningGear(shape: Shape, model: HulkModel, out: 1 | -1, look: Look, level: Level): void {
	const large = model.kind === "large";
	const near = level === "near";
	const wide = large ? 0.6 : 0.36;
	const z = out * (large ? 1.37 : 1.17);
	const [radius, middle] = large ? [0.4, 0.43] : [0.305, 0.335];
	const ends = large ? { x: 3.2, y: 0.78, r: 0.35 } : { x: 2.26, y: 0.66, r: 0.25 };
	const index = out === 1 ? 1 : 0;
	const { wheels } = large ? LARGE : SMALL;
	for (const [k, x] of wheels.entries()) {
		if (model.gone[index] & (1 << k)) {
			// The stub of its axle.
			if (near)
				shape.tube(
					[
						[x, middle, z - out * 0.25],
						[x, middle, z],
					],
					0.07,
					DARK,
					{ sides: 8 },
				);
			continue;
		}
		wheel(shape, [x, middle, z], radius, wide * 0.72, look, level);
	}
	for (const x of [-ends.x, ends.x]) {
		wheel(shape, [x, ends.y, z], ends.r, wide * 0.6, look, level);
		if (near && x < 0) {
			for (let n = 0; n < 11; n++) {
				const turn = (n / 11) * 2 * Math.PI;
				const [c, s] = [Math.cos(turn), Math.sin(turn)];
				shape.bar(
					[x + c * ends.r * 0.9, ends.y + s * ends.r * 0.9, z],
					[x + c * (ends.r + 0.07), ends.y + s * (ends.r + 0.07), z],
					[wide * 0.3, 0.07],
					look,
				);
			}
		}
	}
	const state = model.tracks[index];
	if (state === "none") return;
	const arc = (x: number, from: number, to: number): [number, number][] =>
		Array.from({ length: near ? 7 : 3 }, (_, k, last = near ? 6 : 2) => {
			const turn = ((from + ((to - from) * k) / last) * Math.PI) / 180;
			return [x + Math.cos(turn) * (ends.r + 0.05), ends.y + Math.sin(turn) * (ends.r + 0.05)];
		});
	const top = ends.y + ends.r + 0.05;
	const first = wheels[0]!;
	const sag = large ? 0.07 : 0.05;
	// Over the top, from the front to the back. It hangs a little between the rollers.
	const over: [number, number][] = [
		...arc(ends.x, 0, 90),
		[ends.x / 2, top - sag],
		[0, top - sag * 0.4],
		[-ends.x / 2, top - sag],
		...arc(-ends.x, 90, 180),
	];
	if (state === "whole") {
		const round: [number, number][] = [
			...over,
			...arc(-ends.x, 180, 240),
			[first, 0.02],
			[-first, 0.02],
			...arc(ends.x, 300, 360),
		];
		track(shape, round, z, wide, level);
		return;
	}
	// It broke, and the end of it lies out behind.
	const back = -ends.x - ends.r - 0.05;
	track(
		shape,
		[...over, [back + 0.02, 0.3], [back - 0.25, 0.06], [back - (large ? 1.5 : 0.8), 0.03]],
		z,
		wide,
		level,
	);
}

/** How far out the edge of a hole is in each direction, which nothing says. */
const RAGGED = [0.5, 0.9, 0.35, 0.62, 1, 0.4, 0.75, 0.55, 0.95, 0.3, 0.7] as const;

/** Holes that were shot in it, as ragged dark patches with their edges bent out. */
function holes(
	shape: Shape,
	places: readonly (readonly [at: Vector, right: Vector, up: Vector, size: number])[],
	look: Look,
	at: Frame = WHOLE,
): void {
	for (const [k, [middle, right, up, size]] of places.entries()) {
		const out: Vector = [
			right[1] * up[2] - right[2] * up[1],
			right[2] * up[0] - right[0] * up[2],
			right[0] * up[1] - right[1] * up[0],
		];
		const ring = (scale: number, lift: number): Vector[] =>
			Array.from({ length: 9 }, (_, n) => {
				const turn = (n / 9) * 2 * Math.PI;
				const ragged = scale * size * (0.72 + 0.5 * RAGGED[(n * 2 + k * 5) % RAGGED.length]!);
				const [a, b] = [Math.cos(turn) * ragged, Math.sin(turn) * ragged];
				return [0, 1, 2].map(
					(axis) => middle[axis]! + right[axis]! * a + up[axis]! * b + out[axis]! * lift,
				) as unknown as Vector;
			});
		const [inner, lip, edge] = [ring(0.8, 0.008), ring(1, 0.03), ring(1.35, 0.002)].map((each) =>
			each.map(at),
		) as [Vector[], Vector[], Vector[]];
		const heart = at(
			[0, 1, 2].map((axis) => middle[axis]! + out[axis]! * 0.008) as unknown as Vector,
		);
		for (let n = 0; n < 9; n++) {
			const next = (n + 1) % 9;
			shape.face([heart, inner[n]!, inner[next]!], HOLE);
			shape.face([lip[n]!, lip[next]!, inner[next]!, inner[n]!], DARK);
			shape.face([edge[n]!, edge[next]!, lip[next]!, lip[n]!], look);
		}
	}
}

/** Which of some holes a hulk has. */
const some = <T>(all: readonly T[], which: number): T[] =>
	all.filter((_, k) => ((which * 5 + k * 7) % 11) % 3 === 0 || k === which % all.length);

function buildLarge(shape: Shape, model: HulkModel, level: Level): void {
	const near = level === "near";
	const body: Look = { finish: "rust", colour: RUSTS[model.rust]! };
	const painted: Look = { finish: "paint", colour: PAINT };
	// The belly, between the tracks.
	side(
		shape,
		[
			[-3.5, 0.62],
			[-3.2, 0.42],
			[2.9, 0.42],
			[3.62, 0.86],
			[2.5, 1.12],
			[-3.66, 1.12],
		],
		[-1.05, 1.05],
		DARK,
	);
	// The long slope of its front, and the deck over the engine, higher than the one in front.
	side(
		shape,
		[
			[-3.74, 1.02],
			[3.58, 0.9],
			[3.72, 0.98],
			[1.9, 1.42],
			[-1.1, 1.46],
			[-3.66, 1.46],
		],
		[-1.08, 1.08],
		painted,
	);
	side(
		shape,
		[
			[-3.6, 1.44],
			[-1.2, 1.44],
			[-1.3, 1.56],
			[-3.45, 1.56],
		],
		[-1.0, 1.0],
		body,
	);
	for (const out of [1, -1] as const) {
		runningGear(shape, model, out, body, level);
		// Guards over the tracks, bent where something has hit them.
		const bent = ((model.holes + (out > 0 ? 1 : 0)) % 3) * 0.06;
		const inner = out * 1.07;
		const guard = (x0: number, x1: number, y0: number, y1: number) =>
			shape.bar([x0, y0, out * 1.4], [x1, y1, out * 1.4], [0.66, 0.05], body);
		guard(-3.62, -1.3, 1.27 - bent, 1.3);
		guard(-1.3, 1.5, 1.3, 1.3 - bent * 0.4);
		guard(1.5, 3.3, 1.3 - bent * 0.4, 1.2 - bent * 2.2);
		if (!near) continue;
		// Bins along the guards.
		const bin = (x: number, long: number, high: number) =>
			shape.box([x, 1.33 + high / 2, inner + out * 0.3], [long, high, 0.5], painted);
		if (model.holes % 4 !== 1) bin(-2.5, 1.15, 0.27);
		if (model.holes % 4 !== 2) bin(-0.6, 0.9, 0.3);
		for (let k = 0; k < 4; k++) {
			if (!(model.skirts & (1 << (k + (out > 0 ? 4 : 0))))) continue;
			const x = -2.55 + k * 1.6;
			const lean = ((k * 3 + model.holes) % 4) * 0.035;
			shape.bar(
				[x, 1.27, out * 1.735],
				[x, 0.74, out * (1.735 + lean)],
				[1.52, 0.02],
				k % 2 ? body : painted,
				{ across: [1, 0, 0] },
			);
		}
	}
	if (near) {
		// Louvres over the engine, lamps and towing eyes on the front, and boxes on the back.
		for (let k = 0; k < 9; k++) {
			shape.bar(
				[-3.3 + k * 0.22, 1.575, -0.85],
				[-3.3 + k * 0.22, 1.575, 0.85],
				[0.1, 0.05],
				DARK,
				{
					across: [1, 0, 0],
				},
			);
		}
		for (const z of [-0.72, 0.72]) {
			shape.tube(
				[
					[3.5, 1.02, z],
					[3.62, 1.06, z],
				],
				0.09,
				DARK,
				{ sides: 10 },
			);
			shape.bar([3.6, 0.72, z * 0.8], [3.78, 0.7, z * 0.8], [0.06, 0.16], body, {
				across: [0, 0, 1],
			});
			shape.box([-3.78, 1.2, z], [0.16, 0.34, 0.5], body);
		}
		holes(
			shape,
			some(
				[
					[[2.85, 1.19, 0.5], [0, 0, -1], [-0.972, 0.235, 0], 0.11],
					[[2.4, 1.3, -0.35], [0, 0, -1], [-0.972, 0.235, 0], 0.08],
					[[-3.7, 1.24, 0.2], [0, 0, 1], [0.18, 0.984, 0], 0.1],
				],
				model.holes,
			),
			body,
		);
	}
	if (!model.turret) {
		// The ring that it stood on, with the dark of the hull beneath it.
		const ring = LARGE.ring;
		shape.tube(
			[
				[ring, 1.4, 0],
				[ring, 1.56, 0],
			],
			1.02,
			body,
			{ sides: near ? 28 : 12, ends: false },
		);
		shape.tube(
			[
				[ring, 1.44, 0],
				[ring, 1.525, 0],
			],
			0.95,
			HOLE,
			{ sides: near ? 28 : 12 },
		);
		return;
	}
	const at = turned(LARGE.ring, model.traverse);
	const foot = plan(
		[
			[1.55, 0.42],
			[0.95, 0.98],
			[0.1, 1.28],
			[-1.2, 1.18],
			[-1.75, 0.98],
		],
		1.5,
	);
	const waist = plan(
		[
			[1.92, 0.36],
			[1.05, 1.08],
			[0.05, 1.42],
			[-1.45, 1.27],
			[-2.15, 1.05],
		],
		1.74,
	);
	const roof = plan(
		[
			[0.72, 0.3],
			[0.4, 0.72],
			[-0.15, 0.98],
			[-1.5, 0.96],
			[-2.1, 0.86],
		],
		LARGE.roof,
	);
	loft(shape, foot, waist, body, at);
	loft(shape, waist, roof, painted, at);
	const upright = (x: number, z: number, from: number, to: number): [Vector, Vector] => [
		at([x, from, z]),
		at([x, to, z]),
	];
	const sides = near ? 20 : 8;
	// A cupola, and the rim of a hatch.
	shape.tube(upright(-0.55, 0.42, 2.2, 2.5), [0.4, 0.34], body, { sides });
	if (near) {
		shape.tube(upright(-0.55, 0.42, 2.48, 2.56), 0.27, model.open ? HOLE : DARK, { sides });
		for (let k = 0; k < 7; k++) {
			const turn = (k / 7) * 2 * Math.PI;
			const [x, z] = [-0.55 + Math.cos(turn) * 0.34, 0.42 + Math.sin(turn) * 0.34];
			shape.bar(...upright(x, z, 2.42, 2.55), [0.13, 0.07], DARK);
		}
		shape.tube(upright(-0.7, -0.46, 2.24, 2.31), 0.33, body, { sides });
		shape.tube(upright(-0.7, -0.46, 2.3, 2.318), 0.27, HOLE, { sides });
		if (model.open) {
			// Lids that were thrown back.
			const lid = (x: number, z: number, up: number) =>
				shape.bar(at([x, up, z]), at([x - 0.16, up + 0.5, z]), [0.5, 0.05], body, {
					across: [at([0, 0, 1])[0] - at([0, 0, 0])[0], 0, at([0, 0, 1])[2] - at([0, 0, 0])[2]],
				});
			lid(-1.0, -0.46, 2.27);
			lid(-0.92, 0.42, 2.45);
		}
		// Bins and a rack on the back of the turret.
		const box = (x: number, y: number, z: number, size: Vector) =>
			loft(
				shape,
				[
					[1, 1],
					[1, -1],
					[-1, -1],
					[-1, 1],
				].map(
					([a, b]) => [x + (a! * size[0]) / 2, y - size[1] / 2, z + (b! * size[2]) / 2] as const,
				),
				[
					[1, 1],
					[1, -1],
					[-1, -1],
					[-1, 1],
				].map(
					([a, b]) => [x + (a! * size[0]) / 2, y + size[1] / 2, z + (b! * size[2]) / 2] as const,
				),
				painted,
				at,
			);
		box(-1.1, 1.97, 1.32, [1.0, 0.36, 0.3]);
		if (model.holes % 3) box(-0.9, 1.97, -1.34, [1.3, 0.36, 0.28]);
		box(-2.3, 1.98, 0, [0.3, 0.42, 1.5]);
		holes(
			shape,
			some(
				[
					[[0.55, 2.02, 0.62], [0.52, 0, -0.79], [-0.44, 0.84, -0.3], 0.09],
					[[-0.75, 2.02, 1.18], [-0.99, 0, -0.1], [0.05, 0.78, -0.62], 0.13],
					[[-0.4, 2.02, -1.22], [0.99, 0, -0.1], [0.05, 0.78, 0.62], 0.11],
				],
				model.holes,
			),
			body,
			at,
		);
	}
	if (!model.gun) {
		shape.tube([at([1.1, 1.97, 0]), at([1.55, 1.97, 0])], 0.17, HOLE, { sides: 12 });
		return;
	}
	const lift = turned(LARGE.ring, model.traverse, model.raised, [0.9, 1.96, 0]);
	const along = (x: number): Vector => lift([x, 1.96, 0]);
	const round = near ? 16 : 6;
	shape.tube([along(0.9), along(1.95)], [0.24, 0.15], body, { sides: round });
	shape.tube([along(1.6), along(6.4)], [0.115, 0.078], body, { sides: round });
	if (near) {
		// The fume extractor, the joints of its sleeve, and its muzzle.
		shape.tube([along(3.6), along(3.72), along(4.28), along(4.4)], 0.135, body, { sides: round });
		for (const x of [2.5, 3.3, 5.1, 5.9])
			shape.tube([along(x), along(x + 0.05)], 0.12, DARK, { sides: round });
		shape.tube([along(6.32), along(6.42)], 0.095, body, { sides: round });
		shape.tube([along(6.4), along(6.425)], 0.06, HOLE, { sides: 12 });
	}
}

function buildSmall(shape: Shape, model: HulkModel, level: Level): void {
	const near = level === "near";
	const body: Look = { finish: "rust", colour: RUSTS[model.rust]! };
	const painted: Look = { finish: "paint", colour: PAINT };
	// The belly, and the box over it, whose front slopes back to the roof.
	side(
		shape,
		[
			[-2.45, 0.5],
			[-2.3, 0.38],
			[2.0, 0.38],
			[2.5, 0.82],
			[2.5, 1.05],
			[-2.56, 1.05],
		],
		[-0.95, 0.95],
		DARK,
	);
	side(
		shape,
		[
			[-2.6, 0.98],
			[2.58, 0.98],
			[2.55, 1.16],
			[1.5, SMALL.roof],
			[-2.56, SMALL.roof],
		],
		[-1.3, 1.3],
		painted,
	);
	for (const out of [1, -1] as const) {
		runningGear(shape, model, out, body, level);
		shape.bar([-2.5, 1.0, out * 1.3], [2.5, 1.0, out * 1.3], [0.2, 0.035], body);
		if (!near) continue;
		if (model.holes % 2) shape.box([-0.9, 1.45, out * 1.36], [1.3, 0.42, 0.12], body);
		holes(
			shape,
			some(
				[
					[[1.1, 1.42, out * 1.3], [out, 0, 0], [0, 1, 0], 0.15],
					[[-1.9, 1.5, out * 1.3], [out, 0, 0], [0, 1, 0], 0.1],
					[[0.4, 1.66, out * 1.3], [out, 0, 0], [0, 1, 0], 0.08],
				],
				model.holes + (out > 0 ? 3 : 0),
			),
			body,
		);
	}
	const [roof, sides] = [SMALL.roof, near ? 22 : 8];
	// The hatches, and the big round one over the back.
	shape.tube(
		[
			[0.75, roof - 0.05, 0.35],
			[0.75, roof + 0.15, 0.35],
		],
		[0.37, 0.31],
		body,
		{ sides },
	);
	if (!near) return;
	shape.tube(
		[
			[0.75, roof + 0.14, 0.35],
			[0.75, roof + 0.16, 0.35],
		],
		0.24,
		HOLE,
		{ sides },
	);
	shape.tube(
		[
			[1.18, roof - 0.02, -0.62],
			[1.18, roof + 0.05, -0.62],
		],
		0.28,
		body,
		{ sides },
	);
	shape.tube(
		[
			[-0.95, roof - 0.02, 0],
			[-0.95, roof + 0.06, 0],
		],
		0.72,
		body,
		{ sides: 28 },
	);
	shape.tube(
		[
			[-0.95, roof + 0.05, 0],
			[-0.95, roof + 0.066, 0],
		],
		0.62,
		model.open ? HOLE : body,
		{
			sides: 28,
		},
	);
	if (model.open) {
		for (const out of [1, -1]) {
			shape.bar(
				[-0.95, roof + 0.07, out * 0.72],
				[-0.95, roof + 0.3, out * 1.24],
				[1.1, 0.03],
				painted,
				{
					across: [1, 0, 0],
				},
			);
		}
	}
	// The pipe of its exhaust along the roof, louvres on the front, and lamps.
	shape.tube(
		[
			[1.5, roof + 0.03, -1.12],
			[-2.2, roof + 0.03, -1.12],
		],
		0.075,
		DARK,
		{ sides: 10 },
	);
	for (let k = 0; k < 6; k++) {
		const share = 0.18 + k * 0.11;
		const [x, y] = [2.55 - 1.05 * share, 1.16 + 0.7 * share];
		shape.bar([x + 0.01, y + 0.02, -0.95], [x + 0.01, y + 0.02, 0.1], [0.05, 0.05], DARK, {
			across: [1, 0, 0],
		});
	}
	for (const z of [-1.0, 1.0]) {
		shape.tube(
			[
				[2.5, 1.0, z],
				[2.66, 1.0, z],
			],
			0.085,
			DARK,
			{ sides: 10 },
		);
		shape.bar([2.4, 0.6, z * 0.6], [2.62, 0.58, z * 0.6], [0.05, 0.14], body, {
			across: [0, 0, 1],
		});
	}
	// The door at the back, which hangs to one side.
	shape.bar([-2.585, 0.98, 0], [-2.575, 1.68, 0], [1.1, 0.02], model.open ? HOLE : body);
	if (model.open) {
		shape.bar([-2.62, 0.95, 0.58], [-2.62, 1.68, 0.58], [0.05, 0.05], DARK);
		shape.bar([-3.1, 0.93, 0.86], [-3.1, 1.66, 0.86], [1.12, 0.05], painted, {
			across: [0.87, 0, -0.5],
		});
	}
}

const isLarge = (thing: ThingRecord) => wordOf(thing, "variant") === "large";
/** Metres from the ground to its top, as the lidar has it. */
const highOf = (thing: ThingRecord) =>
	(thing.height ?? (isLarge(thing) ? LARGE.top : SMALL.top) * 100) / 100;
const hasTurret = (thing: ThingRecord) => isLarge(thing) && highOf(thing) >= TURRET_FROM;

/** The lidar says which line it lies along, and not which end of it is the front. */
function stance(thing: ThingRecord): Stance {
	const whole = hasTurret(thing) ? LARGE.top : isLarge(thing) ? 1.66 : SMALL.top;
	return {
		turn: chance(thing, 20) < 0.5 ? 180 : 0,
		up: Math.max(-SUNK, Math.min(0, highOf(thing) - whole)),
		lean: [(chance(thing, 21) - 0.5) * 0.06, (chance(thing, 22) - 0.5) * 0.07],
	};
}

const TRACKS: readonly TrackState[] = ["none", "none", "top", "whole"];
/** So few, so that a field of them is not as many draws as there are hulks. */
const LOOKS = 6;

export const hulk = defineForm<HulkModel>({
	classes: ["hulk"],
	near: 90,
	reach: 2400,
	material: "hulk",
	model(thing) {
		const look = Math.floor(chance(thing, 23) * LOOKS);
		const one = { e: look * 977, n: look * 331 };
		const of = (salt: number, most: number) => Math.floor(chance(one, salt) * most);
		const large = isLarge(thing);
		const turret = hasTurret(thing);
		return {
			kind: large ? "large" : "small",
			turret,
			traverse: turret ? choose(one, 30, [0, 0, 4, -14, 38, 170]) : 0,
			raised: turret ? choose(one, 31, [-2, 3, 9, 14]) : 0,
			gun: turret && chance(one, 32) < 0.86,
			tracks: [choose(one, 33, TRACKS), choose(one, 34, TRACKS)],
			gone: [of(35, 64) & of(36, 64) & of(37, 64), of(38, 64) & of(39, 64)],
			open: chance(one, 40) < 0.6,
			skirts: large ? of(41, 256) : 0,
			holes: of(42, 12),
			rust: of(43, RUSTS.length),
		};
	},
	build(model, level) {
		const shape = new Shape();
		(model.kind === "large" ? buildLarge : buildSmall)(shape, model, level);
		return shape.finish();
	},
	stance,
	blocks(thing) {
		const [long, wide] = (isLarge(thing) ? LARGE : SMALL).half;
		const body = { x: [-long, long], z: [-wide, wide] } as const;
		if (!hasTurret(thing)) return [{ ...body, y: [-0.4, isLarge(thing) ? 1.56 : SMALL.roof] }];
		return [
			{ ...body, y: [-0.4, LARGE.deck] },
			{ x: [-1.9, 2.1], y: [LARGE.deck, LARGE.roof], z: [-1.4, 1.4] },
		];
	},
	outline(thing) {
		const [long, wide] = (isLarge(thing) ? LARGE : SMALL).half;
		const top = hasTurret(thing) ? LARGE.top : isLarge(thing) ? 1.6 : SMALL.top;
		return { x: [-long, long], y: [0, top], z: [-wide, wide] };
	},
	describe: (thing) => (isLarge(thing) ? "large tracked hulk" : "small tracked hulk"),
});
