import type { Deck } from "../data/deck.ts";

/** What keeps people on a bridge. */
export type RailKind = "wall" | "barrier" | "railing" | "timber";

/** Triangles of what stands along the sides of a deck, placed as `DeckMeshData` is. */
export interface DeckRailData {
	kind: RailKind;
	positions: Float32Array<ArrayBuffer>;
	normals: Float32Array<ArrayBuffer>;
	/** What each vertex is made of, in linear light. */
	colours: Float32Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
}

type Colour = readonly [red: number, green: number, blue: number];

const STONE: Colour = [0.25, 0.235, 0.2];
const COPING: Colour = [0.33, 0.31, 0.27];
const STEEL: Colour = [0.3, 0.32, 0.33];
const PAINTED: Colour = [0.46, 0.47, 0.46];
const TIMBER: Colour = [0.17, 0.125, 0.08];

/** A long piece that runs all the way along, or posts: `every` metres, if it has that. */
interface Part {
	/** From the surface of the deck, in metres, and how thick it is across. */
	from: number;
	to: number;
	thick: number;
	colour: Colour;
	every?: number;
	/** Metres along the side that a post takes up. */
	long?: number;
}

const PARTS: Readonly<Record<RailKind, readonly Part[]>> = {
	wall: [
		{ from: -0.3, to: 0.84, thick: 0.34, colour: STONE },
		{ from: 0.84, to: 0.95, thick: 0.44, colour: COPING },
	],
	barrier: [
		{ from: 0.46, to: 0.76, thick: 0.07, colour: STEEL },
		{ from: 0.98, to: 1.06, thick: 0.07, colour: STEEL },
		{ from: -0.1, to: 1.06, thick: 0.1, colour: STEEL, every: 2.4, long: 0.1 },
	],
	railing: [
		{ from: 0.98, to: 1.04, thick: 0.05, colour: PAINTED },
		{ from: 0.5, to: 0.55, thick: 0.05, colour: PAINTED },
		{ from: -0.2, to: 1.04, thick: 0.06, colour: PAINTED, every: 1.5, long: 0.06 },
	],
	timber: [
		{ from: 0.95, to: 1.04, thick: 0.1, colour: TIMBER },
		{ from: 0.48, to: 0.58, thick: 0.05, colour: TIMBER },
		{ from: -0.25, to: 1.04, thick: 0.1, colour: TIMBER, every: 1.6, long: 0.1 },
	],
};

/** Metres of open side beyond which a road has a wall along it, and not a railing. */
const SHORT = 7;
/** Metres between the places where a side is looked at, and how far in from it there may be a drop. */
const STEP = 0.5;
const LOOK = 1;
/** Metres that it goes on past each end of the drop. */
const PAST = 1;

/**
 * What there is along a bridge. Nothing that is published says, so it goes by what
 * the bridge carries and over what, as the bridges in the photographs along
 * the Till and the A303 do.
 */
export function railKind(deck: Deck, open: number): RailKind {
	const { class: kind, under } = deck.record;
	if (kind === "way.path") return "timber";
	if (!kind.startsWith("way.road.") || kind === "way.road.service") return "railing";
	// Over a road or a track, and not a river, it is a modern one.
	if (under.length > 0) return "barrier";
	return open > SHORT ? "wall" : "railing";
}

/** Places along one side of a deck, in samples, in order. */
type Run = [x: number, y: number][];

/** The stretches of a deck's outline with a drop beside them. */
function openSides(deck: Deck): Run[] {
	const { outline, grid } = deck;
	const { spacing } = grid;
	const runs: Run[] = [];
	for (const [k, [x1, y1]] of outline.entries()) {
		const [x0, y0] = outline.at(k - 1)!;
		const length = Math.hypot(x1 - x0, y1 - y0) * spacing;
		if (length < STEP) continue;
		const [dx, dy] = [(x1 - x0) / length, (y1 - y0) / length];
		// It is to the left that the deck is, as its outline runs anticlockwise.
		const isOpen = (at: number) => {
			const [x, y] = [x0 + dx * at - dy * LOOK, y0 + dy * at + dx * LOOK];
			return deck.isOpenCell(Math.floor(x), Math.floor(y));
		};
		const count = Math.floor(length / STEP);
		let first = -1;
		for (let n = 0; n <= count + 1; n++) {
			const open = n <= count && isOpen(n * STEP);
			if (open && first < 0) first = n * STEP;
			if (open || first < 0) continue;
			const from = Math.max(0, first - PAST);
			const to = Math.min(length, n * STEP + PAST);
			first = -1;
			const places = Math.max(1, Math.round((to - from) / STEP));
			runs.push(
				Array.from({ length: places + 1 }, (_, m) => {
					const at = from + ((to - from) * m) / places;
					return [x0 + dx * at, y0 + dy * at];
				}),
			);
		}
	}
	// What is open right across an end is the end of the deck, and nothing stands there: the two
	// longest sides are those along the way.
	const long = (run: Run) => Math.hypot(run.at(-1)![0] - run[0]![0], run.at(-1)![1] - run[0]![1]);
	const most = Math.max(0, ...runs.map(long));
	const ahead = runs.find((run) => long(run) === most);
	if (!ahead) return [];
	const [ax, ay] = [ahead.at(-1)![0] - ahead[0]![0], ahead.at(-1)![1] - ahead[0]![1]];
	return runs.filter((run) => {
		const [bx, by] = [run.at(-1)![0] - run[0]![0], run.at(-1)![1] - run[0]![1]];
		return Math.abs(ax * bx + ay * by) > 0.7 * most * long(run) && long(run) * spacing >= 1;
	});
}

/** Builds what stands along the open sides of a deck, or nothing if it has none. */
export function buildDeckRails(deck: Deck): DeckRailData | undefined {
	const runs = openSides(deck);
	if (runs.length === 0) return undefined;
	const { spacing } = deck.grid;
	const lengths = runs.map((run) => (run.length - 1) * STEP - 2 * PAST);
	const kind = railKind(deck, Math.max(...lengths));
	const positions: number[] = [];
	const normals: number[] = [];
	const colours: number[] = [];
	const index: number[] = [];

	/** A box between two places, whose ends can be at different heights. */
	const box = (
		[ax, ay, az]: readonly number[],
		[bx, by, bz]: readonly number[],
		{ from, to, thick, colour }: Part,
	) => {
		const long = Math.hypot(bx! - ax!, by! - ay!) || 1;
		const [dx, dy] = [(bx! - ax!) / long, (by! - ay!) / long];
		// The middle of it is just in from the side.
		const inwards = 0.02 + thick / 2;
		const corner = (end: 0 | 1, side: 1 | -1, top: boolean) => {
			const [x, y, z] = end ? [bx!, by!, bz!] : [ax!, ay!, az!];
			const aside = inwards + (side * thick) / 2;
			return [x - dy * aside, z + (top ? to : from), -(y + dx * aside)];
		};
		const face = (corners: number[][], normal: readonly number[]) => {
			const first = positions.length / 3;
			for (const each of corners) {
				positions.push(...each);
				normals.push(...normal);
				colours.push(...colour);
			}
			index.push(first, first + 1, first + 2, first, first + 2, first + 3);
		};
		const [out, inside] = [-1, 1] as const;
		face(
			[corner(0, out, false), corner(1, out, false), corner(1, out, true), corner(0, out, true)],
			[dy, 0, dx],
		);
		face(
			[
				corner(1, inside, false),
				corner(0, inside, false),
				corner(0, inside, true),
				corner(1, inside, true),
			],
			[-dy, 0, -dx],
		);
		face(
			[
				corner(0, out, true),
				corner(1, out, true),
				corner(1, inside, true),
				corner(0, inside, true),
			],
			[0, 1, 0],
		);
		face(
			[
				corner(0, inside, false),
				corner(0, out, false),
				corner(0, out, true),
				corner(0, inside, true),
			],
			[-dx, 0, dy],
		);
		face(
			[
				corner(1, out, false),
				corner(1, inside, false),
				corner(1, inside, true),
				corner(1, out, true),
			],
			[dx, 0, -dy],
		);
	};

	for (const run of runs) {
		const line: number[][] = [];
		for (const [x, y] of run) {
			const height = deck.surface(x, y);
			if (height !== undefined) line.push([x * spacing, y * spacing, height]);
		}
		if (line.length < 2) continue;
		const metres = (line.length - 1) * STEP;
		for (const part of PARTS[kind]) {
			if (part.every === undefined) {
				for (let k = 1; k < line.length; k++) box(line[k - 1]!, line[k]!, part);
				continue;
			}
			const posts = Math.max(1, Math.round(metres / part.every));
			for (let n = 0; n <= posts; n++) {
				const at = (n / posts) * (line.length - 1);
				const k = Math.min(line.length - 2, Math.floor(at));
				const [a, b] = [line[k]!, line[k + 1]!];
				const half = (part.long ?? part.thick) / 2;
				const long = Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!) || 1;
				const place = (by: number) =>
					[0, 1, 2].map((axis) => a[axis]! + (b[axis]! - a[axis]!) * (at - k + by / long));
				box(place(-half), place(half), part);
			}
		}
	}
	if (index.length === 0) return undefined;
	return {
		kind,
		positions: Float32Array.from(positions),
		normals: Float32Array.from(normals),
		colours: Float32Array.from(colours),
		index: Uint32Array.from(index),
	};
}
