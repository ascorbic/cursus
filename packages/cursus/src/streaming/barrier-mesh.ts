import type { BarrierRecord } from "../data/vectors.ts";
import {
	type BarrierPlan,
	chanceOf,
	type Gate,
	gatesOf,
	HEDGE_STYLES,
	type HedgeName,
	type HedgeStyle,
	isGarden,
	planBarriers,
	unmeasured,
} from "./hedge-styles.ts";
import { scatter, smoothScatter } from "./scatter.ts";

/**
 * Hedges, fences and walls, ready to draw. A whole chunk of them has a mesh: a
 * lumpy mass for each hedge, and walls. Near the viewer, patches of smaller
 * things go with it: sprays of leaves on the hedges, and the posts, rails and
 * wires of fences. All are worked out from the records and a hash of where they
 * are, so they are the same on every visit.
 */

/** What a surface of the mesh is, as a signed byte. */
export const BARRIER_SURFACE = { hedge: 0, banded: 44, wall: 64, plain: 84, boards: 127 } as const;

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
/** The same for hedges, which are wide, and have only the height of the ground at their middle. On a bank one side is lower. */
const HEDGE_FOOTING = 1.3;
/** Share of the sprays that are down there, and how deep, so that leaves go down with the bank. */
const SKIRT = { share: 0.07, deep: 0.7 } as const;
/** How far inside the outline sprays are at most, in metres. They are darker there. */
const DEPTH = 0.3;

/** The corners of a hedge's outline that the far mesh has. */
const FAR_SECTION = [0, 2, 5, 7] as const;
/** The body of a hedge is this much smaller than the surface that its leaves are on. */
const INSIDE = 0.95;
type Colour = readonly [number, number, number];

/** What walls and boards are made of, in linear light. */
const MATERIALS: Readonly<Record<string, Colour>> = {
	brick: [0.3, 0.115, 0.07],
	chalk: [0.62, 0.6, 0.52],
	cob: [0.56, 0.5, 0.39],
	concrete: [0.36, 0.355, 0.33],
	flint: [0.25, 0.25, 0.24],
	metal: [0.2, 0.21, 0.21],
	render: [0.6, 0.575, 0.5],
	stone: [0.36, 0.33, 0.27],
	wood: [0.21, 0.155, 0.1],
};
/** What is on top of a garden's wall: how far it stands out, and how thick it is, in metres. */
const COPING = { out: 0.035, thick: 0.07 } as const;
/** Of the same, by what the wall is of. Brick is laid on edge, and what rain would spoil has tiles. */
const TILES: Colour = [0.27, 0.1, 0.06];
const COPINGS: Readonly<Record<string, Colour>> = {
	brick: [0.25, 0.1, 0.065],
	flint: [0.27, 0.105, 0.065],
	render: TILES,
	cob: TILES,
	chalk: TILES,
	concrete: [0.4, 0.395, 0.37],
	stone: [0.4, 0.37, 0.31],
};
/** Pillars at the ends of some of them: half their width, how much higher they are, and the least length of wall. */
const PILLAR = { half: 0.17, more: 0.13, least: 2.5, share: 0.55 } as const;
/** Fences around gardens are brown, grey with age, or stained, and some of pickets are white. */
const STAINS: readonly Colour[] = [
	[0.21, 0.155, 0.1],
	[0.25, 0.215, 0.17],
	[0.16, 0.1, 0.06],
	[0.27, 0.17, 0.085],
];
const PAINTED: Colour = [0.68, 0.67, 0.62];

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
/** How much higher than the lower part of a hedge any of it can be, and how steeply its top can rise. */
const TOP = { times: 1.5, more: 70, rise: 0.35 } as const;

/**
 * The heights of a hedge along its top, without the trees that stand in it. Lidar
 * has those as towers, which go straight up and down again.
 */
export function levelled(line: BarrierRecord["line"], heights: readonly number[]): number[] {
	const low = heights.toSorted((a, b) => a - b)[Math.floor(heights.length * 0.3)]!;
	const most = Math.max(low * TOP.times, low + TOP.more);
	const found = heights.map((height) => Math.min(height, most));
	const rise = (k: number) =>
		Math.hypot(line[k]![0] - line[k - 1]![0], line[k]![1] - line[k - 1]![1]) * TOP.rise;
	for (let k = 1; k < found.length; k++) found[k] = Math.min(found[k]!, found[k - 1]! + rise(k));
	for (let k = found.length - 1; k > 0; k--) {
		found[k - 1] = Math.min(found[k - 1]!, found[k]! + rise(k));
	}
	return found;
}

export function sectionsOf(
	{ line, heights: recorded, widths, heightSource, class: name }: BarrierRecord,
	step: number,
): Section[] {
	const heights =
		name === "barrier.hedge"
			? levelled(line, recorded).map((height) => height + unmeasured(height, heightSource))
			: recorded;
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
function hedgeLook(
	{ leaves, blossom: most }: HedgeStyle,
	x: number,
	z: number,
): { leaf: Colour; blossom: number } {
	const place = smoothScatter(x / ALIKE, z / ALIKE, 310);
	const own = smoothScatter(x / 7, z / 7, 311);
	const t = Math.min(1, Math.max(0, place * 0.75 + own * 0.5 - 0.12));
	const leaf = leaves[0].map((low, n) => low + (leaves[1][n]! - low) * t) as unknown as Colour;
	// Trimmed hedges flower less than bushes do, and many not at all.
	const flowers = smoothScatter(x / ALIKE, z / ALIKE, 312) * 0.7 + own * 0.5 - 0.55;
	return { leaf, blossom: most * Math.min(0.55, Math.max(0, flowers * 1.3)) };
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
function lumpy(
	{ section, lumps, waves }: HedgeStyle,
	{ x, z }: Section,
	around: number,
): readonly [out: number, up: number] {
	const at = around * (section.length - 1);
	const k = Math.min(section.length - 2, Math.floor(at));
	const [a, b] = [section[k]!, section[k + 1]!];
	const lump = (salt: number) =>
		(smoothScatter(x / 1.9 + around * 4.3, z / 1.9 - around * 3.1, 320 + salt) - 0.5) * 2 * lumps;
	// Separate bushes, where it has not been cut level.
	const top = (smoothScatter(x / 3.7, z / 3.7, 324) - 0.5) * 2 * waves;
	const [out, up] = [0, 1].map((n) => a[n]! + (b[n]! - a[n]!) * (at - k)) as [number, number];
	return [out * (1 + lump(0)), up * (1 + lump(1) * 0.6 + top)];
}

/** Old stems at the foot of a hedge, in linear light. */
const STEM: Colour = [0.13, 0.108, 0.082];

function addHedge(mesh: Mesh, hedge: BarrierRecord, style: HedgeStyle): void {
	const sections = sectionsOf(hedge, STEP);
	const corners = style.section.length;
	const first = mesh.positions.length / 3;
	for (const [n, section] of sections.entries()) {
		const own = hedgeLook(style, section.x, section.z);
		const { blossom } = own;
		const leaf = own.leaf.map(
			(each, n) => each + (IVY[n]! - each) * style.ivy,
		) as unknown as Colour;
		/** Out of its end, where it has one here. */
		const way = n === 0 ? -1 : n === sections.length - 1 ? 1 : 0;
		const ahead = [section.right[1] * way, -section.right[0] * way] as const;
		// Rounded off at its ends.
		const end = n === 0 || n === sections.length - 1 ? 0.55 : 1;
		for (const [k, [out, up]] of style.section.entries()) {
			const [wide, high] = lumpy(style, section, k / (corners - 1));
			const at = onOutline(
				section,
				wide * end * INSIDE,
				up === 0
					? -HEDGE_FOOTING / Math.max(section.height, 0.5)
					: high * (0.4 + end * 0.6) * INSIDE,
			);
			// Out from a point in the middle of it, which makes the whole round.
			const normal = [
				section.right[0] * out + ahead[0] * 1.4,
				(up - 0.35) * 1.1,
				section.right[1] * out + ahead[1] * 1.4,
			] as const;
			// Little light gets to the foot.
			const shade = 0.5 + 0.5 * Math.min(1, up * 1.3);
			const colour = (up < style.bare ? STEM : leaf).map(
				(each) => each * shade,
			) as unknown as Colour;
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

/** What a fence around a garden is stained or painted. */
function stainOf({ id, form }: BarrierRecord): Colour {
	const own = chanceOf(id);
	if (form === "pickets" && own < 0.45) return PAINTED;
	return STAINS[Math.floor(own * 997) % STAINS.length]!;
}

/** Which of `BARRIER_SURFACE` a garden's wall has. */
function courseOf({ material, form }: BarrierRecord): number {
	if (form === "banded") return BARRIER_SURFACE.banded;
	return material === "render" || material === "cob" || material === "concrete"
		? BARRIER_SURFACE.plain
		: BARRIER_SURFACE.wall;
}

/** A square post of brick or the like at the end of a wall, with a cap on it. */
function addPillar(mesh: Mesh, section: Section, surface: number, colour: Colour, cap: Colour) {
	const [rx, rz] = section.right;
	const box = (half: number, low: number, high: number, kind: number, of: Colour) => {
		const corner = (a: number, b: number, y: number) =>
			[
				section.x + (rx * a - rz * b) * half,
				section.ground + y,
				section.z + (rz * a + rx * b) * half,
			] as const;
		const faces = [
			[1, 0],
			[0, 1],
			[-1, 0],
			[0, -1],
		] as const;
		for (const [a, b] of faces) {
			const normal = [rx * a - rz * b, 0, rz * a + rx * b] as const;
			const at = (side: number, y: number) =>
				mesh.add(corner(a - b * side, b + a * side, y), normal, kind, of);
			const [p, q, r, s] = [at(-1, low), at(-1, high), at(1, high), at(1, low)];
			for (const index of [mesh.near, mesh.far]) mesh.quad(index, p, q, r, s);
		}
		const top = (a: number, b: number) => mesh.add(corner(a, b, high), [0, 1, 0], kind, of);
		const [p, q, r, s] = [top(-1, -1), top(-1, 1), top(1, 1), top(1, -1)];
		mesh.quad(mesh.near, p, q, r, s);
	};
	const high = section.height + PILLAR.more;
	box(PILLAR.half, -FOOTING, high, surface, colour);
	box(PILLAR.half + 0.03, high, high + 0.06, BARRIER_SURFACE.plain, cap);
}

/** A wall around a garden, with its coping and sometimes pillars at its ends. */
function addGardenWall(mesh: Mesh, wall: BarrierRecord): void {
	const surface = courseOf(wall);
	const material = wall.material ?? "brick";
	const shade = 0.85 + 0.3 * chanceOf(`${wall.id}/shade`);
	const tint = (of: Colour) => of.map((each) => Math.min(0.75, each * shade)) as unknown as Colour;
	const colour = tint(MATERIALS[material] ?? PLAIN_WALL);
	const cap = tint(COPINGS[material] ?? TILES);
	const low = { ...wall, heights: wall.heights.map((each) => each - COPING.thick * 100) };
	addWall(mesh, low, surface, colour);
	const sections = sectionsOf(wall, 4);
	let before: number[] | undefined;
	for (const section of sections) {
		const [rx, rz] = section.right;
		const wide = { ...section, half: section.half + COPING.out };
		const under = 1 - COPING.thick / Math.max(section.height, 0.2);
		const point = (out: number, up: number, normal: readonly [number, number, number]) =>
			mesh.add(onOutline(wide, out, up), normal, BARRIER_SURFACE.plain, cap);
		const here = [
			point(-1, under, [-rx, 0, -rz]),
			point(-1, 1, [-rx, 0, -rz]),
			point(-1, 1, [0, 1, 0]),
			point(1, 1, [0, 1, 0]),
			point(1, 1, [rx, 0, rz]),
			point(1, under, [rx, 0, rz]),
		];
		for (const k of before ? [0, 2, 4] : []) {
			mesh.quad(mesh.near, before![k]!, before![k + 1]!, here[k + 1]!, here[k]!);
			if (k === 2) mesh.quad(mesh.far, before![k]!, before![k + 1]!, here[k + 1]!, here[k]!);
		}
		before = here;
	}
	const has = chanceOf(`${wall.id}/pillars`) < PILLAR.share && sections[0]!.height > 0.6;
	if (!has || sections.at(-1)!.along < PILLAR.least) return;
	const brick = surface === BARRIER_SURFACE.banded ? tint(MATERIALS.brick!) : colour;
	const course = surface === BARRIER_SURFACE.banded ? BARRIER_SURFACE.wall : surface;
	for (const end of [sections[0]!, sections.at(-1)!]) addPillar(mesh, end, course, brick, cap);
}

/** A wall, or a fence of boards: flat sides, and a flat top. */
function addWall(
	mesh: Mesh,
	wall: BarrierRecord,
	surface: number = wall.class === "barrier.fence" ? BARRIER_SURFACE.boards : BARRIER_SURFACE.wall,
	colour: Colour = MATERIALS[wall.material ?? ""] ??
		(wall.class === "barrier.fence" ? MATERIALS.wood! : PLAIN_WALL),
): void {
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
export function buildBarrierMesh(
	barriers: readonly BarrierRecord[],
	{ hedges } = planBarriers({ barriers: [...barriers], buildings: [] }),
): BarrierMeshData | undefined {
	const mesh = new Mesh();
	for (const [k, barrier] of barriers.entries()) {
		const style = HEDGE_STYLES[hedges[k] ?? "trimmed"];
		if (barrier.class === "barrier.hedge") addHedge(mesh, barrier, style);
		else if (isGarden(barrier) && barrier.class === "barrier.wall") addGardenWall(mesh, barrier);
		else if (isGarden(barrier) && barrier.form === "boards") {
			addWall(mesh, barrier, BARRIER_SURFACE.boards, stainOf(barrier));
		} else if (barrier.class === "barrier.wall" || barrier.form === "boards") {
			addWall(mesh, barrier);
		}
	}
	return mesh.finish();
}

/** Metres along a side of the squares that the boundaries of gardens are drawn in. */
export const GARDEN_BLOCK = 256;

/**
 * The same for the boundaries of gardens, a mesh for each square that has any, as
 * they are only drawn near the viewer. What is in which goes by its middle.
 */
export function buildGardenMeshes(
	barriers: readonly BarrierRecord[],
	{ hedges }: BarrierPlan,
): BarrierMeshData[] {
	const blocks = new Map<string, number[]>();
	for (const [k, { bounds }] of barriers.entries()) {
		if (!isGarden(barriers[k]!)) continue;
		const [x, y] = [(bounds[0] + bounds[2]) / 200, (bounds[1] + bounds[3]) / 200];
		const key = `${Math.floor(x / GARDEN_BLOCK)},${Math.floor(y / GARDEN_BLOCK)}`;
		const block = blocks.get(key);
		if (block) block.push(k);
		else blocks.set(key, [k]);
	}
	return [...blocks.values()].flatMap((block) => {
		const plan = { hedges: block.map((k) => hedges[k]), gates: [] };
		return (
			buildBarrierMesh(
				block.map((k) => barriers[k]!),
				plan,
			) ?? []
		);
	});
}

// What is drawn only near the viewer.

/** Metres along a side of the patches that it comes in. */
export const BARRIER_PATCH = 64;
/** Sprays of leaves for each square metre of hedge, close to, and half the width of one in metres. */
const SPRAYS = 26;
const SPRAY = 0.25;
/** Share as many again that there are only close to the viewer, and their size as a share of the rest's. */
const CLOSE = { more: 0.7, size: 0.8 } as const;
/** Ivy in linear light, as the trees have it but in the sun. */
const IVY: Colour = [0.036, 0.062, 0.02];
/** Places in the trees' pictures of leaves, which each spray says with the whole part of a number. */
export const HEDGE_PICTURES = ["thorn", "broad", "ivy", "pine"] as const;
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
			/** Half the thickness of those. */
			upright?: number;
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
	pickets: {
		post: 1.8,
		thick: 0.075,
		bars: [0.28, 0.76],
		bar: 0.03,
		colour: MATERIALS.wood!,
		uprights: 0.115,
		upright: 0.024,
	},
	/** Close boards have their faces in the mesh, and posts of concrete or of wood between them. */
	boards: { post: 1.83, thick: 0.1, bars: [0.985], bar: 0.04, colour: MATERIALS.wood! },
	bars: {
		post: 2.4,
		thick: 0.06,
		bars: [0.1, 0.97],
		bar: 0.03,
		colour: MATERIALS.metal!,
		uprights: 0.16,
	},
};
/** A post that a fence of wire is pulled tight from: where it turns by more than about 20 degrees, and its struts, in metres. */
const STRAINER = { turn: 0.94, thick: 1.55, strut: 1.5 } as const;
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
	 * width, and `second` the way it faces and a number of its own from 0 to 1, with
	 * its place in `HEDGE_PICTURES` added.
	 * `look` is square roots of its colour, and how much blossom there is.
	 */
	leaves: BarrierInstances | undefined;
	/**
	 * Posts, rails and wires: a straight piece from `first` to `second`, with half
	 * its thickness, and in `second` the rank. `look` is square roots of its colour.
	 */
	pieces: BarrierInstances | undefined;
	/**
	 * Stems and twigs, which are round: as `pieces`, and the last value of `look` is the share of
	 * its thickness that one loses from `first` to `second`.
	 */
	stems?: BarrierInstances | undefined;
}

/**
 * The ranks of what is there from the usual distance go up to this. What has a higher one is only
 * there right beside the viewer, where a hedge or a bush has to hold up to a close look.
 */
export const ORDINARY = 0.36;

export interface BarrierDetailInput {
	barriers: BarrierRecord[];
	/** The sort of each of them that is a hedge, and the gates of the whole chunk. */
	hedges?: (HedgeName | undefined)[];
	gates?: Gate[];
	/** South-west corner of the patch in metres from that of the chunk. */
	east: number;
	north: number;
}

const RANKS = 64;

/** How many instances may show, for the largest rank that does. */
export function barriersWithin(counts: Uint32Array, rank: number): number {
	return rank <= 0 ? 0 : counts[Math.min(RANKS, Math.ceil(rank * RANKS)) - 1]!;
}

export interface Instance {
	rank: number;
	first: number[];
	second: number[];
	look: number[];
}

export function laidOut(instances: Instance[], reach: number): BarrierInstances | undefined {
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

export const look = (colour: Colour, last = 0) => [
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
	hedges = planBarriers({ barriers, buildings: [] }).hedges,
	gates = gatesOf(barriers),
	east,
	north,
}: BarrierDetailInput): BarrierDetail | undefined {
	const leaves: Instance[] = [];
	const pieces: Instance[] = [];
	const stems: Instance[] = [];
	const inside = (x: number, z: number) =>
		x >= east && x < east + BARRIER_PATCH && -z >= north && -z < north + BARRIER_PATCH;
	for (const { from, to } of gates) {
		if (inside((from[0] + to[0]) / 2, (from[2] + to[2]) / 2)) gate(from, to, pieces);
	}
	for (const [k, barrier] of barriers.entries()) {
		const [west, south, right, top] = barrier.bounds;
		const size = BARRIER_PATCH * 100;
		if (right < east * 100 || west > east * 100 + size) continue;
		if (top < north * 100 || south > north * 100 + size) continue;
		const style = HEDGE_STYLES[hedges[k] ?? "trimmed"];
		if (barrier.class === "barrier.hedge") spray(barrier, style, inside, leaves, stems);
		else if (barrier.class === "barrier.gate") {
			const [a, b] = [barrier.line[0]!, barrier.line.at(-1)!];
			if (!inside((a[0] + b[0]) / 200, -(a[1] + b[1]) / 200)) continue;
			const at = ([x, y, ground]: typeof a) => [x / 100, ground / 100, -y / 100] as const;
			if (barrier.form === "field") gate(at(a), at(b), pieces);
			else gardenGate(at(a), at(b), barrier.heights[0]! / 100, stainOf(barrier), pieces);
		} else if (
			barrier.class === "barrier.fence" &&
			(barrier.form !== "boards" || isGarden(barrier))
		) {
			fence(barrier, inside, pieces);
		}
	}
	if (leaves.length + pieces.length + stems.length === 0) return undefined;
	return { leaves: laidOut(leaves, 1), pieces: laidOut(pieces, 3), stems: laidOut(stems, 1) };
}

/** Metres around the outline of a hedge 1 m high and with half a width of 1 m, up to each corner. */
function aroundOf({ section }: HedgeStyle): number[] {
	let sum = 0;
	return section.map(([out, up], k) => {
		const before = section[k - 1] ?? [out, up];
		return (sum += Math.hypot(out - before[0], up - before[1]));
	});
}

/** How far around an outline something is, as `lumpy` has it, for an even share of its length. */
function evenly(around: readonly number[], share: number): number {
	const wanted = share * around.at(-1)!;
	let k = 1;
	while (k < around.length - 1 && around[k]! < wanted) k++;
	return (k - 1 + (wanted - around[k - 1]!) / (around[k]! - around[k - 1]!)) / (around.length - 1);
}

/** Leaves over the cut end of a hedge, where the body of it is flat. */
function sprayEnd(
	style: HedgeStyle,
	section: Section,
	way: 1 | -1,
	inside: (x: number, z: number) => boolean,
	to: Instance[],
): void {
	if (!inside(section.x, section.z)) return;
	const seed = [Math.round(section.x * 100) + way, Math.round(section.z * 100)] as const;
	const random = (k: number, salt: number) => scatter(seed[0] + k * 7919, seed[1], 340 + salt);
	const { leaf, blossom } = hedgeLook(style, section.x, section.z);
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
			rank: random(k, 7) * ORDINARY,
			first: [
				at[0] + ahead[0] * out,
				at[1],
				at[2] + ahead[1] * out,
				SPRAY * (0.75 + 0.5 * random(k, 8)),
			],
			second: [
				...normal.map((each) => each / length),
				HEDGE_PICTURES.indexOf(style.picture) + 0.001 + 0.998 * random(k, 9),
			],
			look: look(leaf.map((each) => each * light) as unknown as Colour, blossom),
		});
	}
}

function spray(
	hedge: BarrierRecord,
	style: HedgeStyle,
	inside: (x: number, z: number) => boolean,
	to: Instance[],
	stems: Instance[],
): void {
	const sections = sectionsOf(hedge, 0.5);
	const around = aroundOf(style);
	sprayEnd(style, sections[0]!, -1, inside, to);
	sprayEnd(style, sections.at(-1)!, 1, inside, to);
	for (let n = 1; n < sections.length; n++) {
		const [from, next] = [sections[n - 1]!, sections[n]!];
		if (!inside(from.x, from.z)) continue;
		const count = (next.along - from.along) * 2 * (from.height + from.half) * SPRAYS;
		const seed = [Math.round(from.x * 100), Math.round(from.z * 100)] as const;
		const random = (k: number, salt: number) => scatter(seed[0] + k * 7919, seed[1], 330 + salt);
		const { leaf, blossom } = hedgeLook(style, from.x, from.z);
		addStems(from, style, random, stems);
		const many = Math.floor(count + random(0, 9));
		// Beside the viewer there are more, further in and smaller, so that nothing is seen through them.
		const more = Math.floor(count * CLOSE.more);
		for (let n = 0; n < many + more; n++) {
			const isMore = n >= many;
			// Numbers of its own, whichever it is.
			const k = isMore ? n - many + 4001 : n;
			// Spread evenly, as by chance there would be holes.
			const t = (random(0, 1) + k * 0.7548777) % 1;
			const between = (a: number, b: number) => a + (b - a) * t;
			const section: Section = {
				...from,
				x: between(from.x, next.x),
				ground: between(from.ground, next.ground),
				z: between(from.z, next.z),
			};
			const place = isMore ? (n - many + random(k, 0)) / more : (k + random(k, 0)) / many;
			const [out, up] = lumpy(style, section, evenly(around, place));
			if (up < style.bare && random(k, 12) > 0.15 + 0.4 * (up / style.bare)) continue;
			const ivy = random(k, 13) < style.ivy * (1.35 - 0.7 * Math.min(1, up));
			const skirt = random(k, 19) < SKIRT.share;
			const at = onOutline(section, skirt ? Math.sign(out) * 0.95 : out, skirt ? 0 : up);
			if (skirt) at[1] -= SKIRT.deep * random(k, 20);
			const top = Math.min(1, Math.max(0, (up - 0.75) * 5));
			// Long shoots stand up out of the top here and there.
			const [often, long] = style.shoots;
			const shoot = !isMore && top > 0.5 && random(k, 10) < often ? long * random(k, 11) : 0;
			const normal = [
				from.right[0] * out * (1 - top * 0.6) + (random(k, 3) - 0.5) * 0.7,
				shoot > 0 ? 0.1 : 0.25 + 0.75 * top + (random(k, 4) - 0.5) * 0.5,
				from.right[1] * out * (1 - top * 0.6) + (random(k, 5) - 0.5) * 0.7,
			];
			const length = Math.hypot(...normal);
			// Most are at the surface. Others are further in, and are seen through the gaps.
			const deep = isMore
				? 0.25 + 0.55 * random(k, 2)
				: random(k, 18) < 0.3 && shoot === 0
					? random(k, 2)
					: 0;
			const swell = deep > 0 ? -DEPTH * deep : random(k, 2) * 0.16 - 0.03;
			const light =
				(0.55 + 0.5 * Math.min(1, up * 1.25)) * (0.85 + 0.3 * random(k, 6)) * (1 - 0.5 * deep);
			const half = SPRAY * (0.75 + 0.5 * random(k, 8));
			to.push({
				rank: isMore ? ORDINARY + (1 - ORDINARY) * random(k, 7) : random(k, 7) * ORDINARY,
				first: [
					...at.map(
						(each, axis) => each + (normal[axis]! / length) * swell + (axis === 1 ? shoot : 0),
					),
					// Below 0 for what is only there close to.
					isMore ? -half * CLOSE.size : half,
				],
				second: [
					...normal.map((each) => each / length),
					HEDGE_PICTURES.indexOf(ivy ? "ivy" : style.picture) + 0.001 + 0.998 * random(k, 9),
				],
				look: look(
					(ivy ? IVY : aged(leaf, random(k, 28))).map((each) => each * light) as unknown as Colour,
					ivy ? 0 : blossom,
				),
			});
		}
	}
}

/** Leaves that are newer than the rest of a hedge's, which are bronze or yellower, by chance. */
function aged(leaf: Colour, chance: number): Colour {
	const much = chance ** 2;
	return [leaf[0] * (1 + 0.36 * much), leaf[1] * (1 + 0.1 * much), leaf[2] * (1 - 0.15 * much)];
}

/** Stems from the ground to the top of half a metre of hedge, and twigs off them, all a little crooked. */
function addStems(
	section: Section,
	{ bare }: HedgeStyle,
	random: (k: number, salt: number) => number,
	to: Instance[],
): void {
	const { right, height } = section;
	const shade = (k: number) =>
		STEM.map((each) => each * (0.65 + 0.6 * random(k, 16))) as unknown as Colour;
	const piece = (
		from: readonly number[],
		end: readonly number[],
		half: number,
		taper: number,
		rank: number,
		of: Colour,
	) => to.push({ rank, first: [...from, half], second: [...end, rank], look: look(of, taper) });
	/** Moved across the hedge and along it. */
	const moved = (at: readonly number[], across: number, up: number, along: number) => [
		at[0]! + right[0] * across - right[1] * along,
		at[1]! + up,
		at[2]! + right[1] * across + right[0] * along,
	];
	const many = bare > 0 ? 3 : 2;
	for (let k = 0; k < many; k++) {
		const out = (random(k, 14) - 0.5) * (bare > 0 ? 1.1 : 1.5);
		const colour = shade(k);
		const thick = 0.011 + 0.02 * random(k, 17) ** 2;
		// Those of a hedge with bare feet are seen from further off.
		const rank = bare > 0 ? 0.3 * ORDINARY : ORDINARY;
		let at = moved(onOutline(section, out, 0), 0, -0.1, (random(k, 15) - 0.5) * 0.5);
		const lengths = 3;
		for (let n = 0; n < lengths; n++) {
			const bend = (salt: number) => random(k * 10 + n, salt) - 0.5;
			const next = moved(
				at,
				out * section.half * 0.18 + bend(21) * 0.22,
				(height * 0.82) / lengths,
				bend(22) * 0.34,
			);
			const half = thick * (1 - 0.27 * n);
			piece(at, next, half, 0.27 / (1 - 0.27 * n), rank, colour);
			if (n > 0 || bare === 0) {
				const side = random(k * 10 + n, 23) < 0.5 ? -1 : 1;
				for (const way of [side, -side * 0.6]) {
					const end = moved(
						at,
						way * section.half * (0.45 + 0.4 * random(k * 10 + n, 24)),
						height * (0.08 + 0.2 * random(k * 10 + n, 25)),
						bend(26) * 0.7,
					);
					piece(at, end, half * 0.5, 0.75, ORDINARY + 0.3 * random(k * 10 + n, 27), shade(k + 20));
				}
			}
			at = next;
		}
	}
}

/** A five-barred field gate, of tube or of timber, shut and hung between two posts of wood. */
const FIELD_GATE = {
	height: 1.17,
	post: { height: 1.38, thick: 0.085 },
	bars: [0.13, 0.33, 0.54, 0.77, 1],
	/** Share of them that are of galvanised tube. */
	metal: 0.6,
	tube: 0.021,
	timber: 0.036,
} as const;
const ZINC: Colour = [0.27, 0.285, 0.285];

function gate(
	from: readonly [number, number, number],
	end: readonly [number, number, number],
	to: Instance[],
): void {
	const random = (salt: number) =>
		scatter(Math.round(from[0] * 100), Math.round(from[2] * 100), 360 + salt);
	const metal = random(0) < FIELD_GATE.metal;
	const colour = metal ? ZINC : WEATHERED;
	const thick = metal ? FIELD_GATE.tube : FIELD_GATE.timber;
	const at = (share: number, up: number) => [
		from[0] + (end[0] - from[0]) * share,
		from[1] + (end[1] - from[1]) * share + up,
		from[2] + (end[2] - from[2]) * share,
	];
	const piece = (a: number[], b: number[], half: number, of: Colour) =>
		to.push({ rank: 0, first: [...a, half], second: [...b, 0], look: look(of) });
	const { height, post, bars } = FIELD_GATE;
	for (const share of [0, 1]) {
		piece(at(share, -FOOTING), at(share, post.height), post.thick, WEATHERED);
	}
	// Clear of the posts, for the hinges and the latch.
	const [hung, shut] = [0.045, 0.955];
	for (const share of bars)
		piece(at(hung, height * share), at(shut, height * share), thick, colour);
	for (const share of [hung, shut]) {
		piece(at(share, height * bars[0]), at(share, height), thick * 1.15, colour);
	}
	// It braces the free end from the foot of the hinges.
	piece(at(hung, height * bars[0]), at(0.5, height), thick * 0.8, colour);
	if (!metal) piece(at(0.5, height), at(shut, height * bars[0]), thick * 0.8, colour);
}

/** A gate for people: a frame with upright pales, hung between two posts. */
function gardenGate(
	from: readonly [number, number, number],
	end: readonly [number, number, number],
	height: number,
	colour: Colour,
	to: Instance[],
): void {
	const at = (share: number, up: number) => [
		from[0] + (end[0] - from[0]) * share,
		from[1] + (end[1] - from[1]) * share + up,
		from[2] + (end[2] - from[2]) * share,
	];
	const piece = (a: number[], b: number[], half: number, rank: number) =>
		to.push({
			rank: rank * ORDINARY,
			first: [...a, half],
			second: [...b, rank * ORDINARY],
			look: look(colour),
		});
	for (const share of [0.03, 0.97]) piece(at(share, -FOOTING), at(share, height + 0.12), 0.05, 0);
	for (const up of [0.22, 0.78]) piece(at(0.08, height * up), at(0.92, height * up), 0.022, 0.1);
	const pales = 7;
	for (let k = 0; k < pales; k++) {
		const share = 0.1 + (0.8 * k) / (pales - 1);
		// A little higher in the middle.
		const high = height * (0.94 + 0.08 * (1 - Math.abs((2 * k) / (pales - 1) - 1)));
		piece(at(share, 0.07), at(share, high), 0.024, 0.2);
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
	const garden = isGarden(record);
	const colour =
		own && own !== MATERIALS.wood
			? own
			: wood
				? garden
					? stainOf(record)
					: WEATHERED
				: made.colour;
	const thin = made.bar < 0.01;
	const sections = sectionsOf(record, made.post);
	const piece = (
		from: readonly number[],
		end: readonly number[],
		thick: number,
		of: Colour,
		rank: number,
	) => {
		const own = rank * ORDINARY;
		to.push({ rank: own, first: [...from, thick], second: [...end, own], look: look(of) });
	};
	for (const [n, post] of sections.entries()) {
		if (!inside(post.x, post.z)) continue;
		const random = (salt: number) =>
			scatter(Math.round(post.x * 100), Math.round(post.z * 100), 350 + salt);
		// At an end or a corner the wires pull, and there is a stouter post with struts.
		const before = sections[n - 1];
		const after = sections[n + 1];
		const turn = before ? before.right[0] * post.right[0] + before.right[1] * post.right[1] : 0;
		const strains = wood && thin && (!before || !after || turn < STRAINER.turn);
		const lean = strains ? 0.03 : garden ? 0.015 : wood ? 0.19 : 0.01;
		const more = strains ? 0.16 : (random(1) - 0.3) * (wood && !garden ? 0.16 : 0.03);
		const top = [
			post.x + (random(0) - 0.5) * lean,
			post.ground + post.height * (1.05 + more),
			post.z + (random(2) - 0.5) * lean,
		];
		// Some have been replaced and are still pale, and others are nearly black.
		const shade = wood && !garden ? 0.5 + 0.85 * random(3) : 0.85 + 0.3 * random(3);
		const warm = wood ? 0.1 * (random(4) - 0.5) : 0;
		const tint = colour.map(
			(each, axis) => each * shade * (1 + warm * (1 - axis)),
		) as unknown as Colour;
		const thick = made.thick * (strains ? STRAINER.thick : wood ? 0.72 + 0.5 * random(5) : 1);
		piece([post.x, post.ground - FOOTING, post.z], top, thick / 2, tint, 0);
		for (const other of strains ? [before, after] : []) {
			if (!other) continue;
			const [dx, dz] = [other.x - post.x, other.z - post.z];
			const t = Math.min(1, STRAINER.strut / (Math.hypot(dx, dz) || 1));
			const foot = [
				post.x + dx * t,
				post.ground + (other.ground - post.ground) * t - 0.05,
				post.z + dz * t,
			];
			piece(foot, [post.x, post.ground + post.height * 0.78, post.z], 0.04, tint, 0.1);
		}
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
			piece(place(0.05), place(1), made.upright ?? 0.009, colour, made.upright ? 0.3 : 0.7);
		}
	}
}
