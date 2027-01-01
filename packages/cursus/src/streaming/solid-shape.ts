import type { BlockRecord, BuildingRecord, Polygon, Position } from "../data/vectors.ts";
import { polygonDistance, ringArea } from "./polygon.ts";
import { clip, heightOn, roofParts, topOf } from "./roof-shape.ts";

/**
 * What gives a solid its form. A building has no taper, lean or slope, and stands straight up.
 * It can have `roofs`, which `solidShape` takes no notice of.
 */
export type Solid = Pick<BuildingRecord, "footprint" | "base" | "height" | "minHeight"> &
	Partial<Pick<BlockRecord, "taper" | "lean" | "slope">> &
	Partial<Pick<BuildingRecord, "roofs" | "open">>;

/** A solid's form, in centimetres, as `docs/formats/world.md` defines it. */
export interface SolidShape {
	/** Whether it is its footprint raised straight up, so that nothing below changes anything. */
	readonly plain: boolean;
	/** Where a point of the footprint is at a share of the way from the underside, 0, to the top, 1. */
	at(point: Position, share: number): Position;
	/** How far the top is below its highest corner, over a point of the footprint. */
	drop(point: Position): number;
}

/** The middle of a ring by area. */
export function centroid(ring: readonly Position[]): Position {
	const [x0, y0] = ring[0]!;
	let [x, y] = [0, 0];
	const area = ringArea(ring);
	if (area === 0) return [x0, y0];
	for (let k = 0; k < ring.length; k++) {
		const [ax, ay] = [ring[k]![0] - x0, ring[k]![1] - y0];
		const next = ring[(k + 1) % ring.length]!;
		const [bx, by] = [next[0] - x0, next[1] - y0];
		const cross = ax * by - bx * ay;
		x += (ax + bx) * cross;
		y += (ay + by) * cross;
	}
	return [x0 + x / (3 * area), y0 + y / (3 * area)];
}

export function solidShape(solid: Solid): SolidShape {
	const taper = (solid.taper ?? 0) / 1000;
	const [leanEast, leanNorth] = solid.lean ?? [0, 0];
	const [slopeEast, slopeNorth] = (solid.slope ?? [0, 0]).map((each) => each / 1000);
	if (!taper && !leanEast && !leanNorth && !slopeEast && !slopeNorth) {
		return { plain: true, at: (point) => point, drop: () => 0 };
	}
	const { outer } = solid.footprint;
	const [middleEast, middleNorth] = centroid(outer);
	const at = ([east, north]: Position, share: number): Position => {
		const size = 1 - taper * share;
		return [
			middleEast + (east - middleEast) * size + leanEast * share,
			middleNorth + (north - middleNorth) * size + leanNorth * share,
		];
	};
	const rise = (point: Position) => {
		const [east, north] = at(point, 1);
		return east * slopeEast! + north * slopeNorth!;
	};
	const highest = Math.max(...outer.map(rise));
	return { plain: false, at, drop: (point) => highest - rise(point) };
}

/** Centimetres between the heights at which a leaning solid is looked at. */
const STEP = 50;

/**
 * Distance on the level from a position to whatever of a solid is between two
 * heights above datum, all in centimetres: 0 inside it, and infinite if none of
 * it is that high or low. What stands on the ground goes on down below its base.
 */
export function solidDistance(
	solid: Solid,
	east: number,
	north: number,
	low = -Infinity,
	high = Infinity,
): number {
	const bottom = solid.base + solid.minHeight;
	const top = solid.base + topOf(solid);
	if (low >= top || (solid.minHeight > 0 && high <= bottom)) return Infinity;
	if (solid.roofs?.length) {
		// What of each part is under a roof that is higher than `low`.
		let nearest = Infinity;
		for (const { rings, slopes } of roofParts(solid)) {
			let outer = [...rings[0]!];
			for (const slope of slopes)
				outer = clip(outer, (at) => solid.base + heightOn(slope, at) - low);
			if (outer.length < 3) continue;
			const holes = rings.slice(1).map((ring) => [...ring]);
			nearest = Math.min(nearest, polygonDistance({ outer, holes }, east, north));
		}
		return nearest;
	}
	const shape = solidShape(solid);
	if (shape.plain) return polygonDistance(solid.footprint, east, north);
	const from = Math.min(top, Math.max(low, bottom));
	const to = Math.max(from, Math.min(high, top));
	const steps = Math.ceil((to - from) / STEP);
	let nearest = Infinity;
	for (let k = 0; k <= steps; k++) {
		const height = steps === 0 ? from : from + ((to - from) * k) / steps;
		const share = (height - bottom) / (top - bottom);
		const ring = (points: Position[]) => points.map((point) => shape.at(point, share));
		const section: Polygon = {
			outer: ring(solid.footprint.outer),
			holes: solid.footprint.holes.map(ring),
		};
		nearest = Math.min(nearest, polygonDistance(section, east, north));
	}
	return nearest;
}
