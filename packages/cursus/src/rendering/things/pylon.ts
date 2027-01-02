import type { ThingRecord } from "../../data/vectors.ts";
import { type Block, defineForm, wordOf } from "./form.ts";
import { addLattice, halfAt, panelsOf, type Taper } from "./lattice.ts";
import { pole } from "./pole.ts";
import { layoutOf, POWER_LAYOUTS } from "./power-layouts.ts";
import { type Look, Shape, type Vector } from "./shape.ts";

interface PylonModel {
	kind: "400" | "132";
	/** Decimetres to its top. */
	height: number;
	/** Whether its insulators lie along the wires, when the wires have them. */
	strain: boolean;
}

interface Design {
	/** Half the width of its body at its lowest arm and at its highest, and how fast it widens below them. */
	waist: number;
	neck: number;
	splay: number;
	/** How much higher the top of an arm is on the body than its bottom. */
	rise: number;
	leg: number;
	brace: number;
	arm: number;
	/** Radius of a disc of an insulator, and metres between the discs that are drawn. */
	disc: number;
	pitch: number;
	foot: number;
}

const DESIGNS: Readonly<Record<PylonModel["kind"], Design>> = {
	"400": {
		waist: 1.35,
		neck: 1.1,
		splay: 0.118,
		rise: 1.75,
		leg: 0.17,
		brace: 0.085,
		arm: 0.1,
		disc: 0.14,
		pitch: 0.29,
		foot: 0.45,
	},
	"132": {
		waist: 1.3,
		neck: 0.7,
		splay: 0.094,
		rise: 1.15,
		leg: 0.12,
		brace: 0.06,
		arm: 0.07,
		disc: 0.127,
		pitch: 0.2,
		foot: 0.32,
	},
};

/** Steel that was dipped in zinc sixty years ago and has been painted since. */
const STEEL: Look = { finish: "galvanised", colour: [0.2, 0.21, 0.205] };
const PORCELAIN: Look = { finish: "plain", colour: [0.085, 0.05, 0.038] };
const CONCRETE: Look = { finish: "concrete", colour: [0.36, 0.35, 0.32] };
const WARNING: Look = { finish: "plain", colour: [0.72, 0.5, 0.02] };
const IRON: Look = { finish: "galvanised", colour: [0.25, 0.26, 0.26] };
/** Metres up to the barbed wire that keeps people off. */
const GUARD = 3.6;

function kindOf(thing: ThingRecord): PylonModel["kind"] {
	const layout = layoutOf(wordOf(thing, "carries"));
	if (layout === "400" || layout === "132") return layout;
	return (thing.height ?? 0) > 3400 ? "400" : "132";
}

/** Some that are mapped as pylons are poles, going by what they carry. */
function isPole(thing: ThingRecord): boolean {
	const layout = layoutOf(wordOf(thing, "carries"));
	return layout !== undefined && layout !== "400" && layout !== "132";
}

const heightOf = (thing: ThingRecord) =>
	(thing.height ?? POWER_LAYOUTS[kindOf(thing)].height * 100) / 100;

function taperOf({ kind, height }: PylonModel): Taper {
	const { waist, neck, splay } = DESIGNS[kind];
	const arms = POWER_LAYOUTS[kind].tips.slice(1).map(([, below]) => below);
	const top = height / 10;
	const [lowest, highest] = [top - Math.max(...arms), top - Math.min(...arms)];
	return [
		[0, waist + splay * lowest],
		[lowest, waist],
		[highest, neck],
		[top, 0.06],
	];
}

/** An arm of three sides: two bars along the bottom and two from above that meet them at its tip. */
function addArm(
	shape: Shape,
	taper: Taper,
	[across, y]: readonly [number, number],
	{ rise, arm }: Design,
	top: number,
	whole: boolean,
): void {
	const side = Math.sign(across);
	const [half, high] = [halfAt(taper, y), Math.min(y + rise, top)];
	const narrow = halfAt(taper, high);
	const tip: Vector = [0, y, across];
	const thin = { ends: false };
	const size = [arm, arm] as const;
	const along = (from: Vector, share: number): Vector => [
		from[0] * (1 - share),
		from[1] + (y - from[1]) * share,
		from[2] + (across - from[2]) * share,
	];
	const bottoms: Vector[] = [];
	const tops: Vector[] = [];
	for (const way of [-1, 1]) {
		const [low, upper]: [Vector, Vector] = [
			[way * half, y, side * half],
			[way * narrow, high, side * narrow],
		];
		shape.bar(low, tip, size, STEEL, thin);
		shape.bar(upper, tip, size, STEEL, thin);
		bottoms.push(low);
		tops.push(upper);
	}
	if (!whole) return;
	const light = [arm * 0.6, arm * 0.35] as const;
	const bays = 4;
	for (let k = 0; k < bays; k++) {
		const [here, next] = [k / bays, (k + 1) / bays];
		for (const way of [0, 1] as const) {
			// Up and down each side of it, and to and fro across its floor.
			shape.bar(along(bottoms[way]!, here), along(tops[way]!, next), light, STEEL, thin);
			if (k > 0) shape.bar(along(bottoms[way]!, here), along(tops[way]!, here), light, STEEL, thin);
		}
		const from = k % 2;
		shape.bar(along(bottoms[from]!, here), along(bottoms[1 - from]!, next), light, STEEL, thin);
	}
}

/** A string of discs that hangs from the tip of an arm, and the clamp that the wire lies in. */
function addString(
	shape: Shape,
	[across, y]: readonly [number, number],
	long: number,
	{ disc, pitch }: Design,
	whole: boolean,
): void {
	if (!whole) {
		shape.tube(
			[
				[0, y, across],
				[0, y - long, across],
			],
			disc * 0.55,
			PORCELAIN,
			{ sides: 4, ends: false },
		);
		return;
	}
	const [from, to] = [y - 0.18, y - long + 0.16];
	shape.tube(
		[
			[0, y, across],
			[0, y - long, across],
		],
		0.022,
		IRON,
		{ sides: 5, ends: false },
	);
	const count = Math.max(2, Math.round((from - to) / pitch));
	for (let k = 0; k < count; k++) {
		const at = from - ((from - to) * (k + 0.5)) / count;
		// Each is a shade over a hollow below it.
		shape.tube(
			[
				[0, at + 0.045, across],
				[0, at - 0.03, across],
			],
			[disc * 0.4, disc],
			PORCELAIN,
			{ sides: 9 },
		);
	}
	shape.bar([-0.22, y - long, across], [0.22, y - long, across], [0.07, 0.07], IRON);
}

export const pylon = defineForm<PylonModel | { pole: unknown }>({
	classes: ["pylon"],
	near: 420,
	reach: 4000,
	material: "lattice",
	model: (thing) =>
		isPole(thing)
			? { pole: pole.model(thing) }
			: {
					kind: kindOf(thing),
					height: Math.round(heightOf(thing) * 10),
					strain: thing.attrs["strain"] === true,
				},
	stance: (thing) => (isPole(thing) ? pole.stance!(thing) : {}),
	build(model, level) {
		if ("pole" in model) return pole.build(model.pole, level);
		const shape = new Shape();
		const whole = level === "near";
		const design = DESIGNS[model.kind];
		const { string, tips } = POWER_LAYOUTS[model.kind];
		const top = model.height / 10;
		const taper = taperOf(model);
		const [lowest, highest] = [taper[1]![0], taper[2]![0]];
		// What takes the pull of a line that turns is built of heavier steel.
		const heavy = model.strain ? 1.25 : 1;
		const looks = { leg: design.leg * heavy, brace: design.brace * heavy, look: STEEL };
		const tall = whole ? 0.92 : 1.9;
		addLattice(shape, taper, panelsOf(taper, 0, lowest, tall), looks, { rails: whole });
		addLattice(
			shape,
			[
				[lowest, design.waist],
				[highest, design.neck],
			],
			panelsOf(taper, lowest, highest, tall * 1.15),
			looks,
		);
		for (const [across, below] of tips.slice(1)) {
			const tip = [across, top - below] as const;
			addArm(shape, taper, tip, design, top, whole);
			if (!model.strain) addString(shape, tip, string, design, whole);
		}
		const half = halfAt(taper, 0);
		if (whole) {
			for (const [x, z] of [
				[1, 1],
				[1, -1],
				[-1, -1],
				[-1, 1],
			] as const) {
				// Legs go on into the ground, which may fall away on one side.
				shape.tube(
					[
						[x * half, -1.6, z * half],
						[x * half, 0.28, z * half],
					],
					[design.foot * 1.15, design.foot * 0.8],
					CONCRETE,
					{ sides: 10 },
				);
			}
			for (const up of [0, 0.22, 0.44]) {
				const wide = halfAt(taper, GUARD + up) + 0.18 + up * 0.25;
				const ring: Vector[] = [
					[wide, GUARD + up, wide],
					[wide, GUARD + up, -wide],
					[-wide, GUARD + up, -wide],
					[-wide, GUARD + up, wide],
					[wide, GUARD + up, wide],
				];
				shape.tube(ring, 0.006, IRON, { sides: 3, ends: false });
			}
			const at = halfAt(taper, 2.9) + 0.02;
			for (const way of [-1, 1]) {
				shape.box([way * at, 2.9, at * 0.72], [0.01, 0.42, 0.3], WARNING);
			}
		}
		return shape.finish();
	},
	blocks(thing): readonly Block[] {
		if (isPole(thing)) return pole.blocks!(thing);
		const model = { kind: kindOf(thing), height: heightOf(thing) * 10, strain: false };
		const half = halfAt(taperOf(model), 0);
		const wide = DESIGNS[model.kind].foot;
		return [-1, 1].flatMap((x) =>
			[-1, 1].map((z) => ({
				x: [x * half - wide, x * half + wide] as const,
				y: [-1, 4] as const,
				z: [z * half - wide, z * half + wide] as const,
			})),
		);
	},
	outline(thing) {
		if (isPole(thing)) return pole.outline(thing);
		const kind = kindOf(thing);
		const half = DESIGNS[kind].waist * 1.6;
		return { x: [-half, half], y: [0, heightOf(thing)], z: [-half * 1.5, half * 1.5] };
	},
	describe: (thing) =>
		isPole(thing) ? pole.describe(thing) : `${POWER_LAYOUTS[kindOf(thing)].name} pylon`,
});
