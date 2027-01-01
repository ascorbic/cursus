import type { BuildingRecord, Position, WayRecord } from "../data/vectors.ts";
import {
	chance,
	COVER,
	type Dress,
	dressBuildings,
	type House,
	OPENING,
	storeysUnder,
	TRIM,
	WALL,
} from "./house-rules.ts";
import { polygonDistance } from "./polygon.ts";
import { heightOn, type RoofPart, roofHeight, topOf, underSlope } from "./roof-shape.ts";
import { fill, wallTop } from "./roof-shell.ts";
import { belongs, boundingSphere, FOOTING, type SolidMeshData, triangulate } from "./solid-mesh.ts";

/** Triangles for the buildings of a chunk, in metres, with x east, y up and z south. */
export interface HouseMeshData {
	/** x and z are from the chunk's south-west corner; y is above datum. */
	positions: Float32Array<ArrayBuffer>;
	/** Per vertex: the unit normal as signed normalised bytes, and then nothing. */
	normals: Int8Array<ArrayBuffer>;
	/**
	 * Per vertex, in metres. Of a wall: how far along it, how high above the ground, its whole
	 * length, and how far below the roof. Of a roof: along the eaves, up the slope from the ridge
	 * (so below 0), and 0 twice.
	 */
	places: Float32Array<ArrayBuffer>;
	/**
	 * Per vertex: a `WALL`, `COVER` or `TRIM`, the tint of it, the height of a storey in units of
	 * 2 cm, and whether the woodwork is pale.
	 */
	fabrics: Uint8Array<ArrayBuffer>;
	/** Per vertex: an `OPENING`, how many across, how many storeys, and which has a door, from 1. */
	openings: Uint8Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
	sphere: SolidMeshData["sphere"];
	/** How many buildings are in it. */
	count: number;
}

/** What is beside one wall of a part: open ground, another part of the building, or another building. */
type Beside = "open" | "part" | "building";

interface Edge {
	from: Position;
	to: Position;
	/** In centimetres. */
	length: number;
	/** Direction of length 1 out of the building. */
	out: Position;
	beside: Beside;
	/** Whether the wall is at an end of the ridge, and not under the eaves. */
	end: boolean;
	/** Centimetres that the roof goes on past it. */
	over: number;
}

/** In centimetres: how far roofs stick out at the eaves and at the ends, and how thick they are. */
const OVERHANG = {
	thatch: { eaves: 42, end: 26, thick: 32 },
	felt: { eaves: 8, end: 8, thick: 22 },
	metal: { eaves: 14, end: 10, thick: 12 },
	tiles: { eaves: 30, end: 14, thick: 17 },
} as const;

function overhang({ cover }: Dress): (typeof OVERHANG)[keyof typeof OVERHANG] {
	return cover === "thatch" || cover === "felt" || cover === "metal"
		? OVERHANG[cover]
		: OVERHANG.tiles;
}

const between = (from: Position, to: Position, t: number): Position => [
	from[0] + (to[0] - from[0]) * t,
	from[1] + (to[1] - from[1]) * t,
];

/** Centimetres within which a wall counts as being against something. */
const AGAINST = 35;

/** How far the roof of a wing goes on into the part that it is joined to, to meet its slope. */
function runInto(part: RoofPart, other: RoofPart, from: Position, out: Position): number {
	for (let far = 0; far <= 2 * other.reach; far += 20) {
		const at: Position = [from[0] + out[0] * far, from[1] + out[1] * far];
		if (roofHeight(other, at) >= part.ridge) return far + 10;
	}
	return 0;
}

function edgesOf(house: House, which: number, ring: readonly Position[]): Edge[] {
	const part = house.parts[which]!;
	const others = house.parts.filter((other) => other !== part);
	const sizes = overhang(house.dress);
	return ring.map((from, k) => {
		const to = ring[(k + 1) % ring.length]!;
		const [x, y] = [to[0] - from[0], to[1] - from[1]];
		const length = Math.hypot(x, y) || 1;
		const out: Position = [y / length, -x / length];
		const places = [0.2, 0.5, 0.8].map((t) => between(from, to, t));
		const isAgainst = (outline: readonly Position[], near: number) =>
			places.filter(([a, b]) => polygonDistance({ outer: [...outline], holes: [] }, a, b) <= near)
				.length >= 2;
		const joined = others.find((other) => isAgainst(other.rings[0]!, 8));
		const neighbour =
			joined ?? house.beside.find(({ footprint }) => isAgainst(footprint.outer, AGAINST));
		const end =
			part.form !== "flat" &&
			part.form !== "hipped" &&
			Math.abs(out[0] * part.along[0] + out[1] * part.along[1]) > 0.7;
		let over: number = end ? sizes.end : sizes.eaves;
		if (joined) {
			if (joined.ridge > part.eaves) over = end ? runInto(part, joined, places[1]!, out) : 0;
		} else if (neighbour) {
			const building = neighbour as BuildingRecord;
			if (building.base + topOf(building) > house.building.base + part.eaves) over = 0;
		}
		const beside = joined ? "part" : neighbour ? "building" : "open";
		return { from, to, length, out, beside, end, over };
	});
}

/** The outline of a roof: each edge moved outwards by its own distance. */
function spread(edges: readonly Edge[]): Position[] {
	return edges.map((edge, k) => {
		const before = edges[(k || edges.length) - 1]!;
		const [a, b] = [before.out, edge.out];
		const turn = a[0] * b[1] - a[1] * b[0];
		const [x, y] = edge.from;
		if (Math.abs(turn) < 0.2) {
			const over = Math.min(before.over, edge.over);
			return [x + b[0] * over, y + b[1] * over];
		}
		// Where the two lines cross, once moved.
		return [
			x + (before.over * b[1] - edge.over * a[1]) / turn,
			y + (edge.over * a[0] - before.over * b[0]) / turn,
		];
	});
}

interface Openings {
	kind: number;
	bays: number;
	storeys: number;
	door: number;
	/** In centimetres. */
	storey: number;
}

const BLANK: Openings = { kind: OPENING.none, bays: 0, storeys: 0, door: 0, storey: 250 };

/** What windows and doors a wall has. */
function openingsOf(house: House, part: RoofPart, edge: Edge, front: boolean): Openings {
	const { dress, building } = house;
	const metres = edge.length / 100;
	if (edge.beside !== "open") return BLANK;
	const at = (salt: number) =>
		chance(`${building.id}/${Math.round(edge.out[0] * 2)}/${Math.round(edge.out[1] * 2)}`, salt);
	const storeys = storeysUnder(part.eaves / 100);
	const storey = Math.min(part.eaves / storeys, 330);
	const some = (kind: number, bays: number, door = front ? 1 + Math.floor(at(1) * bays) : 0) =>
		bays > 0 ? { kind, bays: Math.min(bays, 255), storeys, door, storey } : BLANK;
	switch (dress.kind) {
		case "outbuilding":
			if (!front || metres < 2.2) return BLANK;
			return { ...some(OPENING.garage, Math.max(1, Math.round(metres / 3.4))), storeys: 1 };
		case "barn":
		case "shed": {
			if (!front || metres < (dress.kind === "barn" ? 3 : 6)) return BLANK;
			const bays = Math.max(1, Math.floor(metres / 9));
			return { kind: OPENING.shed, bays, storeys: 1, door: 1, storey: Math.min(part.eaves, 480) };
		}
		case "hall":
			if (metres < 3) return BLANK;
			return { ...some(OPENING.hall, Math.round(metres / 3.4)), storeys: 1 };
		case "block":
			return some(OPENING.modern, metres < 2.5 ? 0 : Math.round(metres / 3));
		case "house": {
			const kind = dress.estate ? OPENING.modern : OPENING.cottage;
			if (metres < 1.7) return BLANK;
			if (edge.end && !front) {
				return some(kind, at(2) < 0.5 ? 0 : metres > 7 && at(3) < 0.4 ? 2 : 1);
			}
			return some(kind, Math.max(1, Math.round(metres / (2.5 + 0.7 * at(4)))));
		}
	}
}

/** Builds the meshes that `createHouseMaterial` draws. */
class Builder {
	readonly positions: number[] = [];
	readonly normals: number[] = [];
	readonly places: number[] = [];
	readonly fabrics: number[] = [];
	readonly openings: number[] = [];
	readonly index: number[] = [];
	#fabric: number[] = [];
	#opening: number[] = [];

	/** What the vertices after this are made of. */
	set(fabric: number, tint: number, pale: boolean, openings: Openings = BLANK): void {
		this.#fabric = [
			fabric,
			Math.floor(tint * 255.99),
			Math.min(255, Math.round(openings.storey / 2)),
			pale ? 255 : 0,
		];
		this.#opening = [openings.kind, openings.bays, openings.storeys, openings.door];
	}

	add(
		[east, north]: Position,
		height: number,
		normal: readonly number[],
		place: readonly [number, number, number, number],
	): number {
		this.positions.push(east / 100, height / 100, -north / 100);
		for (const value of normal) this.normals.push(Math.round(value * 127));
		this.normals.push(0);
		this.places.push(...place);
		this.fabrics.push(...this.#fabric);
		this.openings.push(...this.#opening);
		return this.positions.length / 3 - 1;
	}
}

function addWalls(
	into: Builder,
	house: House,
	part: RoofPart,
	edges: readonly Edge[],
	front?: Edge,
) {
	const { building, dress } = house;
	for (const edge of edges) {
		if (edge.length < 2) continue;
		into.set(
			WALL[dress.wall],
			dress.wallTint,
			dress.paleTrim,
			openingsOf(house, part, edge, edge === front),
		);
		const normal = [edge.out[0], 0, -edge.out[1]];
		const long = edge.length / 100;
		const tops = wallTop(part, edge.from, edge.to);
		const heights = tops.map((at) => roofHeight(part, at));
		const foot = (at: Position, along: number, top: number) =>
			into.add(at, building.base - FOOTING, normal, [
				along,
				-FOOTING / 100,
				long,
				(top + FOOTING) / 100,
			]);
		const first = foot(edge.from, 0, heights[0]!);
		const second = foot(edge.to, long, heights.at(-1)!);
		const upper = tops.map((at, k) => {
			const along = Math.hypot(at[0] - edge.from[0], at[1] - edge.from[1]) / 100;
			return into.add(at, building.base + heights[k]!, normal, [along, heights[k]! / 100, long, 0]);
		});
		into.index.push(first, second, upper.at(-1)!);
		for (let n = upper.length - 1; n > 0; n--) into.index.push(first, upper[n]!, upper[n - 1]!);
	}
}

function addRoof(into: Builder, house: House, part: RoofPart, edges: readonly Edge[]): void {
	const { building, dress } = house;
	const { thick } = overhang(dress);
	const outline = spread(edges);
	const fabric = COVER[dress.cover];
	const { base } = building;
	for (const [k, slope] of part.slopes.entries()) {
		const face = underSlope(outline, part.slopes, k);
		if (face.length < 3) continue;
		const steep = Math.hypot(slope.a, slope.b);
		const size = Math.hypot(steep, 1);
		const normal = [-slope.a / size, 1 / size, slope.b / size];
		// Along the eaves, with the way up the slope to its left.
		const [x, y]: Position =
			steep > 0.01 ? [slope.b / steep, -slope.a / steep] : [part.along[1], -part.along[0]];
		const place = (at: Position): [number, number, number, number] => {
			const along = (at[0] * x + at[1] * y) / 100;
			const up =
				steep > 0.01 ? ((heightOn(slope, at) - part.ridge) * size) / steep : at[0] * -y + at[1] * x;
			return [along, up / 100, 0, 0];
		};
		const triangles = fill(face);
		into.set(fabric, dress.coverTint, dress.paleTrim);
		const top = face.map((at) => into.add(at, base + heightOn(slope, at), normal, place(at)));
		for (const corner of triangles) into.index.push(top[corner]!);
		// What shows from beneath the eaves.
		into.set(TRIM, dress.coverTint, dress.paleTrim);
		const down = normal.map((value) => -value);
		const under = face.map((at) =>
			into.add(at, base + heightOn(slope, at) - thick, down, place(at)),
		);
		for (let n = triangles.length - 1; n >= 0; n--) into.index.push(under[triangles[n]!]!);
	}
	into.set(dress.cover === "thatch" ? fabric : TRIM, dress.coverTint, dress.paleTrim);
	for (const [k, edge] of edges.entries()) {
		if (edge.over === 0) continue;
		const [from, to] = [outline[k]!, outline[(k + 1) % outline.length]!];
		const line = wallTop(part, from, to);
		const normal = [edge.out[0], 0, -edge.out[1]];
		const pairs = line.map((at) => {
			const along = Math.hypot(at[0] - from[0], at[1] - from[1]) / 100;
			const height = base + roofHeight(part, at);
			return [
				into.add(at, height - thick, normal, [along, -thick / 100, 0, 0]),
				into.add(at, height, normal, [along, 0, 0, 0]),
			] as const;
		});
		for (let n = 1; n < pairs.length; n++) {
			const [[a, b], [c, d]] = [pairs[n - 1]!, pairs[n]!];
			into.index.push(a, c, d, a, d, b);
		}
	}
}

/** In centimetres: a chimney's sides along and across the ridge, and how far it goes above it. */
const CHIMNEY = { along: 95, across: 58, above: 105, below: 90 } as const;

/** Chimneys on the ridge, at one end of a house or at both. */
function addChimneys(into: Builder, { building, dress }: House, part: RoofPart): void {
	if (!dress.chimney || (part.form !== "gabled" && part.form !== "hipped")) return;
	const [x, y] = part.along;
	const ring = part.rings[0]!;
	const middle = (a: number, b: number): [number, number] => {
		const values = ring.map(([east, north]) => east * a + north * b);
		const [low, high] = [Math.min(...values), Math.max(...values)];
		return [(low + high) / 2, (high - low) / 2];
	};
	const [along, half] = middle(x, y);
	const [across] = middle(-y, x);
	const inset = CHIMNEY.along / 2 + 12;
	// A hip takes the ridge in as far as the roof is deep.
	const reach = half - (part.form === "hipped" ? part.reach : 0) - inset;
	if (reach < 0) return;
	const side = chance(building.id, 7) < 0.5 ? -1 : 1;
	const ends = half > 480 && chance(building.id, 8) < 0.6 ? [side, -side] : [side];
	into.set(WALL.brick, chance(building.id, 9), true);
	for (const end of ends) {
		const at = along + end * reach;
		const corner = (a: number, b: number): Position => {
			const [far, out] = [at + (a * CHIMNEY.along) / 2, across + (b * CHIMNEY.across) / 2];
			return [far * x - out * y, far * y + out * x];
		};
		const corners = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
		const [foot, top] = [part.ridge - CHIMNEY.below, part.ridge + CHIMNEY.above];
		for (let k = 0; k < 4; k++) {
			const [from, to] = [corners[k]!, corners[(k + 1) % 4]!];
			const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
			const length = Math.hypot(dx, dy);
			const normal = [dy / length, 0, dx / length];
			// Well up the wall and below its top, so that it is neither damp nor in shadow.
			const place = (u: number, height: number) => [u, height / 100, length / 100, 9] as const;
			const a = into.add(from, building.base + foot, normal, place(0, foot));
			const b = into.add(to, building.base + foot, normal, place(length / 100, foot));
			const c = into.add(to, building.base + top, normal, place(length / 100, top));
			const d = into.add(from, building.base + top, normal, place(0, top));
			into.index.push(a, b, c, a, c, d);
		}
		const lid = corners.map((each) => into.add(each, building.base + top, [0, 1, 0], [0, 9, 1, 0]));
		into.index.push(lid[0]!, lid[1]!, lid[2]!, lid[0]!, lid[2]!, lid[3]!);
	}
}

/** The wall with the front door: the one that looks most towards the road, or else the longest. */
function frontOf({ road, dress }: House, edges: readonly Edge[]): Edge | undefined {
	let best = -Infinity;
	let front: Edge | undefined;
	for (const edge of edges) {
		if (edge.beside !== "open" || edge.length < 200) continue;
		const metres = Math.min(edge.length / 100, 12);
		let score = metres * 0.05;
		if (road) {
			const [x, y] = between(edge.from, edge.to, 0.5);
			const away = Math.hypot(road[0] - x, road[1] - y) || 1;
			score += ((road[0] - x) * edge.out[0] + (road[1] - y) * edge.out[1]) / away;
		}
		// Doors of sheds and garages are mostly in the ends.
		if (edge.end && dress.kind !== "house" && dress.kind !== "block" && dress.kind !== "hall")
			score += 0.5;
		if (score > best) [best, front] = [score, edge];
	}
	return front;
}

/**
 * Builds the buildings of a chunk with their roofs, windows and doors, leaving out those
 * that another chunk draws. `undefined` if there are none. Meant to run in a worker.
 */
export function buildHouseMesh(
	buildings: readonly BuildingRecord[],
	ways: readonly WayRecord[],
	chunkSize: number,
): HouseMeshData | undefined {
	const into = new Builder();
	let count = 0;
	for (const house of dressBuildings(buildings, ways)) {
		const { building, parts } = house;
		const shape = triangulate(building.footprint);
		if (!belongs(shape, chunkSize)) continue;
		count++;
		const rings = parts.map((part, k) => part.rings.map((ring) => edgesOf(house, k, ring)));
		const front = frontOf(house, rings.map(([outer]) => outer!).flat());
		for (const [k, part] of parts.entries()) {
			for (const edges of rings[k]!) addWalls(into, house, part, edges, front);
			// A yard in the middle would be roofed over, so what has one keeps its plain top.
			if (part.rings.length === 1) addRoof(into, house, part, rings[k]![0]!);
			else addTop(into, house, shape);
		}
		addChimneys(into, house, parts[0]!);
	}
	if (count === 0) return undefined;
	const positions = new Float32Array(into.positions);
	return {
		positions,
		normals: new Int8Array(into.normals),
		places: new Float32Array(into.places),
		fabrics: new Uint8Array(into.fabrics),
		openings: new Uint8Array(into.openings),
		index: new Uint32Array(into.index),
		sphere: boundingSphere(positions),
		count,
	};
}

function addTop(into: Builder, house: House, shape: ReturnType<typeof triangulate>): void {
	const { building, dress } = house;
	into.set(COVER[dress.cover], dress.coverTint, dress.paleTrim);
	const corners = shape.points.map((at) =>
		into.add(at, building.base + building.height, [0, 1, 0], [at[0] / 100, at[1] / 100, 0, 0]),
	);
	for (const corner of shape.triangles) into.index.push(corners[corner]!);
}
