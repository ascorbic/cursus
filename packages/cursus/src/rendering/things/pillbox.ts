import type { ThingRecord } from "../../data/vectors.ts";
import { defineForm, numberOf } from "./form.ts";
import { type Look, Shape, type Vector } from "./shape.ts";

/**
 * A pillbox, as far as the lidar shows it: a block of concrete with a flat top, about as far across
 * every way. Nothing says what its sides are like, so they are plain.
 */
interface PillboxModel {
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

export const pillbox = defineForm<PillboxModel>({
	classes: ["bunker"],
	near: 110,
	reach: 1800,
	material: "concrete",
	model: (thing) => ({
		wide: Math.round(halfOf(thing) * 20),
		high: Math.round(highOf(thing) * 10),
	}),
	build({ wide, high }) {
		const shape = new Shape();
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
		const side = halfOf(thing) * 0.94;
		return [{ x: [-side, side], y: [-FOOT, highOf(thing)], z: [-side, side] }];
	},
	outline(thing) {
		const half = halfOf(thing);
		return { x: [-half, half], y: [0, highOf(thing)], z: [-half, half] };
	},
	describe: () => "pillbox",
});
