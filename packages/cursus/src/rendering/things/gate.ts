import type { ThingRecord } from "../../data/vectors.ts";
import { type Block, chance, defineForm, numberOf, type Stance, wordOf } from "./form.ts";
import {
	type Colour,
	GALVANISED,
	type Look,
	OLD_TIMBER,
	RUST,
	Shape,
	TIMBER,
	type Vector,
} from "./shape.ts";

/** What closes a gap in a barrier, along x, hung between two posts. */
interface GateModel {
	kind: "field" | "bridle" | "hand";
	of: "steel" | "timber";
	/** Decimetres between its posts. */
	width: number;
	/** Two meet in the middle of a gap that is too wide for one. */
	leaves: 1 | 2;
	/** Which post it hangs from. */
	hung: 1 | -1;
	/** Degrees that it stands open. */
	open: number;
	/** Decimetres of rails from each post to the end of the barrier. */
	wing: number;
	aged: boolean;
}

/** Metres that posts go on below the ground, which may fall away to one side. */
const FOOT = 0.75;
/** Metres of gap from which a gate has two leaves. */
const DOUBLE = 4.9;
/** Share of field gates that are steel, of those that stand open and of those left ajar. */
const STEEL = 0.78;
const OPEN = 0.16;
const AJAR = 0.07;

const STEEL_GATE = {
	height: 1.14,
	clear: 0.11,
	/** Heights of its seven rails as shares, which are closer together lower down. */
	rails: [0, 0.1, 0.21, 0.34, 0.5, 0.71, 1],
	frame: 0.021,
	rail: 0.0165,
} as const;
const TIMBER_GATE = {
	height: 1.16,
	clear: 0.09,
	rails: [0, 0.18, 0.37, 0.6, 1],
	/** Across and through: the stiles at each end, the top rail and the others. */
	stile: [0.075, 0.07],
	top: [0.095, 0.06],
	rail: [0.075, 0.024],
} as const;
const HAND_GATE = { height: 1.12, rails: [0, 0.2, 0.42, 0.68, 1] } as const;

const shaded = (look: Look, by: number): Look => ({
	...look,
	colour: look.colour.map((each) => each * by) as unknown as Colour,
});

/** Turns places about an upright line through a hinge. */
function hinged(at: number, degrees: number): (place: Vector) => Vector {
	const turn = (degrees * Math.PI) / 180;
	const [cosine, sine] = [Math.cos(turn), Math.sin(turn)];
	return ([x, y, z]) => [at + (x - at) * cosine - z * sine, y, (x - at) * sine + z * cosine];
}

/** One leaf, from its hinges at `hinge` to its free end at `free`. */
function addLeaf(shape: Shape, model: GateModel, hinge: number, free: number, level: string) {
	const way = Math.sign(free - hinge);
	const put = hinged(hinge, model.open * -way);
	const sides = level === "near" ? 8 : 4;
	const ends = level === "near";
	if (model.of === "steel") {
		const { height, clear, rails, frame, rail } = STEEL_GATE;
		const at = (x: number, share: number) => put([x, clear + height * share, 0]);
		const tube = (path: Vector[], radius: number) =>
			shape.tube(path, radius, GALVANISED, { sides, ends });
		// The frame is one tube with its corners bent.
		const bend = 0.07 * way;
		const low = 0.05;
		const corners: [number, number][] =
			level === "near"
				? [
						[hinge + bend, 0],
						[free - bend, 0],
						[free - bend * 0.3, low * 0.3],
						[free, low],
						[free, 1 - low],
						[free - bend * 0.3, 1 - low * 0.3],
						[free - bend, 1],
						[hinge, 1],
						[hinge, 0],
					]
				: [
						[hinge, 0],
						[free, 0],
						[free, 1],
						[hinge, 1],
						[hinge, 0],
					];
		tube(
			corners.map(([x, share]) => at(x, share)),
			frame,
		);
		for (const share of rails.slice(1, -1)) tube([at(hinge, share), at(free, share)], rail);
		const middle = (hinge + free) / 2;
		const long = Math.abs(free - hinge) > 2.2;
		// Flat straps up the middle, and two braces to the foot of it.
		for (const x of long ? [middle] : []) {
			shape.bar(at(x, 0), at(x, 1), [0.04, 0.012], GALVANISED, { across: [1, 0, 0], ends });
		}
		if (long) {
			tube([at(middle, 0), at(hinge, 1)], rail * 0.8);
			tube([at(middle, 0), at(free, 1)], rail * 0.8);
		}
	} else {
		const { clear, stile, top, rail } = TIMBER_GATE;
		const { height, rails } = model.kind === "field" ? TIMBER_GATE : HAND_GATE;
		const wood = model.aged ? OLD_TIMBER : TIMBER;
		const at = (x: number, share: number, z = 0) => put([x, clear + height * share, z]);
		const upright = { across: [0, 1, 0] as Vector, ends };
		for (const [x, more] of [
			[hinge + way * 0.035, 0.1],
			[free - way * 0.035, 0.04],
		] as const) {
			shape.bar(at(x, -0.04), at(x, 1 + more), stile, wood, { ends });
		}
		for (const [k, share] of rails.entries()) {
			const size = k === rails.length - 1 ? top : rail;
			shape.bar(
				at(hinge, share),
				at(free, share),
				size,
				shaded(wood, 0.92 + 0.04 * (k % 3)),
				upright,
			);
		}
		// A brace up from the foot of the hinges, and another back down from the top.
		const middle = hinge + (free - hinge) * (model.kind === "field" ? 0.52 : 1);
		shape.bar(at(hinge + way * 0.05, 0, 0.026), at(middle, 1, 0.026), rail, wood, upright);
		if (model.kind === "field") {
			shape.bar(at(middle, 1, 0.026), at(free - way * 0.05, 0, 0.026), rail, wood, upright);
		}
	}
	if (level !== "near") return;
	const { height, clear } = STEEL_GATE;
	// Hooks and straps of the hinges, which rust first.
	for (const share of [0.08, 0.9]) {
		const y = clear + height * share;
		shape.tube(
			[
				[hinge - way * 0.09, y - 0.03, 0],
				[hinge, y - 0.03, 0],
				[hinge, y + 0.05, 0],
			],
			0.011,
			RUST,
			{ sides: 6 },
		);
		shape.bar(
			put([hinge - way * 0.01, y, 0]),
			put([hinge + way * 0.3, y, 0]),
			[0.045, 0.085],
			RUST,
			{
				across: [0, 1, 0],
			},
		);
	}
	// The latch, or a chain over the top of the post.
	const y = clear + height * 0.72;
	shape.bar(
		put([free - way * 0.16, y, 0.03]),
		put([free + way * 0.03, y, 0.03]),
		[0.03, 0.012],
		RUST,
		{
			across: [0, 1, 0],
		},
	);
}

/** A post of round or sawn timber, or a steel tube with a cap. */
function addPost(shape: Shape, x: number, { of, kind, aged }: GateModel, level: string): void {
	const sides = level === "near" ? 12 : 5;
	const ends = true;
	if (of === "steel" && !aged) {
		shape.tube(
			[
				[x, -FOOT, 0],
				[x, 1.36, 0],
			],
			0.057,
			GALVANISED,
			{ sides, ends },
		);
		return;
	}
	const wood = aged ? OLD_TIMBER : TIMBER;
	if (kind === "field" && of === "steel") {
		shape.tube(
			[
				[x, -FOOT, 0],
				[x, 1.4, 0],
			],
			[0.088, 0.083],
			wood,
			{ sides, ends },
		);
		return;
	}
	const wide = kind === "field" ? 0.165 : 0.12;
	const high = kind === "field" ? 1.4 : 1.3;
	shape.bar([x, -FOOT, 0], [x, high, 0], [wide, wide], wood, { ends: false });
	// Cut to four slopes, so that the rain runs off.
	const half = wide / 2;
	const top: Look = { ...wood, finish: "endGrain" };
	const corners: Vector[] = [
		[x + half, high, half],
		[x + half, high, -half],
		[x - half, high, -half],
		[x - half, high, half],
	];
	for (const [k, corner] of corners.entries()) {
		shape.face([corner, corners[(k + 1) % 4]!, [x, high + 0.04, 0]], top, half);
	}
}

/** Two rails and a post, from the gate to what is left of the barrier. */
function addWing(shape: Shape, from: number, to: number, { aged }: GateModel): void {
	const wood = aged ? OLD_TIMBER : TIMBER;
	shape.tube(
		[
			[to, -FOOT, 0],
			[to, 1.2, 0],
		],
		0.05,
		wood,
		{ sides: 7 },
	);
	for (const y of [0.38, 0.72, 1.06]) {
		shape.bar([from, y, 0.04], [to, y, 0.04], [0.088, 0.038], wood, { across: [0, 1, 0] });
	}
}

/** Metres between the posts, as `model` has it. */
const widthOf = (thing: ThingRecord) => Math.max(0.8, numberOf(thing, "width", 360) / 100);

function kindOf(thing: ThingRecord): GateModel["kind"] {
	const width = widthOf(thing);
	return width >= 2.2 ? "field" : width >= 1.4 ? "bridle" : "hand";
}

function materialOf(thing: ThingRecord): GateModel["of"] {
	const known = wordOf(thing, "material");
	if (known) return known === "wood" ? "timber" : "steel";
	// Houses and gardens have wooden ones, and so do many bridleways. Farms and the army have steel.
	return chance(thing, 1) < (kindOf(thing) === "field" ? STEEL : 0.3) ? "steel" : "timber";
}

function openness(thing: ThingRecord): number {
	if (kindOf(thing) !== "field" || !["track", "road"].includes(wordOf(thing, "through") ?? ""))
		return 0;
	const luck = chance(thing, 2);
	return luck < OPEN ? 82 : luck < OPEN + AJAR ? 14 : 0;
}

export const gate = defineForm<GateModel>({
	classes: ["gate"],
	near: 32,
	reach: 620,
	model(thing) {
		const width = widthOf(thing);
		const gap = numberOf(thing, "gap", 0) / 100;
		const wing = Math.max(0, (gap - width) / 2);
		return {
			kind: kindOf(thing),
			of: materialOf(thing),
			width: Math.round(width * 10),
			leaves: width >= DOUBLE ? 2 : 1,
			hung: chance(thing, 3) < 0.5 ? 1 : -1,
			open: openness(thing),
			wing: wing > 0.15 ? Math.round(wing * 10) : 0,
			aged: chance(thing, 4) < 0.7,
		};
	},
	build(model, level) {
		const shape = new Shape();
		const half = model.width / 20;
		// The posts are just outside the gap, in the ends of the barrier.
		const [post, clear] = [half - 0.02, half - 0.13];
		for (const side of [-1, 1]) {
			addPost(shape, side * post, model, level);
			if (model.wing > 0) addWing(shape, side * post, side * (post + model.wing / 10), model);
		}
		if (model.leaves === 2) {
			addLeaf(shape, model, -clear, -0.03, level);
			addLeaf(shape, model, clear, 0.03, level);
		} else {
			addLeaf(shape, model, -clear * model.hung, clear * model.hung, level);
		}
		return shape.finish();
	},
	// It hangs level, clear of the higher side.
	stance: (thing): Stance => ({ up: Math.min(0.3, Math.abs(numberOf(thing, "rise", 0)) / 200) }),
	blocks(thing): readonly Block[] {
		// Where a way goes through, whoever is on it opens the gate.
		if (wordOf(thing, "through")) return [];
		const half = widthOf(thing) / 2;
		return [{ x: [-half, half], y: [-FOOT, 1.25], z: [-0.06, 0.06] }];
	},
	outline(thing) {
		const half = widthOf(thing) / 2;
		return { x: [-half, half], y: [0, 1.4], z: [-0.09, 0.09] };
	},
	describe(thing) {
		const of = materialOf(thing) === "steel" ? "steel" : "wooden";
		const kind = { field: "field gate", bridle: "bridle gate", hand: "hand gate" }[kindOf(thing)];
		return `${of} ${kind}`;
	},
});
