import earcut from "earcut";
import type {
	BlockRecord,
	BuildingRecord,
	Polygon,
	Position,
	VectorChunk,
} from "../data/vectors.ts";
import { ringArea } from "./polygon.ts";
import { canopyShell, roofShell } from "./roof-shell.ts";
import { type Solid, solidShape } from "./solid-shape.ts";

/** Triangles for a set of extruded footprints, in metres, with x east, y up and z south. */
export interface SolidMeshData {
	/** x and z are from the chunk's south-west corner; y is above datum. */
	positions: Float32Array<ArrayBuffer>;
	/** Per vertex: the unit normal as signed normalised bytes, then a `SURFACE`. */
	surfaces: Int8Array<ArrayBuffer>;
	/** Those of buildings come first, and then those of blocks. */
	index: Uint32Array<ArrayBuffer>;
	/** How many entries of `index` are of buildings. */
	buildingIndices: number;
	/** Centre and radius of a sphere around everything. */
	sphere: [x: number, y: number, z: number, radius: number];
	/** How many footprints are in it. */
	count: number;
}

/**
 * Centimetres that the walls of what stands on the ground go below its base,
 * which is the lowest ground under it, so that no gap shows where distant ground
 * is drawn a little lower.
 */
export const FOOTING = 30;

/** What a solid looks to be made of, as a byte. The material of the meshes reads it. */
export const SURFACE = {
	wall: 0,
	roof: 16,
	sarsen: 32,
	bluestone: 64,
	sandstone: 96,
	stone: 127,
} as const;

/** Any stone that is not one of those known looks like plain stone. */
export function surfaceOf({ material }: BlockRecord): number {
	switch (material) {
		case "sarsen":
		case "bluestone":
		case "sandstone":
			return SURFACE[material];
		default:
			return SURFACE.stone;
	}
}

export interface Triangulated {
	/** The outer ring and then the holes, with the outside to the right of each edge. */
	rings: Position[][];
	/** Every point of the rings, in order, and triangles that run anticlockwise from above. */
	points: Position[];
	triangles: number[];
}

export function triangulate({ outer, holes }: Polygon): Triangulated {
	const rings = [
		ringArea(outer) >= 0 ? outer : [...outer].reverse(),
		...holes.map((hole) => (ringArea(hole) <= 0 ? hole : [...hole].reverse())),
	];
	const starts: number[] = [];
	const points: Position[] = [];
	for (const ring of rings) {
		if (points.length > 0) starts.push(points.length);
		points.push(...ring);
	}
	const triangles = earcut(points.flat(), starts);
	for (let k = 0; k < triangles.length; k += 3) {
		const corners: Position[] = [0, 1, 2].map((n) => points[triangles[k + n]!]!);
		if (ringArea(corners) < 0) {
			[triangles[k + 1], triangles[k + 2]] = [triangles[k + 2]!, triangles[k + 1]!];
		}
	}
	return { rings, points, triangles };
}

/**
 * Whether a footprint is the chunk's to draw, out of all the chunks that have
 * it. That is the one that holds the middle of its largest triangle. The
 * middle is inside the footprint, so the chunk it is in must have a copy.
 */
export function belongs({ points, triangles }: Triangulated, chunkSize: number): boolean {
	let largest = 0;
	let east = -1;
	let north = -1;
	for (let k = 0; k < triangles.length; k += 3) {
		const corners = [0, 1, 2].map((n) => points[triangles[k + n]!]!);
		const area = ringArea(corners);
		if (area <= largest) continue;
		largest = area;
		// Three times the middle, which is a whole number, so that chunks agree exactly.
		east = corners[0]![0] + corners[1]![0] + corners[2]![0];
		north = corners[0]![1] + corners[1]![1] + corners[2]![1];
	}
	const size = chunkSize * 100 * 3;
	return largest > 0 && east >= 0 && north >= 0 && east < size && north < size;
}

/** The normal of a wall that is upright at its foot, once its top has moved by `low` to `high`. */
function tilted(normal: number[], low: Position, high: Position, height: number): number[] {
	// How far it leans outwards, for its height. The edge itself keeps its direction.
	const out = (high[0] - low[0]) * normal[0]! - (high[1] - low[1]) * normal[2]!;
	const length = Math.hypot(1, out / height);
	return [normal[0]! / length, -out / height / length, normal[2]! / length];
}

function indicesOf(solid: Solid, { points, triangles }: Triangulated): number {
	return points.length * 6 + triangles.length * (solid.minHeight > 0 ? 2 : 1);
}

function roofNormal({ slope = [0, 0] }: Solid): number[] {
	const [east, north] = [slope[0] / 1000, slope[1] / 1000];
	const length = Math.hypot(east, north, 1);
	return [east === 0 ? 0 : -east / length, 1 / length, north / length];
}

/** Triangles with a flat face each, out of ones that share corners, as what a building is drawn as. */
function faceted(shell: { positions: Float32Array; index: Uint32Array }) {
	const positions = new Float32Array(shell.index.length * 3);
	const surfaces = new Int8Array(shell.index.length * 4);
	for (let k = 0; k < shell.index.length; k += 3) {
		const corners = [0, 1, 2].map((n) => {
			const at = shell.index[k + n]! * 3;
			return [0, 1, 2].map((axis) => shell.positions[at + axis]!);
		}) as [number[], number[], number[]];
		const [u, v] = [1, 2].map((n) => corners[n]!.map((each, axis) => each - corners[0][axis]!)) as [
			number[],
			number[],
		];
		const across = [
			u[1]! * v[2]! - u[2]! * v[1]!,
			u[2]! * v[0]! - u[0]! * v[2]!,
			u[0]! * v[1]! - u[1]! * v[0]!,
		];
		const size = Math.hypot(...across) || 1;
		for (const [n, corner] of corners.entries()) {
			positions.set(corner, (k + n) * 3);
			for (let axis = 0; axis < 3; axis++) {
				surfaces[(k + n) * 4 + axis] = Math.round((across[axis]! / size) * 127);
			}
			surfaces[(k + n) * 4 + 3] = across[1]! > 0.05 * size ? SURFACE.roof : SURFACE.wall;
		}
	}
	return { positions, surfaces };
}

/** Raises footprints into walls and roofs, with an underside if they are held up. */
function build(solids: readonly { solid: Solid; shape: Triangulated; surface: number }[]) {
	let vertices = 0;
	let indices = 0;
	for (const { solid, shape } of solids) {
		const levels = solid.minHeight > 0 ? 2 : 1;
		vertices += shape.points.length * (4 + levels);
		indices += indicesOf(solid, shape);
	}
	const positions = new Float32Array(vertices * 3);
	const surfaces = new Int8Array(vertices * 4);
	const index = new Uint32Array(indices);
	let vertex = 0;
	let at = 0;
	const add = ([east, north]: Position, height: number, normal: number[], surface: number) => {
		positions[vertex * 3] = east / 100;
		positions[vertex * 3 + 1] = height / 100;
		// Not -0, which some readers would tell apart from 0.
		positions[vertex * 3 + 2] = north === 0 ? 0 : -north / 100;
		for (let n = 0; n < 3; n++) surfaces[vertex * 4 + n] = Math.round(normal[n]! * 127);
		surfaces[vertex * 4 + 3] = surface;
		return vertex++;
	};
	for (const { solid, shape, surface } of solids) {
		const raised = solid.minHeight > 0;
		const bottom = solid.base + (raised ? solid.minHeight : -FOOTING);
		const top = solid.base + solid.height;
		const form = solidShape(solid);
		// Carried on down below the ground at the same angle, but no further than it goes up.
		const foot = raised ? 0 : Math.max(-1, -FOOTING / solid.height);
		const low = (point: Position) => (form.plain ? point : form.at(point, foot));
		const high = (point: Position) => form.at(point, 1);
		for (const ring of shape.rings) {
			for (let k = 0; k < ring.length; k++) {
				const from = ring[k]!;
				const to = ring[(k + 1) % ring.length]!;
				const east = to[0] - from[0];
				const north = to[1] - from[1];
				const length = Math.hypot(east, north) || 1;
				let normal = [north / length, 0, east / length];
				if (!form.plain) normal = tilted(normal, low(from), high(from), top - bottom);
				const first = add(low(from), bottom, normal, surface);
				add(low(to), bottom, normal, surface);
				add(high(to), top - form.drop(to), normal, surface);
				add(high(from), top - form.drop(from), normal, surface);
				for (const corner of [0, 1, 2, 0, 2, 3]) index[at++] = first + corner;
			}
		}
		const roof = vertex;
		const up = roofNormal(solid);
		for (const point of shape.points) add(high(point), top - form.drop(point), up, surface);
		for (const corner of shape.triangles) index[at++] = roof + corner;
		if (!raised) continue;
		const underside = vertex;
		for (const point of shape.points) add(point, bottom, [0, -1, 0], surface);
		// The other way round, to face down.
		for (let k = shape.triangles.length - 1; k >= 0; k--) {
			index[at++] = underside + shape.triangles[k]!;
		}
	}
	return { positions, surfaces, index };
}

/** Triangles of one solid, for colliding with: those of a building with its roofs, if it has any. */
export function extrudeSolid(solid: Solid): {
	positions: Float32Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
} {
	if (solid.open) return canopyShell(solid, FOOTING);
	if (solid.roofs?.length) return roofShell(solid, FOOTING);
	return build([{ solid, shape: triangulate(solid.footprint), surface: SURFACE.wall }]);
}

export function boundingSphere(positions: Float32Array): SolidMeshData["sphere"] {
	const low = [Infinity, Infinity, Infinity];
	const high = [-Infinity, -Infinity, -Infinity];
	for (let k = 0; k < positions.length; k++) {
		const axis = k % 3;
		low[axis] = Math.min(low[axis]!, positions[k]!);
		high[axis] = Math.max(high[axis]!, positions[k]!);
	}
	const [x, y, z] = low.map((value, axis) => (value + high[axis]!) / 2) as [number, number, number];
	return [x, y, z, Math.hypot(high[0]! - x, high[1]! - y, high[2]! - z)];
}

/**
 * Builds the buildings and blocks of a chunk in plain colours, leaving out those that another chunk
 * draws. A building has its roof, or a level top if that is not known, and a canopy has its posts. `undefined` if there are none. Meant to run in a worker.
 */
export function buildSolidMesh(chunk: VectorChunk, chunkSize: number): SolidMeshData | undefined {
	const solids: {
		solid: BuildingRecord | BlockRecord;
		shape: Triangulated;
		surface: number;
	}[] = [];
	for (const [solid, surface] of [
		...chunk.buildings.map((each) => [each, SURFACE.wall] as const),
		...chunk.blocks.map((each) => [each, surfaceOf(each)] as const),
	]) {
		const shape = triangulate(solid.footprint);
		if (belongs(shape, chunkSize)) solids.push({ solid, shape, surface });
	}
	if (solids.length === 0) return undefined;
	// What has a roof of its own, or stands on posts, is drawn as it is collided with.
	const isShell = ({ solid, surface }: (typeof solids)[number]) =>
		surface === SURFACE.wall && "open" in solid && (solid.open || solid.roofs.length > 0);
	const shells = solids.filter(isShell).map(({ solid }) => faceted(extrudeSolid(solid)));
	const plain = solids.filter((each) => !isShell(each));
	const mesh = build(plain);
	const more = shells.reduce((sum, { positions }) => sum + positions.length / 3, 0);
	const positions = new Float32Array(more * 3 + mesh.positions.length);
	const surfaces = new Int8Array(more * 4 + mesh.surfaces.length);
	const index = new Uint32Array(more + mesh.index.length);
	let at = 0;
	for (const shell of shells) {
		positions.set(shell.positions, at * 3);
		surfaces.set(shell.surfaces, at * 4);
		at += shell.positions.length / 3;
	}
	for (let k = 0; k < more; k++) index[k] = k;
	positions.set(mesh.positions, more * 3);
	surfaces.set(mesh.surfaces, more * 4);
	for (const [k, each] of mesh.index.entries()) index[more + k] = each + more;
	const buildingIndices = plain
		.filter(({ surface }) => surface === SURFACE.wall)
		.reduce((sum, { solid, shape }) => sum + indicesOf(solid, shape), more);
	return {
		positions,
		surfaces,
		index,
		buildingIndices,
		sphere: boundingSphere(positions),
		count: solids.length,
	};
}
