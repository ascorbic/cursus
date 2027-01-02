/**
 * A tile's ground is drawn in square blocks. Each has as many cells as any other, so a block
 * of a coarser step covers more ground. They form a quadtree over the tile: how high
 * the ground of each is, and how far off it is when only every second, fourth or eighth
 * sample of it is drawn, is worked out once, along with the tile's mesh.
 */

/** Cells along a side of a block, and how many times over a block's step can be doubled. */
export const BLOCK_CELLS = 16;
export const BLOCK_DOUBLINGS = 3;

/**
 * Values for each block: its lowest and highest metres, and the most metres that it is off by. That is
 * infinite for a block of the finest step with a hole in it, and for coarser ones that it is in or beside.
 */
export const BLOCK_VALUES = 3;

/** Cells along a side of a block of a tile, which can itself be small. */
export function blockCells(intervals: number): number {
	return Math.min(BLOCK_CELLS, intervals);
}

/** Most times over that the step of a tile's blocks can be doubled. */
export function blockDoublings(intervals: number): number {
	return Math.min(BLOCK_DOUBLINGS, Math.log2(intervals / blockCells(intervals)));
}

/** Where the blocks of a step start among a tile's, counted in blocks. */
export function firstBlock(intervals: number, doublings: number): number {
	let first = 0;
	for (let m = 0; m < doublings; m++) first += (intervals / (blockCells(intervals) << m)) ** 2;
	return first;
}

/**
 * Measures a tile's blocks, those of the finest step first and each step's by rows from the
 * south-west. `height` is that of a vertex, or `undefined` where there is no data, which makes a hole.
 */
export function measureBlocks(
	intervals: number,
	height: (a: number, b: number) => number | undefined,
): Float32Array<ArrayBuffer> {
	const cells = blockCells(intervals);
	const most = blockDoublings(intervals);
	const row = intervals + 1;
	const heights = new Float64Array(row * row);
	for (let b = 0; b < row; b++) {
		for (let a = 0; a < row; a++) heights[b * row + a] = height(a, b) ?? NaN;
	}
	const blocks = new Float32Array(firstBlock(intervals, most + 1) * BLOCK_VALUES);
	/** Whether any of the finest blocks from one to another has a hole, where there are such blocks. */
	const across = intervals / cells;
	const holed = (west: number, east: number, south: number, north: number) => {
		for (let j = Math.max(0, south); j <= Math.min(across - 1, north); j++) {
			for (let i = Math.max(0, west); i <= Math.min(across - 1, east); i++) {
				if (blocks[(j * across + i) * BLOCK_VALUES + 2] === Infinity) return true;
			}
		}
		return false;
	};
	let at = 0;
	for (let m = 0; m <= most; m++) {
		const step = 1 << m;
		const size = cells * step;
		for (let south = 0; south < intervals; south += size) {
			for (let west = 0; west < intervals; west += size) {
				let low = Infinity;
				let high = -Infinity;
				let off = 0;
				for (let b = south; b <= south + size; b++) {
					for (let a = west; a <= west + size; a++) {
						const here = heights[b * row + a]!;
						if (Number.isNaN(here)) {
							off = Infinity;
							continue;
						}
						low = Math.min(low, here);
						high = Math.max(high, here);
						const [x, y] = [a % step, b % step];
						if (x === 0 && y === 0) continue;
						const a0 = a - x;
						const b0 = b - y;
						// Cells on the far edge are those of the next one along, which are as good.
						const a1 = x === 0 ? a0 : a0 + step;
						const b1 = y === 0 ? b0 : b0 + step;
						const from = heights[b0 * row + a0]!;
						const to = heights[b1 * row + a1]!;
						// Cells are split from south-west to north-east.
						const middle = x >= y ? heights[b0 * row + a1]! : heights[b1 * row + a0]!;
						const [first, second] = x >= y ? [x, y] : [y, x];
						const drawn = from + ((middle - from) * first + (to - middle) * second) / step;
						// Without data at one of them there is nothing to compare with.
						off = Math.max(off, Number.isNaN(drawn) ? Infinity : Math.abs(drawn - here));
					}
				}
				if (step > 1) {
					// What is drawn around a hole keeps to no other's edge, so all beside it have to fit it.
					const [i, j] = [west / cells, south / cells];
					if (holed(i - 1, i + step, j - 1, j + step)) off = Infinity;
				}
				blocks[at++] = low;
				blocks[at++] = high;
				blocks[at++] = off;
			}
		}
	}
	return blocks;
}
