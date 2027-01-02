import type { BuildingRecord, Position, RoofRecord } from "../data/vectors.ts";
import type { Builder, Frame } from "./house-builder.ts";
import { addFace } from "./house-builder.ts";
import { chance, COVER, type Dress } from "./house-rules.ts";
import { centroid, clip, type RoofPart, roofParts, topOf } from "./roof-shape.ts";
import { inPolygon } from "./polygon.ts";
import { fill } from "./roof-shell.ts";

// A thatched roof is a shape and not a covering: a deep, steep, soft mass over low walls. Here it is
// one surface whose height goes by how far a place is from each wall, with every crease between
// two slopes rounded off. Lengths are in centimetres, and heights are above the building's base.

/** What the lidar meets is the outside of the thatch. Walls stop this far beneath it. */
export const DEEP = 52;
/** How far it comes out past the walls, at the eaves and at a gable, and how thick it is there. */
const OUT = { eaves: 46, gable: 28, thick: 40 } as const;
/** The furthest out that any of its edge is, at a corner. */
const FURTHEST = 85;
/** How much a crease is rounded off. */
const SOFT = 34;
/** The rise for each length that thatch is laid at where nobody has measured it: about 49 degrees. */
const STEEP = 1.15;
/** What an upper floor needs beneath the thatch, from the ground to the top of a small window. */
export const UPPER = 425;
/** The sides of the pieces that it is drawn in. */
const PIECE = 92;
/** How round the corners of its edge are, and how far apart the places along that are. */
const CORNER = 72;
const STEP = 72;

/** How one end of a ridge comes down: to the eaves, part of the way, or not at all. */
export type End = "hip" | "half" | "gable";

/** A side of a thatched part. */
export interface ThatchSide {
	from: Position;
	to: Position;
	/** Away from the building, as a vector of length 1. */
	out: Position;
	length: number;
	/** How far in from it the slope would reach the eaves. Above 0 for a half-hip or a gable. */
	start: number;
	/** How far the roof goes past it. */
	over: number;
	/** Where along it the thatch lifts over a window. */
	lifts: readonly number[];
}

/** A lift of the thatch over an upper window: how high, and how wide either side of its middle. */
export interface Lift {
	high: number;
	half: number;
}

export interface Thatch {
	part: RoofPart;
	sides: ThatchSide[];
	lift: Lift;
	/** Height of the outside of it over a place, going on down past the walls. */
	top: (at: Position) => number;
	/** Where it is highest, or as near to the middle of its ridge as that is. */
	crown: Position;
}

/**
 * The roofs of a thatched building as thatch has them. One that is only guessed is as steep as
 * thatch has to be, to keep the rain out, and leaves room beneath it for the floors that it has.
 */
export function thatchedParts(building: BuildingRecord, storeys: number): RoofPart[] {
	const { details } = building;
	const plain = roofParts(building);
	const highest = Math.max(topOf(building), building.height);
	const roofs = plain.map((part, k): RoofRecord => {
		const given = building.roofs[k];
		const main = k === 0;
		const form = part.form === "flat" && main ? "gabled" : part.form;
		let { eaves, ridge } = part;
		// The direction of a roof that had none is the longer way of its outline.
		let direction = given?.direction ?? 0;
		let { reach } = part;
		if (part.form === "flat" && main) {
			const ring = part.rings[0]!;
			let longest = 0;
			for (let n = 0; n < ring.length; n++) {
				const [a, b] = [ring[n]!, ring[(n + 1) % ring.length]!];
				const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
				if (length <= longest) continue;
				longest = length;
				direction = Math.round(
					((Math.atan2(b[0] - a[0], b[1] - a[1]) * 1800) / Math.PI + 3600) % 1800,
				);
			}
			const turn = (direction * Math.PI) / 1800;
			const across = ring.map(([x, y]) => x * Math.cos(turn) - y * Math.sin(turn));
			reach = (Math.max(...across) - Math.min(...across)) / 2;
		}
		const guessed = given?.source !== "measured" || part.form === "flat";
		if (guessed && main && form !== "conical" && reach > 0) {
			const least = storeys > 1 ? UPPER + DEEP : 290;
			eaves = Math.max(least, Math.min(ridge, highest) - STEEP * reach);
			ridge = Math.max(ridge, Math.min(highest, eaves + STEEP * reach), eaves + 0.75 * reach);
		}
		let hips: [boolean, boolean] = given ? [...given.hips] : [false, false];
		if (main && details.includes("hipped") && form !== "conical") hips = [true, true];
		const isHipped = form === "gabled" && hips.some(Boolean);
		return {
			form: isHipped ? "hipped" : form,
			direction,
			hips,
			eaves: Math.round(eaves),
			ridge: Math.round(ridge),
			source: given?.source ?? "inferred",
			outline: plain.length > 1 ? [...part.rings[0]!] : null,
		};
	});
	return roofParts({ ...building, roofs });
}

/** How the ends of a thatched roof come down, where the record does not say. Most are half-hipped. */
export function endOf({ id, details }: BuildingRecord, part: RoofPart, hipped: boolean): End {
	if (hipped || part.form === "conical" || details.includes("hipped")) return "hip";
	if (details.includes("half_hipped")) return "half";
	const at = chance(id, 50);
	if (details.includes("gabled")) return "gable";
	return at < 0.62 ? "half" : at < 0.76 ? "hip" : "gable";
}

/** How far a place is in from a side, or below 0 if it is out past it. */
function inFrom({ from, out, length }: ThatchSide, [x, y]: Position): number {
	const [dx, dy] = [x - from[0], y - from[1]];
	const along = dy * out[0] - dx * out[1];
	const past = Math.max(-along, along - length, 0);
	const into = -(dx * out[0] + dy * out[1]);
	// Well beyond its ends it is no longer a line, but the nearer of its corners.
	// And it is never further out than the eaves are, or a wall would pull the roof behind it down.
	return past <= 90 ? Math.max(into, -FURTHEST) : Math.hypot(past - 90, into);
}

/** How far along a side a place is. */
const alongSide = ({ from, out }: ThatchSide, [x, y]: Position): number =>
	(y - from[1]) * out[0] - (x - from[0]) * out[1];

export function makeThatch(part: RoofPart, sides: ThatchSide[], lift: Lift, seed: string): Thatch {
	const rise = part.ridge - part.eaves;
	const inside = (at: Position): number => {
		let sum = 0;
		for (const side of sides) sum += Math.exp(-(inFrom(side, at) + side.start) / SOFT);
		return -SOFT * Math.log(sum);
	};
	// The furthest in that anywhere is, which is where the ridge has to be. It is less than half
	// the width for a footprint that is not a rectangle, and by the rounding for any.
	let deepest = 1;
	let crown: Position = part.rings[0]![0]!;
	const ring = part.rings[0]!;
	const [easts, norths] = [0, 1].map((axis) => ring.map((each) => each[axis]!)) as [
		number[],
		number[],
	];
	const outline = { outer: [...ring], holes: [] };
	const middle = centroid(ring);
	let best = -Infinity;
	for (let x = Math.min(...easts); x <= Math.max(...easts); x += 40) {
		for (let y = Math.min(...norths); y <= Math.max(...norths); y += 40) {
			if (!inPolygon(outline, x, y)) continue;
			const into = inside([x, y]);
			// Along a ridge everywhere is as high, so the nearest to the middle of it is taken.
			const aside = Math.hypot(x - middle[0], y - middle[1]) * 0.03;
			if (into - aside > best) [best, crown] = [into - aside, [x, y]];
			deepest = Math.max(deepest, into);
		}
	}
	// It swells out between the eaves and the ridge, and more so where every side of it slopes.
	const swell = sides.every(({ start }) => start === 0) ? 0.4 : 0.2;
	const bulge = (share: number): number =>
		// Past the wall it is laid out flatter, to throw the rain clear.
		share <= 0 ? share * 0.6 : Math.min(1, share) * (1 + swell * (1 - Math.min(1, share)));
	const [a, b] = [chance(seed, 51) * 6.28, chance(seed, 52) * 6.28];
	const top = (at: Position): number => {
		let raised = 0;
		for (const side of sides) {
			const into = inFrom(side, at);
			if (side.lifts.length === 0 || into > 420) continue;
			const along = alongSide(side, at);
			for (const middle of side.lifts) {
				const away = Math.abs(along - middle) / lift.half;
				if (away >= 1) continue;
				// It dies away up the slope, as the straw is laid over a low board.
				const fade = Math.exp(-((Math.max(0, into) / (lift.high * 0.9 + 70)) ** 2));
				raised = Math.max(raised, lift.high * Math.cos((away * away * Math.PI) / 2) ** 2 * fade);
			}
		}
		const into = inside(at);
		// It settles unevenly over the years.
		const sag =
			2.6 * Math.sin(at[0] / 190 + a) * Math.sin(at[1] / 230 + b) +
			1.4 * Math.sin(at[0] / 83 + b) * Math.sin(at[1] / 71 + a);
		return part.eaves + rise * bulge(into / deepest) + raised + sag;
	};
	return { part, sides, lift, top, crown };
}

/** A place on the edge of a roof. */
interface Edging {
	at: Position;
	out: Position;
	over: number;
	/** Whether it is on a corner that is rounded off. */
	round: boolean;
}

/** The edge of the roof, with its corners rounded, as places not far apart. */
function rim(sides: readonly ThatchSide[]): Edging[] {
	const corners = sides.map((side, k): Position => {
		const before = sides[(k || sides.length) - 1]!;
		const turn = before.out[0] * side.out[1] - before.out[1] * side.out[0];
		const [x, y] = side.from;
		if (Math.abs(turn) < 0.2) {
			const over = Math.min(before.over, side.over);
			return [x + side.out[0] * over, y + side.out[1] * over];
		}
		const east = (before.over * side.out[1] - side.over * before.out[1]) / turn;
		const north = (side.over * before.out[0] - before.over * side.out[0]) / turn;
		const less = Math.min(1, Math.hypot(before.over, side.over) / (Math.hypot(east, north) || 1));
		return [x + east * less, y + north * less];
	});
	const found: Edging[] = [];
	for (const [k, side] of sides.entries()) {
		const before = sides[(k || sides.length) - 1]!;
		const next = sides[(k + 1) % sides.length]!;
		const [from, to] = [corners[k]!, corners[(k + 1) % corners.length]!];
		const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
		if (length < 1) continue;
		const way: Position = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
		const isRound = (one: ThatchSide, other: ThatchSide) =>
			one.over > 0 && other.over > 0 && one.out[0] * other.out[1] - one.out[1] * other.out[0] > 0.3;
		const cut = (round: boolean) => (round ? Math.min(CORNER, length * 0.42) : 0);
		const [start, end] = [cut(isRound(before, side)), cut(isRound(side, next))];
		const count = Math.max(1, Math.round((length - start - end) / STEP));
		for (let n = 0; n <= count; n++) {
			if (n === count && end === 0) continue;
			const t = start + ((length - start - end) * n) / count;
			found.push({
				at: [from[0] + way[0] * t, from[1] + way[1] * t],
				out: side.out,
				over: side.over,
				round: false,
			});
		}
		if (end === 0) continue;
		// Round the corner, along a curve between where the two sides stop.
		const after = corners[(k + 2) % corners.length]!;
		const far = Math.hypot(after[0] - to[0], after[1] - to[1]) || 1;
		const other = Math.min(CORNER, far * 0.42);
		const one: Position = [to[0] - way[0] * end, to[1] - way[1] * end];
		const two: Position = [
			to[0] + ((after[0] - to[0]) / far) * other,
			to[1] + ((after[1] - to[1]) / far) * other,
		];
		for (const t of [0.3, 0.7]) {
			const [p, q, r] = [(1 - t) ** 2, 2 * t * (1 - t), t * t];
			const x = side.out[0] * (1 - t) + next.out[0] * t;
			const y = side.out[1] * (1 - t) + next.out[1] * t;
			const size = Math.hypot(x, y) || 1;
			found.push({
				at: [one[0] * p + to[0] * q + two[0] * r, one[1] * p + to[1] * q + two[1] * r],
				out: [x / size, y / size],
				over: side.over * (1 - t) + next.over * t,
				round: true,
			});
		}
	}
	return found;
}

/** How its edge turns under: how far out and down, as shares of how thick it is there. */
const ROLL = [
	// Tucked in beneath the surface, so that no light shows where the two meet.
	[-0.3, 0.02],
	[0, 0],
	[0.2, 0.12],
	[0.34, 0.38],
	[0.24, 0.78],
	[-0.15, 1.04],
] as const;

/** Draws a thatched roof over a part, from its ridge to where it turns under at the eaves. */
export function addThatch(into: Builder, thatch: Thatch, base: number, dress: Dress): void {
	const { part, sides, top } = thatch;
	const edge = rim(sides);
	const ring = edge.map(({ at }) => at);
	if (ring.length < 3) return;
	const normalAt = ([x, y]: Position): number[] => {
		const step = 9;
		const east = (top([x + step, y]) - top([x - step, y])) / (2 * step);
		const north = (top([x, y + step]) - top([x, y - step])) / (2 * step);
		const size = Math.hypot(east, north, 1);
		return [-east / size, 1 / size, north / size];
	};
	const slope = (part.ridge - part.eaves) / (part.reach || 1);
	const size = Math.hypot(slope, 1) / (slope || 1);
	/** Along the eaves of the nearest side, and down the slope from the ridge, in metres. */
	const placeBy = (
		side: ThatchSide,
		at: Position,
		height: number,
	): [number, number, number, number] => [
		alongSide(side, at) / 100,
		((height - part.ridge) * size) / 100,
		0,
		0,
	];
	into.set(COVER.thatch, dress.coverTint, 0);
	const [cos, sin] = part.along;
	const turned = ring.map(([x, y]): Position => [x * cos + y * sin, y * cos - x * sin]);
	const back = ([u, v]: Position): Position => [u * cos - v * sin, u * sin + v * cos];
	const range = (axis: 0 | 1) => {
		const values = turned.map((each) => each[axis]);
		return [Math.min(...values), Math.max(...values)] as const;
	};
	const [[west, east], [south, north]] = [range(0), range(1)];
	const columns = Math.max(1, Math.round((east - west) / PIECE));
	// An even number of them, so that the ridge runs along the edges between two.
	const rows = 2 * Math.max(1, Math.round((north - south) / PIECE / 2));
	const [wide, deep] = [(east - west) / columns, (north - south) / rows];
	for (let i = 0; i < columns; i++) {
		const [low, high] = [west + i * wide, west + (i + 1) * wide];
		const strip = clip(
			clip(turned, ([u]) => u - low),
			([u]) => high - u,
		);
		if (strip.length < 3) continue;
		for (let j = 0; j < rows; j++) {
			const [near, far] = [south + j * deep, south + (j + 1) * deep];
			const piece = clip(
				clip(strip, ([, v]) => v - near),
				([, v]) => far - v,
			).map(back);
			if (piece.length < 3) continue;
			const middle: Position = [0, 1].map(
				(axis) => piece.reduce((sum, each) => sum + each[axis]!, 0) / piece.length,
			) as Position;
			const side = sides.reduce((best, each) =>
				inFrom(each, middle) + each.start < inFrom(best, middle) + best.start ? each : best,
			);
			const made = piece.map((at) => {
				const height = top(at);
				return into.add(at, base + height, normalAt(at), placeBy(side, at, height));
			});
			for (const corner of fill(piece)) into.index.push(made[corner]!);
		}
	}
	// Its edge, rounded and a little ragged, and its underside back to the wall.
	const rolls = edge.map(({ at, out, over, round }, k) => {
		if (over === 0) return undefined;
		const height = top(at);
		const ragged = 1 + 0.07 * Math.sin(k * 2.3) + 0.05 * Math.sin(k * 5.1);
		const thick = OUT.thick * ragged;
		const line = ROLL.map(([far, down], n) => {
			const place: Position = [at[0] + out[0] * far * OUT.thick, at[1] + out[1] * far * OUT.thick];
			// From facing up the slope, through out, to facing down.
			const lift = Math.cos((0.3 + (0.72 * Math.max(0, n - 1)) / (ROLL.length - 2)) * Math.PI);
			const flat = Math.sqrt(1 - lift * lift);
			const normal = [out[0] * flat, lift, -out[1] * flat];
			return into.add(place, base + height - down * thick, normal, [
				(k * STEP) / 100,
				((height - part.ridge) * size) / 100 - (down * thick) / 100,
				0,
				0,
			]);
		});
		// Not so far in at a corner that what is either side of it would cross.
		const inset = round ? over * 0.6 : over + 6;
		const wall: Position = [at[0] - out[0] * inset, at[1] - out[1] * inset];
		const under = Math.max(height - thick, top(wall) - DEEP - 4);
		line.push(
			into.add(wall, base + Math.min(under, height + 30), [0, -1, 0], [(k * STEP) / 100, -9, 0, 0]),
		);
		return line;
	});
	for (let k = 0; k < rolls.length; k++) {
		const [one, two] = [rolls[k], rolls[(k + 1) % rolls.length]];
		if (!one || !two) continue;
		for (let n = 1; n < one.length; n++) {
			const [a, b, c, d] = [one[n]!, two[n]!, two[n - 1]!, one[n - 1]!];
			into.index.push(a, b, c, a, c, d);
		}
	}
}

/** How far a thatched roof goes past a side that is open. */
export const thatchOver = (end: End | undefined): number =>
	end === "gable" ? OUT.gable : OUT.eaves;

/** A rounded hood of thatch over a door, on two posts. `frame` is at the foot of the door. */
export function addThatchHood(into: Builder, frame: Frame, dress: Dress): void {
	const [half, deep, foot, high] = [98, 92, 205, 92];
	const arc = Array.from({ length: 9 }, (_, k) => {
		const turn = (k / 8) * Math.PI;
		return [-Math.cos(turn) * half, foot + Math.sin(turn) ** 0.85 * high] as const;
	});
	into.set(COVER.thatch, dress.coverTint, 0);
	const inner = arc.map(([x, z]) => [x * 0.8, foot - 12 + (z - foot) * 0.74] as const);
	for (let k = 1; k < arc.length; k++) {
		const [[x0, z0], [x1, z1]] = [arc[k - 1]!, arc[k]!];
		const [[p0, q0], [p1, q1]] = [inner[k - 1]!, inner[k]!];
		// Its outside leans back to the wall, its front shows how thick it is, and it is dark beneath.
		addFace(
			into,
			frame,
			[
				[x0, deep, z0],
				[x0 * 0.94, 0, z0 + 22],
				[x1 * 0.94, 0, z1 + 22],
				[x1, deep, z1],
			],
			[
				[x0 / 100, -2.2, 0, 0],
				[x0 / 100, -1.3, 0, 0],
				[x1 / 100, -1.3, 0, 0],
				[x1 / 100, -2.2, 0, 0],
			],
		);
		addFace(into, frame, [
			[p0, deep + 7, q0],
			[x0, deep, z0],
			[x1, deep, z1],
			[p1, deep + 7, q1],
		]);
		addFace(into, frame, [
			[p0, 0, q0],
			[p0, deep + 7, q0],
			[p1, deep + 7, q1],
			[p1, 0, q1],
		]);
	}
}
