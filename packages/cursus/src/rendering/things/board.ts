import type { ThingRecord } from "../../data/vectors.ts";
import { chance, defineForm } from "./form.ts";
import { FOOT, squarePost, woodOf } from "./parts.ts";
import { type Colour, type Look, Shape, type Vector } from "./shape.ts";

interface BoardModel {
	/** A lectern is read from above, and an upright board from in front. */
	sort: "lectern" | "upright";
	aged: boolean;
	/** Which of `FACES` it has. */
	face: number;
}

/** The ground of a panel and the band at its head. What is on it is only blocks, with nothing to read. */
const FACES: readonly (readonly [ground: Colour, head: Colour])[] = [
	[
		[0.55, 0.53, 0.44],
		[0.05, 0.13, 0.08],
	],
	[
		[0.5, 0.52, 0.5],
		[0.04, 0.09, 0.16],
	],
	[
		[0.56, 0.5, 0.38],
		[0.2, 0.06, 0.035],
	],
];
const plain = (colour: Colour): Look => ({ finish: "plain", colour });
const PICTURE = plain([0.2, 0.27, 0.16]);
const WORDS = plain([0.27, 0.265, 0.24]);
const FRAME = plain([0.05, 0.052, 0.05]);

const sortOf = (thing: ThingRecord): BoardModel["sort"] =>
	chance(thing, 1) < 0.6 ? "lectern" : "upright";

/** A panel that faces x and is tilted back by some degrees, from the middle of its lower edge. */
function addPanel(
	shape: Shape,
	[x, y]: readonly [number, number],
	tilt: number,
	[wide, tall]: readonly [number, number],
	face: number,
	near: boolean,
) {
	const turn = (tilt * Math.PI) / 180;
	const right: Vector = [0, 0, -1];
	const up: Vector = [-Math.sin(turn), Math.cos(turn), 0];
	const out: Vector = [Math.cos(turn), Math.sin(turn), 0];
	const at = (across: number, above: number, over: number): Vector => [
		x + up[0] * above + out[0] * over,
		y + up[1] * above + out[1] * over,
		wide / 2 - across,
	];
	const block = (
		across: number,
		above: number,
		w: number,
		h: number,
		over: number,
		look: Look,
		thick = 0.002,
	) =>
		shape.board(
			at(across, above, over),
			right,
			up,
			[
				[0, 0],
				[w, 0],
				[w, h],
				[0, h],
			],
			thick,
			look,
		);
	block(0, 0, wide, tall, 0, FRAME, 0.03);
	const [ground, head] = FACES[face]!;
	const edge = 0.025;
	block(edge, edge, wide - 2 * edge, tall - 2 * edge, 0.0165, plain(ground));
	block(edge, tall * 0.84, wide - 2 * edge, tall * 0.16 - edge, 0.018, plain(head));
	if (!near) return;
	block(wide * 0.5, tall * 0.34, wide * 0.44, tall * 0.44, 0.018, PICTURE);
	for (let k = 0; k < 8; k++) {
		const long = wide * (k % 4 === 3 ? 0.24 : 0.38 - 0.02 * (k % 3));
		block(wide * 0.07, tall * (0.74 - k * 0.08), long, tall * 0.022, 0.018, WORDS);
	}
}

export const board = defineForm<BoardModel>({
	classes: ["board"],
	near: 34,
	reach: 320,
	model: (thing) => ({
		sort: sortOf(thing),
		aged: chance(thing, 4) < 0.6,
		face: Math.min(FACES.length - 1, Math.floor(chance(thing, 2) * FACES.length)),
	}),
	build({ sort, aged, face }, level) {
		const shape = new Shape();
		const near = level === "near";
		const wood = woodOf(aged);
		if (sort === "lectern") {
			for (const z of [-0.33, 0.33]) {
				shape.bar([-0.1, -FOOT, z], [-0.1, 0.9, z], [0.1, 0.1], wood);
				shape.bar([0.16, 0.74, z], [-0.28, 1.06, z], [0.08, 0.05], wood, { across: [0, 1, 0] });
			}
			addPanel(shape, [0.2, 0.765], 54, [0.95, 0.62], face, near);
		} else {
			for (const z of [-0.6, 0.6]) squarePost(shape, [0, z], 0.12, 1.95, wood);
			for (const y of [0.92, 1.8]) {
				shape.bar([0, y, -0.56], [0, y, 0.56], [0.09, 0.05], wood, { across: [0, 1, 0] });
			}
			addPanel(shape, [0.03, 0.96], 0, [1.06, 0.8], face, near);
		}
		return shape.finish();
	},
	blocks: (thing) => [
		sortOf(thing) === "lectern"
			? { x: [-0.3, 0.2], y: [-FOOT, 1.1], z: [-0.45, 0.45] }
			: { x: [-0.08, 0.08], y: [-FOOT, 1.95], z: [-0.66, 0.66] },
	],
	outline: (thing) =>
		sortOf(thing) === "lectern"
			? { x: [-0.35, 0.25], y: [0, 1.15], z: [-0.48, 0.48] }
			: { x: [-0.08, 0.08], y: [0, 2], z: [-0.66, 0.66] },
	describe: () => "information board",
});
