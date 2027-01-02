import type { BarrierRecord, WayRecord } from "../data/vectors.ts";
import { PAVEMENT, pavementsOf } from "./road-field.ts";
import { madeOf } from "./road-ways.ts";

/**
 * Where trees beside roads really are. Lidar finds the middle of a crown and not
 * the trunk, and knows nothing of pavements or of what lorries break off.
 */

/** A straight piece of a road, in metres from the corner of its chunk. */
export interface RoadPiece {
	from: readonly [east: number, north: number];
	to: readonly [east: number, north: number];
	/** From its middle to its edge, and to the far edge of the pavement on its left and its right. */
	half: number;
	left: number;
	right: number;
	/** Height to which boughs over it are cut back, in metres, or 0 if nobody does. */
	clear: number;
}

/** Metres from a road or its pavement to the middle of a trunk, and the furthest that one is moved. */
const STEM = { clear: 0.5, most: 3 } as const;
/** How far a trunk can be from where it was found, in metres. */
export const MOVED_TRUNK = STEM.most;
/**
 * Height to which boughs are cut back over a road or a track, and over a path, and the
 * least height of a tree that can have them so high.
 */
const CUT = { height: 5.2, path: 2.6, tall: 8 } as const;
/** From the middle of a path to where somebody on it has room, in metres. */
const PATH = 0.6;
/** Metres from the far edge of a pavement to a fence or a hedge behind it. */
const BEHIND = 0.25;
/** How far over the edge of a road a bush still hangs, in metres, and the least that is left of one, as a share. */
const BUSH = { over: 0.2, least: 0.35 } as const;

/** The roads, tracks and paths of a chunk, in pieces. */
export function roadPieces(ways: readonly WayRecord[]): RoadPiece[] {
	return ways.flatMap((way) => {
		if (way.tunnel) return [];
		const isPath = way.class.startsWith("way.path");
		const own = isPath ? PATH : way.width / 200;
		const [left, right] = pavementsOf({ ...way, good: madeOf(way) === "good" }).map(
			(side) => own + (isPath || side === "no" ? 0 : PAVEMENT),
		) as [number, number];
		const clear = way.class === "way.road.service" ? 0 : isPath ? CUT.path : CUT.height;
		return way.line.slice(1).map(([east, north], k): RoadPiece => {
			const from = way.line[k]!;
			return {
				from: [from[0] / 100, from[1] / 100],
				to: [east / 100, north / 100],
				half: own,
				left,
				right,
				clear,
			};
		});
	});
}

/** A place beside a piece of road: how far from its middle, and the way straight out to there. */
function beside({ from, to }: RoadPiece, east: number, north: number) {
	const [x, y] = [to[0] - from[0], to[1] - from[1]];
	const along = ((east - from[0]) * x + (north - from[1]) * y) / (x * x + y * y || 1);
	const t = Math.min(1, Math.max(0, along));
	const [outX, outY] = [east - from[0] - x * t, north - from[1] - y * t];
	const distance = Math.hypot(outX, outY);
	return { distance, outX, outY, onLeft: x * outY - y * outX > 0 };
}

/** Where the trunk of a tree stands, in metres, kept off roads and their pavements. */
export function standClear(
	roads: readonly RoadPiece[],
	east: number,
	north: number,
): [east: number, north: number] {
	let [x, y] = [east, north];
	// Twice, as moving it off one can put it on another.
	for (let pass = 0; pass < 2; pass++) {
		for (const road of roads) {
			const reach = Math.max(road.left, road.right) + STEM.clear;
			if (Math.min(road.from[0], road.to[0]) - reach > x) continue;
			if (Math.max(road.from[0], road.to[0]) + reach < x) continue;
			if (Math.min(road.from[1], road.to[1]) - reach > y) continue;
			if (Math.max(road.from[1], road.to[1]) + reach < y) continue;
			const { distance, outX, outY, onLeft } = beside(road, x, y);
			const short = (onLeft ? road.left : road.right) + STEM.clear - distance;
			if (short <= 0 || distance < 0.05) continue;
			x += (outX / distance) * short;
			y += (outY / distance) * short;
		}
	}
	// Any further, and it is the map that is wrong about the road.
	return Math.hypot(x - east, y - north) > STEM.most ? [east, north] : [x, y];
}

/** What is left of a crown beside a road: how wide it is, and how low it may hang. */
export function cutBack(
	roads: readonly RoadPiece[],
	east: number,
	north: number,
	height: number,
	crown: number,
): { crown: number; lowest: number } {
	let [wide, lowest] = [crown, 0];
	for (const road of roads) {
		if (road.clear === 0) continue;
		const room = beside(road, east, north).distance - road.half;
		if (room >= crown) continue;
		if (height >= CUT.tall) lowest = Math.max(lowest, Math.min(road.clear, height * 0.58));
		else wide = Math.min(wide, Math.max(crown * BUSH.least, room + BUSH.over));
	}
	return { crown: wide, lowest };
}

/**
 * Moves what stands in a pavement to behind it, in place. Surveys have a fence or a hedge
 * to a metre or two, and know nothing of pavements. What goes across a road stays as it is.
 */
export function standBehind(barriers: readonly BarrierRecord[], ways: readonly WayRecord[]): void {
	const paved = roadPieces(ways).filter(({ half, left, right }) => Math.max(left, right) > half);
	if (paved.length === 0) return;
	for (const { line, bounds } of barriers) {
		const [west, south, east, north] = bounds.map((each) => each / 100) as [
			number,
			number,
			number,
			number,
		];
		const reach = 8;
		const near = paved.filter(
			({ from, to }) =>
				Math.min(from[0], to[0]) < east + reach &&
				Math.max(from[0], to[0]) > west - reach &&
				Math.min(from[1], to[1]) < north + reach &&
				Math.max(from[1], to[1]) > south - reach,
		);
		if (near.length === 0) continue;
		for (const point of line) {
			const [x, y] = [point[0] / 100, point[1] / 100];
			for (const road of near) {
				const { distance, outX, outY, onLeft } = beside(road, x, y);
				const wide = onLeft ? road.left : road.right;
				// On the road itself it is a gate, or goes across.
				if (wide <= road.half || distance < road.half - 0.3) continue;
				const short = wide + BEHIND - distance;
				if (short <= 0) continue;
				point[0] = Math.round(point[0] + (outX / distance) * short * 100);
				point[1] = Math.round(point[1] + (outY / distance) * short * 100);
				break;
			}
		}
	}
}
