import type { ThingRecord } from "../../data/vectors.ts";
import { defineForm, numberOf } from "./form.ts";
import { type Look, Shape, type Vector } from "./shape.ts";

/**
 * The concrete posts that stand where the timbers of a timber circle did. Those of a ring are all the
 * same, and how wide they are for their height tells the rings apart.
 */
interface PostModel {
	/** From 1 for the outermost ring, or 0 if it is in none. */
	ring: number;
	/** Centimetres. */
	high: number;
}

const CONCRETE: Look = { finish: "concrete", colour: [0.15, 0.13, 0.108] };
/** The caps were painted, most of them white, and that of some has all but gone. */
const WHITE: Look = { finish: "concrete", colour: [0.5, 0.51, 0.49] };
const WORN: Look = { finish: "concrete", colour: [0.26, 0.26, 0.21] };

/** How wide a post is for its height, and its cap, by its ring. */
const RINGS: readonly { wide: number; cap: Look }[] = [
	{ wide: 0.6, cap: WHITE },
	{ wide: 0.58, cap: WHITE },
	{ wide: 0.92, cap: WORN },
	{ wide: 1.25, cap: WORN },
	{ wide: 0.58, cap: WORN },
	{ wide: 0.58, cap: WHITE },
	{ wide: 0.6, cap: WHITE },
];

const highOf = (thing: ThingRecord) => (thing.height ?? 40) / 100;
const ringOf = (thing: ThingRecord) =>
	Math.min(RINGS.length - 1, Math.max(0, Math.round(numberOf(thing, "ring", 0))));
const radiusOf = (thing: ThingRecord) => (RINGS[ringOf(thing)]!.wide * highOf(thing)) / 2;

export const markerPost = defineForm<PostModel>({
	classes: ["marker_post"],
	near: 30,
	reach: 420,
	model: (thing) => ({ ring: ringOf(thing), high: Math.round(highOf(thing) * 100) }),
	build({ ring, high }, level) {
		const shape = new Shape();
		const { wide, cap } = RINGS[ring]!;
		const [top, radius] = [high / 100, (wide * high) / 200];
		const sides = level === "near" ? 28 : 8;
		const up = (...heights: number[]): Vector[] => heights.map((y) => [0, y, 0]);
		const edge = 0.012;
		shape.tube(up(-0.25, top - edge), radius, CONCRETE, { sides, ends: false });
		shape.tube(up(top - edge, top), [radius, radius - edge * 0.6], cap, { sides });
		return shape.finish();
	},
	blocks(thing) {
		const radius = radiusOf(thing) * 0.9;
		return [{ x: [-radius, radius], y: [-0.25, highOf(thing)], z: [-radius, radius] }];
	},
	outline(thing) {
		const radius = Math.max(0.1, radiusOf(thing));
		return { x: [-radius, radius], y: [0, highOf(thing)], z: [-radius, radius] };
	},
	describe: (thing) =>
		ringOf(thing) > 0 ? "concrete post of a timber circle" : "concrete marker post",
});
