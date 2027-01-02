import type { ThingRecord } from "../../data/vectors.ts";
import { type Block, chance, defineForm, numberOf, type Stance, wordOf } from "./form.ts";
import { FOOT, hinge, OXIDE, roundedFrame, shaded, squarePost, WHITE, woodOf } from "./parts.ts";
import { GALVANISED, type Look, RUST, Shape, type Vector } from "./shape.ts";

/** What closes a gap in a barrier, along x, hung between two posts. */
interface GateModel {
	/** A camp's gate is as high as its fence, and of mesh. */
	kind: "field" | "bridle" | "hand" | "camp";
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
	/** What steel has on it, and whether its posts are steel too. */
	coat: "zinc" | "oxide" | "white";
	steelPosts: boolean;
}

/** Metres of gap from which a gate has two leaves. */
const DOUBLE = 4.9;
/** Share of gates for vehicles that stand open, and of those left ajar. */
const OPEN = 0.16;
const AJAR = 0.07;
/**
 * Share of gates that are steel, by where they are and how wide. Of 22 that photographs show,
 * those at houses and for walkers are nearly all wood, and those of fields nearly all steel.
 */
const STEEL = { home: 0.2, farm: 0.86, hand: 0.15 } as const;

const STEEL_GATE = {
	height: 1.14,
	clear: 0.11,
	/** Heights of its rails as shares, which are a little closer together lower down. */
	rails: [0, 0.13, 0.27, 0.42, 0.58, 0.77, 1],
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
	rail: [0.085, 0.024],
} as const;
const CAMP_GATE = { height: 2.05, clear: 0.07, frame: 0.024, every: 0.1 } as const;

const COATS: Readonly<Record<GateModel["coat"], Look>> = {
	zinc: GALVANISED,
	oxide: OXIDE,
	white: WHITE,
};

/** Turns places about an upright line through a hinge. */
export function hinged(at: number, degrees: number): (place: Vector) => Vector {
	const turn = (degrees * Math.PI) / 180;
	const [cosine, sine] = [Math.cos(turn), Math.sin(turn)];
	return ([x, y, z]) => [at + (x - at) * cosine - z * sine, y, (x - at) * sine + z * cosine];
}

/** One leaf, from its hinges at `hung` to its free end at `free`. */
function addLeaf(shape: Shape, model: GateModel, hung: number, free: number, near: boolean): void {
	const way = Math.sign(free - hung);
	const put = hinged(hung, model.open * -way);
	const sides = near ? 8 : 4;
	const ends = near;
	const coat = COATS[model.coat];
	const [low, high] = [Math.min(hung, free), Math.max(hung, free)];
	const tube = (path: readonly Vector[], radius: number) =>
		shape.tube(path.map(put), radius, coat, { sides, ends });
	if (model.kind === "camp") {
		const { height, clear, frame, every } = CAMP_GATE;
		const ring = roundedFrame([low, clear], [high, clear + height], 0.03, near ? 2 : 1);
		tube(
			ring.map(([x, y]) => [x, y, 0]),
			frame,
		);
		tube(
			[
				[low, clear + height / 2, 0],
				[high, clear + height / 2, 0],
			],
			frame * 0.8,
		);
		tube(
			[
				[hung, clear, 0],
				[free, clear + height / 2, 0],
			],
			frame * 0.7,
		);
		// Welded mesh: uprights close together, and few wires across.
		const count = Math.round((high - low) / (near ? every : every * 3));
		for (let k = 1; k < count; k++) {
			const x = low + ((high - low) * k) / count;
			shape.bar(put([x, clear, 0.012]), put([x, clear + height, 0.012]), [0.005, 0.005], coat, {
				ends: false,
			});
		}
		for (const share of near ? [0.1, 0.2, 0.3, 0.4, 0.6, 0.7, 0.8, 0.9] : []) {
			const y = clear + height * share;
			shape.bar(put([low, y, 0.012]), put([high, y, 0.012]), [0.005, 0.005], coat, {
				ends: false,
			});
		}
		return;
	}
	if (model.of === "steel") {
		const { height, clear, rails, frame, rail } = STEEL_GATE;
		const ring = roundedFrame([low, clear], [high, clear + height], 0.07, near ? 3 : 1);
		tube(
			ring.map(([x, y]) => [x, y, 0]),
			frame,
		);
		for (const share of rails.slice(1, -1)) {
			const y = clear + height * share;
			tube(
				[
					[low, y, 0],
					[high, y, 0],
				],
				rail,
			);
		}
		// Braces go down to the foot and up again, one V for each half of a long gate.
		const count = high - low > 2.2 ? 2 : 1;
		for (let k = 0; k < count; k++) {
			const [a, b] = [0, 1].map((n) => low + ((high - low) * (k + n)) / count) as [number, number];
			const middle = (a + b) / 2;
			for (const x of [a, b]) {
				shape.bar(
					put([x, clear + height, 0.018]),
					put([middle, clear, 0.018]),
					[0.03, 0.008],
					coat,
					{
						across: [1, 0, 0],
						ends,
					},
				);
			}
			if (k > 0) {
				shape.bar(put([a, clear, 0.018]), put([a, clear + height, 0.018]), [0.035, 0.01], coat, {
					across: [1, 0, 0],
					ends,
				});
			}
		}
	} else {
		const { height, clear, rails, stile, top, rail } = TIMBER_GATE;
		const wood = woodOf(model.aged);
		const at = (x: number, share: number, z = 0) => put([x, clear + height * share, z]);
		const upright = { across: [0, 1, 0] as Vector, ends };
		for (const [x, more] of [
			[hung + way * 0.035, 0.1],
			[free - way * 0.035, 0.05],
		] as const) {
			shape.bar(at(x, -0.04), at(x, 1 + more), stile, wood, { ends });
		}
		for (const [k, share] of rails.entries()) {
			const size = k === rails.length - 1 ? top : rail;
			shape.bar(
				at(hung, share),
				at(free, share),
				size,
				shaded(wood, 0.92 + 0.04 * (k % 3)),
				upright,
			);
		}
		// A brace up from the foot of the hinges, and another back down from the top of a long gate.
		const long = model.kind === "field";
		const middle = long ? hung + (free - hung) * 0.52 : free - way * 0.06;
		shape.bar(at(hung + way * 0.05, 0.03, 0.026), at(middle, 0.98, 0.026), rail, wood, upright);
		if (long) {
			shape.bar(at(middle, 0.98, 0.026), at(free - way * 0.05, 0.03, 0.026), rail, wood, upright);
		}
	}
	if (!near) return;
	const { height, clear } = STEEL_GATE;
	const long = model.of === "steel" ? 0.12 : 0.34;
	for (const share of [0.08, 0.95]) {
		hinge(
			shape,
			put,
			hung,
			way,
			clear + height * share,
			long,
			!model.aged,
			model.of === "steel" ? 0.05 : 0.078,
		);
	}
	// The latch, which one leaf of two has.
	if (model.leaves === 2 && way < 0) return;
	const y = clear + height * 0.72;
	shape.bar(
		put([free - way * 0.18, y, 0.034]),
		put([free + way * 0.05, y, 0.034]),
		[0.03, 0.012],
		model.aged ? RUST : GALVANISED,
		{ across: [0, 1, 0] },
	);
}

function addPost(shape: Shape, x: number, model: GateModel, near: boolean): void {
	const { kind, aged, steelPosts, coat } = model;
	const sides = near ? 12 : 5;
	if (kind === "camp") {
		shape.tube(
			[
				[x, -FOOT, 0],
				[x, 2.25, 0],
			],
			0.057,
			COATS[coat],
			{ sides },
		);
	} else if (steelPosts) {
		// A length of old girder, on farms.
		const look = coat === "zinc" ? OXIDE : COATS[coat];
		shape.bar([x, -FOOT, 0], [x, 1.33, 0], [0.11, 0.03], look);
		for (const side of [-1, 1]) {
			shape.bar([x + side * 0.055, -FOOT, 0], [x + side * 0.055, 1.33, 0], [0.13, 0.014], look);
		}
	} else if (kind === "field" && model.of === "steel") {
		shape.tube(
			[
				[x, -FOOT, 0],
				[x, 1.4, 0],
			],
			[0.088, 0.083],
			woodOf(aged),
			{ sides },
		);
	} else {
		const [wide, high] = kind === "hand" ? [0.15, 1.3] : [0.175, 1.38];
		squarePost(shape, [x, 0], wide, high, woodOf(aged));
	}
}

/** Three rails and a post, from the gate to what is left of the barrier. */
function addWing(shape: Shape, from: number, to: number, { aged, kind, coat }: GateModel): void {
	if (kind === "camp") {
		shape.tube(
			[
				[to, -FOOT, 0],
				[to, 2.1, 0],
			],
			0.03,
			COATS[coat],
			{ sides: 6 },
		);
		for (const y of [0.1, 1.05, 2.05]) {
			shape.bar([from, y, 0], [to, y, 0], [0.03, 0.03], COATS[coat]);
		}
		return;
	}
	const wood = woodOf(aged);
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

/** Metres between the posts. */
const widthOf = (thing: ThingRecord) => Math.max(0.8, numberOf(thing, "width", 360) / 100);

function kindOf(thing: ThingRecord): GateModel["kind"] {
	const width = widthOf(thing);
	if (wordOf(thing, "setting") === "camp" && wordOf(thing, "material") !== "wood") {
		// Out on the ranges gates are as on farms. Those of a camp are on its roads.
		if (wordOf(thing, "through") === "road") return "camp";
	}
	return width >= 2.2 ? "field" : width >= 1.4 ? "bridle" : "hand";
}

function materialOf(thing: ThingRecord): GateModel["of"] {
	const kind = kindOf(thing);
	const known = wordOf(thing, "material");
	if (known) return known === "wood" ? "timber" : "steel";
	if (kind === "camp") return "steel";
	const where = kind === "field" ? (wordOf(thing, "setting") === "home" ? "home" : "farm") : "hand";
	return chance(thing, 1) < STEEL[where] ? "steel" : "timber";
}

function openness(thing: ThingRecord): number {
	if (!["track", "road"].includes(wordOf(thing, "through") ?? "")) return 0;
	const luck = chance(thing, 2);
	// A camp's is open all day.
	if (kindOf(thing) === "camp") return luck < 0.7 ? 88 : 0;
	if (kindOf(thing) !== "field") return 0;
	return luck < OPEN ? 82 : luck < OPEN + AJAR ? 14 : 0;
}

const NAMES = {
	field: "field gate",
	bridle: "bridle gate",
	hand: "hand gate",
	camp: "gate",
} as const;

export const gate = defineForm<GateModel>({
	classes: ["gate"],
	near: 32,
	reach: 620,
	model(thing) {
		const width = widthOf(thing);
		const gap = numberOf(thing, "gap", 0) / 100;
		const wing = Math.max(0, (gap - width) / 2);
		const [kind, of] = [kindOf(thing), materialOf(thing)];
		const coat = chance(thing, 5);
		const plain = of === "timber" ? "zinc" : undefined;
		return {
			kind,
			of,
			width: Math.round(width * 10),
			leaves: width >= (kind === "camp" ? 3 : DOUBLE) ? 2 : 1,
			hung: chance(thing, 3) < 0.5 ? 1 : -1,
			open: openness(thing),
			wing: wing > 0.15 ? Math.round(wing * 10) : 0,
			aged: chance(thing, 4) < 0.7,
			coat:
				plain ??
				(kind === "camp" ? (coat < 0.3 ? "white" : "zinc") : coat < 0.14 ? "oxide" : "zinc"),
			steelPosts: of === "steel" && kind === "field" && chance(thing, 6) < 0.25,
		};
	},
	build(model, level) {
		const shape = new Shape();
		const near = level === "near";
		const half = model.width / 20;
		// The posts are just outside the gap, in the ends of the barrier.
		const [post, clear] = [half - 0.02, half - 0.14];
		for (const side of [-1, 1]) {
			addPost(shape, side * post, model, near);
			if (model.wing > 0) addWing(shape, side * post, side * (post + model.wing / 10), model);
		}
		if (model.leaves === 2) {
			addLeaf(shape, model, -clear, -0.03, near);
			addLeaf(shape, model, clear, 0.03, near);
		} else {
			addLeaf(shape, model, -clear * model.hung, clear * model.hung, near);
		}
		return shape.finish();
	},
	stance: levelled,
	blocks(thing): readonly Block[] {
		// Where a way goes through, whoever is on it opens the gate.
		if (wordOf(thing, "through")) return [];
		const half = widthOf(thing) / 2;
		return [{ x: [-half, half], y: [-FOOT, 1.25], z: [-0.06, 0.06] }];
	},
	outline(thing) {
		const half = widthOf(thing) / 2;
		return { x: [-half, half], y: [0, kindOf(thing) === "camp" ? 2.2 : 1.4], z: [-0.09, 0.09] };
	},
	describe(thing) {
		const of = materialOf(thing) === "steel" ? "steel" : "wooden";
		return `${of} ${NAMES[kindOf(thing)]}`;
	},
});

/** What closes a gap hangs level, clear of the higher side. */
export function levelled(thing: ThingRecord): Stance {
	return { up: Math.min(0.3, Math.abs(numberOf(thing, "rise", 0)) / 200) };
}
