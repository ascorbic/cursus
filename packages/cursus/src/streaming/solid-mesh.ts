import earcut from "earcut";
import type {
	BlockRecord,
	BuildingRecord,
	Polygon,
	Position,
	VectorChunk,
} from "../data/vectors.ts";
import { ringArea } from "./polygon.ts";

/** Triangles for a set of extruded footprints, in metres, with x east, y up and z south. */
export interface SolidMeshData {
	/** x and z are from the chunk's south-west corner; y is above datum. */
	positions: Float32Array<ArrayBuffer>;
	/** Per vertex: the unit normal as signed normalised bytes, then a `SURFACE`. */
	surfaces: Int8Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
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
const FOOTING = 30;

/** What a solid looks to be made of, as a byte. The material of the meshes reads it. */
export const SURFACE = { wall: 0, sarsen: 32, bluestone: 64, sandstone: 96, stone: 127 } as const;

/** Any stone that is not one of those known looks like plain stone. */
function surfaceOf({ material }: BlockRecord): number {
	switch (material) {
		case "sarsen":
		case "bluestone":
		case "sandstone":
			return SURFACE[material];
		default:
			return SURFACE.stone;
	}
}

interface Triangulated {
	/** The outer ring and then the holes, with the outside to the right of each edge. */
	rings: Position[][];
	/** Every point of the rings, in order, and triangles that run anticlockwise from above. */
	points: Position[];
	triangles: number[];
}

function triangulate({ outer, holes }: Polygon): Triangulated {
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
function belongs({ points, triangles }: Triangulated, chunkSize: number): boolean {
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

type Solid = Pick<BuildingRecord, "footprint" | "base" | "height" | "minHeight">;

/** Raises footprints into walls and flat roofs, with an underside if they are held up. */
function build(solids: readonly { solid: Solid; shape: Triangulated; surface: number }[]) {
	let vertices = 0;
	let indices = 0;
	for (const { solid, shape } of solids) {
		const levels = solid.minHeight > 0 ? 2 : 1;
		vertices += shape.points.length * (4 + levels);
		indices += shape.points.length * 6 + shape.triangles.length * levels;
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
		for (const ring of shape.rings) {
			for (let k = 0; k < ring.length; k++) {
				const from = ring[k]!;
				const to = ring[(k + 1) % ring.length]!;
				const east = to[0] - from[0];
				const north = to[1] - from[1];
				const length = Math.hypot(east, north) || 1;
				const normal = [north / length, 0, east / length];
				const first = add(from, bottom, normal, surface);
				add(to, bottom, normal, surface);
				add(to, top, normal, surface);
				add(from, top, normal, surface);
				for (const corner of [0, 1, 2, 0, 2, 3]) index[at++] = first + corner;
			}
		}
		const roof = vertex;
		for (const point of shape.points) add(point, top, [0, 1, 0], surface);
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

/** Triangles of one solid, for colliding with. */
export function extrudeSolid(solid: Solid): {
	positions: Float32Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
} {
	return build([{ solid, shape: triangulate(solid.footprint), surface: SURFACE.wall }]);
}

function boundingSphere(positions: Float32Array): SolidMeshData["sphere"] {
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
 * Builds the buildings and blocks of a chunk, leaving out those that another
 * chunk draws. `undefined` if there are none. Meant to run in a worker.
 */
export function buildSolidMesh(chunk: VectorChunk, chunkSize: number): SolidMeshData | undefined {
	const solids = [];
	for (const [solid, surface] of [
		...chunk.buildings.map((each) => [each, SURFACE.wall] as const),
		...chunk.blocks.map((each) => [each, surfaceOf(each)] as const),
	]) {
		const shape = triangulate(solid.footprint);
		if (belongs(shape, chunkSize)) solids.push({ solid, shape, surface });
	}
	if (solids.length === 0) return undefined;
	const mesh = build(solids);
	return { ...mesh, sphere: boundingSphere(mesh.positions), count: solids.length };
}
