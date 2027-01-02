import type { Position } from "../data/vectors.ts";
import { BLANK, type Openings } from "./house-openings.ts";

/** Builds the meshes that `createHouseMaterial` draws. */
export class Builder {
	readonly positions: number[] = [];
	readonly normals: number[] = [];
	readonly places: number[] = [];
	readonly fabrics: number[] = [];
	readonly openings: number[] = [];
	readonly index: number[] = [];
	#fabric: number[] = [];
	#opening: number[] = [];

	/** What the vertices after this are made of. */
	set(fabric: number, tint: number, pale: number, openings: Openings = BLANK): void {
		this.#fabric = [
			fabric,
			Math.floor(tint * 255.99),
			Math.min(255, Math.round(openings.storey / 2)),
			Math.round(pale * 255),
		];
		this.#opening = [openings.kind, openings.bays, openings.storeys, openings.door];
	}

	add(
		[east, north]: Position,
		height: number,
		normal: readonly number[],
		place: readonly [number, number, number, number],
	): number {
		this.positions.push(east / 100, height / 100, -north / 100);
		for (const value of normal) this.normals.push(Math.round(value * 127));
		this.normals.push(0);
		this.places.push(...place);
		this.fabrics.push(...this.#fabric);
		this.openings.push(...this.#opening);
		return this.positions.length / 3 - 1;
	}
}

/** A place on a wall to put things by: its foot, the way out of the wall, and the way along it. */
export interface Frame {
	at: Position;
	out: Position;
	/** To the right of `out`, so that it, `out` and up are a right-handed set. */
	side: Position;
	/** In centimetres above datum. */
	base: number;
}

export const frameAt = (at: Position, out: Position, base: number): Frame => ({
	at,
	out,
	side: [out[1], -out[0]],
	base,
});

/** A corner in a frame: how far along, how far out, and how high, in centimetres. */
export type Corner = readonly [along: number, out: number, up: number];

/** Triangles between corners that run anticlockwise from in front, all of one plane. */
export function addFace(
	into: Builder,
	{ at, out, side, base }: Frame,
	corners: readonly Corner[],
	places?: readonly (readonly [number, number, number, number])[],
): void {
	const points = corners.map(([x, y, z]) => [
		at[0] + side[0] * x + out[0] * y,
		at[1] + side[1] * x + out[1] * y,
		z,
	]);
	const [a, b, c] = points as [number[], number[], number[]];
	const [u, v] = [b, c].map((each) => each.map((value, n) => value - a[n]!)) as [
		number[],
		number[],
	];
	const across = [
		u[1]! * v[2]! - u[2]! * v[1]!,
		u[2]! * v[0]! - u[0]! * v[2]!,
		u[0]! * v[1]! - u[1]! * v[0]!,
	];
	const size = Math.hypot(...across) || 1;
	// From east, north and up to the scene's east, up and south.
	const normal = [across[0]! / size, across[2]! / size, -across[1]! / size];
	const made = points.map(([east, north, up], k) =>
		into.add(
			[east!, north!],
			base + up!,
			normal,
			// Well above the foot of a wall and below its top, so that it is neither damp nor in shadow.
			places?.[k] ?? [
				(Math.abs(normal[1]!) > 0.9 ||
				Math.abs(across[0]! * out[0] + across[1]! * out[1]) > 0.7 * size
					? corners[k]![0]
					: corners[k]![1]) / 100,
				up! / 100 + 1,
				9,
				9,
			],
		),
	);
	for (let n = 2; n < made.length; n++) into.index.push(made[0]!, made[n - 1]!, made[n]!);
}

/** An upright box between two corners. Its back and its foot are left out, as they are hidden. */
export function addBox(
	into: Builder,
	frame: Frame,
	[x0, y0, z0]: Corner,
	[x1, y1, z1]: Corner,
	{ back = false, foot = false } = {},
): void {
	addFace(into, frame, [
		[x0, y1, z0],
		[x0, y1, z1],
		[x1, y1, z1],
		[x1, y1, z0],
	]);
	addFace(into, frame, [
		[x0, y0, z0],
		[x0, y0, z1],
		[x0, y1, z1],
		[x0, y1, z0],
	]);
	addFace(into, frame, [
		[x1, y1, z0],
		[x1, y1, z1],
		[x1, y0, z1],
		[x1, y0, z0],
	]);
	addFace(into, frame, [
		[x0, y0, z1],
		[x1, y0, z1],
		[x1, y1, z1],
		[x0, y1, z1],
	]);
	if (back) {
		addFace(into, frame, [
			[x1, y0, z0],
			[x1, y0, z1],
			[x0, y0, z1],
			[x0, y0, z0],
		]);
	}
	if (foot) {
		addFace(into, frame, [
			[x0, y0, z0],
			[x0, y1, z0],
			[x1, y1, z0],
			[x1, y0, z0],
		]);
	}
}
