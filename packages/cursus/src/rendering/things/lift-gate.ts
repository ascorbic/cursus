import type { ThingRecord } from "../../data/vectors.ts";
import { chance, defineForm, numberOf, wordOf } from "./form.ts";
import { addLiftBarrier } from "./lift-barrier.ts";
import { Shape } from "./shape.ts";

interface LiftModel {
	/** Decimetres across the road. */
	width: number;
	/** Two that meet in the middle. */
	double: boolean;
}

const widthOf = (thing: ThingRecord) => numberOf(thing, "width", 470) / 100;

export const liftGate = defineForm<LiftModel>({
	classes: ["lift_gate"],
	near: 45,
	reach: 700,
	model: (thing) => ({
		width: Math.round(widthOf(thing) * 10),
		double: wordOf(thing, "variant") === "double",
	}),
	build({ width, double }, level) {
		const shape = new Shape();
		const wide = width / 10;
		if (double) {
			for (const [turn, x] of [
				[0, -wide / 4],
				[180, wide / 4],
			] as const) {
				const arm = new Shape();
				addLiftBarrier(arm, wide / 2, level);
				shape.include(arm, turn, [x, 0, 0]);
			}
		} else {
			addLiftBarrier(shape, wide, level);
		}
		return shape.finish();
	},
	// Either end may have the post.
	stance: (thing) => ({ turn: chance(thing, 3) < 0.5 ? 0 : 180 }),
	blocks(thing) {
		// Where a way goes through, whoever is on it lifts the pole.
		if (wordOf(thing, "through")) return [];
		const half = widthOf(thing) / 2;
		return [{ x: [-half, half], y: [0, 1.1], z: [-0.1, 0.15] }];
	},
	outline(thing) {
		const half = widthOf(thing) / 2 + 0.3;
		return { x: [-half, half], y: [0, 1.2], z: [-0.2, 0.2] };
	},
	describe: (thing) =>
		wordOf(thing, "variant") === "swing" ? "swinging pole barrier" : "lifting pole barrier",
});
