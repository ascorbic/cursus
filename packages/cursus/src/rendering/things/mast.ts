import type { ThingRecord } from "../../data/vectors.ts";
import { type Block, chance, defineForm, wordOf } from "./form.ts";
import { addLattice, halfAt, panelsOf, type Taper } from "./lattice.ts";
import { type Look, Shape, type Vector } from "./shape.ts";

interface MastModel {
	kind: "lattice" | "pole" | "lighting" | "water";
	/** Decimetres to its top. */
	height: number;
	/** How many dishes it has, for links to other masts. */
	dishes: number;
}

const STEEL: Look = { finish: "galvanised", colour: [0.27, 0.28, 0.28] };
const PANEL: Look = { finish: "plain", colour: [0.52, 0.53, 0.52] };
const DARK: Look = { finish: "plain", colour: [0.05, 0.052, 0.055] };
const CONCRETE: Look = { finish: "concrete", colour: [0.36, 0.35, 0.32] };
const LAMP: Look = { finish: "plain", colour: [0.42, 0.44, 0.45] };
/** Metres from which a mast is a lattice, if nobody has said what it is. */
const LATTICE_FROM = 17;

const heightOf = (thing: ThingRecord) => (thing.height ?? 1500) / 100;

function kindOf(thing: ThingRecord): MastModel["kind"] {
	const known = wordOf(thing, "variant");
	if (known === "lattice" || known === "pole" || known === "lighting" || known === "water")
		return known;
	return thing.class === "tower" || heightOf(thing) >= LATTICE_FROM ? "lattice" : "pole";
}

function taperOf(top: number): Taper {
	// Those for telephones are slender, and the tall old ones spread.
	const foot = top > 30 ? top * 0.055 : Math.max(0.6, top * 0.034);
	return [
		[0, foot],
		[top * 0.72, Math.max(0.42, foot * 0.36)],
		[top - 1.2, 0.4],
	];
}

/** Three sectors of tall aerials on a frame around the top. */
function addAerials(shape: Shape, top: number, whole: boolean): void {
	for (let sector = 0; sector < 3; sector++) {
		const middle = (sector * 2 * Math.PI) / 3 + 0.4;
		for (const aside of whole ? [-0.34, 0.34] : [0]) {
			const turn = middle + aside;
			const [x, z] = [Math.cos(turn), Math.sin(turn)];
			const at: Vector = [x * 1.0, top - 1.15, z * 1.0];
			shape.bar(
				[at[0], at[1] - 1, at[2]],
				[at[0], at[1] + 1, at[2]],
				[whole ? 0.28 : 0.6, 0.13],
				PANEL,
				{ across: [-z, 0, x] },
			);
			if (!whole) continue;
			for (const y of [top - 1.9, top - 0.45]) {
				shape.tube(
					[
						[x * 0.3, y, z * 0.3],
						[x * 0.95, y, z * 0.95],
					],
					0.03,
					STEEL,
					{ sides: 5 },
				);
			}
			shape.box([x * 0.72, top - 2.5, z * 0.72], [0.18, 0.42, 0.18], DARK);
		}
	}
}

/** A dish with a cover over it, like a drum on its side. */
function addDish(
	shape: Shape,
	y: number,
	out: number,
	turn: number,
	radius: number,
	whole: boolean,
) {
	const [x, z] = [Math.cos(turn), Math.sin(turn)];
	shape.tube(
		[
			[x * out, y, z * out],
			[x * (out + radius * 0.75), y, z * (out + radius * 0.75)],
		],
		radius,
		PANEL,
		{ sides: whole ? 16 : 6 },
	);
}

export const mast = defineForm<MastModel>({
	classes: ["mast", "tower"],
	near: 260,
	reach: 4000,
	material: "lattice",
	model(thing) {
		const kind = kindOf(thing);
		return {
			kind,
			height: Math.round(heightOf(thing) * 10),
			dishes: kind === "lattice" ? 1 + Math.floor(chance(thing, 1) * 4) : 0,
		};
	},
	build({ kind, height, dishes }, level) {
		const shape = new Shape();
		const whole = level === "near";
		const top = height / 10;
		if (kind === "water") {
			// A round tank on legs around a pipe.
			const [deep, wide] = [Math.min(6, top * 0.34), Math.min(5, top * 0.28)];
			const floor = top - deep;
			const sides = whole ? 28 : 12;
			shape.tube(
				[
					[0, floor, 0],
					[0, top - 0.5, 0],
				],
				wide,
				CONCRETE,
				{ sides },
			);
			shape.tube(
				[
					[0, top - 0.5, 0],
					[0, top, 0],
				],
				[wide, wide * 0.25],
				CONCRETE,
				{ sides },
			);
			for (let k = 0; k < 8; k++) {
				const turn = (k * Math.PI) / 4;
				const [x, z] = [Math.cos(turn) * wide * 0.86, Math.sin(turn) * wide * 0.86];
				shape.bar([x, -1, z], [x, floor, z], [0.42, 0.42], CONCRETE, { ends: false });
			}
			shape.tube(
				[
					[0, -1, 0],
					[0, floor, 0],
				],
				0.7,
				CONCRETE,
				{ sides: 10, ends: false },
			);
			return shape.finish();
		}
		if (kind !== "lattice") {
			const sides = whole ? 16 : 5;
			shape.tube(
				[
					[0, -1, 0],
					[0, top - (kind === "pole" ? 1.9 : 0), 0],
				],
				kind === "pole" ? [0.3, 0.19] : [0.17, 0.08],
				STEEL,
				{ sides },
			);
			if (kind === "pole") {
				addAerials(shape, top, whole);
				if (whole) {
					shape.tube(
						[
							[0, top - 2, 0],
							[0, top - 0.1, 0],
						],
						0.09,
						STEEL,
					);
				}
				return shape.finish();
			}
			// Floodlights in a row on a bar across the top.
			shape.bar([0, top - 0.1, -1.3], [0, top - 0.1, 1.3], [0.08, 0.08], STEEL);
			for (const z of [-1.1, -0.4, 0.4, 1.1]) {
				for (const way of [-1, 1]) {
					shape.bar([way * 0.1, top + 0.14, z], [way * 0.34, top - 0.02, z], [0.46, 0.34], LAMP);
				}
			}
			return shape.finish();
		}
		const taper = taperOf(top);
		const end = taper.at(-1)![0];
		const size = top > 30 ? 0.12 : 0.075;
		const looks = { leg: size, brace: size * 0.5, look: STEEL };
		const tall = whole ? 0.95 : 2.2;
		addLattice(shape, taper, panelsOf(taper, 0, end, tall), looks, { rails: whole });
		addAerials(shape, top, whole);
		shape.tube(
			[
				[0, end - 0.5, 0],
				[0, top + 0.9, 0],
			],
			0.035,
			STEEL,
			{ sides: 5, ends: false },
		);
		for (let k = 0; k < dishes; k++) {
			const y = top * (0.86 - k * 0.1);
			addDish(shape, y, halfAt(taper, y), 1.1 + k * 2.2, 0.3 + (k % 2) * 0.28, whole);
		}
		const half = halfAt(taper, 0);
		for (const [x, z] of [
			[1, 1],
			[1, -1],
			[-1, -1],
			[-1, 1],
		] as const) {
			shape.box([x * half, -0.5, z * half], [0.7, 1.4, 0.7], CONCRETE);
		}
		if (!whole) return shape.finish();
		// A ladder up the inside, with the cables beside it.
		for (const z of [-0.19, 0.19]) {
			shape.bar([0, 0, z], [0, end, z], [0.045, 0.012], STEEL, { ends: false });
		}
		for (let y = 0.3; y < end; y += top > 30 ? 0.6 : 0.3) {
			shape.bar([0, y, -0.19], [0, y, 0.19], [0.02, 0.02], STEEL, { ends: false });
		}
		shape.bar([0.1, 0, 0.3], [0.1, end, 0.3], [0.16, 0.05], DARK, { ends: false });
		return shape.finish();
	},
	blocks(thing): readonly Block[] {
		const top = heightOf(thing);
		const kind = kindOf(thing);
		const half =
			kind === "lattice" ? taperOf(top)[0]![1] + 0.1 : kind === "water" ? top * 0.25 : 0.3;
		return [{ x: [-half, half], y: [-1, Math.min(top, 6)], z: [-half, half] }];
	},
	outline(thing) {
		const top = heightOf(thing);
		const half = kindOf(thing) === "water" ? top * 0.25 : Math.max(0.6, taperOf(top)[0]![1] * 0.7);
		return { x: [-half, half], y: [0, top], z: [-half, half] };
	},
	describe(thing) {
		const kind = kindOf(thing);
		if (kind === "water") return "water tower";
		if (kind === "lighting") return "mast for floodlights";
		return thing.class === "tower" ? "radio tower" : "radio mast";
	},
});
