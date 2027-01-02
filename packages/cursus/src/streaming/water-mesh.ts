import type { WaterRecord } from "../data/vectors.ts";

/** What a world's lattice says that is needed to place its water. */
export interface WaterLattice {
	/** Metres between samples. */
	spacing: number;
	/** How heights are encoded. */
	scale: number;
	offset: number;
}

/** The surface of all the water in a chunk. */
export interface WaterMeshData {
	/** Metres east of the chunk's south-west corner, up from the datum, and south of the corner. */
	positions: Float32Array<ArrayBuffer>;
	/**
	 * Per vertex: how deep it is in metres, below 0 under the bank; how fast it runs east and
	 * north, which are both 0 if it is still; and how white it is, where it falls steeply.
	 */
	looks: Float32Array<ArrayBuffer>;
	/** Triangles, which wind anticlockwise from above. */
	index: Uint32Array<ArrayBuffer>;
	/** Centre and radius of a sphere around it all. */
	sphere: [x: number, y: number, z: number, radius: number];
}

/** How far under the bank the surface is taken to be, in metres, next to the water. */
const UNDER_BANK = -0.1;
/** Falls, in metres for each metre along, from which water starts to be white and is as white as it gets. */
const WHITE = [0.025, 0.12] as const;

interface Sample {
	vertex: number;
	level: number;
	depth: number;
	east: number;
	north: number;
}

/**
 * Joins the samples of water into a surface. It has a cell wherever the samples at all
 * four corners have a height and one of them is water, so it goes a little way
 * into the bank, which hides its edge. Meant to run in a worker.
 */
export function buildWaterMesh(
	waters: readonly WaterRecord[],
	{ spacing, scale, offset }: WaterLattice,
): WaterMeshData | undefined {
	const positions: number[] = [];
	const looks: number[] = [];
	const index: number[] = [];
	for (const { runs, levels, depths, headings } of waters) {
		const rows = new Map<number, Map<number, Sample>>();
		let k = 0;
		let level = 0;
		let heading = 0;
		for (const [row, first, count] of runs) {
			const samples = rows.get(row) ?? new Map<number, Sample>();
			rows.set(row, samples);
			for (let n = 0; n < count; n++, k++) {
				level += levels[k]!;
				heading += headings[k] ?? 0;
				const angle = (heading * 2 * Math.PI) / 180;
				const runs = headings.length > 0;
				samples.set(first + n, {
					vertex: -1,
					level: offset + level * scale,
					depth: depths[k]! > 0 ? depths[k]! / 100 : UNDER_BANK,
					east: runs ? Math.sin(angle) : 0,
					north: runs ? Math.cos(angle) : 0,
				});
			}
		}
		const use = (row: number, column: number, sample: Sample): number => {
			if (sample.vertex >= 0) return sample.vertex;
			sample.vertex = positions.length / 3;
			positions.push(column * spacing, sample.level, -row * spacing);
			const beside = (a: number, b: number) => rows.get(row + b)?.get(column + a)?.level;
			const slope = (a: number, b: number) => {
				const [before, after] = [beside(-a, -b), beside(a, b)];
				if (before === undefined || after === undefined) return 0;
				return (after - before) / (2 * spacing);
			};
			const fall = Math.hypot(slope(1, 0), slope(0, 1));
			const white = Math.min(1, Math.max(0, (fall - WHITE[0]) / (WHITE[1] - WHITE[0])));
			looks.push(sample.depth, sample.east, sample.north, white);
			return sample.vertex;
		};
		for (const [row, samples] of rows) {
			const above = rows.get(row + 1);
			if (!above) continue;
			for (const [column, sw] of samples) {
				const se = samples.get(column + 1);
				const nw = above.get(column);
				const ne = above.get(column + 1);
				if (!se || !nw || !ne) continue;
				if (Math.max(sw.depth, se.depth, nw.depth, ne.depth) <= 0) continue;
				const [a, b, c, d] = [
					use(row, column, sw),
					use(row, column + 1, se),
					use(row + 1, column + 1, ne),
					use(row + 1, column, nw),
				];
				index.push(a, b, c, a, c, d);
			}
		}
	}
	if (index.length === 0) return undefined;
	const low = [Infinity, Infinity, Infinity];
	const high = [-Infinity, -Infinity, -Infinity];
	for (const [k, value] of positions.entries()) {
		low[k % 3] = Math.min(low[k % 3]!, value);
		high[k % 3] = Math.max(high[k % 3]!, value);
	}
	const middle = low.map((value, axis) => (value + high[axis]!) / 2) as [number, number, number];
	const radius = Math.hypot(...low.map((value, axis) => high[axis]! - value)) / 2;
	return {
		positions: Float32Array.from(positions),
		looks: Float32Array.from(looks),
		index: Uint32Array.from(index),
		sphere: [...middle, radius],
	};
}
