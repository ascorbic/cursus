import type { BuildingRecord, Position } from "../data/vectors.ts";
import { inPolygon, polygonArea } from "./polygon.ts";

/** What holds up a roof with no walls, in centimetres. */
export interface Posts {
	places: Position[];
	/** How wide each is. */
	width: number;
	/** The direction of its length, as a vector of length 1. */
	along: Position;
}

/** In centimetres: how far apart posts are, and how far in from the edges. */
const APART = 520;
const INSET = 45;
/** A roof this narrow, and not small, stands on one row along its middle, as those over pumps do. */
const SINGLE = { width: 1000, area: 50 };
/** A roof this large, in square metres, has many slim posts. */
const LARGE = 800;

/** The direction of the longest side of a footprint. */
export function longestSide(ring: readonly Position[]): Position {
	let [longest, way] = [0, [1, 0] as Position];
	for (let k = 0; k < ring.length; k++) {
		const [from, to] = [ring[k]!, ring[(k + 1) % ring.length]!];
		const [x, y] = [to[0] - from[0], to[1] - from[1]];
		const length = Math.hypot(x, y);
		if (length > longest) [longest, way] = [length, [x / length, y / length]];
	}
	return way;
}

/** Where the posts of an open building stand. The map does not say, so they are set out evenly. */
export function postsOf({ footprint }: Pick<BuildingRecord, "footprint">): Posts {
	let along = longestSide(footprint.outer);
	const extent = ([x, y]: Position): [low: number, size: number] => {
		const values = footprint.outer.map(([east, north]) => east * x + north * y);
		const low = Math.min(...values);
		return [low, Math.max(...values) - low];
	};
	let [start, length] = extent(along);
	let across: Position = [-along[1], along[0]];
	let [side, width] = extent(across);
	if (width > length) {
		[along, across] = [across, [-across[1], across[0]]];
		[start, length] = extent(along);
		[side, width] = extent(across);
	}
	const area = polygonArea(footprint) / 1e4;
	const single = width <= SINGLE.width && area >= SINGLE.area;
	const columns = Math.max(2, Math.round(length / APART) + (single ? 0 : 1));
	const rows = single ? 1 : Math.max(2, Math.round(width / APART) + 1);
	const spread = (k: number, count: number, low: number, size: number, inside: boolean) =>
		inside
			? low + ((k + 0.5) * size) / count
			: low + INSET + (k * Math.max(0, size - 2 * INSET)) / (count - 1);
	const places: Position[] = [];
	for (let row = 0; row < rows; row++) {
		const b = spread(row, rows, side, width, single);
		for (let column = 0; column < columns; column++) {
			const a = spread(column, columns, start, length, single);
			const at: Position = [a * along[0] + b * across[0], a * along[1] + b * across[1]];
			if (inPolygon(footprint, at[0], at[1])) places.push(at);
		}
	}
	return { places, width: area < SINGLE.area || area > LARGE ? 14 : 32, along };
}

/** The corners of a post, anticlockwise from above. */
export function postCorners([east, north]: Position, { width, along: [x, y] }: Posts): Position[] {
	const half = width / 2;
	return (
		[
			[-half, -half],
			[half, -half],
			[half, half],
			[-half, half],
		] as const
	).map(([a, b]) => [east + a * x - b * y, north + a * y + b * x]);
}
