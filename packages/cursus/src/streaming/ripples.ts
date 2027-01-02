/** Pixels along a side of the picture that `buildRipples` makes. */
export const RIPPLE_SIZE = 256;

function scramble(x: number, y: number, salt: number): number {
	let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(salt, 974634777);
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}

/** Smooth noise from 0 to 1 that repeats after `cells` cells. */
function noise(x: number, y: number, cells: number, salt: number): number {
	const [a, b] = [Math.floor(x), Math.floor(y)];
	const ease = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
	const [u, v] = [ease(x - a), ease(y - b)];
	const at = (i: number, j: number) => scramble((a + i) % cells, (b + j) % cells, salt);
	const south = at(0, 0) * (1 - u) + at(1, 0) * u;
	const north = at(0, 1) * (1 - u) + at(1, 1) * u;
	return south * (1 - v) + north * v;
}

/**
 * Noise of several sizes that repeats at its edges, for water: how ripples lean
 * east and north, about a middle of a half, in red and green; broad patches in blue;
 * and fine grain in alpha.
 */
export function buildRipples(): Uint8Array<ArrayBuffer> {
	const size = RIPPLE_SIZE;
	const height = new Float32Array(size * size);
	const sum = (x: number, y: number, first: number, octaves: number, salt: number) => {
		let [total, most, weight] = [0, 0, 1];
		for (let n = 0; n < octaves; n++) {
			const cells = first * 2 ** n;
			total += noise((x / size) * cells, (y / size) * cells, cells, salt + n) * weight;
			most += weight;
			weight *= 0.55;
		}
		return total / most;
	};
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) height[y * size + x] = sum(x, y, 9, 4, 1);
	}
	const pixels = new Uint8Array(size * size * 4);
	const byte = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 255);
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const at = (a: number, b: number) =>
				height[((y + b + size) % size) * size + ((x + a + size) % size)]!;
			const k = (y * size + x) * 4;
			pixels[k] = byte(0.5 + (at(1, 0) - at(-1, 0)) * 3.2);
			pixels[k + 1] = byte(0.5 + (at(0, 1) - at(0, -1)) * 3.2);
			pixels[k + 2] = byte(0.5 + (sum(x, y, 5, 3, 20) - 0.5) * 1.5);
			pixels[k + 3] = byte(0.5 + (sum(x, y, 24, 2, 40) - 0.5) * 1.6);
		}
	}
	return pixels;
}
