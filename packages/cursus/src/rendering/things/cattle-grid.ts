import { defineForm, numberOf } from "./form.ts";
import { BLACK, CONCRETE, squarePost } from "./parts.ts";
import { GALVANISED, OLD_TIMBER, Shape } from "./shape.ts";

/** Metres along the way, and between its bars. */
const LONG = 2.5;
const EVERY = 0.15;

/** Steel bars over a pit, which hooves will not cross. It lies a few centimetres proud of the road. */
export const cattleGrid = defineForm<{ width: number }>({
	classes: ["cattle_grid"],
	near: 40,
	reach: 260,
	model: (thing) => ({ width: Math.round(numberOf(thing, "width", 400) / 10) }),
	build({ width }, level) {
		const shape = new Shape();
		const half = width / 20;
		const end = LONG / 2;
		shape.box([0, 0.005, 0], [half * 2, 0.02, LONG], BLACK);
		for (const side of [-1, 1]) {
			shape.box([0, 0, side * (end + 0.1)], [half * 2 + 0.3, 0.1, 0.2], CONCRETE);
			shape.box([side * (half + 0.08), 0.03, 0], [0.16, 0.16, LONG + 0.4], CONCRETE);
			// Low rails keep them from walking round it.
			for (const z of [-end, end])
				squarePost(shape, [side * (half + 0.12), z], 0.14, 1.15, OLD_TIMBER);
			for (const y of [0.45, 0.95]) {
				shape.bar(
					[side * (half + 0.12), y, -end],
					[side * (half + 0.12), y, end],
					[0.09, 0.04],
					OLD_TIMBER,
					{
						across: [0, 1, 0],
					},
				);
			}
		}
		const count = Math.round(LONG / (level === "near" ? EVERY : EVERY * 2));
		for (let k = 0; k <= count; k++) {
			const z = -end + (LONG * k) / count;
			shape.bar([-half, 0.035, z], [half, 0.035, z], [0.045, 0.06], GALVANISED, {
				across: [0, 1, 0],
				ends: false,
			});
		}
		return shape.finish();
	},
	outline(thing) {
		const half = numberOf(thing, "width", 400) / 200;
		return { x: [-half, half], y: [0, 0.3], z: [-LONG / 2, LONG / 2] };
	},
	describe: () => "cattle grid",
});
