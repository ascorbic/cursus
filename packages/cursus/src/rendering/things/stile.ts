import type { ThingRecord } from "../../data/vectors.ts";
import { chance, defineForm, numberOf, wordOf } from "./form.ts";
import { levelled } from "./gate.ts";
import { FOOT, shaded, squarePost, woodOf } from "./parts.ts";
import { type Look, Shape } from "./shape.ts";

interface StileModel {
	sort: "step" | "ladder" | "squeeze";
	width: number;
	aged: boolean;
	stone: boolean;
	/** Which end has the tall post to hold on to. */
	hand: 1 | -1;
}

const STONE: Look = { finish: "stone", colour: [0.37, 0.35, 0.3] };

const sortOf = (thing: ThingRecord): StileModel["sort"] => {
	const known = wordOf(thing, "variant");
	return known === "ladder" || known === "squeeze" ? known : "step";
};

/** A plank to tread on, across the fence, on two short legs. */
function addStep(shape: Shape, x: number, y: number, wood: Look): void {
	shape.bar([x, y, -0.48], [x, y, 0.48], [0.045, 0.2], wood, { across: [0, 1, 0] });
	for (const z of [-0.36, 0.36]) {
		shape.bar([x, -0.5, z], [x, y - 0.02, z], [0.1, 0.1], shaded(wood, 0.85));
	}
}

export const stile = defineForm<StileModel>({
	classes: ["stile"],
	near: 30,
	reach: 420,
	model: (thing) => ({
		sort: sortOf(thing),
		width: Math.round(numberOf(thing, "width", 120) / 10),
		aged: chance(thing, 4) < 0.75,
		stone: wordOf(thing, "material") === "stone",
		hand: chance(thing, 3) < 0.5 ? 1 : -1,
	}),
	build({ sort, width, aged, stone, hand }) {
		const shape = new Shape();
		const half = width / 20;
		const wood = woodOf(aged);
		if (sort === "ladder") {
			// Up one side of a wall and down the other.
			for (const side of [-1, 1]) {
				for (const x of [-0.3, 0.3]) {
					shape.bar([x, -0.3, side * 0.95], [x, 1.5, side * 0.12], [0.1, 0.045], wood, {
						across: [0, 0, 1],
					});
				}
				for (let k = 1; k <= 5; k++) {
					const y = k * 0.27;
					const z = side * (0.95 - ((y + 0.3) / 1.8) * 0.83);
					shape.bar([-0.3, y, z], [0.3, y, z], [0.035, 0.12], wood, { across: [0, 1, 0] });
				}
			}
			shape.bar([-0.34, 1.5, 0], [0.34, 1.5, 0], [0.04, 0.3], wood, { across: [0, 1, 0] });
			shape.bar([hand * 0.33, 0.2, 0.3], [hand * 0.33, 2.2, 0.1], [0.07, 0.07], wood);
			return shape.finish();
		}
		if (sort === "squeeze") {
			// Two posts that lean apart, with room for legs and none for a sheep.
			const look = stone ? STONE : wood;
			for (const side of [-1, 1]) {
				shape.bar([side * 0.15, -FOOT, 0], [side * 0.25, 1.15, 0], [0.17, 0.17], look);
				if (half > 0.35) {
					for (const y of [0.4, 0.75, 1.05]) {
						shape.bar([side * 0.25, y, 0], [side * half, y, 0], [0.09, 0.04], wood, {
							across: [0, 1, 0],
						});
					}
				}
			}
			return shape.finish();
		}
		for (const side of [-1, 1]) {
			squarePost(shape, [side * (half - 0.03), 0], 0.12, side === hand ? 1.55 : 1.16, wood);
		}
		for (const [y, tall] of [
			[0.5, 0.1],
			[0.98, 0.11],
		] as const) {
			shape.bar([-half, y, 0.0], [half, y, 0], [tall, 0.045], shaded(wood, 0.95), {
				across: [0, 1, 0],
			});
		}
		addStep(shape, hand * half * 0.38, 0.26, wood);
		addStep(shape, -hand * half * 0.12, 0.56, wood);
		return shape.finish();
	},
	stance: levelled,
	outline(thing) {
		const half = numberOf(thing, "width", 120) / 200;
		return { x: [-half, half], y: [0, 1.3], z: [-0.3, 0.3] };
	},
	describe: (thing) =>
		({ step: "stile", ladder: "ladder stile", squeeze: "squeeze stile" })[sortOf(thing)],
});
