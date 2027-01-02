import type { ThingRecord } from "../../data/vectors.ts";
import { defineForm, type Level, numberOf, wordOf } from "./form.ts";
import { type Look, Shape, type Vector } from "./shape.ts";

/**
 * A pillbox, as far as the lidar shows it: a block of concrete with a flat top, about as far across
 * every way. Nothing says what its sides are like, so they are plain.
 */
interface PillboxModel {
	kind: "pillbox";
	/** Decimetres from the middle of one side to that of the other, and to the top. */
	wide: number;
	high: number;
}

const CONCRETE: Look = { finish: "concrete", colour: [0.2, 0.19, 0.165] };
const FOOT = 0.8;
/** Metres that the edge of its top is worn down by. */
const WORN = 0.06;
/** How far across six sides are for a circle with the same area. */
const SIX_SIDES = 0.952;

/** The corners of a hexagon at a height, anticlockwise from above, by half of what it is across. */
const corners = (half: number, y: number): Vector[] =>
	Array.from({ length: 6 }, (_, k) => {
		const turn = -((k + 0.5) * Math.PI) / 3;
		const out = half / Math.cos(Math.PI / 6);
		return [Math.cos(turn) * out, y, Math.sin(turn) * out];
	});

const halfOf = (thing: ThingRecord) =>
	(Math.max(320, numberOf(thing, "width", 520)) / 200) * SIX_SIDES;
const highOf = (thing: ThingRecord) => Math.max(1.2, (thing.height ?? 210) / 100);

/**
 * What shows of a bunker that is beneath the ground: the shaft that led down to it, closed with a
 * concrete obstacle for tanks that stands on it, a pyramid without its point, and a drum of
 * concrete beside it.
 */
interface ShaftModel {
	kind: "shaft";
}

/** Concrete that was limewashed once, most of which has gone. */
const LIMEWASHED: Look = { finish: "concrete", colour: [0.33, 0.325, 0.29] };
/** In metres: sizes along x, up and along z, and how far off the drum is. */
const SHAFT = { size: [1.25, 0.95, 1.05], lid: 0.2 } as const;
const PYRAMID = { foot: 1.12, top: 0.42, high: 1.45 } as const;
const DRUM = { at: [0.5, 2.6], radius: 0.43, high: 0.5 } as const;
const SHAFT_TOP = SHAFT.size[1] + PYRAMID.high;

/** The corners of a square at a height, anticlockwise from above. */
const square = (half: number, y: number): Vector[] => [
	[half, y, half],
	[half, y, -half],
	[-half, y, -half],
	[-half, y, half],
];

function buildShaft(shape: Shape, level: Level): void {
	const [x, y, z] = SHAFT.size;
	const body = y - SHAFT.lid;
	shape.box([0, (body - FOOT) / 2, 0], [x, body + FOOT, z], LIMEWASHED);
	shape.box([0, y - SHAFT.lid / 2, 0], [x + 0.03, SHAFT.lid, z + 0.03], CONCRETE);
	const [foot, top] = [square(PYRAMID.foot / 2, y), square(PYRAMID.top / 2, SHAFT_TOP)];
	// Narrower than the shaft is one way, and as wide as it the other.
	const narrow = ([a, up, b]: Vector): Vector => [a, up, b * Math.min(1, z / PYRAMID.foot)];
	const [low, high] = [foot.map(narrow), top.map(narrow)];
	for (let k = 0; k < 4; k++) {
		const next = (k + 1) % 4;
		shape.face([low[k]!, low[next]!, high[next]!, high[k]!], LIMEWASHED);
	}
	shape.face(high, LIMEWASHED);
	const [a, b] = DRUM.at;
	shape.tube(
		[
			[a, -FOOT, b],
			[a, DRUM.high, b],
		],
		DRUM.radius,
		LIMEWASHED,
		{
			sides: level === "near" ? 24 : 8,
		},
	);
}

const isShaft = (thing: ThingRecord) => wordOf(thing, "variant") === "underground";

export const pillbox = defineForm<PillboxModel | ShaftModel>({
	classes: ["bunker"],
	near: 110,
	reach: 1800,
	material: "concrete",
	model: (thing) =>
		isShaft(thing)
			? { kind: "shaft" }
			: {
					kind: "pillbox",
					wide: Math.round(halfOf(thing) * 20),
					high: Math.round(highOf(thing) * 10),
				},
	build(model, level) {
		const shape = new Shape();
		if (model.kind === "shaft") {
			buildShaft(shape, level);
			return shape.finish();
		}
		const { wide, high } = model;
		const [half, top] = [wide / 20, high / 10];
		const [foot, edge, rim] = [
			corners(half, -FOOT),
			corners(half, top - WORN),
			corners(half - WORN, top),
		];
		for (const [low, up] of [
			[foot, edge],
			[edge, rim],
		] as const) {
			for (let k = 0; k < 6; k++) {
				const next = (k + 1) % 6;
				shape.face([low[k]!, low[next]!, up[next]!, up[k]!], CONCRETE);
			}
		}
		shape.face(rim, CONCRETE);
		return shape.finish();
	},
	blocks(thing) {
		if (isShaft(thing)) {
			const [x, , z] = SHAFT.size;
			const [a, b] = DRUM.at;
			const r = DRUM.radius * 0.9;
			return [
				{ x: [-x / 2, x / 2], y: [-FOOT, SHAFT_TOP], z: [-z / 2, z / 2] },
				{ x: [a - r, a + r], y: [-FOOT, DRUM.high], z: [b - r, b + r] },
			];
		}
		const side = halfOf(thing) * 0.94;
		return [{ x: [-side, side], y: [-FOOT, highOf(thing)], z: [-side, side] }];
	},
	outline(thing) {
		if (isShaft(thing)) {
			const [x, , z] = SHAFT.size;
			return { x: [-x / 2, x / 2], y: [0, SHAFT_TOP], z: [-z / 2, z / 2] };
		}
		const half = halfOf(thing);
		return { x: [-half, half], y: [0, highOf(thing)], z: [-half, half] };
	},
	describe: (thing) => (isShaft(thing) ? "bunker, underground" : "pillbox"),
});
