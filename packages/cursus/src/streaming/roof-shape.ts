import type { BuildingRecord, Position, RoofForm } from "../data/vectors.ts";
import { polygonDistance } from "./polygon.ts";

// Everything here is in centimetres, as the records are, and heights are above a building's base.

/** One slope of a roof, as a plane: its height is `c + a * east + b * north`. */
export interface Slope {
	a: number;
	b: number;
	c: number;
}

/** A part of a building under one roof. */
export interface RoofPart {
	form: RoofForm;
	/** Anticlockwise, and then its holes, clockwise. */
	rings: readonly (readonly Position[])[];
	/** The roof is as high as the lowest of these. */
	slopes: readonly Slope[];
	eaves: number;
	ridge: number;
	/** Which way the ridge runs, or up a roof with one slope, as a direction of length 1. */
	along: Position;
	/** From the middle to an edge, across the ridge. */
	reach: number;
}

/** What has a roof: a building, or anything else that is level on top. */
export type Roofed = Pick<BuildingRecord, "footprint" | "height"> &
	Partial<Pick<BuildingRecord, "roofs">>;

export const heightOn = ({ a, b, c }: Slope, [east, north]: Position): number =>
	c + a * east + b * north;

/** Height of a roof over a position, going on past its edges at the same slope. */
export function roofHeight({ slopes }: RoofPart, at: Position): number {
	let lowest = Infinity;
	for (const slope of slopes) lowest = Math.min(lowest, heightOn(slope, at));
	return lowest;
}

/** The parts of a building, each with its roof, as `docs/formats/world.md` defines them. */
export function roofParts({ footprint, height, roofs = [] }: Roofed): RoofPart[] {
	if (roofs.length === 0) {
		const rings = [footprint.outer, ...footprint.holes];
		const level = { a: 0, b: 0, c: height };
		const along: Position = [0, 1];
		return [
			{ form: "flat", rings, slopes: [level], eaves: height, ridge: height, along, reach: 0 },
		];
	}
	return roofs.map(({ form, direction, hips, eaves, ridge, outline }) => {
		const rings = outline ? [outline] : [footprint.outer, ...footprint.holes];
		const angle = (direction * Math.PI) / 1800;
		const along: Position = [Math.sin(angle), Math.cos(angle)];
		const extent = ([x, y]: Position): [middle: number, half: number] => {
			const values = rings[0]!.map(([east, north]) => east * x + north * y);
			const [low, high] = [Math.min(...values), Math.max(...values)];
			return [(low + high) / 2, (high - low) / 2];
		};
		const rise = ridge - eaves;
		/** The plane that is at the eaves where `way` comes to `from`, and at the ridge `over` on. */
		const slope = (way: Position, from: number, over: number): Slope => ({
			a: (rise / over) * way[0],
			b: (rise / over) * way[1],
			c: eaves - (rise / over) * from,
		});
		const made = { form, rings, eaves, ridge, along };
		const [middle, length] = extent(along);
		if (form === "flat" || rise <= 0 || length === 0) {
			return { ...made, slopes: [{ a: 0, b: 0, c: ridge }], reach: 0 };
		}
		if (form === "mono-pitch") {
			return { ...made, slopes: [slope(along, middle - length, 2 * length)], reach: length };
		}
		const across: Position = [-along[1], along[0]];
		const back = ([x, y]: Position): Position => [-x, -y];
		const [centre, reach] = extent(across);
		const slopes = [
			slope(across, centre - reach, reach),
			slope(back(across), -centre - reach, reach),
		];
		// An end is as steep as the sides, unless the roof is too short for that.
		const run = Math.min(reach, hips[0] && hips[1] ? length : 2 * length);
		if (hips[0]) slopes.push(slope(along, middle - length, run));
		if (hips[1]) slopes.push(slope(back(along), -middle - length, run));
		return { ...made, slopes, reach };
	});
}

/** The highest part of a building above its base. */
export function topOf(building: Roofed): number {
	const { roofs = [], height } = building;
	return roofs.length > 0 ? Math.max(...roofs.map(({ ridge }) => ridge)) : height;
}

/**
 * The highest that a roof comes within `reach` of a position, above the building's base, for
 * standing something that wide on it. Nothing if no part of the building is that near.
 */
export function roofNear(building: Roofed, at: Position, reach: number): number | undefined {
	let highest: number | undefined;
	for (const part of roofParts(building)) {
		const [outer, ...holes] = part.rings.map((ring) => [...ring]);
		if (polygonDistance({ outer: outer!, holes }, at[0], at[1]) > reach) continue;
		const steepest = Math.max(...part.slopes.map(({ a, b }) => Math.hypot(a, b)));
		const height = Math.min(part.ridge, roofHeight(part, at) + steepest * reach);
		highest = Math.max(highest ?? -Infinity, height);
	}
	return highest;
}

/** What is left of a ring where a value that changes evenly is not below 0. */
export function clip(ring: readonly Position[], value: (at: Position) => number): Position[] {
	const kept: Position[] = [];
	for (let k = 0; k < ring.length; k++) {
		const [from, to] = [ring[k]!, ring[(k + 1) % ring.length]!];
		const [a, b] = [value(from), value(to)];
		if (a >= 0) kept.push(from);
		if (a >= 0 === b >= 0) continue;
		const t = a / (a - b);
		kept.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]);
	}
	return kept;
}

/** The part of a ring over which one slope of a roof is the lowest. */
export function underSlope(
	ring: readonly Position[],
	slopes: readonly Slope[],
	which: number,
): Position[] {
	const slope = slopes[which]!;
	let left = [...ring];
	for (const [k, other] of slopes.entries()) {
		if (k !== which) left = clip(left, (at) => heightOn(other, at) - heightOn(slope, at));
	}
	return left;
}

/** Places along a line, from 0 to 1, where a roof changes from one slope to another, in order. */
export function bends(slopes: readonly Slope[], from: Position, to: Position): number[] {
	const found: number[] = [];
	for (let i = 0; i < slopes.length; i++) {
		for (let j = i + 1; j < slopes.length; j++) {
			const [start, end] = [from, to].map(
				(at) => heightOn(slopes[i]!, at) - heightOn(slopes[j]!, at),
			) as [number, number];
			if (start * end >= 0) continue;
			const t = start / (start - end);
			const at: Position = [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
			const height = heightOn(slopes[i]!, at);
			// Where two slopes cross above a third, nothing shows.
			if (slopes.every((slope) => heightOn(slope, at) >= height - 1e-6)) found.push(t);
		}
	}
	return found.sort((a, b) => a - b);
}
