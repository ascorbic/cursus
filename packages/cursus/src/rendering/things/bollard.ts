import type { ThingRecord } from "../../data/vectors.ts";
import { type Block, chance, defineForm, numberOf, wordOf } from "./form.ts";
import { BLACK, CONCRETE, FOOT, roundedFrame, squarePost, WHITE, woodOf } from "./parts.ts";
import { GALVANISED, type Look, Shape } from "./shape.ts";

type Stuff = "timber" | "steel" | "concrete";

const stuffOf = (thing: ThingRecord): Stuff => {
	const known = wordOf(thing, "material");
	if (known === "wood") return "timber";
	if (known === "concrete" || known === "stone") return "concrete";
	if (known) return "steel";
	const luck = chance(thing, 1);
	return luck < 0.5 ? "timber" : luck < 0.85 ? "steel" : "concrete";
};

export const bollard = defineForm<{ of: Stuff; aged: boolean }>({
	classes: ["bollard"],
	near: 28,
	reach: 260,
	model: (thing) => ({ of: stuffOf(thing), aged: chance(thing, 4) < 0.6 }),
	build({ of, aged }, level) {
		const shape = new Shape();
		const sides = level === "near" ? 14 : 6;
		if (of === "timber") {
			squarePost(shape, [0, 0], 0.15, 0.96, woodOf(aged));
			// A band of white near the top is for drivers in the dark.
			shape.box([0, 0.83, 0], [0.156, 0.06, 0.156], WHITE);
		} else if (of === "steel") {
			shape.tube(
				[
					[0, -FOOT, 0],
					[0, 0.94, 0],
				],
				0.057,
				BLACK,
				{ sides },
			);
			shape.tube(
				[
					[0, 0.94, 0],
					[0, 0.985, 0],
				],
				[0.057, 0.03],
				BLACK,
				{ sides },
			);
			shape.tube(
				[
					[0, 0.76, 0],
					[0, 0.84, 0],
				],
				0.0585,
				WHITE,
				{ sides, ends: false },
			);
		} else {
			shape.tube(
				[
					[0, -FOOT, 0],
					[0, 0.9, 0],
				],
				[0.13, 0.11],
				CONCRETE,
				{ sides },
			);
			shape.tube(
				[
					[0, 0.9, 0],
					[0, 0.97, 0],
				],
				[0.11, 0.05],
				CONCRETE,
				{ sides },
			);
		}
		return shape.finish();
	},
	blocks: () => [{ x: [-0.1, 0.1], y: [-FOOT, 0.97], z: [-0.1, 0.1] }],
	outline: () => ({ x: [-0.1, 0.1], y: [0, 0.98], z: [-0.1, 0.1] }),
	describe: (thing) =>
		({ timber: "wooden bollard", steel: "steel bollard", concrete: "concrete bollard" })[
			stuffOf(thing)
		],
});

const PAINTS: Readonly<Record<"zinc" | "blue" | "black", Look>> = {
	zinc: GALVANISED,
	blue: { finish: "paint", colour: [0.06, 0.19, 0.23] },
	black: BLACK,
};

interface Hoops {
	/** How many stand one after another along the path, turn about from each side. */
	count: 1 | 2 | 3;
	/** Decimetres across the path. */
	width: number;
	paint: keyof typeof PAINTS;
	first: 1 | -1;
}

/** Metres from one hoop to the next. */
const APART = 1.5;
const HOOP = { high: 1.05, rod: 0.009, tube: 0.024 } as const;

const countOf = (thing: ThingRecord): Hoops["count"] =>
	({ single: 1, double: 2, triple: 3 } as const)[wordOf(thing, "variant") ?? ""] ?? 2;

/** Where each hoop is: from and to across the path, and how far along it. */
function hoops({ count, width, first }: Omit<Hoops, "paint">): [number, number, number][] {
	const half = width / 20;
	return Array.from({ length: count }, (_, k) => {
		const side = k % 2 === 0 ? first : -first;
		const z = (k - (count - 1) / 2) * APART;
		// Each reaches past the middle, so that nobody rides straight through.
		const [edge, inner] = [side * (half + 0.15), side * -0.08];
		return count === 1 ? [-0.55, 0.55, 0] : [Math.min(edge, inner), Math.max(edge, inner), z];
	});
}

const modelOf = (thing: ThingRecord): Hoops => {
	const luck = chance(thing, 1);
	return {
		count: countOf(thing),
		width: Math.round(Math.min(300, Math.max(120, numberOf(thing, "width", 150))) / 10),
		paint: luck < 0.6 ? "zinc" : luck < 0.8 ? "black" : "blue",
		first: chance(thing, 3) < 0.5 ? 1 : -1,
	};
};

export const cycleBarrier = defineForm<Hoops>({
	classes: ["cycle_barrier"],
	near: 28,
	reach: 260,
	model: modelOf,
	build(model, level) {
		const shape = new Shape();
		const look = PAINTS[model.paint];
		const sides = level === "near" ? 9 : 4;
		for (const [from, to, z] of hoops(model)) {
			const ring = roundedFrame([from, 0.16], [to, HOOP.high], 0.1, level === "near" ? 4 : 1);
			shape.tube(
				ring.map(([x, y]) => [x, y, z]),
				HOOP.tube,
				look,
				{ sides, ends: false },
			);
			for (const x of [from, to])
				shape.tube(
					[
						[x, -FOOT, z],
						[x, 0.3, z],
					],
					HOOP.tube,
					look,
					{ sides },
				);
			const count = Math.round((to - from) / 0.16);
			for (let k = 1; k < count; k++) {
				const x = from + ((to - from) * k) / count;
				shape.tube(
					[
						[x, 0.16, z],
						[x, HOOP.high, z],
					],
					HOOP.rod,
					look,
					{ sides: 5, ends: false },
				);
			}
		}
		return shape.finish();
	},
	blocks: (thing) =>
		hoops(modelOf(thing)).map(([from, to, z]): Block => ({
			x: [from, to],
			y: [0, HOOP.high],
			z: [z - 0.04, z + 0.04],
		})),
	outline(thing) {
		const half = modelOf(thing).width / 20 + 0.15;
		const deep = ((countOf(thing) - 1) * APART) / 2 + 0.1;
		return { x: [-half, half], y: [0, HOOP.high], z: [-deep, deep] };
	},
	describe: () => "cycle barrier",
});
