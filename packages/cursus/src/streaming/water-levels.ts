import type { WaterRecord } from "../data/vectors.ts";
import { tileLayout } from "../data/tile.ts";
import type { ChunkLayer } from "./chunk-layer.ts";
import type { VectorChunkData } from "./jobs.ts";

/** Metres from the nearest sample of a water's surface to which its level says anything about a bank. */
export const BANK_REACH = 3;

/** Samples of a water's surface as x and y in metres from some corner and its height above datum, three to each. */
export type WaterLevels = Float32Array<ArrayBuffer>;

/**
 * The surface of all the water on and around a square of ground, or `undefined` if it is not
 * yet known what there is. `easting` and `northing` are its corner in metres.
 */
export function watersAround(
	vectors: ChunkLayer<VectorChunkData>,
	layout: Pick<ReturnType<typeof tileLayout>, "scale" | "offset">,
	spacing: number,
	easting: number,
	northing: number,
	size: number,
): WaterLevels | undefined {
	const { grid } = vectors;
	const first = grid.chunkAt(easting - BANK_REACH, northing - BANK_REACH);
	const last = grid.chunkAt(easting + size + BANK_REACH, northing + size + BANK_REACH);
	const found: number[] = [];
	for (let y = first.y; y <= last.y; y++) {
		for (let x = first.x; x <= last.x; x++) {
			if (!vectors.settledAt(grid.toEasting(x, 1), grid.toNorthing(y, 1))) return undefined;
			const waters = vectors.chunk(x, y)?.data?.records.waters;
			if (!waters?.length) continue;
			const [east, north] = [grid.toEasting(x, 0) - easting, grid.toNorthing(y, 0) - northing];
			for (const water of waters) addSamples(water, layout, spacing, east, north, size, found);
		}
	}
	return new Float32Array(found);
}

function addSamples(
	{ runs, levels, bounds }: WaterRecord,
	{ scale, offset }: { scale: number; offset: number },
	spacing: number,
	east: number,
	north: number,
	size: number,
	to: number[],
): void {
	const isNear = (at: number) => at > -BANK_REACH && at < size + BANK_REACH;
	const [west, south, right, top] = bounds.map((each) => each / 100) as [
		number,
		number,
		number,
		number,
	];
	if (east + right < -BANK_REACH || east + west > size + BANK_REACH) return;
	if (north + top < -BANK_REACH || north + south > size + BANK_REACH) return;
	let k = 0;
	let level = 0;
	for (const [row, first, count] of runs) {
		const y = north + row * spacing;
		for (let n = 0; n < count; n++, k++) {
			level += levels[k]!;
			const x = east + (first + n) * spacing;
			if (isNear(x) && isNear(y)) to.push(x, y, offset + level * scale);
		}
	}
}

/** For each sample of a square, the height of the nearest water within `BANK_REACH`, or NaN. Its first sample is `margin` samples before the corner. */
export function spreadLevels(
	levels: WaterLevels,
	size: number,
	margin: number,
	spacing: number,
): Float32Array<ArrayBuffer> {
	const found = new Float32Array(size * size).fill(NaN);
	const away = new Float32Array(size * size).fill(BANK_REACH);
	const reach = Math.ceil(BANK_REACH / spacing);
	for (let k = 0; k < levels.length; k += 3) {
		const [x, y] = [levels[k]! / spacing + margin, levels[k + 1]! / spacing + margin];
		const [a0, b0] = [Math.round(x), Math.round(y)];
		for (let b = Math.max(0, b0 - reach); b <= Math.min(size - 1, b0 + reach); b++) {
			for (let a = Math.max(0, a0 - reach); a <= Math.min(size - 1, a0 + reach); a++) {
				const distance = Math.hypot(a - x, b - y) * spacing;
				if (distance >= away[b * size + a]!) continue;
				away[b * size + a] = distance;
				found[b * size + a] = levels[k + 2]!;
			}
		}
	}
	return found;
}
