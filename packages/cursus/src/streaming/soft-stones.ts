import type { BlockRecord, Position } from "../data/vectors.ts";
import { ringArea } from "./polygon.ts";
import { scatter } from "./scatter.ts";
import {
	belongs,
	boundingSphere,
	FOOTING,
	type SolidMeshData,
	surfaceOf,
	triangulate,
} from "./solid-mesh.ts";
import { centroid } from "./roof-shape.ts";
import { solidShape } from "./solid-shape.ts";

/** How finely stones are made: `fine` is for close by, and `coarse` for further off. */
export type StoneForm = "fine" | "coarse";

/**
 * Blocks of stone with their edges worn round and their faces uneven, laid out
 * as `SolidMeshData` is. Their normals are smooth.
 */
export interface SoftStoneData extends Pick<
	SolidMeshData,
	"positions" | "surfaces" | "index" | "sphere" | "count"
> {
	/** Per vertex, in metres: where it is along and up its face, for a texture, and its height above the base. */
	places: Float32Array<ArrayBuffer>;
	/** First entry of `index` and how many there are, for each form. */
	forms: Record<StoneForm, [start: number, count: number]>;
}

/** Metres between vertices along an edge and up a face, and below which two are made one. */
const SPACING: Record<StoneForm, { along: number; up: number; least: number }> = {
	fine: { along: 0.35, up: 0.6, least: 0.04 },
	coarse: { along: 0.9, up: 2.5, least: 0.12 },
};
/** The cosine of the turn from which a vertex of the outline is a corner, to be rounded. */
const CORNER = Math.cos((25 * Math.PI) / 180);
/** Centimetres by which a lintel can miss the top of a stone and still be on it. */
const RESTING = 2;
/** How much rounder than sarsens bluestones are: most were never dressed, and they are weathered like cobbles. */
const COBBLE = { corner: 1.75, edge: 2.6, rough: 1.7, top: 1.6 } as const;
/**
 * A stone that stands or lies on the ground spreads a little at its foot, where turf has grown
 * up around what is broken and packed there: how far out, as a share of its width, and how
 * many metres up.
 */
const FOOT = { out: 0.05, up: 0.28 } as const;
/**
 * A tall stone that comes nearly to a point, by its taper in thousandths, was never worked: it is
 * a boulder on end, such as the Heel Stone. It is drawn in at the foot, widest below its middle,
 * and round at the top, with deep hollows. All are shares of its width.
 */
const BOULDER = { taper: 450, foot: 0.1, belly: 0.17, edge: 0.3, rough: 0.085 } as const;
/** A stone that lies down, which is one that is lower than this share of its thickness, is worn into hollows. */
const LYING = { height: 0.85, hollow: 1.9, rough: 1.5 } as const;
/** What a held-up stone has for its height above the ground, which is far enough not to matter. */
const HELD_UP = 9;

type Point = [x: number, y: number, z: number];

/** A number for a stone that is always the same. */
function seedOf({ id, part }: BlockRecord): number {
	let seed = part + 1;
	for (let k = 0; k < id.length; k++) seed = Math.imul(seed ^ id.charCodeAt(k), 16777619);
	return seed;
}

/** Smooth noise from -1 to 1 that varies over about one unit. */
function noise(x: number, y: number, z: number, seed: number): number {
	const [x0, y0, z0] = [Math.floor(x), Math.floor(y), Math.floor(z)];
	const ease = (t: number) => t * t * (3 - 2 * t);
	const [u, v, w] = [ease(x - x0), ease(y - y0), ease(z - z0)];
	let sum = 0;
	for (let k = 0; k < 8; k++) {
		const [a, b, c] = [k & 1, (k >> 1) & 1, k >> 2];
		const weight = (a ? u : 1 - u) * (b ? v : 1 - v) * (c ? w : 1 - w);
		sum += weight * scatter(x0 + a, y0 + b, (seed + Math.imul(z0 + c, 7919)) | 0);
	}
	return sum * 2 - 1;
}

/** An outline in metres with its corners rounded and its long edges divided. */
function soften(outer: readonly Position[], radius: number, form: StoneForm): Position[] {
	const { along, least } = SPACING[form];
	const points = outer.map(([x, y]): Position => [x / 100, y / 100]);
	const rounded: Position[] = [];
	for (let k = 0; k < points.length; k++) {
		const [x, y] = points[k]!;
		const before = points.at(k - 1)!;
		const after = points[(k + 1) % points.length]!;
		const [inX, inY] = [x - before[0], y - before[1]];
		const [outX, outY] = [after[0] - x, after[1] - y];
		const [inLength, outLength] = [Math.hypot(inX, inY), Math.hypot(outX, outY)];
		if (inLength === 0 || outLength === 0) continue;
		if ((inX * outX + inY * outY) / (inLength * outLength) > CORNER) {
			rounded.push([x, y]);
			continue;
		}
		const r = Math.min(radius, inLength * 0.4, outLength * 0.4);
		const from: Position = [x - (inX / inLength) * r, y - (inY / inLength) * r];
		const to: Position = [x + (outX / outLength) * r, y + (outY / outLength) * r];
		const middle: Position = [(from[0] + to[0] + 2 * x) / 4, (from[1] + to[1] + 2 * y) / 4];
		if (form === "fine") rounded.push(from, middle, to);
		else rounded.push(middle);
	}
	const ring: Position[] = [];
	for (let k = 0; k < rounded.length; k++) {
		const [x0, y0] = rounded[k]!;
		const [x1, y1] = rounded[(k + 1) % rounded.length]!;
		const last = ring.at(-1);
		if (last && Math.hypot(x0 - last[0], y0 - last[1]) < least) continue;
		const pieces = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / along));
		for (let n = 0; n < pieces; n++) {
			ring.push([x0 + ((x1 - x0) * n) / pieces, y0 + ((y1 - y0) * n) / pieces]);
		}
	}
	return ring;
}

/** The way out from each point of a ring that runs anticlockwise. */
function outward(ring: readonly Position[]): Position[] {
	return ring.map((_, k) => {
		const [x0, y0] = ring.at(k - 1)!;
		const [x1, y1] = ring[(k + 1) % ring.length]!;
		const length = Math.hypot(x1 - x0, y1 - y0) || 1;
		return [(y1 - y0) / length, (x0 - x1) / length];
	});
}

/** Whether any edge of a ring is turned round, or nearly gone, when the ring is drawn in. */
function crossesItself(ring: readonly Position[], ways: readonly Position[], by: number): boolean {
	return ring.some(([x0, y0], k) => {
		const next = (k + 1) % ring.length;
		const [x, y] = [ring[next]![0] - x0, ring[next]![1] - y0];
		const inX = x - (ways[next]![0] - ways[k]![0]) * by;
		const inY = y - (ways[next]![1] - ways[k]![1]) * by;
		return inX * x + inY * y < 0.3 * (x * x + y * y);
	});
}

/** Whether every point of a ring can be seen from a place, so that triangles can fan out from there. */
function surrounds(ring: readonly Position[], [x, y]: Position): boolean {
	return ring.every(([x0, y0], k) => {
		const [x1, y1] = ring[(k + 1) % ring.length]!;
		return (x0 - x) * (y1 - y) - (x1 - x) * (y0 - y) > 0;
	});
}

/** Vertices and triangles as they are made, with each place only once until the end. */
class Builder {
	readonly positions: number[] = [];
	readonly places: number[] = [];
	readonly surfaces: number[] = [];
	readonly index: number[] = [];

	/** Adds triangles with smooth normals. `corner` is a point, and its place for the texture. */
	add(
		points: readonly Point[],
		triangles: readonly number[],
		corners: readonly { point: number; place: readonly [number, number, number] }[],
		surface: number,
	): void {
		const normals = points.map((): Point => [0, 0, 0]);
		for (let k = 0; k < triangles.length; k += 3) {
			const three = [0, 1, 2].map((n) => corners[triangles[k + n]!]!.point);
			const [a, b, c] = three.map((n) => points[n]!) as [Point, Point, Point];
			const u = b.map((value, axis) => value - a[axis]!);
			const v = c.map((value, axis) => value - a[axis]!);
			// As long as twice the triangle's area, so that the large ones count for most.
			const normal = [
				u[1]! * v[2]! - u[2]! * v[1]!,
				u[2]! * v[0]! - u[0]! * v[2]!,
				u[0]! * v[1]! - u[1]! * v[0]!,
			];
			for (const n of three)
				for (let axis = 0; axis < 3; axis++) normals[n]![axis]! += normal[axis]!;
		}
		const first = this.positions.length / 3;
		for (const { point, place } of corners) {
			this.positions.push(...points[point]!);
			this.places.push(...place);
			const normal = normals[point]!;
			const length = Math.hypot(...normal) || 1;
			this.surfaces.push(...normal.map((each) => Math.round((each / length) * 127)), surface);
		}
		for (const corner of triangles) this.index.push(first + corner);
	}
}

/** Adds one stone. `carries` is whether another rests on its top, which must then be where it is recorded. */
function addStone(into: Builder, block: BlockRecord, form: StoneForm, carries: boolean): void {
	const { outer } = block.footprint;
	const foot = ringArea(outer) >= 0 ? outer : [...outer].reverse();
	const shape = solidShape(block);
	const raised = block.minHeight > 0;
	const base = block.base / 100;
	const bottom = block.minHeight / 100;
	const height = block.height / 100;
	const [middleX, middleY] = centroid(foot).map((each) => each / 100) as Position;
	let around = 0;
	for (let k = 0; k < foot.length; k++) {
		const next = foot[(k + 1) % foot.length]!;
		around += Math.hypot(next[0] - foot[k]![0], next[1] - foot[k]![1]) / 100;
	}
	/** About how thick it is: the side of a square, or twice the width of a long strip. */
	const thickness = (ringArea(foot) / 2 / 1e4 / around) * 4;
	// A great boulder is worn in proportion, but only so far.
	const width = Math.min(1.7, thickness);
	// Lintels were dressed square, and the rest is rougher.
	const dressed = raised ? 0.5 : 1;
	const cobble = block.material === "bluestone" && !raised;
	const radius = (form === "fine" ? 0.2 : 0.12) * width * dressed * (cobble ? COBBLE.corner : 1);
	const boulder = !raised && block.taper >= BOULDER.taper;
	const lying = !raised && !boulder && height < thickness * LYING.height;
	const rough = boulder
		? BOULDER.rough * width
		: 0.05 * width * dressed * (cobble ? COBBLE.rough : 1) * (lying ? LYING.rough : 1);
	/** How far the middle of its faces stands out from a straight line between foot and top. */
	const belly = raised ? 0 : Math.min(0.03 * width, height * 0.03);
	const uneven =
		carries || raised
			? 0
			: Math.min(
					0.11 * Math.min(1, width) * (cobble ? COBBLE.top : 1) * (lying ? LYING.hollow : 1),
					height * (lying ? 0.45 : 0.15),
				);
	const seed = seedOf(block);

	const ring = soften(foot, radius, form);
	if (ring.length < 3) return;
	const ways = outward(ring);
	// The top's edge is worn round by as much as its outline can be drawn in by without crossing itself.
	let edge = Math.min(
		(boulder ? BOULDER.edge : 0.12 * dressed * (cobble ? COBBLE.edge : 1)) * width,
		(height - bottom) * 0.35,
	);
	while (edge > 0.01 && crossesItself(ring, ways, edge)) edge *= 0.7;
	const count = ring.length;
	const points: Point[] = [];
	const triangles: number[] = [];
	const corners: { point: number; place: [number, number, number] }[] = [];
	// Each stone has a part of the texture of its own.
	const shift = (seed >>> 0) % 61;
	const along = [shift];
	for (let k = 0; k < count; k++) {
		const next = ring[(k + 1) % count]!;
		along.push(along[k]! + Math.hypot(next[0] - ring[k]![0], next[1] - ring[k]![1]));
	}
	const above = (y: number) => (raised ? HELD_UP : y);
	/** A point of the outline, in metres: at a share of the way up, and with the top's drop there. */
	const moved = (point: Position, share: number): Position => {
		const [x, y] = shape.at([point[0] * 100, point[1] * 100], share);
		return [x / 100, y / 100];
	};
	const topAt = (point: Position) => height - shape.drop([point[0] * 100, point[1] * 100]) / 100;
	/** How much is worn off the top at a place on it. */
	const worn = ([x, y]: Position) =>
		uneven *
		(0.5 + 0.5 * noise((x - middleX) / 0.7 + 50.3, (y - middleY) / 0.7 + 50.7, 0.5, seed + 1));
	const place = (point: Position, y: number): Point => {
		const [x, north] = point;
		return [x, base + y, north === 0 ? 0 : -north];
	};

	// From the foot to the top: a share of the height of the faces, then around the edge.
	const levels: { share: number; inset: number; rise: number }[] = [];
	const mids = Math.max(1, Math.round((height - bottom) / SPACING[form].up));
	if (raised) {
		if (form === "fine") levels.push({ share: 0, inset: edge, rise: 0 });
		levels.push({ share: 0, inset: edge * 0.3, rise: edge * 0.3 });
	} else {
		levels.push({ share: -1, inset: 0, rise: 0 });
	}
	for (let k = 0; k <= mids; k++) {
		levels.push({ share: k / mids, inset: 0, rise: raised && k === 0 ? edge : 0 });
		// Where the spread of the foot has gone, for what is tall enough to have one.
		if (!raised && k === 0 && form === "fine" && height / mids > FOOT.up * 1.5) {
			levels.push({ share: FOOT.up / height, inset: 0, rise: 0 });
		}
	}
	if (form === "fine") levels.push({ share: 1, inset: edge * 0.3, rise: edge * 0.7 });
	levels.push({ share: 1, inset: edge * (form === "fine" ? 1 : 0.6), rise: edge });

	for (const { share, inset, rise } of levels) {
		const start = corners.length;
		for (let k = 0; k < count; k++) {
			const outline = ring[k]!;
			const crest = topAt(outline) - worn(outline) - edge;
			const y = share < 0 ? -FOOTING / 100 : bottom + (crest - bottom) * share + rise;
			const portion = Math.min(1, Math.max(-1, (y - bottom) / (height - bottom)));
			const [x, north] = moved(outline, portion);
			const [fromX, fromNorth] = [x - middleX, north - middleY];
			const bump =
				noise(fromX / 0.9 + 9.1, fromNorth / 0.9 + 9.7, y / 0.9 + 9.3, seed) * 0.7 +
				noise(fromX / 0.35 + 9.1, fromNorth / 0.35 + 9.7, y / 0.35 + 9.3, seed + 2) * 0.3;
			// More in some places than others, and none where there is nothing above it to have spread.
			const spread = raised || boulder || share < 0 ? 0 : Math.max(0, 1 - y / FOOT.up) ** 2;
			const packed =
				spread *
				FOOT.out *
				width *
				Math.min(1, height / 0.8) *
				(1 + 0.9 * noise(fromX / 0.28 + 4.3, fromNorth / 0.28 + 4.9, 0.5, seed + 3));
			const upward = Math.max(0, portion);
			const swell = boulder
				? width *
					(BOULDER.belly * Math.sin(Math.PI * upward ** 0.75) - BOULDER.foot * (1 - upward) ** 4)
				: belly * Math.sin(Math.PI * upward);
			const out = bump * rough + packed + swell - inset;
			const [wayX, wayNorth] = ways[k]!;
			points.push(place([x + wayX * out, north + wayNorth * out], y));
			// Up the face by the way that the surface goes, so that the texture is not drawn out
			// where the edge turns over.
			const beneath = points.at(-count - 1);
			const before = corners[start + k - count - 1];
			const [x1, y1, z1] = points.at(-1)!;
			const up =
				beneath && before
					? before.place[1] + Math.hypot(x1 - beneath[0], y1 - beneath[1], z1 - beneath[2])
					: y;
			corners.push({ point: points.length - 1, place: [along[k]!, up, above(y)] });
		}
		// The first point again, where the texture's two ends meet.
		const { point: first, place: begins } = corners[start]!;
		corners.push({ point: first, place: [along[count]!, begins[1], begins[2]] });
		if (start === 0) continue;
		const under = start - count - 1;
		for (let k = 0; k < count; k++) {
			triangles.push(under + k, under + k + 1, start + k + 1, under + k, start + k + 1, start + k);
		}
	}

	/** Closes the top or the underside, which the texture covers from above. */
	const cap = (rim: number, up: boolean) => {
		const flat = (point: number) => {
			const [x, y, z] = points[point]!;
			corners.push({ point, place: [x - middleX + shift, -z - middleY, above(y - base)] });
			return corners.length - 1;
		};
		let inner = Array.from({ length: count }, (_, k) => rim + k);
		const turn = (a: number, b: number, c: number) =>
			up ? triangles.push(a, b, c) : triangles.push(a, c, b);
		const outline = inner.map((n): Position => [points[n]![0], -points[n]![2]]);
		const centre = centroid(outline);
		let rimCorners = inner.map(flat);
		if (!up || form === "coarse" || !surrounds(outline, centre)) {
			const { triangles: filled } = triangulate({ outer: outline, holes: [] });
			for (let k = 0; k < filled.length; k += 3) {
				turn(rimCorners[filled[k]!]!, rimCorners[filled[k + 1]!]!, rimCorners[filled[k + 2]!]!);
			}
			return;
		}
		// Rings towards the middle, where the top is a little higher than at its edge.
		const topCentre = moved([middleX, middleY], 1);
		const surface = ([x, north]: Position): number => {
			// Back to the point of the footprint that this is over.
			const size = 1 - (block.taper ?? 0) / 1000;
			const under: Position = [
				middleX + (x - topCentre[0]) / size,
				middleY + (north - topCentre[1]) / size,
			];
			return topAt(under) - worn(under) * 0.75;
		};
		const rings = thickness > 0.8 ? 2 : 1;
		for (let n = rings; n >= 1; n--) {
			const size = n / (rings + 1);
			inner = outline.map(([x, north]) => {
				const at: Position = [
					centre[0] + (x - centre[0]) * size,
					centre[1] + (north - centre[1]) * size,
				];
				points.push(place(at, surface(at)));
				return points.length - 1;
			});
			const innerCorners = inner.map(flat);
			for (let k = 0; k < count; k++) {
				const next = (k + 1) % count;
				turn(rimCorners[k]!, rimCorners[next]!, innerCorners[next]!);
				turn(rimCorners[k]!, innerCorners[next]!, innerCorners[k]!);
			}
			rimCorners = innerCorners;
		}
		points.push(place(centre, surface(centre)));
		const middle = flat(points.length - 1);
		for (let k = 0; k < count; k++) turn(rimCorners[k]!, rimCorners[(k + 1) % count]!, middle);
	};
	cap(points.length - count, true);
	if (raised) cap(0, false);
	into.add(points, triangles, corners, surfaceOf(block));
}

/** Whether another stone rests on the top of this one. */
function isCarrying(block: BlockRecord, raised: readonly BlockRecord[]): boolean {
	const top = block.base + block.height;
	const [west, south, east, north] = block.bounds;
	return raised.some(
		({ base, minHeight, bounds }) =>
			Math.abs(base + minHeight - top) <= RESTING &&
			bounds[0] < east &&
			bounds[2] > west &&
			bounds[1] < north &&
			bounds[3] > south,
	);
}

/**
 * Builds the stones that a chunk draws in both forms, one after the other, or
 * gives `undefined` if there are none. What is made of a stone depends only on
 * its record and on whether a lintel rests on it, so it is always the same.
 * Nothing is moved by much more than a decimetre. Meant to run in a worker.
 */
export function buildSoftStones(
	blocks: readonly BlockRecord[],
	chunkSize: number,
): SoftStoneData | undefined {
	const raised = blocks.filter(({ minHeight }) => minHeight > 0);
	const stones = blocks.filter((block) => belongs(triangulate(block.footprint), chunkSize));
	if (stones.length === 0) return undefined;
	const built = new Builder();
	const forms = { fine: [0, 0], coarse: [0, 0] } as SoftStoneData["forms"];
	for (const form of ["fine", "coarse"] as const) {
		const start = built.index.length;
		for (const block of stones) addStone(built, block, form, isCarrying(block, raised));
		forms[form] = [start, built.index.length - start];
	}
	const positions = new Float32Array(built.positions);
	return {
		positions,
		surfaces: new Int8Array(built.surfaces),
		places: new Float32Array(built.places),
		index: new Uint32Array(built.index),
		forms,
		sphere: boundingSphere(positions),
		count: stones.length,
	};
}
