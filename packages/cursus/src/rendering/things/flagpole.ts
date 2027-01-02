import type { ThingRecord } from "../../data/vectors.ts";
import { WIND } from "../wind.ts";
import { chance, defineForm, wordOf } from "./form.ts";
import { type Look, Shape, type Vector } from "./shape.ts";

interface FlagpoleModel {
	/** Whether it has the red flag that warns of firing. */
	warns: boolean;
	/** Decimetres. */
	high: number;
}

const STEEL: Look = { finish: "galvanised", colour: [0.27, 0.28, 0.28] };
const WHITE: Look = { finish: "plain", colour: [0.48, 0.48, 0.46] };
const CONCRETE: Look = { finish: "concrete", colour: [0.3, 0.29, 0.26] };
const ROPE: Look = { finish: "plain", colour: [0.5, 0.49, 0.45] };
const RED: Look = { finish: "cloth", colour: [0.27, 0.016, 0.018] };
/** Metres along the flag and down it. */
const FLAG = { long: 1.83, deep: 0.92, below: 0.18 } as const;

const warns = (thing: ThingRecord) => wordOf(thing, "variant") === "warning";
const highOf = (thing: ThingRecord) =>
	thing.height === null
		? warns(thing)
			? 8
			: 6 + Math.round(chance(thing, 50) * 3) * 0.5
		: thing.height / 100;

/** Degrees clockwise from north that a flag streams. */
const DOWNWIND = (Math.atan2(WIND.east, WIND.north) * 180) / Math.PI;

export const flagpole = defineForm<FlagpoleModel>({
	classes: ["flagpole"],
	near: 70,
	reach: 1500,
	material: "flag",
	model: (thing) => ({ warns: warns(thing), high: Math.round(highOf(thing) * 10) }),
	build({ warns: flies, high }, level) {
		const shape = new Shape();
		const near = level === "near";
		const top = high / 10;
		const [sides, look] = [near ? 14 : 5, flies ? STEEL : WHITE];
		// In two lengths, the upper one thinner.
		const step = top * 0.52;
		shape.tube(
			[
				[0, -0.3, 0],
				[0, step, 0],
			],
			[0.057, 0.055],
			look,
			{ sides, ends: false },
		);
		shape.tube(
			[
				[0, step, 0],
				[0, top, 0],
			],
			[0.044, 0.036],
			look,
			{ sides, ends: near },
		);
		if (near) {
			shape.tube(
				[
					[0, -0.3, 0],
					[0, 0.06, 0],
				],
				0.24,
				CONCRETE,
				{ sides: 18 },
			);
			shape.tube(
				[
					[0, step - 0.03, 0],
					[0, step + 0.03, 0],
				],
				[0.062, 0.05],
				look,
				{ sides },
			);
			shape.tube(
				[
					[0, top - 0.01, 0],
					[0, top + 0.03, 0],
					[0, top + 0.07, 0],
				],
				[0.07, 0.045],
				look,
				{ sides },
			);
			// The cleat, and the line that goes up from it and comes down again.
			shape.bar([0.06, 1.18, 0], [0.06, 1.34, 0], [0.03, 0.02], look);
			for (const z of [-0.022, 0.022]) {
				shape.tube(
					[
						[0.07, 1.26, z],
						[0.062, top - 0.05, z],
					],
					0.0035,
					ROPE,
					{ sides: 4, ends: false },
				);
			}
		}
		if (flies) {
			const [across, down] = near ? [16, 7] : [6, 2];
			const [start, head] = [0.07, top - FLAG.below];
			const at = (a: number, d: number): Vector => [
				start + (FLAG.long * a) / across,
				head - (FLAG.deep * d) / down,
				0,
			];
			for (let a = 0; a < across; a++) {
				for (let d = 0; d < down; d++) {
					shape.face([at(a, d + 1), at(a + 1, d + 1), at(a + 1, d), at(a, d)], RED);
				}
			}
		}
		return shape.finish();
	},
	// A thing with no facing has one by chance, which is taken off again here.
	stance: (thing) => ({
		turn: DOWNWIND - (thing.facing === null ? chance(thing, 99) * 360 : thing.facing / 10),
	}),
	blocks: () => [{ x: [-0.06, 0.06], y: [-0.3, 2.2], z: [-0.06, 0.06] }],
	outline: (thing) => ({ x: [-0.14, 0.14], y: [0, highOf(thing)], z: [-0.14, 0.14] }),
	describe: (thing) => (warns(thing) ? "range warning flag" : "flagpole"),
});
