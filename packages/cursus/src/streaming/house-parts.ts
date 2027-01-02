import type { Position } from "../data/vectors.ts";
import { addBox, addFace, type Builder, type Frame, frameAt } from "./house-builder.ts";
import type { Openings } from "./house-openings.ts";
import {
	chance,
	COVER,
	type Dress,
	FASCIA,
	type House,
	OPENING,
	tintOf,
	TRIM,
	WALL,
} from "./house-rules.ts";
import { inPolygon } from "./polygon.ts";
import { type RoofPart, roofHeight } from "./roof-shape.ts";

// What stands out from the walls and the roofs of buildings. All of it is in centimetres.

/** How dark or pale woodwork is, from 0 to 1. */
export const TIMBER = { dark: 0, brown: 0.1, pale: 1 } as const;

const setWall = (into: Builder, { wall, wallTint }: Dress, openings?: Openings) =>
	into.set(WALL[wall], wallTint, TIMBER.pale, openings);
const setTrim = (into: Builder, dress: Dress) =>
	into.set(TRIM, dress.coverTint, dress.paleTrim ? TIMBER.pale : TIMBER.brown);

/** A roof that slopes down from a wall: along `half` each way, from `high` to `low` at `deep` out. */
function addLean(
	into: Builder,
	frame: Frame,
	dress: Dress,
	{ half, deep, low, high }: { half: number; deep: number; low: number; high: number },
): void {
	const thick = 9;
	const long = Math.hypot(deep, high - low) / 100;
	into.set(COVER[dress.cover], dress.coverTint, TIMBER.pale);
	addFace(
		into,
		frame,
		[
			[-half, 0, high],
			[half, 0, high],
			[half, deep, low],
			[-half, deep, low],
		],
		[
			[-half / 100, -0.3, 0, 0],
			[half / 100, -0.3, 0, 0],
			[half / 100, -0.3 - long, 0, 0],
			[-half / 100, -0.3 - long, 0, 0],
		],
	);
	setTrim(into, dress);
	addFace(into, frame, [
		[-half, deep, low - thick],
		[-half, deep, low],
		[half, deep, low],
		[half, deep, low - thick],
	]);
	for (const x of [-half, half]) {
		const side = [
			[x, 0, high - thick],
			[x, 0, high],
			[x, deep, low],
			[x, deep, low - thick],
		] as const;
		addFace(into, frame, x < 0 ? side : [...side].reverse());
	}
	addFace(into, frame, [
		[-half, 0, high - thick],
		[-half, deep, low - thick],
		[half, deep, low - thick],
		[half, 0, high - thick],
	]);
}

export interface Gable {
	/** Half its width and how far it comes forward, without the eaves. */
	half: number;
	front: number;
	/** Where it stops behind, which is where it is hidden. */
	back: number;
	eaves: number;
	ridge: number;
}

/** Two slopes over something that stands out, with a ridge that runs out from the wall. */
function addGableRoof(into: Builder, frame: Frame, dress: Dress, gable: Gable): void {
	const { half, front, back, eaves, ridge } = gable;
	const past = 14;
	const thick = dress.cover === "thatch" ? 20 : 8;
	const rise = (ridge - eaves) / half;
	const low = eaves - rise * past + thick;
	const top = ridge + thick;
	const wide = half + past;
	const long = Math.hypot(wide, top - low) / 100;
	const near = front + past;
	for (const sign of [-1, 1]) {
		const order = <T>(corners: readonly T[]) => (sign < 0 ? corners : [...corners].reverse());
		into.set(COVER[dress.cover], dress.coverTint, TIMBER.pale);
		addFace(
			into,
			frame,
			order([
				[sign * wide, near, low],
				[sign * wide, back, low],
				[0, back, top],
				[0, near, top],
			] as const),
			order([
				[near / 100, -long, 0, 0],
				[back / 100, -long, 0, 0],
				[back / 100, 0, 0, 0],
				[near / 100, 0, 0, 0],
			] as const),
		);
		if (dress.cover !== "thatch") setTrim(into, dress);
		addFace(
			into,
			frame,
			order([
				[sign * wide, near, low - thick],
				[sign * wide, near, low],
				[0, near, top],
				[0, near, top - thick],
			] as const),
		);
		addFace(
			into,
			frame,
			order([
				[sign * wide, near, low - thick],
				[0, near, top - thick],
				[0, back, top - thick],
				[sign * wide, back, low - thick],
			] as const),
		);
	}
}

/** Walls of something gabled that stands out, down to `foot`, with openings in its front. */
function addGableWalls(
	into: Builder,
	frame: Frame,
	dress: Dress,
	gable: Gable,
	foot: number,
	front: Openings,
	/** How high up a wall, in metres, its foot is taken to be, to set where the openings are. */
	sill: number,
): void {
	const { half, front: near, back, eaves, ridge } = gable;
	const long = half / 50;
	const up = (height: number) => (height - foot) / 100 + sill;
	setWall(into, dress, front);
	addFace(
		into,
		frame,
		[
			[half, near, foot],
			[-half, near, foot],
			[-half, near, eaves],
			[0, near, ridge],
			[half, near, eaves],
		],
		[
			[0, up(foot), long, 9],
			[long, up(foot), long, 9],
			[long, up(eaves), long, 9],
			[long / 2, up(ridge), long, 9],
			[0, up(eaves), long, 9],
		],
	);
	setWall(into, dress);
	for (const x of [-half, half]) {
		const side = [
			[x, back, foot],
			[x, back, eaves],
			[x, near, eaves],
			[x, near, foot],
		] as const;
		addFace(into, frame, x < 0 ? side : [...side].reverse());
	}
}

/** What keeps the rain off a front door. `frame` is at the foot of the door. */
export function addPorch(into: Builder, frame: Frame, dress: Dress, seed: string): void {
	const { porch } = dress;
	if (porch === "none") return;
	const door: Openings = { kind: OPENING.plain, bays: 1, storeys: 1, door: 1, storey: 250 };
	if (porch === "hood") {
		if (chance(seed, 30) < 0.5) {
			addLean(into, frame, dress, { half: 78, deep: 72, low: 222, high: 262 });
		} else
			addGableRoof(into, frame, dress, { half: 68, front: 62, back: 0, eaves: 222, ridge: 272 });
		// The brackets that hold it up.
		setTrim(into, dress);
		for (const x of [-64, 57]) addBox(into, frame, [x, 0, 172], [x + 7, 9, 222]);
		for (const x of [-64, 57]) addBox(into, frame, [x, 0, 210], [x + 7, 52, 219], { foot: true });
		return;
	}
	const gable: Gable = { half: 82, front: 125, back: 0, eaves: 212, ridge: 288 };
	addGableRoof(into, frame, dress, gable);
	if (porch === "enclosed") {
		addGableWalls(into, frame, dress, gable, -30, door, -0.3);
		return;
	}
	setTrim(into, dress);
	for (const x of [-80, 70]) addBox(into, frame, [x, 110, -30], [x + 10, 120, 214]);
	// A low wall down each side, for the posts to stand on.
	setWall(into, dress);
	for (const x of [-84, 66]) addBox(into, frame, [x, 0, -30], [x + 18, 124, 72]);
}

/** A bay window on the ground floor. `frame` is at the foot of the wall, in its middle. */
export function addBayWindow(into: Builder, frame: Frame, dress: Dress, wide: number): void {
	const [half, near, deep] = [wide / 2, wide / 2 - 42, 62];
	const top = 232;
	const window = (kind: number): Openings => ({ kind, bays: 1, storeys: 1, door: 0, storey: 242 });
	const kind = dress.age === "old" ? OPENING.sash : OPENING.modern;
	const walls = [
		[half, 0, near, deep],
		[near, deep, -near, deep],
		[-near, deep, -half, 0],
	] as const;
	for (const [k, [x0, y0, x1, y1]] of walls.entries()) {
		const long = Math.hypot(x1 - x0, y1 - y0) / 100;
		setWall(into, dress, window(k === 1 ? kind : OPENING.sash));
		addFace(
			into,
			frame,
			[
				[x0, y0, -30],
				[x1, y1, -30],
				[x1, y1, top],
				[x0, y0, top],
			],
			[
				[0, -0.3, long, 2.6],
				[long, -0.3, long, 2.6],
				[long, top / 100, long, 0.3],
				[0, top / 100, long, 0.3],
			],
		);
	}
	const [past, high] = [10, top + 52];
	const eave = [
		[half + past, 0],
		[near + 6, deep + past],
		[-near - 6, deep + past],
		[-half - past, 0],
	] as const;
	const ridge = [near * 0.7, -near * 0.7] as const;
	for (let k = 0; k < 3; k++) {
		const [[x0, y0], [x1, y1]] = [eave[k]!, eave[k + 1]!];
		into.set(COVER[dress.cover === "thatch" ? "slate" : dress.cover], dress.coverTint, 1);
		const [a, b] = [[x0, y0, top] as const, [x1, y1, top] as const];
		const [c, d] = [[ridge[1], 0, high] as const, [ridge[0], 0, high] as const];
		const face = k === 0 ? [a, b, d] : k === 1 ? [a, b, c, d] : [a, b, c];
		addFace(
			into,
			frame,
			face,
			face.map(([x, , z]) => [x / 100, (z - high) / 60, 0, 0] as const),
		);
		setTrim(into, dress);
		addFace(into, frame, [
			[x0, y0, top - 9],
			[x1, y1, top - 9],
			[x1, y1, top],
			[x0, y0, top],
		]);
	}
}

/**
 * Dormers along a slope, with their fronts behind the wall. Those that are `low` are all the
 * windows that an upper floor has, so they stand just over the eaves.
 */
export function addDormers(
	into: Builder,
	house: House,
	part: RoofPart,
	front: { from: Position; to: Position; out: Position; length: number },
	low: boolean,
): void {
	const { dress, building } = house;
	const steep = part.reach > 0 ? (part.ridge - part.eaves) / part.reach : 0;
	if (steep < 0.4 || (part.form !== "gabled" && part.form !== "hipped")) return;
	const [wide, gable] = low ? [122, 46] : [138, 52];
	if (front.length < wide + 120) return;
	const count = Math.max(1, Math.round(front.length / (low ? 330 : 430)));
	const foot = part.eaves + (low ? 14 : 28);
	// A roof that does not rise far has room for lower ones, down to what a person can see out of.
	const tall = Math.min(low ? 96 : 112, part.ridge - 10 - gable - foot);
	if (tall < 74) return;
	const eaves = foot + tall;
	const ridge = eaves + gable;
	const inset = (foot - part.eaves) / steep;
	const back = -(ridge - part.eaves) / steep;
	const kind = dress.age === "old" ? OPENING.cottage : OPENING.modern;
	const window: Openings = { kind, bays: 1, storeys: 1, door: 0, storey: 236 };
	for (let k = 0; k < count; k++) {
		const t = (k + 0.5) / count;
		const at: Position = [
			front.from[0] + (front.to[0] - front.from[0]) * t,
			front.from[1] + (front.to[1] - front.from[1]) * t,
		];
		// A part that is not a rectangle has walls that no slope comes down to.
		const sides = [-wide / 2, 0, wide / 2].map((aside): Position => [
			at[0] - front.out[0] * (inset + 5) - front.out[1] * aside,
			at[1] - front.out[1] * (inset + 5) + front.out[0] * aside,
		]);
		const isOver = (place: Position) =>
			inPolygon({ outer: [...part.rings[0]!], holes: [] }, place[0], place[1]) &&
			Math.abs(roofHeight(part, place) - foot) < 25;
		if (!sides.every(isOver)) continue;
		// Not through a hip.
		if (roofHeight(part, [at[0] + front.out[0] * back, at[1] + front.out[1] * back]) < ridge - 30) {
			continue;
		}
		const frame = frameAt(at, front.out, building.base);
		const shape: Gable = { half: wide / 2, front: -inset, back, eaves, ridge };
		// Its window reaches to just under its eaves.
		addGableWalls(into, frame, dress, shape, foot, window, 2.2 - tall / 100);
		addGableRoof(into, frame, dress, shape);
	}
}

/** In centimetres: the sides of a stack along and across the ridge, and how high it is above that. */
const STACK = {
	old: { along: 92, across: 56, above: 112 },
	postwar: { along: 62, across: 52, above: 72 },
	recent: { along: 56, across: 48, above: 55 },
} as const;
const BELOW = 90;

/** Chimneys with pots: at the ends of a ridge, between homes, or part way along a newer one. */
export function addChimneys(
	into: Builder,
	{ building, dress }: House,
	part: RoofPart,
	/** Where one home ends and the next starts, along the ridge from the middle of the part. */
	parties: readonly number[],
	/** How high the roof is over a place, where that is not what its slopes say. */
	thatch?: { top: (at: Position) => number; crown: Position },
): void {
	if (!dress.chimney || (part.form !== "gabled" && part.form !== "hipped")) return;
	const [x, y] = part.along;
	const ring = part.rings[0]!;
	const middle = (a: number, b: number): [number, number] => {
		const values = ring.map(([east, north]) => east * a + north * b);
		const [low, high] = [Math.min(...values), Math.max(...values)];
		return [(low + high) / 2, (high - low) / 2];
	};
	const [along, half] = middle(x, y);
	const [across] = middle(-y, x);
	const size = STACK[dress.age];
	// A hip takes the ridge in as far as the roof is deep.
	const reach = half - (part.form === "hipped" ? part.reach : 0) - size.along / 2 - 14;
	if (reach < 0 && !thatch) return;
	const surface = thatch?.top;
	const at = (salt: number) => chance(building.id, salt);
	const side = at(7) < 0.5 ? -1 : 1;
	let places: number[];
	const isCentral =
		building.details.includes("central_chimney") ||
		(dress.cover === "thatch" && !building.details.includes("gable_chimney") && at(14) < 0.45);
	if (isCentral && parties.length === 0) places = [side * reach * 0.12];
	else if (parties.length > 0) {
		places = parties.filter((each) => Math.abs(each) <= reach);
		if (dress.age === "old" && parties.length % 2 === 0) places.push(side * reach);
	} else if (dress.age !== "old") {
		// Off the middle of the ridge, over the wall between the rooms.
		places = [side * reach * (0.25 + at(8) * 0.5)];
	} else if (half > 480 && at(8) < 0.55) places = [side * reach, -side * reach];
	else places = [side * reach * (at(8) < 0.8 ? 1 : 0.2)];
	const over = (place: number, aside = 0): Position => [
		(along + place) * x - across * y + aside * x,
		(along + place) * y + across * x + aside * y,
	];
	const outline = { outer: [...ring], holes: [] };
	for (const [n, place] of places.entries()) {
		// The stack of a hipped cottage comes up through the crown of its thatch.
		const isCrown = thatch !== undefined && (isCentral || reach < 0);
		const centre = isCrown ? thatch.crown : over(place);
		// The ridge of a part that is not a rectangle can go on past its walls.
		const ends = [-size.along / 2, size.along / 2].map((aside) => over(place, aside));
		if (!isCrown && !ends.every(([a, b]) => inPolygon(outline, a, b))) continue;
		const frame = frameAt(centre, [-y, x], building.base);
		const [a, b] = [size.along / 2, size.across / 2];
		// Well clear of straw, which a spark would set alight.
		const clear = dress.cover === "thatch" ? 38 : 0;
		const under = surface
			? Math.min(surface(centre), ...(isCrown ? [] : ends.map(surface)))
			: part.ridge;
		const top = (surface?.(centre) ?? part.ridge) + size.above + clear + Math.round(at(11) * 20);
		into.set(
			WALL.brick,
			dress.wall === "brick" ? dress.wallTint : tintOf("brick", "red")!,
			TIMBER.pale,
		);
		addBox(into, frame, [-a, -b, under - BELOW], [a, b, top - 22], { back: true });
		// Two courses that stand out, which every stack of brick has.
		addBox(into, frame, [-a - 5, -b - 5, top - 24], [a + 5, b + 5, top], {
			back: true,
			foot: true,
		});
		const pots = dress.age === "old" ? (at(12 + n) < 0.45 ? 3 : 2) : 1;
		into.set(COVER.red_tile, 0.35 + 0.3 * at(13), TIMBER.pale);
		for (let k = 0; k < pots; k++) {
			const px = ((k + 0.5) / pots - 0.5) * (size.along - 8);
			const tall = top + 30 + Math.round(chance(building.id, 40 + k + 5 * n) * 14);
			addBox(into, frame, [px - 11, -11, top], [px + 11, 11, tall], { back: true });
		}
	}
}

/** A pipe down a wall from the gutter, at the left of a stretch of it. */
export function addDownpipe(into: Builder, frame: Frame, dress: Dress, eaves: number): void {
	into.set(TRIM, 0, dress.age === "old" ? TIMBER.dark : TIMBER.pale);
	addFace(into, frame, [
		[-4, 8, -20],
		[-4, 8, eaves - 4],
		[4, 8, eaves - 4],
		[4, 8, -20],
	]);
	for (const x of [-4, 4]) {
		const side = [
			[x, 0, -20],
			[x, 0, eaves - 4],
			[x, 8, eaves - 4],
			[x, 8, -20],
		] as const;
		addFace(into, frame, x < 0 ? side : [...side].reverse());
	}
}

/** Battlements around a tower, and a low cap inside them on some. */
export function addBattlements(into: Builder, { building, dress }: House, part: RoofPart): void {
	const ring = part.rings[0]!;
	const [high, thick] = [68, 34];
	for (let k = 0; k < ring.length; k++) {
		const [from, to] = [ring[k]!, ring[(k + 1) % ring.length]!];
		const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
		const length = Math.hypot(dx, dy);
		if (length < 120) continue;
		const out: Position = [dy / length, -dx / length];
		const middle: Position = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
		const frame = frameAt(middle, out, building.base);
		const half = length / 2;
		setWall(into, dress);
		addBox(into, frame, [-half, -thick, part.eaves - 4], [half, 6, part.eaves + 42], {
			back: true,
		});
		const count = Math.max(2, Math.round(length / 130));
		const step = length / (count - 0.5 + 0.0001);
		for (let n = 0; n < count; n++) {
			const x = -half + n * step;
			addBox(
				into,
				frame,
				[x, -thick, part.eaves + 40],
				[Math.min(half, x + step / 2), 6, part.eaves + 42 + high],
				{ back: true },
			);
		}
	}
	if (chance(building.id, 31) < 0.6) {
		const [x, y] = [0, 1].map((axis) => {
			const values = ring.map((each) => each[axis]!);
			return (Math.min(...values) + Math.max(...values)) / 2;
		}) as Position;
		const frame = frameAt([0, 0], [0, 1], building.base);
		into.set(COVER[dress.cover], dress.coverTint, TIMBER.pale);
		const inset = (at: Position): readonly [number, number, number] => [
			x + (at[0] - x) * 0.86,
			y + (at[1] - y) * 0.86,
			part.eaves + 26,
		];
		for (let k = 0; k < ring.length; k++) {
			addFace(
				into,
				frame,
				[inset(ring[k]!), inset(ring[(k + 1) % ring.length]!), [x, y, part.eaves + 175]],
				[
					[0, -3, 0, 0],
					[4, -3, 0, 0],
					[2, 0, 0, 0],
				],
			);
		}
	}
}

/** What holds up the wall of a church between its windows. */
export function addButtress(into: Builder, frame: Frame, dress: Dress, eaves: number): void {
	const top = eaves * 0.74;
	setWall(into, dress.wall === "brick" ? dress : { ...dress, wall: "stone" });
	addBox(into, frame, [-26, 0, -30], [26, 62, top * 0.55]);
	addBox(into, frame, [-26, 0, top * 0.55], [26, 38, top]);
}

/** The board over the windows of a shop or along the front of a pub, in the middle of a frame. */
export function addBoard(
	into: Builder,
	frame: Frame,
	tint: number,
	half: number,
	low: number,
	tall: number,
): void {
	into.set(FASCIA, tint, TIMBER.pale);
	addBox(into, frame, [-half, 0, low], [half, 11, low + tall], { foot: true });
}

/** A sign that hangs from a bracket, high on the front of a pub. */
export function addHangingSign(into: Builder, frame: Frame, tint: number, high: number): void {
	into.set(TRIM, 0, TIMBER.dark);
	addBox(into, frame, [-3, 0, high], [3, 128, high + 6], { foot: true });
	addBox(into, frame, [-4, 30, high - 104], [4, 120, high - 8], { back: true, foot: true });
	into.set(FASCIA, tint, TIMBER.pale);
	addBox(into, frame, [-5, 37, high - 97], [5, 113, high - 15], { back: true, foot: true });
}

/** A bench and a table in one, as pubs have outside. */
export function addBench(into: Builder, frame: Frame): void {
	into.set(TRIM, 0, TIMBER.brown);
	addBox(into, frame, [-85, 62, 68], [85, 132, 74], { back: true, foot: true });
	for (const y of [22, 142]) {
		addBox(into, frame, [-85, y, 42], [85, y + 28, 47], { back: true, foot: true });
	}
	for (const x of [-62, 56]) addBox(into, frame, [x, 34, -20], [x + 6, 158, 42], { back: true });
	for (const x of [-62, 56]) addBox(into, frame, [x, 88, 40], [x + 6, 106, 68], { back: true });
}

/** Two pumps on a raised island, under a canopy. */
export function addPumps(into: Builder, frame: Frame, tint: number): void {
	into.set(WALL.concrete, 0.6, TIMBER.pale);
	addBox(into, frame, [-210, -52, -20], [210, 52, 16], { back: true });
	for (const x of [-120, 120]) {
		into.set(TRIM, 0, 0.92);
		addBox(into, frame, [x - 38, -25, 14], [x + 38, 25, 152], { back: true });
		into.set(FASCIA, tint, TIMBER.pale);
		addBox(into, frame, [x - 40, -27, 152], [x + 40, 27, 186], { back: true, foot: true });
		into.set(TRIM, 0, TIMBER.dark);
		for (const y of [26, -28]) {
			addBox(into, frame, [x - 24, y, 98], [x + 24, y + 2, 138], { back: true, foot: true });
		}
	}
}

/** A tall sign with rows for prices, which are blank. */
export function addPriceSign(into: Builder, frame: Frame, tint: number): void {
	into.set(FASCIA, tint, TIMBER.pale);
	addBox(into, frame, [-62, -14, -30], [62, 14, 420], { back: true });
	into.set(TRIM, 0, TIMBER.dark);
	for (const low of [130, 195, 260]) {
		for (const y of [13, -15]) {
			addBox(into, frame, [-50, y, low], [50, y + 2, low + 50], { back: true, foot: true });
		}
	}
	into.set(TRIM, 0, TIMBER.pale);
	for (const y of [13, -15]) {
		addBox(into, frame, [-50, y, 330], [50, y + 2, 400], { back: true, foot: true });
	}
}

/** A church's porch, with its door in the end of it. */
export function addChurchDoor(into: Builder, frame: Frame, dress: Dress, gable: Gable): void {
	const door: Openings = { kind: OPENING.plain, bays: 1, storeys: 1, door: 1, storey: 250 };
	addGableWalls(into, frame, dress, gable, -30, door, -0.3);
	addGableRoof(into, frame, dress, gable);
}
