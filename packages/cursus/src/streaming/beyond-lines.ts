import { type BeyondData, LandBeyond } from "../data/land-beyond.ts";

/** Strips along the lines on the land beyond a world. */
export interface BeyondLinesMesh {
	/** As those of `BackdropSideMesh`. */
	positions: Float32Array<ArrayBuffer>;
	/** Per vertex: its normal, then how far it is from the edge as a share of the furthest. */
	normals: Int16Array<ArrayBuffer>;
	/** Code of the ground class at each vertex. */
	grounds: Uint8Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
}

/** Metres that a strip is above the land, next to the edge and for each metre from it. */
const LIFT = { near: 0.02, more: 0.0012, most: 1.2 } as const;
/** A line is never narrower than this share of its distance from the edge, or it would not be seen. */
const NARROWEST = 0.0022;

/** Metres between the places along a line where it is laid on the land, by how far out it is. */
function stride(out: number): number {
	return Math.min(160, Math.max(4, out * 0.05));
}

/**
 * Lays each line on the land as a strip, which follows every fold of it near the
 * edge and only roughly far away. Meant to run in a worker.
 */
export function buildBeyondLines(data: BeyondData): BeyondLinesMesh | undefined {
	if (data.lines.length === 0) return undefined;
	const land = new LandBeyond(data);
	const { layout } = data.backdrop;
	const furthest = layout.land.rows.at(-1)!;
	const positions: number[] = [];
	const normals: number[] = [];
	const grounds: number[] = [];
	const index: number[] = [];
	for (const { points, width, ground } of data.lines) {
		const along = resample(points, land, layout.west, layout.south);
		let before = false;
		for (let k = 0; k < along.length; k += 2) {
			const [x, y] = [along[k]!, along[k + 1]!];
			const [p, n] = [Math.max(0, k - 2), Math.min(along.length - 2, k + 2)];
			const [dx, dy] = [along[n]! - along[p]!, along[n + 1]! - along[p + 1]!];
			const long = Math.hypot(dx, dy) || 1;
			const out = Math.max(0, land.distance(x + layout.west, y + layout.south));
			const half = Math.max(width, out * NARROWEST) / 2;
			const [sx, sy] = [(-dy / long) * half, (dx / long) * half];
			const sides = [1, -1].map((side) => {
				const [u, v] = [x + sx * side, y + sy * side];
				return [u, v, heightNear(land, u + layout.west, v + layout.south)] as const;
			});
			if (sides.some(([, , height]) => height === undefined)) {
				before = false;
				continue;
			}
			const lift = Math.min(LIFT.most, LIFT.near + out * LIFT.more);
			const first = positions.length / 3;
			const [behind, ahead] = [p, n].map((at) =>
				heightNear(land, along[at]! + layout.west, along[at + 1]! + layout.south),
			);
			/** How much it rises for each metre along the line, and to the left of it. */
			const grade = behind === undefined || ahead === undefined ? 0 : (ahead - behind) / long;
			const tilt = (sides[0]![2]! - sides[1]![2]!) / (2 * half);
			const size = Math.hypot(1, grade, tilt);
			const east = (grade * dx - tilt * dy) / long;
			const north = (grade * dy + tilt * dx) / long;
			const normal = [-east, 1, north].map((each) => Math.round((each / size) * 32767));
			for (const [u, v, height] of sides) {
				positions.push(u - layout.width / 2, height! + lift, layout.height / 2 - v);
				normals.push(...normal, Math.round((out / furthest) * 32767));
				grounds.push(ground);
			}
			if (before) index.push(first - 2, first - 1, first + 1, first - 2, first + 1, first);
			before = true;
		}
	}
	if (index.length === 0) return undefined;
	return {
		positions: Float32Array.from(positions),
		normals: Int16Array.from(normals),
		grounds: Uint8Array.from(grounds),
		index: Uint32Array.from(index),
	};
}

/** Height of the land, or of the edge itself a hair inside it. */
function heightNear(land: LandBeyond, x: number, y: number): number | undefined {
	const out = land.distance(x, y);
	if (out > 0) return land.heightAt(x, y);
	// The corner of a strip that crosses the edge at a slant is a little way inside.
	if (out < -30) return undefined;
	const { west, south, width, height } = land.data.backdrop.layout;
	const [u, v] = [x - west, y - south];
	const inside = [v, height - v, u, width - u];
	const nearest = inside.indexOf(Math.min(...inside));
	const beyond = 1e-3;
	const [a, b] = [
		[x, south - beyond],
		[x, south + height + beyond],
		[west - beyond, y],
		[west + width + beyond, y],
	][nearest]!;
	return land.heightAt(a!, b!);
}

/** A line with more points, so that none is further from the next than the land allows. */
function resample(points: Float32Array, land: LandBeyond, west: number, south: number): number[] {
	const found = [points[0]!, points[1]!];
	for (let k = 0; k + 3 < points.length; k += 2) {
		const [ax, ay] = [points[k]!, points[k + 1]!];
		const [dx, dy] = [points[k + 2]! - ax, points[k + 3]! - ay];
		const long = Math.hypot(dx, dy);
		for (let at = 0; at < long;) {
			const t = at / long;
			at += stride(Math.max(0, land.distance(ax + dx * t + west, ay + dy * t + south)));
			if (at > long - 1) at = long;
			found.push(ax + (dx * at) / (long || 1), ay + (dy * at) / (long || 1));
		}
	}
	return found;
}
