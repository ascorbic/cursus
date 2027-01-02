import type { ThingRecord } from "../../data/vectors.ts";
import { type Block, chance, defineForm, numberOf, type Stance, wordOf } from "./form.ts";
import { addPlate } from "./lattice.ts";
import { leanOfPole } from "./pole-lean.ts";
import { layoutOf, POWER_LAYOUTS, type PowerLayoutName } from "./power-layouts.ts";
import { type Look, Shape, type Vector } from "./shape.ts";

interface PoleModel {
	telephone: boolean;
	/** What it holds. A pole with no line mapped has a bare top. */
	carries: PowerLayoutName | undefined;
	/** Decimetres to its top. */
	height: number;
	twin: boolean;
	transformer: boolean;
	/** Degrees clockwise from the line to another that turns off, and to its stay, in tens. */
	branch: number | undefined;
	stay: number | undefined;
	/** How dark its timber is, of four. */
	tone: number;
}

/** Metres that a pole goes on below the ground. */
const FOOT = 1.2;
/** Metres from the line to each pole of a pair. */
const APART = 0.72;
/** A second line is held this far below the first: as `under` in the pipeline's `power.py`. */
const UNDER = 0.9;

/** Creosote, which the weather turns from brown to grey. */
const TONES: readonly Look[] = [
	{ finish: "timber", colour: [0.2, 0.17, 0.135] },
	{ finish: "timber", colour: [0.235, 0.215, 0.185] },
	{ finish: "timber", colour: [0.155, 0.115, 0.08] },
	{ finish: "timber", colour: [0.265, 0.25, 0.22] },
];
const IRON: Look = { finish: "galvanised", colour: [0.2, 0.21, 0.21] };
const PORCELAIN: Look = { finish: "plain", colour: [0.075, 0.042, 0.032] };
const WARNING: Look = { finish: "plain", colour: [0.72, 0.5, 0.02] };
const NUMBER: Look = { finish: "plain", colour: [0.62, 0.62, 0.58] };
const TANK: Look = { finish: "paint", colour: [0.21, 0.235, 0.225] };
const SLEEVE: Look = { finish: "plain", colour: [0.62, 0.52, 0.05] };
const BLACK: Look = { finish: "plain", colour: [0.02, 0.02, 0.022] };

const heightOf = (thing: ThingRecord) =>
	(thing.height ?? POWER_LAYOUTS[layoutOf(wordOf(thing, "carries")) ?? "11"].height * 100) / 100;

/** Tens of degrees from the way that a thing faces to a bearing in tenths of a degree. */
function bearingFrom(thing: ThingRecord, name: string): number | undefined {
	const bearing = numberOf(thing, name, Number.NaN);
	if (Number.isNaN(bearing)) return undefined;
	return (Math.round((bearing - (thing.facing ?? 0)) / 100) + 72) % 36;
}

/** A standing insulator with a few sheds, from the top of an arm to the wire. */
function addPin(shape: Shape, [x, y, z]: Vector, high: number, whole: boolean): void {
	if (!whole) {
		shape.bar([x, y, z], [x, y + high, z], [0.07, 0.07], PORCELAIN, { ends: false });
		return;
	}
	shape.tube(
		[
			[x, y - 0.05, z],
			[x, y + high, z],
		],
		0.022,
		PORCELAIN,
		{ sides: 6 },
	);
	const sheds = high > 0.28 ? 4 : 2;
	for (let k = 0; k < sheds; k++) {
		const at = y + (high * (k + 0.75)) / (sheds + 0.5);
		shape.tube(
			[
				[x, at - 0.03, z],
				[x, at + 0.02, z],
			],
			[0.068, 0.03],
			PORCELAIN,
			{ sides: 8 },
		);
	}
}

/** What holds the wires of a line: steel arms across it, with an insulator for each. */
function addArms(
	shape: Shape,
	carries: PowerLayoutName,
	top: number,
	turn: (place: Vector) => Vector,
	whole: boolean,
): void {
	const { tips, string } = POWER_LAYOUTS[carries];
	const thin = { ends: whole };
	if (carries === "low") {
		// A hook, with the clamp that the cable lies in.
		const [, below] = tips[0]!;
		shape.bar(
			turn([0, top - below + 0.06, -0.16]),
			turn([0, top - below, 0.03]),
			[0.03, 0.03],
			IRON,
		);
		return;
	}
	for (const below of new Set(tips.map(([, each]) => each))) {
		const row = tips.filter(([, each]) => each === below);
		const widest = Math.max(...row.map(([across]) => Math.abs(across)));
		const y = top - below;
		if (widest > 0) {
			const end = widest + 0.12;
			shape.bar(turn([0.11, y - 0.05, -end]), turn([0.11, y - 0.05, end]), [0.1, 0.055], IRON, {
				...thin,
				across: [0, 1, 0],
			});
			if (whole) {
				for (const side of [-1, 1]) {
					shape.bar(
						turn([0.1, y - 0.52, side * 0.1]),
						turn([0.1, y - 0.08, side * widest * 0.62]),
						[0.04, 0.008],
						IRON,
						thin,
					);
				}
			}
		}
		for (const [across] of row) {
			const at: Vector = widest > 0 ? [0.11, y, across] : [0, y, 0];
			addPin(shape, turn(at), -string, whole);
		}
	}
}

/** The tank of a transformer on a shelf, with the wires that come down to it. */
function addTransformer(shape: Shape, top: number, whole: boolean): void {
	const at = Math.max(3.4, top - 4.2);
	shape.box([0.42, at + 0.48, 0], [0.56, 0.92, 0.82], TANK);
	shape.bar([0.42, at - 0.03, -APART], [0.42, at - 0.03, APART], [0.12, 0.08], IRON);
	if (!whole) return;
	// Fins down both sides, that it cools by.
	for (let k = 0; k < 7; k++) {
		const z = -0.33 + k * 0.11;
		shape.box([0.75, at + 0.5, z], [0.12, 0.66, 0.018], TANK);
	}
	shape.box([0.42, at + 0.96, 0], [0.62, 0.04, 0.88], TANK);
	for (const z of [-0.26, 0, 0.26]) {
		addPin(shape, [0.42, at + 1.0, z], 0.26, true);
		shape.tube(
			[
				[0.42, at + 1.24, z],
				[0.3, at + 1.9, z * 1.5],
				[0.14, top - 0.35, z * 2.6],
			],
			0.007,
			BLACK,
			{ sides: 4, ends: false },
		);
	}
	// Cables go down the pole from it to the ground.
	shape.tube(
		[
			[0.42, at + 0.1, 0.42],
			[0.2, at - 0.5, 0.2],
			[0.16, at - 1, 0.08],
			[0.17, -0.3, 0.08],
		],
		0.026,
		BLACK,
		{ sides: 5, ends: false },
	);
}

function addStay(shape: Shape, top: number, tens: number, whole: boolean): void {
	const turn = (tens * Math.PI) / 18;
	const [x, z] = [Math.cos(turn), Math.sin(turn)];
	const from = top - 1.05;
	const out = from * 0.52;
	// On past the ground, which may fall away from the pole.
	const along = (share: number): Vector => [x * out * share, from * (1 - share), z * out * share];
	shape.tube([along(0), along(1.14)], 0.0055, IRON, { sides: whole ? 5 : 3, ends: false });
	if (!whole) return;
	const [low, high] = [along(0.99), along(0.72)];
	shape.tube([low, high], 0.019, SLEEVE, { sides: 7 });
	shape.tube([along(0.36), along(0.4)], 0.04, PORCELAIN, { sides: 7 });
}

export const pole = defineForm<PoleModel>({
	classes: ["power_pole", "telephone_pole"],
	near: 75,
	reach: 1500,
	material: "lattice",
	model(thing) {
		const telephone = thing.class === "telephone_pole";
		const carries = layoutOf(wordOf(thing, "carries"));
		return {
			telephone,
			carries: carries === "400" || carries === "132" ? "33x2" : carries,
			height: Math.round(heightOf(thing) * 10),
			twin: wordOf(thing, "variant") === "twin",
			transformer: thing.attrs["transformer"] === true,
			branch: bearingFrom(thing, "branch"),
			stay: bearingFrom(thing, "stay"),
			tone: telephone ? 2 : Math.floor(chance(thing, 1) * 4),
		};
	},
	build(model, level) {
		const shape = new Shape();
		const whole = level === "near";
		const top = model.height / 10;
		const wood = TONES[model.tone]!;
		const heavy = model.carries?.startsWith("33") ? 1.2 : model.telephone ? 0.88 : 1;
		const poles = model.twin ? [-APART, APART] : [0];
		for (const z of poles) {
			shape.tube(
				[
					[0, -FOOT, z],
					[0, top - 0.02, z],
				],
				[0.145 * heavy, 0.098 * heavy],
				wood,
				{ sides: whole ? 14 : 5 },
			);
		}
		const straight = (place: Vector) => place;
		if (model.twin && whole) {
			for (const y of [2.1, top - 1.9]) {
				shape.bar([0.13, y, -APART], [0.13, y, APART], [0.09, 0.05], IRON, { across: [0, 1, 0] });
			}
		}
		if (model.carries) addArms(shape, model.carries, top, straight, whole);
		if (model.twin && model.carries === "11") {
			// What stands on the top of one pole has nothing under it between two.
			shape.bar([0.11, top - 0.3, 0], [0, top, 0], [0.07, 0.05], IRON, { ends: whole });
		}
		if (model.branch !== undefined && model.carries) {
			const turn = (model.branch * Math.PI) / 18;
			const [cosine, sine] = [Math.cos(turn), Math.sin(turn)];
			const kind = model.carries === "33x2" ? "33" : model.carries;
			addArms(
				shape,
				kind,
				top - UNDER,
				([x, y, z]) => [x * cosine - z * sine, y, x * sine + z * cosine],
				whole,
			);
		}
		if (model.transformer) addTransformer(shape, top, whole);
		if (model.stay !== undefined) addStay(shape, top, model.stay, whole);
		if (!whole) return shape.finish();
		const front = poles.at(-1)!;
		const thick = (y: number) => (0.145 - (0.047 * (y + FOOT)) / (top + FOOT)) * heavy;
		if (model.telephone) {
			// Steps for climbing, left and right in turn, from above where anyone could reach them.
			for (let y = 2.9, side = 1; y < top - 0.9; y += 0.38, side = -side) {
				shape.tube(
					[
						[0, y, side * thick(y) * 0.8],
						[0, y, side * (thick(y) + 0.13)],
						[0, y + 0.03, side * (thick(y) + 0.135)],
					],
					0.008,
					IRON,
					{ sides: 5 },
				);
			}
			// The box where the wires of houses are joined, and the ring that they go out from.
			shape.box([thick(top - 0.8) + 0.06, top - 0.8, 0], [0.11, 0.34, 0.2], BLACK);
			shape.tube(
				Array.from({ length: 9 }, (_, k): Vector => {
					const turn = (k * Math.PI) / 4;
					return [Math.cos(turn) * 0.15, top - 0.22, Math.sin(turn) * 0.15];
				}),
				0.009,
				IRON,
				{ sides: 5, ends: false },
			);
			addPlate(shape, [thick(1.6) + 0.006, 1.6, 0], [0.12, 0.09], 1, NUMBER);
			return shape.finish();
		}
		// What everyone is warned by, and the number of the pole.
		for (const way of [-1, 1] as const) {
			addPlate(shape, [way * (thick(2.6) + 0.006), 2.6, front], [0.27, 0.17], way, WARNING);
		}
		addPlate(shape, [thick(2.2) + 0.006, 2.2, front], [0.09, 0.13], 1, NUMBER);
		if (model.transformer || model.twin) {
			for (const z of poles) {
				for (const y of [3.0, 3.12]) {
					const wide = thick(y) + 0.14;
					shape.tube(
						Array.from({ length: 9 }, (_, k): Vector => {
							const turn = (k * Math.PI) / 4;
							return [Math.cos(turn) * wide, y, z + Math.sin(turn) * wide];
						}),
						0.008,
						IRON,
						{ sides: 4, ends: false },
					);
				}
			}
		}
		return shape.finish();
	},
	stance(thing): Stance {
		const [east, north] = leanOfPole(thing.e, thing.n);
		const turn = ((thing.facing ?? 0) * Math.PI) / 1800;
		const [sine, cosine] = [Math.sin(turn), Math.cos(turn)];
		// Along x of the model, which is the way that it faces, and along z, which is to the right of it.
		return { lean: [east * sine + north * cosine, east * cosine - north * sine] };
	},
	blocks(thing): readonly Block[] {
		const poles = wordOf(thing, "variant") === "twin" ? [-APART, APART] : [0];
		return poles.map((z) => ({ x: [-0.15, 0.15], y: [-1, 3], z: [z - 0.15, z + 0.15] }));
	},
	outline(thing) {
		const wide = wordOf(thing, "variant") === "twin" ? APART + 0.15 : 0.16;
		return { x: [-0.16, 0.16], y: [0, heightOf(thing)], z: [-wide, wide] };
	},
	describe(thing) {
		if (thing.class === "telephone_pole") return "telephone pole";
		const layout = layoutOf(wordOf(thing, "carries"));
		const voltage = layout ? ` for ${POWER_LAYOUTS[layout].name}` : "";
		const transformer = thing.attrs["transformer"] === true ? ", with a transformer" : "";
		return `electricity pole${voltage}${transformer}`;
	},
});
