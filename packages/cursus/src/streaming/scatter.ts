/**
 * Repeatable randomness for placing things. Everything here is whole-number
 * arithmetic and the four basic operations, which give the same answer on every
 * machine, and depends only on a place and a salt.
 */

/** A number from 0 up to but not including 1 for a whole-numbered place. */
export function scatter(x: number, y: number, salt: number): number {
	let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(salt, 1440662683);
	h = Math.imul(h ^ (h >>> 15), 2246822519);
	h = Math.imul(h ^ (h >>> 13), 3266489917);
	return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}

/** Smooth noise from 0 to 1 that varies over about one unit. */
export function smoothScatter(x: number, y: number, salt: number): number {
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const ease = (t: number) => t * t * (3 - 2 * t);
	const u = ease(x - x0);
	const v = ease(y - y0);
	const south = scatter(x0, y0, salt) * (1 - u) + scatter(x0 + 1, y0, salt) * u;
	const north = scatter(x0, y0 + 1, salt) * (1 - u) + scatter(x0 + 1, y0 + 1, salt) * u;
	return south * (1 - v) + north * v;
}
