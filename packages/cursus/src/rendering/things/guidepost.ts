import type { ThingRecord } from "../../data/vectors.ts";
import { chance, defineForm, wordOf } from "./form.ts";
import { BLACK, FOOT, squarePost, WHITE, woodOf } from "./parts.ts";
import { type Colour, GALVANISED, type Look, Shape, type Vector } from "./shape.ts";

type Right = "footpath" | "bridleway" | "restricted_byway" | "byway" | null;
type Finger = readonly [direction: number, right: Right];

interface PostModel {
	/**
	 * `road` is the white post of a country crossroads, `plate` a steel one with green plates, where a right
	 * of way leaves a road, and `timber` what stands on commons and in parks. `marker` has only a disc.
	 */
	sort: "road" | "plate" | "timber" | "marker";
	fingers: readonly Finger[];
	aged: boolean;
}

const GREEN: Look = { finish: "plain", colour: [0.018, 0.13, 0.075] };
const PALE: Look = { finish: "plain", colour: [0.6, 0.62, 0.58] };
/** The colours of waymarks, which are the same all over England. */
const DISCS: Readonly<Record<NonNullable<Right>, Colour>> = {
	footpath: [0.66, 0.45, 0.02],
	bridleway: [0.02, 0.11, 0.42],
	restricted_byway: [0.24, 0.03, 0.2],
	byway: [0.48, 0.03, 0.02],
};

function fingersOf({ attrs }: ThingRecord): readonly Finger[] {
	const { fingers } = attrs;
	return Array.isArray(fingers) ? (fingers as readonly Finger[]) : [];
}

const sortOf = (thing: ThingRecord): PostModel["sort"] => {
	const known = wordOf(thing, "variant");
	if (known === "marker" || known === "road") return known;
	return fingersOf(thing).some(([, right]) => right) && wordOf(thing, "material") !== "wood"
		? "plate"
		: "timber";
};

/** A board with a point at its far end, along a direction. */
function addFinger(
	shape: Shape,
	direction: number,
	y: number,
	[long, tall, thick]: readonly [number, number, number],
	from: number,
	look: Look,
	lines: Look | undefined,
): void {
	const turn = (direction * Math.PI) / 180;
	// With x north and z east.
	const way: Vector = [Math.cos(turn), 0, Math.sin(turn)];
	const corner: Vector = [way[0] * from, y, way[2] * from];
	const point = tall * 0.45;
	shape.board(
		corner,
		way,
		[0, 1, 0],
		[
			[0, 0],
			[long - point, 0],
			[long, tall / 2],
			[long - point, tall],
			[0, tall],
		],
		thick,
		look,
	);
	if (!lines) return;
	// Where there would be words, lines of no particular length.
	const out: Vector = [-way[2], 0, way[0]];
	for (const [k, share] of [0.78, 0.55].entries()) {
		for (const side of [-1, 1]) {
			const away = side * (thick / 2 + 0.001);
			const start: Vector = [
				way[0] * (from + 0.07) + out[0] * away,
				y + tall * (0.6 - k * 0.34),
				way[2] * (from + 0.07) + out[2] * away,
			];
			shape.board(
				start,
				way,
				[0, 1, 0],
				[
					[0, 0],
					[long * share, 0],
					[long * share, tall * 0.16],
					[0, tall * 0.16],
				],
				0.001,
				lines,
			);
		}
	}
}

export const guidepost = defineForm<PostModel>({
	classes: ["guidepost"],
	near: 40,
	reach: 420,
	model: (thing) => ({
		sort: sortOf(thing),
		fingers: fingersOf(thing),
		aged: chance(thing, 4) < 0.6,
	}),
	build({ sort, fingers, aged }, level) {
		const shape = new Shape();
		const near = level === "near";
		const wood = woodOf(aged);
		if (sort === "marker") {
			squarePost(shape, [0, 0], 0.1, 1.15, wood, 0.05);
			const right = fingers.find(([, each]) => each)?.[1] ?? "footpath";
			const disc: Look = { finish: "plain", colour: DISCS[right] };
			for (const side of [-1, 1]) {
				shape.tube(
					[
						[side * 0.049, 0.98, 0],
						[side * 0.053, 0.98, 0],
					],
					0.038,
					disc,
					{ sides: near ? 16 : 6 },
				);
			}
			return shape.finish();
		}
		if (sort === "road") {
			squarePost(shape, [0, 0], 0.1, 2.5, WHITE, 0.14);
			shape.box([0, 0.12, 0], [0.11, 0.36, 0.11], BLACK);
		} else if (sort === "plate") {
			shape.tube(
				[
					[0, -FOOT, 0],
					[0, 2.45, 0],
				],
				0.03,
				GALVANISED,
				{ sides: near ? 12 : 5 },
			);
		} else {
			squarePost(shape, [0, 0], 0.12, 2.15, wood);
		}
		const size = {
			road: [0.95, 0.2, 0.03],
			plate: [0.5, 0.15, 0.004],
			timber: [0.62, 0.15, 0.035],
		} as const;
		for (const [k, [direction]] of fingers.entries()) {
			// One above another wherever they would run into each other.
			const top = { road: 2.18, plate: 2.24, timber: 1.9 }[sort];
			const y = top - (k % 2) * (size[sort][1] + 0.02);
			const look = { road: WHITE, plate: GREEN, timber: wood }[sort];
			const words = { road: BLACK, plate: PALE, timber: undefined }[sort];
			addFinger(shape, direction, y, size[sort], 0.045, look, near ? words : undefined);
		}
		return shape.finish();
	},
	// Its fingers say which way they go, whatever it is that the post faces.
	stance: () => ({ bearing: 0 }),
	blocks: () => [{ x: [-0.07, 0.07], y: [-FOOT, 2], z: [-0.07, 0.07] }],
	outline: (thing) =>
		sortOf(thing) === "marker"
			? { x: [-0.06, 0.06], y: [0, 1.2], z: [-0.06, 0.06] }
			: { x: [-0.35, 0.35], y: [0, 2.45], z: [-0.35, 0.35] },
	describe: (thing) =>
		({
			road: "road fingerpost",
			plate: "footpath sign",
			timber: "wooden fingerpost",
			marker: "waymark post",
		})[sortOf(thing)],
});
