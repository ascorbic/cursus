import type { Deck } from "../data/deck.ts";
import type { BarrierRecord, Polygon } from "../data/vectors.ts";
import { type Feature, siteArea, siteDistance, wayDistance } from "./feature-index.ts";
import { formOf } from "../rendering/things/index.ts";
import { boxOf, castToBox } from "../rendering/things/placed.ts";
import type { FeatureStreamer } from "./feature-streamer.ts";
import { inPolygon } from "./polygon.ts";
import { extrudeSolid } from "./solid-mesh.ts";
import { type Solid, solidShape } from "./solid-shape.ts";

/** A line of sight, in world coordinates. The direction must have a length of 1. */
export interface Ray {
	easting: number;
	northing: number;
	height: number;
	east: number;
	north: number;
	up: number;
}

export interface PickOptions {
	/** Ground height at a position; `undefined` where it is not known. */
	groundAt: (easting: number, northing: number) => number | undefined;
	/** How far to look, in metres. Default 2,000. */
	range?: number;
}

export interface Pick {
	/** What is there, or `undefined` for plain ground. */
	feature: Feature | undefined;
	/** Where the line of sight meets it. */
	easting: number;
	northing: number;
	height: number;
	distance: number;
}

/** How near a place on the ground must be to a way or a point to count, in metres, */
const REACH = 1;
/** and how much more for each metre away that it is, so that distant ones are not too fine. */
const SPREAD = 0.01;
/** A point has no size of its own. */
const POINT_REACH = 3;

/** Distance along a ray to the ground, or `undefined` if it does not meet any in range. */
export function castToGround(
	ray: Ray,
	groundAt: PickOptions["groundAt"],
	range: number,
): number | undefined {
	const above = (t: number): number | undefined => {
		const ground = groundAt(ray.easting + ray.east * t, ray.northing + ray.north * t);
		return ground === undefined ? undefined : ray.height + ray.up * t - ground;
	};
	let before = 0;
	let t = 0;
	while (t <= range) {
		const gap = above(t);
		if (gap !== undefined && gap <= 0) {
			// Close in on where it crosses.
			for (let k = 0; k < 20 && t - before > 0.01; k++) {
				const middle = (before + t) / 2;
				if ((above(middle) ?? 1) <= 0) t = middle;
				else before = middle;
			}
			return t;
		}
		before = t;
		// Ground is seldom steeper than 45 degrees, so this seldom steps through a ridge.
		t += gap === undefined ? 10 : Math.min(50, Math.max(0.25 + t * 0.002, gap * 0.6));
	}
	return undefined;
}

/** Distance along a ray to an upright prism, or `undefined` if it misses. In the prism's own units. */
export function castToPrism(
	polygon: Polygon,
	bottom: number,
	top: number,
	ray: { x: number; y: number; z: number; dx: number; dy: number; dz: number },
): number | undefined {
	const { x, y, z, dx, dy, dz } = ray;
	let nearest = Infinity;
	for (const level of [bottom, top]) {
		const t = (level - z) / dz;
		if (t >= 0 && t < nearest && inPolygon(polygon, x + dx * t, y + dy * t)) nearest = t;
	}
	for (const ring of [polygon.outer, ...polygon.holes]) {
		for (let k = 0; k < ring.length; k++) {
			const [x0, y0] = ring[k]!;
			const [x1, y1] = ring[(k + 1) % ring.length]!;
			const ex = x1 - x0;
			const ey = y1 - y0;
			const cross = dx * ey - dy * ex;
			if (cross === 0) continue;
			const t = ((x0 - x) * ey - (y0 - y) * ex) / cross;
			const along = ((x0 - x) * dy - (y0 - y) * dx) / cross;
			if (t < 0 || t >= nearest || along < 0 || along > 1) continue;
			const height = z + dz * t;
			if (height >= bottom && height <= top) nearest = t;
		}
	}
	return nearest === Infinity ? undefined : nearest;
}

/** The same for any solid. One that is not an upright prism is looked at triangle by triangle. */
export function castToSolid(
	solid: Solid,
	ray: Parameters<typeof castToPrism>[3],
): number | undefined {
	const { footprint, base, height, minHeight } = solid;
	if (solidShape(solid).plain && !solid.roofs?.length) {
		return castToPrism(footprint, base + minHeight, base + height, ray);
	}
	const { positions, index } = extrudeSolid(solid);
	// Its triangles are in metres, with x east, y up and z south.
	const from = [ray.x / 100, ray.z / 100, -ray.y / 100] as const;
	const along = [ray.dx, ray.dz, -ray.dy] as const;
	let nearest = Infinity;
	for (let k = 0; k < index.length; k += 3) {
		const corner = (n: number, axis: number) => positions[index[k + n]! * 3 + axis]!;
		const edge = (n: number): Vector => [
			corner(n, 0) - corner(0, 0),
			corner(n, 1) - corner(0, 1),
			corner(n, 2) - corner(0, 2),
		];
		const [u, v] = [edge(1), edge(2)];
		const across = cross(along, v);
		const size = dot(u, across);
		if (Math.abs(size) < 1e-12) continue;
		const to: Vector = [from[0] - corner(0, 0), from[1] - corner(0, 1), from[2] - corner(0, 2)];
		const a = dot(to, across) / size;
		const turned = cross(to, u);
		const b = dot(along, turned) / size;
		if (a < 0 || b < 0 || a + b > 1) continue;
		const t = dot(v, turned) / size;
		if (t >= 0 && t < nearest) nearest = t;
	}
	return nearest === Infinity ? undefined : nearest * 100;
}

type Vector = readonly [number, number, number];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector => [
	a[1] * b[2] - a[2] * b[1],
	a[2] * b[0] - a[0] * b[2],
	a[0] * b[1] - a[1] * b[0],
];

/** Whether a ray passes over a box on the level before `limit`. */
function crosses(
	[west, south, east, north]: readonly number[],
	{ x, y, dx, dy }: { x: number; y: number; dx: number; dy: number },
	limit: number,
): boolean {
	let enter = 0;
	let leave = limit;
	for (const [from, step, low, high] of [
		[x, dx, west!, east!],
		[y, dy, south!, north!],
	] as const) {
		if (step === 0) {
			if (from < low || from > high) return false;
			continue;
		}
		const a = (low - from) / step;
		const b = (high - from) / step;
		enter = Math.max(enter, Math.min(a, b));
		leave = Math.min(leave, Math.max(a, b));
	}
	return enter <= leave;
}

/** Metres between the places along a ray that are compared with a deck. None is thinner. */
const DECK_STEP = 0.2;

/** Distance along a ray to a deck, from above or from beneath, or `undefined` if it misses. */
export function castToDeck(ray: Ray, deck: Deck, range: number): number | undefined {
	const { grid, heights, i, j, columns, rows, thickness } = deck;
	let enter = 0;
	let leave = range;
	const known = heights.filter((height) => !Number.isNaN(height));
	for (const [from, step, low, high] of [
		[ray.easting, ray.east, grid.toEasting(i), grid.toEasting(i + columns - 1)],
		[ray.northing, ray.north, grid.toNorthing(j), grid.toNorthing(j + rows - 1)],
		[ray.height, ray.up, Math.min(...known) - thickness, Math.max(...known)],
	] as const) {
		if (step === 0) {
			if (from < low || from > high) return undefined;
			continue;
		}
		const [a, b] = [(low - from) / step, (high - from) / step];
		enter = Math.max(enter, Math.min(a, b));
		leave = Math.min(leave, Math.max(a, b));
	}
	for (let t = enter; t <= leave; t += DECK_STEP) {
		const top = deck.heightAt(ray.easting + ray.east * t, ray.northing + ray.north * t);
		if (top === undefined) continue;
		const height = ray.height + ray.up * t;
		if (height <= top && height >= top - thickness) return t;
	}
	return undefined;
}

/** The bounds of a barrier, which are of its middle, with its width. */
function widened({ bounds, widths }: BarrierRecord): [number, number, number, number] {
	const half = Math.max(...widths) / 2;
	return [bounds[0] - half, bounds[1] - half, bounds[2] + half, bounds[3] + half];
}

/** Distance along a ray to a hedge, a fence or a wall, or `undefined` if it misses. In centimetres. */
export function castToBarrier(
	{ line, heights, widths }: BarrierRecord,
	ray: Parameters<typeof castToPrism>[3],
): number | undefined {
	let nearest = Infinity;
	for (let k = 1; k < line.length; k++) {
		const [from, to] = [line[k - 1]!, line[k]!];
		const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
		const half = Math.max(widths[k - 1]!, widths[k]!) / 2;
		const [x, y] = [(-(to[1] - from[1]) / length) * half, ((to[0] - from[0]) / length) * half];
		const outline: Polygon = {
			outer: [
				[from[0] - x, from[1] - y],
				[to[0] - x, to[1] - y],
				[to[0] + x, to[1] + y],
				[from[0] + x, from[1] + y],
			],
			holes: [],
		};
		const top = Math.max(from[2] + heights[k - 1]!, to[2] + heights[k]!);
		const t = castToPrism(outline, Math.min(from[2], to[2]), top, ray);
		if (t !== undefined && t < nearest) nearest = t;
	}
	return nearest === Infinity ? undefined : nearest;
}

/** Whether what is behind a barrier can be seen through it. */
function seeThrough({ class: name, form }: BarrierRecord): boolean {
	return name === "barrier.fence" && form !== "boards";
}

/** What is within this share of its distance from a thing counts as it, so that thin ones are not too hard to point at. */
const THING_SPREAD = 0.004;
/** No thing reaches further than this from where it stands, in centimetres. */
const WIDEST_THING = 3000;

/** The building, stone, hedge, wall or thing that a ray meets first within `range` metres, and the first fence. */
function pickSolid(features: FeatureStreamer, ray: Ray, range: number) {
	const { grid } = features.vectors;
	let id: string | undefined;
	let nearest = range * 100;
	let fence: { id: string; distance: number } | undefined;
	for (const { x, y, data } of features.vectors.loaded) {
		const local = {
			x: (ray.easting - grid.toEasting(x, 0)) * 100,
			y: (ray.northing - grid.toNorthing(y, 0)) * 100,
			z: ray.height * 100,
			dx: ray.east,
			dy: ray.north,
			dz: ray.up,
		};
		for (const records of [data!.records.buildings, data!.records.blocks]) {
			for (const solid of records) {
				if (!crosses(solid.bounds, local, nearest)) continue;
				const t = castToSolid(solid, local);
				if (t === undefined || t >= nearest) continue;
				nearest = t;
				id = solid.id;
			}
		}
		for (const barrier of data!.records.barriers) {
			if (!crosses(widened(barrier), local, nearest)) continue;
			const t = castToBarrier(barrier, local);
			if (t === undefined || t >= nearest) continue;
			if (seeThrough(barrier)) {
				if (t / 100 < (fence?.distance ?? Infinity)) fence = { id: barrier.id, distance: t / 100 };
				continue;
			}
			nearest = t;
			id = barrier.id;
		}
		for (const thing of data!.records.things) {
			const form = formOf(thing);
			const { e, n } = thing;
			const around = [e - WIDEST_THING, n - WIDEST_THING, e + WIDEST_THING, n + WIDEST_THING];
			if (!form || !crosses(around, local, nearest)) continue;
			const more = (Math.hypot(e - local.x, n - local.y) / 100) * THING_SPREAD;
			const t = castToBox(
				boxOf(form, thing, form.outline(thing)),
				[local.x / 100, local.y / 100, ray.height],
				[ray.east, ray.north, ray.up],
				more,
			);
			if (t === undefined || t * 100 >= nearest) continue;
			nearest = t * 100;
			id = thing.id;
		}
	}
	return {
		solid: id === undefined ? undefined : { id, distance: nearest / 100 },
		fence: fence && fence.distance < nearest / 100 ? fence : undefined,
	};
}

/**
 * What is on the ground at a position: a way or a point near enough, or else
 * the smallest site around it. `reach` is in metres. With `among`, only ways
 * with those IDs count.
 */
export function featureOnGround(
	features: FeatureStreamer,
	easting: number,
	northing: number,
	reach = REACH,
	among?: readonly string[],
): Feature | undefined {
	const { grid } = features.vectors;
	let id: string | undefined;
	let nearest = Infinity;
	let around: string | undefined;
	let smallest = Infinity;
	for (const { x, y, data } of features.vectors.loaded) {
		const east = (easting - grid.toEasting(x, 0)) * 100;
		const north = (northing - grid.toNorthing(y, 0)) * 100;
		const margin = (Math.max(reach, POINT_REACH) + 0.01) * 100;
		const isNear = ([west, south, far, top]: readonly number[], more: number) =>
			east >= west! - more && east <= far! + more && north >= south! - more && north <= top! + more;
		for (const way of data!.records.ways) {
			// What is under the ground is not what is being pointed at.
			if (among ? !among.includes(way.id) : way.tunnel) continue;
			if (!isNear(way.bounds, margin + way.width / 2)) continue;
			const distance = Math.max(0, wayDistance(way, east, north));
			if (distance > reach * 100 || distance >= nearest) continue;
			nearest = distance;
			id = way.id;
		}
		if (among) continue;
		for (const site of data!.records.sites) {
			if (!isNear(site.bounds, margin)) continue;
			const distance = siteDistance(site, east, north);
			if (site.outline) {
				const area = siteArea(site);
				if (distance > 0 || area >= smallest) continue;
				smallest = area;
				around = site.id;
			} else if (distance <= Math.max(reach, POINT_REACH) * 100 && distance < nearest) {
				nearest = distance;
				id = site.id;
			}
		}
	}
	const found = id ?? around;
	return found === undefined ? undefined : features.index.get(found);
}

/**
 * Finds what a line of sight points at: the first building, stone, hedge, wall or thing
 * that it meets, or else whatever is on the ground where it lands. Trees do not
 * get in the way, and nor do fences that can be seen through: one counts only if
 * there is nothing behind it but plain ground or the sky. `undefined` if it points at the sky, or too far off.
 */
export function pickFeature(
	features: FeatureStreamer,
	ray: Ray,
	{ groundAt, range = 2000 }: PickOptions,
): Pick | undefined {
	const ground = castToGround(ray, groundAt, range);
	let onDeck: Deck | undefined;
	let surface = ground;
	for (const deck of features.decks) {
		const met = castToDeck(ray, deck, surface ?? range);
		if (met !== undefined) [surface, onDeck] = [met, deck];
	}
	const { solid, fence } = pickSolid(features, ray, surface ?? range);
	const distance = solid?.distance ?? surface ?? fence?.distance;
	if (distance === undefined) return undefined;
	const at = (away: number) => ({
		easting: ray.easting + ray.east * away,
		northing: ray.northing + ray.north * away,
		height: ray.height + ray.up * away,
		distance: away,
	});
	const { easting, northing, height } = at(distance);
	// At one position there are the ways on a deck, and those on the ground beneath.
	let among = onDeck?.record.carries;
	for (const deck of onDeck ? [] : features.decks.near(easting, northing)) {
		const top = deck.heightAt(easting, northing);
		if (top !== undefined && height < top) among = deck.record.under;
	}
	const feature = solid
		? features.index.get(solid.id)
		: surface === undefined
			? undefined
			: featureOnGround(features, easting, northing, REACH + distance * SPREAD, among);
	if (!feature && fence) return { feature: features.index.get(fence.id), ...at(fence.distance) };
	return { feature, ...at(distance) };
}
