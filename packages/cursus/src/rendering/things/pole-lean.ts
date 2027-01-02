import { scatter } from "../../streaming/scatter.ts";

/** Centimetres along a side of a chunk. A place is the same pole whichever chunk it is measured from. */
const CHUNK = 102_400;
/** Metres that the worst pole leans for each metre up. Most lean much less. */
const MOST = 0.022;

/**
 * How a pole leans, as metres east and north for each metre up. The pole and the wires that it holds
 * are in different lists, and sometimes in different chunks, so both work it out from where it stands.
 */
export function leanOfPole(e: number, n: number): readonly [east: number, north: number] {
	const [x, y] = [((e % CHUNK) + CHUNK) % CHUNK, ((n % CHUNK) + CHUNK) % CHUNK];
	const way = scatter(x, y, 731) * 2 * Math.PI;
	const much = MOST * scatter(x, y, 732) ** 2;
	return [Math.sin(way) * much, Math.cos(way) * much];
}
