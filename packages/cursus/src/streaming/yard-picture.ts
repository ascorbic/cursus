import type { YardRecord } from "../data/vectors.ts";

/**
 * Yards, drives and paths near the viewer, from their own outlines: the classes of the ground
 * have them in steps of a metre, which would show at the edge of a drive.
 */

/** What the picture tells apart, other than tarmac, which is what is none of them. */
const KINDS = ["yard.concrete", "yard.gravel", "yard.paving"] as const;
/** Samples of the picture to one of the ground's classes. */
export const YARD_FINER = 2;
/** Metres from an edge over which a sample goes from nothing to all of it. */
export const YARD_SPAN = 1;
/** Numbers in `packYards` for each corner. */
const HEAD = 3;

/** Outlines as plain numbers, in metres from a place: how many corners, the kind, which ring, then the corners. */
export type PackedYards = Float32Array<ArrayBuffer>;

/** Packs the hard ground that reaches a square. `west` and `south` are its corner in the chunk, in metres. */
export function packYards(
	yards: readonly YardRecord[],
	west: number,
	south: number,
	size: number,
	to: number[] = [],
): number[] {
	for (const { class: name, bounds, outline } of yards) {
		if (name === "yard.bed") continue;
		const [left, low, right, top] = bounds.map((each) => each / 100) as [
			number,
			number,
			number,
			number,
		];
		if (right < west - 1 || left > west + size + 1) continue;
		if (top < south - 1 || low > south + size + 1) continue;
		const kind = (KINDS as readonly string[]).indexOf(name) + 1;
		for (const [ring, points] of [outline.outer, ...outline.holes].entries()) {
			to.push(points.length, kind, ring);
			for (const [x, y] of points) to.push(x / 100 - west, y / 100 - south);
		}
	}
	return to;
}

export interface YardPicture {
	/** Four values to a sample: how far inside the edge it is, about a middle of 128, then how much is each of `KINDS`. */
	pixels: Uint8Array<ArrayBuffer>;
	/** Metres from each of the ground's samples to the edge of the nearest yard, below 0 in it. */
	edge: Float32Array<ArrayBuffer>;
}

/** Draws yards for a square of ground. `undefined` if there are none. Meant to run in a worker. */
export function buildYardPicture(
	yards: PackedYards | undefined,
	samples: number,
	spacing: number,
): YardPicture | undefined {
	if (!yards || yards.length === 0) return undefined;
	const size = samples * YARD_FINER;
	const step = spacing / YARD_FINER;
	const nearest = new Float32Array(size * size).fill(Infinity);
	const kinds = new Uint8Array(size * size);
	for (let at = 0; at < yards.length;) {
		const kind = yards[at + 1]!;
		const rings: Float32Array[] = [];
		do {
			const count = yards[at]! * 2;
			rings.push(yards.subarray(at + HEAD, at + HEAD + count));
			at += HEAD + count;
		} while (at < yards.length && yards[at + 2]! > 0);
		drawYard(rings, kind, nearest, kinds, size, step);
	}
	const pixels = new Uint8Array(size * size * 4);
	for (let k = 0; k < nearest.length; k++) {
		if (nearest[k] === Infinity) continue;
		const inside = Math.min(1, Math.max(0, 0.5 - nearest[k]! / (2 * YARD_SPAN)));
		pixels[k * 4] = Math.round(inside * 255);
		if (kinds[k]! > 0) pixels[k * 4 + kinds[k]!] = 255;
	}
	const edge = new Float32Array(samples * samples);
	for (let b = 0; b < samples; b++) {
		for (let a = 0; a < samples; a++) {
			edge[b * samples + a] = nearest[(b * size + a) * YARD_FINER]!;
		}
	}
	return { pixels, edge };
}

function drawYard(
	rings: readonly Float32Array[],
	kind: number,
	nearest: Float32Array,
	kinds: Uint8Array,
	size: number,
	step: number,
): void {
	const outer = rings[0]!;
	let [west, south, east, north] = [Infinity, Infinity, -Infinity, -Infinity];
	for (let k = 0; k < outer.length; k += 2) {
		west = Math.min(west, outer[k]!);
		east = Math.max(east, outer[k]!);
		south = Math.min(south, outer[k + 1]!);
		north = Math.max(north, outer[k + 1]!);
	}
	const first = (at: number) => Math.max(0, Math.ceil((at - YARD_SPAN) / step));
	const last = (at: number) => Math.min(size - 1, Math.floor((at + YARD_SPAN) / step));
	for (let b = first(south); b <= last(north); b++) {
		const y = b * step;
		for (let a = first(west); a <= last(east); a++) {
			const x = a * step;
			let inside = false;
			let square = Infinity;
			for (const ring of rings) {
				let [px, py] = [ring[ring.length - 2]!, ring[ring.length - 1]!];
				for (let k = 0; k < ring.length; k += 2) {
					const [qx, qy] = [ring[k]!, ring[k + 1]!];
					if (qy > y !== py > y && x < ((px - qx) * (y - qy)) / (py - qy) + qx) inside = !inside;
					const [dx, dy] = [qx - px, qy - py];
					const length = dx * dx + dy * dy;
					const t =
						length > 0 ? Math.min(1, Math.max(0, ((x - px) * dx + (y - py) * dy) / length)) : 0;
					const [u, v] = [px + dx * t - x, py + dy * t - y];
					square = Math.min(square, u * u + v * v);
					px = qx;
					py = qy;
				}
			}
			const away = Math.sqrt(square) * (inside ? -1 : 1);
			const k = b * size + a;
			if (away >= nearest[k]!) continue;
			nearest[k] = away;
			kinds[k] = kind;
		}
	}
}
