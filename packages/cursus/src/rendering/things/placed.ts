import type { ThingRecord } from "../../data/vectors.ts";
import { type Block, facingOf, type ThingForm } from "./form.ts";

/** A place, in metres east, north and up from wherever it is measured from. */
export type Place = readonly [east: number, north: number, up: number];

/** The axes of a thing's model: which way its x and its z go, as east and north. */
export function axesOf(form: ThingForm, thing: ThingRecord) {
	const turn = (facingOf(form, thing) * Math.PI) / 180;
	const [sine, cosine] = [Math.sin(turn), Math.cos(turn)];
	return { x: [sine, cosine] as const, z: [cosine, -sine] as const };
}

/** A box of a thing, in metres from the corner of its chunk and above datum. */
export function boxOf(form: ThingForm, thing: ThingRecord, block: Block) {
	const { x, z } = axesOf(form, thing);
	const { up = 0, stretch = 1 } = form.stance?.(thing) ?? {};
	const middle = (range: readonly [number, number]) => (range[0] + range[1]) / 2;
	const half = (range: readonly [number, number]) => (range[1] - range[0]) / 2;
	const [a, b] = [middle(block.x), middle(block.z)];
	return {
		middle: [
			thing.e / 100 + x[0] * a + z[0] * b,
			thing.n / 100 + x[1] * a + z[1] * b,
			thing.ground / 100 + up + middle(block.y) * stretch,
		] as Place,
		half: [half(block.x), half(block.y) * stretch, half(block.z)] as const,
		x,
		z,
	};
}
export type Box = ReturnType<typeof boxOf>;

/** Metres on the level from a place to a box: 0 in it or over it. */
export function awayFrom({ middle, half, x, z }: Box, east: number, north: number): number {
	const [dx, dy] = [east - middle[0], north - middle[1]];
	return Math.hypot(
		Math.max(0, Math.abs(dx * x[0] + dy * x[1]) - half[0]),
		Math.max(0, Math.abs(dx * z[0] + dy * z[1]) - half[2]),
	);
}

/** How far along a line of sight a box is, or `undefined` if it misses. `way` has a length of 1. */
export function castToBox(
	{ middle, half, x, z }: Box,
	from: Place,
	way: Place,
	more = 0,
): number | undefined {
	const at = [from[0] - middle[0], from[1] - middle[1], from[2] - middle[2]] as const;
	let [enter, leave] = [0, Infinity];
	for (const [start, step, size] of [
		[at[0] * x[0] + at[1] * x[1], way[0] * x[0] + way[1] * x[1], half[0]],
		[at[2], way[2], half[1]],
		[at[0] * z[0] + at[1] * z[1], way[0] * z[0] + way[1] * z[1], half[2]],
	] as const) {
		const reach = size + more;
		if (Math.abs(step) < 1e-9) {
			if (Math.abs(start) > reach) return undefined;
			continue;
		}
		const [a, b] = [(-reach - start) / step, (reach - start) / step];
		enter = Math.max(enter, Math.min(a, b));
		leave = Math.min(leave, Math.max(a, b));
	}
	return enter <= leave ? enter : undefined;
}
