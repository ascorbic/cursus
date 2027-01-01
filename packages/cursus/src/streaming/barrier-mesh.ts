import type { BarrierRecord } from "../data/vectors.ts";
import { scatter, smoothScatter } from "./scatter.ts";

/**
 * Hedges, fences and walls, ready to draw. A whole chunk of them has a mesh: a
 * lumpy mass for each hedge, and walls. Near the viewer, patches of smaller
 * things go with it: sprays of leaves on the hedges, and the posts, rails and
 * wires of fences. All are worked out from the records and a hash of where they
 * are, so they are the same on every visit.
 */

/** What a surface of the mesh is, as a signed byte. */
export const BARRIER_SURFACE = { hedge: 0, wall: 64, boards: 127 } as const;

export interface BarrierMeshData {
	/** x and z are from the chunk's south-west corner; y is above datum. */
	positions: Float32Array<ArrayBuffer>;
	/** Per vertex: the unit normal as signed normalised bytes, then a `BARRIER_SURFACE`. */
	surfaces: Int8Array<ArrayBuffer>;
	/** Square roots of the red, green and blue of it, and how much is in blossom. */
	looks: Uint8Array<ArrayBuffer>;
	/** Triangles for close to. */
	near: Uint32Array<ArrayBuffer>;
	/** A quarter as many or fewer, out of the same vertices, for further off. */
	far: Uint32Array<ArrayBuffer>;
	sphere: [x: number, y: number, z: number, radius: number];
}

/** Metres between the cross-sections of a hedge, and how many of them the far mesh steps over. */
const STEP = 1.6;
const FAR_STEP = 4;
/** Metres that everything goes on below the ground, so that no gap shows under it. */
const FOOTING = 0.4;

/**
 * The outline of a hedge cut across, from its left foot over the top to its
 * right one: how far out in half widths, and how high in heights.
 */
const SECTION: readonly (readonly [out: number, up: number])[] = [
	[-0.72, 0],
	[-1, 0.32],
	[-0.92, 0.78],
	[-0.5, 1],
	[0.5, 1],
	[0.92, 0.78],
	[1, 0.32],
	[0.72, 0],
];
/** The corners of it that the far mesh has. */
const FAR_SECTION = [0, 2, 5, 7] as const;
/** The body of a hedge is this much smaller than the surface that its leaves are on. */
const INSIDE = 0.95;
/** How much the outline wanders in and out, as a share. */
const LUMPS = 0.3;

type Colour = readonly [number, number, number];

/** Young hawthorn and blackthorn in linear light: each hedge is somewhere between the two. */
const LEAVES: readonly [Colour, Colour] = [
	[0.075, 0.145, 0.032],
	[0.14, 0.21, 0.05],
];
/** What walls and boards are made of, in linear light. */
const MATERIALS: Readonly<Record<string, Colour>> = {
	brick: [0.3, 0.115, 0.07],
	chalk: [0.62, 0.6, 0.52],
	cob: [0.56, 0.5, 0.39],
	concrete: [0.36, 0.355, 0.33],
	flint: [0.25, 0.25, 0.24],
	metal: [0.2, 0.21, 0.21],
	stone: [0.36, 0.33, 0.27],
	wood: [0.21, 0.155, 0.1],
};
/** Brick, flint and cob together from a distance, where nothing says which a wall is. */
const PLAIN_WALL: Colour = [0.36, 0.27, 0.2];

/** Metres over which hedges are alike in colour and in how much they are in flower. */
const ALIKE = 45;

/** A point along a barrier, in metres from the chunk's corner, with the way it goes there. */
interface Section {
	x: number;
	ground: number;
	z: number;
	height: number;
	/** Half its width. */
	half: number;
	/** To its right, on the level, as x and z. */
	right: readonly [number, number];
	/** Metres from its start. */
	along: number;
}

/** Points at even steps along a barrier, and at both of its ends. */
export function sectionsOf({ line, heights, widths }: BarrierRecord, step: number): Section[] {
	const lengths = [0];
	for (let k = 1; k < line.length; k++) {
		const [a, b] = [line[k - 1]!, line[k]!];
		lengths.push(lengths[k - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]) / 100);
	}
	const whole = lengths.at(-1)!;
	const count = Math.max(1, Math.round(whole / step));
	const found: Section[] = [];
	let k = 1;
	for (let n = 0; n <= count; n++) {
		const along = (whole * n) / count;
		while (k < line.length - 1 && lengths[k]! < along) k++;
		const [a, b] = [line[k - 1]!, line[k]!];
		const span = lengths[k]! - lengths[k - 1]! || 1;
		const t = Math.min(1, Math.max(0, (along - lengths[k - 1]!) / span));
		const mixed = (from: number, to: number) => (from + (to - from) * t) / 100;
		found.push({
			x: mixed(a[0], b[0]),
			ground: mixed(a[2], b[2]),
			z: -mixed(a[1], b[1]),
			height: mixed(heights[k - 1]!, heights[k]!),
			half: mixed(widths[k - 1]!, widths[k]!) / 2,
			right: [0, 0],
			along,
		});
	}
	for (let n = 0; n <= count; n++) {
		const [a, b] = [found[Math.max(0, n - 1)]!, found[Math.min(count, n + 1)]!];
		const length = Math.hypot(b.x - a.x, b.z - a.z) || 1;
		// Turned a quarter to the right, seen from above with z to the south.
		found[n]!.right = [-(b.z - a.z) / length, (b.x - a.x) / length];
	}
	return found;
}

/** The colour of a hedge at a place, and how much of it is in flower, 0 to 1. */
function hedgeLook(x: number, z: number): { leaf: Colour; blossom: number } {
	const place = smoothScatter(x / ALIKE, z / ALIKE, 310);
	const own = smoothScatter(x / 7, z / 7, 311);
	const t = Math.min(1, Math.max(0, place * 0.75 + own * 0.5 - 0.12));
	const leaf = LEAVES[0].map((low, n) => low + (LEAVES[1][n]! - low) * t) as unknown as Colour;
	// Trimmed hedges flower less than bushes do, and many not at all.
	const flowers = smoothScatter(x / ALIKE, z / ALIKE, 312) * 0.7 + own * 0.5 - 0.55;
	return { leaf, blossom: Math.min(0.55, Math.max(0, flowers * 1.3)) };
}

class Mesh {
	readonly positions: number[] = [];
	readonly surfaces: number[] = [];
	readonly looks: number[] = [];
	readonly near: number[] = [];
	readonly far: number[] = [];

	add(
		at: readonly [number, number, number],
		normal: readonly [number, number, number],
		surface: number,
		colour: Colour,
		blossom = 0,
	): number {
		this.positions.push(...at);
		const length = Math.hypot(...normal) || 1;
		this.surfaces.push(...normal.map((each) => Math.round((each / length) * 127)), surface);
		for (const each of colour) this.looks.push(Math.round(Math.sqrt(Math.min(1, each)) * 255));
		this.looks.push(Math.round(blossom * 255));
		return this.positions.length / 3 - 1;
	}

	quad(to: number[], a: number, b: number, c: number, d: number): void {
		to.push(a, b, c, a, c, d);
	}

	finish(): BarrierMeshData | undefined {
		if (this.positions.length === 0) return undefined;
		const positions = new Float32Array(this.positions);
		const low = [Infinity, Infinity, Infinity];
		const high = [-Infinity, -Infinity, -Infinity];
		for (let k = 0; k < positions.length; k++) {
			low[k % 3] = Math.min(low[k % 3]!, positions[k]!);
			high[k % 3] = Math.max(high[k % 3]!, positions[k]!);
		}
		const [x, y, z] = low.map((each, n) => (each + high[n]!) / 2) as [number, number, number];
		return {
			positions,
			surfaces: new Int8Array(this.surfaces),
			looks: new Uint8Array(this.looks),
			near: new Uint32Array(this.near),
			far: new Uint32Array(this.far),
			sphere: [x, y, z, Math.hypot(high[0]! - x, high[1]! - y, high[2]! - z)],
		};
	}
}

/** Where a point of an outline is, as x, y and z. */
function onOutline(
	{ x, ground, z, height, half, right }: Section,
	out: number,
	up: number,
): [number, number, number] {
	return [x + right[0] * out * half, ground + up * height, z + right[1] * out * half];
}

/** A point of a hedge's outline once it has its lumps, `around` from 0 at one foot to 1 at the other. */
function lumpy({ x, z }: Section, around: number): readonly [out: number, up: number] {
	const at = around * (SECTION.length - 1);
	const k = Math.min(SECTION.length - 2, Math.floor(at));
	const [a, b] = [SECTION[k]!, SECTION[k + 1]!];
	const lump = (salt: number) =>
		(smoothScatter(x / 1.9 + around * 4.3, z / 1.9 - around * 3.1, 320 + salt) - 0.5) * 2 * LUMPS;
	const [out, up] = [0, 1].map((n) => a[n]! + (b[n]! - a[n]!) * (at - k)) as [number, number];
	return [out * (1 + lump(0)), up * (1 + lump(1) * 0.6)];
}

function addHedge(mesh: Mesh, hedge: BarrierRecord): void {
	const sections = sectionsOf(hedge, STEP);
	const corners = SECTION.length;
	const first = mesh.positions.length / 3;
	for (const [n, section] of sections.entries()) {
		const { leaf, blossom } = hedgeLook(section.x, section.z);
		// Rounded off at its ends.
		const end = n === 0 || n === sections.length - 1 ? 0.55 : 1;
		for (const [k, [out, up]] of SECTION.entries()) {
			const [wide, high] = lumpy(section, k / (corners - 1));
			const at = onOutline(
				section,
				wide * end * INSIDE,
				up === 0 ? -FOOTING / Math.max(section.height, 0.5) : high * (0.4 + end * 0.6) * INSIDE,
			);
			// Out from a point in the middle of it, which makes the whole round.
			const normal = [section.right[0] * out, (up - 0.35) * 1.1, section.right[1] * out] as const;
			// Little light gets to the foot.
			const shade = 0.5 + 0.5 * Math.min(1, up * 1.3);
			const colour = leaf.map((each) => each * shade) as unknown as Colour;
			mesh.add(at, normal, BARRIER_SURFACE.hedge, colour, blossom * shade);
		}
	}
	const at = (n: number, k: number) => first + n * corners + k;
	for (let n = 1; n < sections.length; n++) {
		for (let k = 1; k < corners; k++) {
			mesh.quad(mesh.near, at(n - 1, k - 1), at(n - 1, k), at(n, k), at(n, k - 1));
		}
	}
	const last = sections.length - 1;
	for (let from = 0; from < last; from += FAR_STEP) {
		const to = last - from < FAR_STEP * 1.5 ? last : from + FAR_STEP;
		for (let k = 1; k < FAR_SECTION.length; k++) {
			const [a, b] = [FAR_SECTION[k - 1]!, FAR_SECTION[k]!];
			mesh.quad(mesh.far, at(from, a), at(from, b), at(to, b), at(to, a));
		}
		if (to === last) break;
	}
	for (const index of [mesh.near, mesh.far]) {
		for (let k = 1; k < corners - 1; k++) {
			index.push(at(0, 0), at(0, k + 1), at(0, k));
			index.push(at(last, 0), at(last, k), at(last, k + 1));
		}
	}
}

/** A wall, or a fence of boards: flat sides, and a flat top. */
function addWall(mesh: Mesh, wall: BarrierRecord): void {
	const boards = wall.class === "barrier.fence";
	const surface = boards ? BARRIER_SURFACE.boards : BARRIER_SURFACE.wall;
	const colour = MATERIALS[wall.material ?? ""] ?? (boards ? MATERIALS.wood! : PLAIN_WALL);
	const sections = sectionsOf(wall, 4);
	const last = sections.length - 1;
	let before: number[] | undefined;
	for (const [n, section] of sections.entries()) {
		const [rx, rz] = section.right;
		const bottom = -FOOTING / Math.max(section.height, 0.1);
		const point = (out: number, up: number, normal: readonly [number, number, number]) =>
			mesh.add(onOutline(section, out, up), normal, surface, colour);
		const here = [
			point(-1, bottom, [-rx, 0, -rz]),
			point(-1, 1, [-rx, 0, -rz]),
			point(-1, 1, [0, 1, 0]),
			point(1, 1, [0, 1, 0]),
			point(1, 1, [rx, 0, rz]),
			point(1, bottom, [rx, 0, rz]),
		];
		for (const index of [mesh.near, mesh.far]) {
			for (const k of before ? [0, 2, 4] : []) {
				mesh.quad(index, before![k]!, before![k + 1]!, here[k + 1]!, here[k]!);
			}
		}
		if (n === 0 || n === last) {
			const way = n === 0 ? 1 : -1;
			const normal = [-rz * way, 0, rx * way] as const;
			const cap = (
				[
					[-1, bottom],
					[-1, 1],
					[1, 1],
					[1, bottom],
				] as const
			).map(([out, up]) => point(out, up, normal)) as [number, number, number, number];
			if (n !== 0) cap.reverse();
			for (const index of [mesh.near, mesh.far]) mesh.quad(index, cap[3], cap[2], cap[1], cap[0]);
		}
		before = here;
	}
}

/** Builds the hedges and walls of a chunk. `undefined` if there are none. Meant to run in a worker. */
export function buildBarrierMesh(barriers: readonly BarrierRecord[]): BarrierMeshData | undefined {
	const mesh = new Mesh();
	for (const barrier of barriers) {
		if (barrier.class === "barrier.hedge") addHedge(mesh, barrier);
		else if (barrier.class === "barrier.wall" || barrier.form === "boards") addWall(mesh, barrier);
	}
	return mesh.finish();
}

// What is drawn only near the viewer.

/** Metres along a side of the patches that it comes in. */
export const BARRIER_PATCH = 32;
/** Sprays of leaves for each square metre of hedge, close to, and half the width of one in metres. */
const SPRAYS = 30;
const SPRAY = 0.23;
/** Metres between posts, by how a fence is made, and its rails or wires by their share of its height. */
const FENCES: Readonly<
	Record<
		string,
		{
			post: number;
			thick: number;
			bars: readonly number[];
			bar: number;
			colour: Colour;
			uprights?: number;
		}
	>
> = {
	wire: {
		post: 3,
		thick: 0.1,
		bars: [0.32, 0.55, 0.77, 0.97],
		bar: 0.004,
		colour: MATERIALS.wood!,
	},
	mesh: {
		post: 2.8,
		thick: 0.07,
		bars: [0.03, 0.2, 0.37, 0.53, 0.69, 0.84, 0.99],
		bar: 0.004,
		colour: MATERIALS.concrete!,
	},
	rails: { post: 1.9, thick: 0.12, bars: [0.3, 0.6, 0.9], bar: 0.045, colour: MATERIALS.wood! },
	bars: {
		post: 2.4,
		thick: 0.06,
		bars: [0.1, 0.97],
		bar: 0.03,
		colour: MATERIALS.metal!,
		uprights: 0.16,
	},
};
/** Old wood out of doors is grey, and galvanised wire is pale. */
const WEATHERED: Colour = [0.24, 0.215, 0.18];
const WIRE: Colour = [0.33, 0.34, 0.34];

/** Instances in order of `rank`, so that those that show at a distance are the first ones. */
export interface BarrierInstances {
	count: number;
	/** How many have a rank up to each 64th, for `barriersWithin`. */
	counts: Uint32Array<ArrayBuffer>;
	columns: {
		/** Four values for each instance. */
		first: Float32Array<ArrayBuffer>;
		second: Float32Array<ArrayBuffer>;
		look: Uint8Array<ArrayBuffer>;
	};
	sphere: [x: number, y: number, z: number, radius: number];
}

export interface BarrierDetail {
	/**
	 * Sprays. `first` is the middle in metres from the chunk's corner and half the
	 * width, and `second` the way it faces and a number of its own from 0 to 1.
	 * `look` is square roots of its colour, and how much blossom there is.
	 */
	leaves: BarrierInstances | undefined;
	/**
	 * Posts, rails and wires: a straight piece from `first` to `second`, with half
	 * its thickness, and in `second` the rank. `look` is square roots of its colour.
	 */
	pieces: BarrierInstances | undefined;
}

export interface BarrierDetailInput {
	barriers: BarrierRecord[];
	/** South-west corner of the patch in metres from that of the chunk. */
	east: number;
	north: number;
}

const RANKS = 64;

/** How many instances may show, for the largest rank that does. */
export function barriersWithin(counts: Uint32Array, rank: number): number {
	return rank <= 0 ? 0 : counts[Math.min(RANKS, Math.ceil(rank * RANKS)) - 1]!;
}

interface Instance {
	rank: number;
	first: number[];
	second: number[];
	look: number[];
}

function laidOut(instances: Instance[], reach: number): BarrierInstances | undefined {
	const count = instances.length;
	if (count === 0) return undefined;
	instances.sort((a, b) => a.rank - b.rank);
	const counts = new Uint32Array(RANKS);
	const first = new Float32Array(count * 4);
	const second = new Float32Array(count * 4);
	const look = new Uint8Array(count * 4);
	const low = [Infinity, Infinity, Infinity];
	const high = [-Infinity, -Infinity, -Infinity];
	for (const [k, instance] of instances.entries()) {
		first.set(instance.first, k * 4);
		second.set(instance.second, k * 4);
		look.set(instance.look, k * 4);
		for (let n = 0; n < 3; n++) {
			low[n] = Math.min(low[n]!, instance.first[n]! - reach);
			high[n] = Math.max(high[n]!, instance.first[n]! + reach);
		}
		for (let n = Math.min(RANKS - 1, Math.floor(instance.rank * RANKS)); n < RANKS; n++)
			counts[n]!++;
	}
	const [x, y, z] = low.map((each, n) => (each + high[n]!) / 2) as [number, number, number];
	const radius = Math.hypot(high[0]! - x, high[1]! - y, high[2]! - z);
	return { count, counts, columns: { first, second, look }, sphere: [x, y, z, radius] };
}

const look = (colour: Colour, last = 0) => [
	...colour.map((each) => Math.round(Math.sqrt(Math.min(1, each)) * 255)),
	Math.round(last * 255),
];

/**
 * Lays out the leaves and fences of a patch. What is in it goes by where its
 * middle is, so nothing is in two. `undefined` if there is nothing. Meant to run
 * in a worker.
 */
export function buildBarrierDetail({
	barriers,
	east,
	north,
}: BarrierDetailInput): BarrierDetail | undefined {
	const leaves: Instance[] = [];
	const pieces: Instance[] = [];
	const inside = (x: number, z: number) =>
		x >= east && x < east + BARRIER_PATCH && -z >= north && -z < north + BARRIER_PATCH;
	for (const barrier of barriers) {
		const [west, south, right, top] = barrier.bounds;
		const size = BARRIER_PATCH * 100;
		if (right < east * 100 || west > east * 100 + size) continue;
		if (top < north * 100 || south > north * 100 + size) continue;
		if (barrier.class === "barrier.hedge") spray(barrier, inside, leaves);
		else if (barrier.class === "barrier.fence" && barrier.form !== "boards") {
			fence(barrier, inside, pieces);
		}
	}
	if (leaves.length + pieces.length === 0) return undefined;
	return { leaves: laidOut(leaves, 1), pieces: laidOut(pieces, 3) };
}

/** Metres around the outline of a hedge 1 m high and with half a width of 1 m, up to each corner. */
const AROUND = SECTION.reduce<number[]>((sums, corner, k) => {
	const before = SECTION[k - 1] ?? corner;
	const length = Math.hypot(corner[0] - before[0], corner[1] - before[1]);
	return [...sums, (sums.at(-1) ?? 0) + length];
}, []);

/** How far around an outline something is, as `lumpy` has it, for an even share of its length. */
function evenly(share: number): number {
	const wanted = share * AROUND.at(-1)!;
	let k = 1;
	while (k < AROUND.length - 1 && AROUND[k]! < wanted) k++;
	return (k - 1 + (wanted - AROUND[k - 1]!) / (AROUND[k]! - AROUND[k - 1]!)) / (AROUND.length - 1);
}

/** Leaves over the cut end of a hedge, where the body of it is flat. */
function sprayEnd(
	section: Section,
	way: 1 | -1,
	inside: (x: number, z: number) => boolean,
	to: Instance[],
): void {
	if (!inside(section.x, section.z)) return;
	const seed = [Math.round(section.x * 100) + way, Math.round(section.z * 100)] as const;
	const random = (k: number, salt: number) => scatter(seed[0] + k * 7919, seed[1], 340 + salt);
	const { leaf, blossom } = hedgeLook(section.x, section.z);
	// Along the hedge and out of it.
	const ahead = [section.right[1] * way, -section.right[0] * way] as const;
	const count = Math.round(2 * section.half * section.height * SPRAYS);
	for (let k = 0; k < count; k++) {
		const up = random(k, 0);
		const at = onOutline(section, (random(k, 1) * 2 - 1) * (up > 0.8 ? 0.7 : 0.95), up);
		const out = 0.05 + 0.3 * random(k, 2) * (1 - up * 0.6);
		const normal = [
			ahead[0] + (random(k, 3) - 0.5) * 0.8,
			0.2 + 0.5 * up,
			ahead[1] + (random(k, 4) - 0.5) * 0.8,
		];
		const length = Math.hypot(...normal);
		const light = (0.55 + 0.5 * Math.min(1, up * 1.25)) * (0.85 + 0.3 * random(k, 6));
		to.push({
			rank: random(k, 7),
			first: [
				at[0] + ahead[0] * out,
				at[1],
				at[2] + ahead[1] * out,
				SPRAY * (0.75 + 0.5 * random(k, 8)),
			],
			second: [...normal.map((each) => each / length), 0.001 + 0.998 * random(k, 9)],
			look: look(leaf.map((each) => each * light) as unknown as Colour, blossom),
		});
	}
}

function spray(
	hedge: BarrierRecord,
	inside: (x: number, z: number) => boolean,
	to: Instance[],
): void {
	const sections = sectionsOf(hedge, 0.5);
	sprayEnd(sections[0]!, -1, inside, to);
	sprayEnd(sections.at(-1)!, 1, inside, to);
	for (let n = 1; n < sections.length; n++) {
		const [from, next] = [sections[n - 1]!, sections[n]!];
		if (!inside(from.x, from.z)) continue;
		const count = (next.along - from.along) * 2 * (from.height + from.half) * SPRAYS;
		const seed = [Math.round(from.x * 100), Math.round(from.z * 100)] as const;
		const random = (k: number, salt: number) => scatter(seed[0] + k * 7919, seed[1], 330 + salt);
		const { leaf, blossom } = hedgeLook(from.x, from.z);
		for (let k = 0; k < Math.floor(count + random(0, 9)); k++) {
			const t = random(k, 1);
			const between = (a: number, b: number) => a + (b - a) * t;
			const section: Section = {
				...from,
				x: between(from.x, next.x),
				ground: between(from.ground, next.ground),
				z: between(from.z, next.z),
			};
			const [out, up] = lumpy(section, evenly(random(k, 0)));
			const at = onOutline(section, out, up);
			const top = Math.min(1, Math.max(0, (up - 0.75) * 5));
			const normal = [
				from.right[0] * out * (1 - top * 0.6) + (random(k, 3) - 0.5) * 0.7,
				0.25 + 0.75 * top + (random(k, 4) - 0.5) * 0.5,
				from.right[1] * out * (1 - top * 0.6) + (random(k, 5) - 0.5) * 0.7,
			];
			const length = Math.hypot(...normal);
			// Long shoots stand up out of the top here and there.
			const shoot = top > 0.5 && random(k, 10) < 0.14 ? 0.3 * random(k, 11) : 0;
			const swell = random(k, 2) * 0.16 - 0.03 + shoot;
			const light = (0.55 + 0.5 * Math.min(1, up * 1.25)) * (0.85 + 0.3 * random(k, 6));
			to.push({
				rank: random(k, 7),
				first: [
					...at.map((each, axis) => each + (normal[axis]! / length) * swell),
					SPRAY * (0.75 + 0.5 * random(k, 8)),
				],
				second: [...normal.map((each) => each / length), 0.001 + 0.998 * random(k, 9)],
				look: look(leaf.map((each) => each * light) as unknown as Colour, blossom),
			});
		}
	}
}

function fence(
	record: BarrierRecord,
	inside: (x: number, z: number) => boolean,
	to: Instance[],
): void {
	const made = FENCES[record.form ?? "wire"] ?? FENCES.wire!;
	const wood = made.colour === MATERIALS.wood;
	const own = record.material === null ? undefined : MATERIALS[record.material];
	const colour = own && own !== MATERIALS.wood ? own : wood ? WEATHERED : made.colour;
	const thin = made.bar < 0.01;
	const sections = sectionsOf(record, made.post);
	const piece = (
		from: readonly number[],
		end: readonly number[],
		thick: number,
		of: Colour,
		rank: number,
	) => to.push({ rank, first: [...from, thick], second: [...end, rank], look: look(of) });
	for (const [n, post] of sections.entries()) {
		if (!inside(post.x, post.z)) continue;
		const random = (salt: number) =>
			scatter(Math.round(post.x * 100), Math.round(post.z * 100), 350 + salt);
		const lean = wood ? 0.05 : 0.01;
		const top = [
			post.x + (random(0) - 0.5) * lean,
			post.ground + post.height * (1.04 + random(1) * 0.05),
			post.z + (random(2) - 0.5) * lean,
		];
		const shade = 0.85 + 0.3 * random(3);
		const tint = colour.map((each) => each * shade) as unknown as Colour;
		piece([post.x, post.ground - FOOTING, post.z], top, made.thick / 2, tint, 0);
		const next = sections[n + 1];
		if (!next) continue;
		const at = (section: Section, share: number) => [
			section.x,
			section.ground + section.height * share,
			section.z,
		];
		for (const share of made.bars) {
			// Wires are too thin to see from as far as posts and rails.
			piece(at(post, share), at(next, share), made.bar / 2, thin ? WIRE : tint, thin ? 0.55 : 0.1);
		}
		const uprights = made.uprights ? Math.floor((next.along - post.along) / made.uprights) : 0;
		for (let k = 1; k < uprights; k++) {
			const t = k / uprights;
			const place = (share: number) =>
				at(post, share).map((each, axis) => each + (at(next, share)[axis]! - each) * t);
			piece(place(0.05), place(1), 0.009, colour, 0.7);
		}
	}
}
