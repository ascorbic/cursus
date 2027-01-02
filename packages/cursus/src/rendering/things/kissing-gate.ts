import { chance, defineForm, numberOf, wordOf } from "./form.ts";
import { hinged, levelled } from "./gate.ts";
import { FOOT, hinge, squarePost, woodOf } from "./parts.ts";
import { GALVANISED, Shape, type Vector } from "./shape.ts";

/** A gate whose free end swings inside an enclosure, so that there is only ever room for one walker. */
interface KissingModel {
	of: "steel" | "timber";
	/** Decimetres across the gap. */
	width: number;
	/** Which side of the barrier the enclosure is on, and which end it hangs from. */
	side: 1 | -1;
	hung: 1 | -1;
	aged: boolean;
}

const HEIGHT = 1.15;
const DEEP = 1.15;

const isSteel = (thing: Parameters<typeof chance>[0] & Parameters<typeof wordOf>[0]): boolean => {
	const known = wordOf(thing, "material");
	return known ? known !== "wood" : chance(thing, 1) < 0.6;
};

export const kissingGate = defineForm<KissingModel>({
	classes: ["kissing_gate"],
	near: 30,
	reach: 420,
	model: (thing) => ({
		of: isSteel(thing) ? "steel" : "timber",
		width: Math.round(numberOf(thing, "width", 160) / 10),
		side: chance(thing, 2) < 0.5 ? 1 : -1,
		hung: chance(thing, 3) < 0.5 ? 1 : -1,
		aged: chance(thing, 4) < 0.7,
	}),
	build({ of, width, side, hung, aged }, level) {
		const shape = new Shape();
		const near = level === "near";
		const sides = near ? 8 : 4;
		const half = width / 20;
		const wood = woodOf(aged);
		// The fence goes on to the post that the gate hangs from and stops short at the other.
		const hang = half * hung;
		const shut = -half * hung;
		const long = half * 2 - 0.16;
		const put = hinged(hang, -33 * side * hung);
		const heights = near ? [0.1, 0.36, 0.62, 0.88, HEIGHT] : [0.1, 0.62, HEIGHT];
		if (of === "steel") {
			for (const x of [hang, shut]) {
				shape.tube(
					[
						[x, -FOOT, 0],
						[x, 1.25, 0],
					],
					0.03,
					GALVANISED,
					{ sides },
				);
			}
			// Around behind the gate, from one post to past the other.
			const count = near ? 9 : 4;
			const around = Array.from({ length: count + 1 }, (_, k): [number, number] => {
				const turn = (k / count) * Math.PI;
				return [Math.cos(turn) * half, Math.sin(turn) * DEEP * side];
			});
			for (const y of heights) {
				shape.tube(
					around.map(([x, z]): Vector => [x, y, z]),
					0.0165,
					GALVANISED,
					{ sides },
				);
			}
			for (const k of near ? [2, 4, 5, 7] : [2]) {
				const [x, z] = around[k]!;
				shape.tube(
					[
						[x, -0.4, z],
						[x, HEIGHT, z],
					],
					0.0165,
					GALVANISED,
					{ sides },
				);
			}
			for (const y of heights) {
				shape.tube(
					[put([hang - hung * 0.05, y, 0]), put([hang - hung * long, y, 0])],
					0.015,
					GALVANISED,
					{ sides },
				);
			}
			for (const along of [0.05, long]) {
				shape.tube(
					[put([hang - hung * along, 0.1, 0]), put([hang - hung * along, HEIGHT, 0])],
					0.019,
					GALVANISED,
					{ sides },
				);
			}
		} else {
			for (const x of [hang, shut]) squarePost(shape, [x, 0], 0.14, 1.3, wood);
			// Two short fences that meet behind it.
			const back: [number, number] = [-hung * half * 0.15, DEEP * side];
			squarePost(shape, back, 0.11, 1.22, wood);
			for (const x of [hang, shut]) {
				for (const y of [0.3, 0.68, 1.06]) {
					shape.bar([x, y, 0], [back[0], y, back[1]], [0.088, 0.036], wood, { across: [0, 1, 0] });
				}
			}
			for (const share of [0, 0.3, 0.62, 1]) {
				const y = 0.12 + share * 0.98;
				shape.bar(
					put([hang - hung * 0.06, y, 0]),
					put([hang - hung * long, y, 0]),
					[0.08, 0.026],
					wood,
					{
						across: [0, 1, 0],
					},
				);
			}
			for (const along of [0.08, long]) {
				shape.bar(
					put([hang - hung * along, 0.06, 0]),
					put([hang - hung * along, 1.2, 0]),
					[0.07, 0.06],
					wood,
				);
			}
			shape.bar(
				put([hang - hung * 0.1, 0.14, 0.03]),
				put([hang - hung * long, 1.08, 0.03]),
				[0.075, 0.022],
				wood,
				{
					across: [0, 1, 0],
				},
			);
		}
		if (near)
			for (const y of [0.2, 1])
				hinge(shape, put, hang, -hung, y, 0.2, !aged, of === "steel" ? 0.045 : 0.066, 0.03);
		return shape.finish();
	},
	stance: levelled,
	outline(thing) {
		const half = numberOf(thing, "width", 160) / 200;
		return { x: [-half, half], y: [0, 1.3], z: [-0.6, 0.6] };
	},
	describe: (thing) => `${isSteel(thing) ? "steel" : "wooden"} kissing gate`,
});
