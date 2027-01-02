import type { ThingRecord } from "../../data/vectors.ts";
import { chance, defineForm, wordOf } from "./form.ts";
import { BLACK, CONCRETE, shaded, woodOf } from "./parts.ts";
import { type Look, Shape } from "./shape.ts";

type Sort = "slats" | "planks" | "plain";

interface BenchModel {
	/** `slats` is a garden seat with arms, `planks` has three boards on two legs, and `plain` has no back. */
	sort: Sort;
	of: "wood" | "metal" | "stone";
	aged: boolean;
}

const BROWN: Look = { finish: "timber", colour: [0.16, 0.088, 0.05] };
const STONE: Look = { finish: "stone", colour: [0.38, 0.36, 0.31] };

function sortOf(thing: ThingRecord): Sort {
	if (wordOf(thing, "variant") === "backless") return "plain";
	if (wordOf(thing, "material") === "stone") return "plain";
	return chance(thing, 1) < 0.55 ? "slats" : "planks";
}

const stuffOf = (thing: ThingRecord): BenchModel["of"] => {
	const known = wordOf(thing, "material");
	return known === "metal" ? "metal" : known === "stone" || known === "concrete" ? "stone" : "wood";
};

/** Half the length of a bench. */
const HALF = 0.76;

export const bench = defineForm<BenchModel>({
	classes: ["bench"],
	near: 30,
	reach: 280,
	model: (thing) => ({ sort: sortOf(thing), of: stuffOf(thing), aged: chance(thing, 4) < 0.65 }),
	build({ sort, of, aged }, level) {
		const shape = new Shape();
		const near = level === "near";
		const look =
			of === "metal"
				? BLACK
				: of === "stone"
					? STONE
					: sort === "planks" && !aged
						? BROWN
						: woodOf(aged);
		// Boards lie along z, on edge or flat.
		const flat = (x: number, y: number, wide: number, thick: number, half = HALF, of = look) =>
			shape.bar([x, y, -half], [x, y, half], [thick, wide], of, { across: [0, 1, 0] });
		if (of === "stone") {
			flat(0, 0.43, 0.42, 0.09);
			for (const z of [-0.5, 0.5]) shape.box([0, 0.12, z], [0.34, 0.54, 0.14], look);
			return shape.finish();
		}
		if (sort === "slats") {
			const ends = [-HALF + 0.03, HALF - 0.03];
			for (const z of ends) {
				shape.bar([0.24, -0.3, z], [0.24, 0.62, z], [0.06, 0.06], look);
				shape.bar([-0.24, -0.3, z], [-0.33, 0.92, z], [0.06, 0.06], look);
				shape.bar([0.3, 0.64, z], [-0.3, 0.64, z], [0.03, 0.07], look, { across: [0, 1, 0] });
				shape.bar([0.24, 0.38, z], [-0.25, 0.36, z], [0.07, 0.035], look, { across: [0, 1, 0] });
			}
			for (let k = 0; k < 6; k++)
				flat(
					0.23 - k * 0.087,
					0.425 - k * 0.004,
					0.066,
					0.02,
					HALF,
					shaded(look, 0.93 + 0.05 * (k % 3)),
				);
			flat(-0.325, 0.88, 0.035, 0.07);
			flat(-0.275, 0.5, 0.03, 0.05);
			const count = near ? 15 : 7;
			for (let k = 1; k < count; k++) {
				const z = -HALF + (HALF * 2 * k) / count;
				shape.bar([-0.275, 0.5, z], [-0.322, 0.87, z], [near ? 0.05 : 0.1, 0.016], look, {
					ends: false,
				});
			}
		} else {
			for (const z of [-0.5, 0.5]) {
				const leg = of === "metal" ? BLACK : near ? CONCRETE : look;
				shape.box([0, 0.06, z], [0.36, 0.66, 0.09], leg);
				if (sort === "planks") shape.bar([-0.16, 0.36, z], [-0.33, 0.86, z], [0.08, 0.05], leg);
			}
			for (const x of [0.14, -0.03, -0.2])
				flat(x + 0.02, 0.415, 0.15, 0.045, HALF, shaded(look, 1 - x * 0.3));
			if (sort === "planks") {
				for (const y of [0.56, 0.75]) {
					const x = -0.16 - ((y - 0.36) / 0.5) * 0.17 + 0.045;
					shape.bar([x, y, -HALF], [x, y, HALF], [0.14, 0.04], look, { across: [0, 1, 0] });
				}
			}
		}
		return shape.finish();
	},
	blocks: (thing) => [
		{ x: [-0.33, 0.28], y: [-0.2, sortOf(thing) === "plain" ? 0.46 : 0.9], z: [-HALF, HALF] },
	],
	outline: () => ({ x: [-0.35, 0.3], y: [0, 0.92], z: [-HALF, HALF] }),
	describe: (thing) =>
		({ wood: "wooden bench", metal: "metal bench", stone: "stone bench" })[stuffOf(thing)],
});

/** A table with a seat along each side, all in one. */
export const picnicTable = defineForm<{ aged: boolean; stone: boolean }>({
	classes: ["picnic_table"],
	near: 30,
	reach: 300,
	model: (thing) => ({ aged: chance(thing, 4) < 0.6, stone: stuffOf(thing) === "stone" }),
	build({ aged, stone }) {
		const shape = new Shape();
		const look = stone ? CONCRETE : woodOf(aged);
		const flat = (x: number, y: number, wide: number, tone: number) =>
			shape.bar([x, y, -0.9], [x, y, 0.9], [0.042, wide], shaded(look, tone), {
				across: [0, 1, 0],
			});
		for (const [k, x] of [-0.3, -0.15, 0, 0.15, 0.3].entries())
			flat(x, 0.74, 0.142, 0.92 + 0.05 * (k % 3));
		for (const side of [-1, 1]) {
			flat(side * 0.64, 0.45, 0.14, 0.95);
			flat(side * 0.79, 0.45, 0.14, 1.02);
			for (const z of [-0.62, 0.62]) {
				shape.bar(
					[side * 0.74, -0.1, z + side * 0.022],
					[side * 0.24, 0.72, z + side * 0.022],
					[0.1, 0.04],
					look,
					{
						across: [1, 0, 0],
					},
				);
			}
		}
		for (const z of [-0.62, 0.62]) {
			shape.bar([-0.85, 0.4, z], [0.85, 0.4, z], [0.1, 0.04], look, { across: [0, 1, 0] });
			shape.bar([-0.34, 0.69, z], [0.34, 0.69, z], [0.08, 0.04], look, { across: [0, 1, 0] });
			shape.bar([0, 0.4, z], [0, 0.71, z * 0.35], [0.08, 0.04], look, { across: [1, 0, 0] });
		}
		return shape.finish();
	},
	blocks: () => [
		{ x: [-0.38, 0.38], y: [-0.1, 0.77], z: [-0.9, 0.9] },
		{ x: [-0.86, 0.86], y: [-0.1, 0.48], z: [-0.9, 0.9] },
	],
	outline: () => ({ x: [-0.86, 0.86], y: [0, 0.77], z: [-0.9, 0.9] }),
	describe: () => "picnic table",
});
