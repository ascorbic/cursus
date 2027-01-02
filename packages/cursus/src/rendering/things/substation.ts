import type { ThingRecord } from "../../data/vectors.ts";
import { type Block, defineForm, wordOf } from "./form.ts";
import { type Look, Shape, type Vector } from "./shape.ts";

interface SubstationModel {
	kind: "transformer" | "kiosk";
}

const TANK: Look = { finish: "paint", colour: [0.25, 0.275, 0.265] };
const PORCELAIN: Look = { finish: "plain", colour: [0.085, 0.05, 0.038] };
const CONCRETE: Look = { finish: "concrete", colour: [0.36, 0.35, 0.32] };
const GREEN: Look = { finish: "paint", colour: [0.045, 0.085, 0.05] };
const LID: Look = { finish: "paint", colour: [0.05, 0.095, 0.056] };
const WARNING: Look = { finish: "plain", colour: [0.72, 0.5, 0.02] };
const IRON: Look = { finish: "galvanised", colour: [0.25, 0.26, 0.26] };

const kindOf = (thing: ThingRecord): SubstationModel["kind"] =>
	wordOf(thing, "variant") === "transformer" ? "transformer" : "kiosk";

/** Half the length and half the width of each, and its height. */
const SIZES = { transformer: [2.5, 1.9, 4.3], kiosk: [1.35, 0.95, 2.05] } as const;

function addBushing(shape: Shape, from: Vector, to: Vector, radius: number, whole: boolean): void {
	shape.tube([from, to], radius * 0.6, PORCELAIN, { sides: whole ? 8 : 4 });
	if (!whole) return;
	for (let k = 0; k < 6; k++) {
		const at = (share: number) =>
			from.map((each, n) => each + (to[n]! - each) * share) as unknown as Vector;
		const share = 0.12 + k * 0.14;
		shape.tube([at(share), at(share + 0.05)], [radius, radius * 0.6], PORCELAIN, { sides: 10 });
	}
}

export const substation = defineForm<SubstationModel>({
	classes: ["substation_kit"],
	near: 90,
	reach: 900,
	model: (thing) => ({ kind: kindOf(thing) }),
	build({ kind }, level) {
		const shape = new Shape();
		const whole = level === "near";
		if (kind === "kiosk") {
			const [long, wide, high] = SIZES.kiosk;
			shape.box([0, -0.4, 0], [long * 2 + 0.3, 1.1, wide * 2 + 0.3], CONCRETE);
			shape.box([0, 0.15 + high / 2, 0], [long * 2, high, wide * 2], GREEN);
			shape.box([0, high + 0.2, 0], [long * 2 + 0.16, 0.12, wide * 2 + 0.16], LID);
			if (!whole) return shape.finish();
			for (const side of [-1, 1]) {
				// Two doors on each side, with hinges, a lock and a warning.
				for (const x of [-long / 2, long / 2]) {
					shape.box([x, 1.1, side * (wide + 0.012)], [long - 0.08, high - 0.28, 0.022], LID);
					shape.box([x, 1.5, side * (wide + 0.026)], [0.18, 0.26, 0.006], WARNING);
				}
				shape.box([0.09, 1.1, side * (wide + 0.03)], [0.03, 0.2, 0.03], IRON);
				for (let k = 0; k < 5; k++) {
					shape.box(
						[-long / 2, 0.45 + k * 0.07, side * (wide + 0.028)],
						[long * 0.6, 0.02, 0.014],
						GREEN,
					);
				}
			}
			return shape.finish();
		}
		shape.box([0, -0.35, 0], [6, 1.1, 4.6], CONCRETE);
		shape.box([0, 1.75, 0], [3.4, 2.6, 1.7], TANK);
		shape.box([0, 3.08, 0], [3.6, 0.1, 1.9], TANK);
		// Banks of fins on both sides, which the oil goes round through to cool.
		const fins = whole ? 11 : 3;
		for (const side of [-1, 1]) {
			for (let k = 0; k < fins; k++) {
				const x = -1.35 + (2.7 * k) / (fins - 1);
				shape.box([x, 1.75, side * 1.32], [whole ? 0.06 : 0.5, 2.1, 0.75], TANK);
			}
			if (whole) {
				for (const y of [0.85, 2.65]) {
					shape.tube(
						[
							[-1.4, y, side * 1.02],
							[1.4, y, side * 1.02],
						],
						0.07,
						TANK,
					);
				}
			}
		}
		// The drum above it that takes up the oil as it swells.
		shape.tube(
			[
				[-1.95, 3.75, -0.95],
				[-1.95, 3.75, 0.95],
			],
			0.38,
			TANK,
			{ sides: whole ? 16 : 7 },
		);
		shape.bar([-1.75, 3.1, 0], [-1.95, 3.5, 0], [0.12, 0.12], TANK);
		for (const z of [-0.62, 0, 0.62]) {
			addBushing(shape, [0.9, 3.1, z], [1.15, 4.2, z * 1.35], 0.13, whole);
			addBushing(shape, [-0.5, 3.1, z * 0.7], [-0.55, 3.62, z * 0.8], 0.09, whole);
		}
		if (whole) {
			shape.box([1.85, 1.3, 0.35], [0.3, 1.2, 0.8], TANK);
			shape.box([2.01, 1.45, 0.35], [0.008, 0.3, 0.22], WARNING);
		}
		return shape.finish();
	},
	blocks(thing): readonly Block[] {
		const [long, wide, high] = SIZES[kindOf(thing)];
		return [{ x: [-long, long], y: [-0.5, high], z: [-wide, wide] }];
	},
	outline(thing) {
		const [long, wide, high] = SIZES[kindOf(thing)];
		return { x: [-long, long], y: [0, high], z: [-wide, wide] };
	},
	describe: (thing) =>
		kindOf(thing) === "transformer" ? "transformer in a substation" : "small substation",
});
