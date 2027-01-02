import type {
	ChunkGrid,
	Polygon,
	SiteRecord,
	VectorChunk,
	WaterRecord,
	WayRecord,
} from "@ascorbic/cursus/data";
import type { MapThing } from "./things.ts";

// What a map needs of a chunk, which is much less than all of it. Positions are in metres from the
// lattice's first sample, eastwards and northwards, in turn.

export type Line = Float32Array<ArrayBuffer>;
export type Box = readonly [west: number, south: number, east: number, north: number];

/** Kinds of way, the least first, which is the order that they are drawn in. */
export const WAYS = [
	"path",
	"track",
	"service",
	"minor",
	"tertiary",
	"secondary",
	"primary",
	"trunk",
] as const;
export type WayKind = (typeof WAYS)[number];

export interface MapWay {
	kind: WayKind;
	/** In metres. */
	width: number;
	line: Line;
}

/** Pieces of road with one number, or one name, joined up as far as the chunk goes. */
export interface NamedRoad {
	kind: WayKind;
	text: string;
	/** Whether `text` is its number. */
	numbered: boolean;
	line: Line;
}

export interface MapBuilding {
	id: string;
	name: string | null;
	/** What is worth a symbol. */
	kind: "church" | "pub" | undefined;
	rings: Line[];
	bounds: Box;
	x: number;
	y: number;
}

export interface MapSite {
	id: string;
	name: string | null;
	kind: "barrow" | "stone" | "monument";
	rings: Line[] | undefined;
	bounds: Box;
	/** In square metres, or 0 for a point. */
	area: number;
	x: number;
	y: number;
}

export interface MapWater {
	still: boolean;
	name: string | null;
	/** West, east and south of each run of wet samples in a row, which is a metre high. */
	rows: Line;
	/** East and north of somewhere in each cell of `WATER_CELL` metres that it is in, by cell. */
	cells: Map<number, [x: number, y: number, samples: number]>;
}

export interface Digest {
	ways: MapWay[];
	named: NamedRoad[];
	buildings: MapBuilding[];
	sites: MapSite[];
	/** Outlines of standing and fallen stones. */
	stones: Line[];
	hedges: Line[];
	waters: MapWater[];
	things: MapThing[];
	/** Lines on pylons, with a pylon at every vertex. */
	pylons: Line[];
}

const HIGHWAYS: Readonly<Record<string, WayKind>> = {
	motorway: "trunk",
	trunk: "trunk",
	primary: "primary",
	secondary: "secondary",
	tertiary: "tertiary",
	unclassified: "minor",
	residential: "minor",
	service: "service",
};
const CLASSES: Readonly<Record<string, WayKind>> = {
	"way.road.major": "primary",
	"way.road.minor": "minor",
	"way.road.service": "service",
	"way.track": "track",
};

/** What kind of way it is on a map. Worlds from before `highway` was said have only the class. */
export function wayKind(way: Pick<WayRecord, "class" | "highway">): WayKind {
	return (
		(way.class.startsWith("way.road") ? HIGHWAYS[way.highway ?? ""] : undefined) ??
		CLASSES[way.class] ??
		"path"
	);
}

/** Metres across the cells that rivers are traced by, and a number for one of them. */
export const WATER_CELL = 10;
const CELLS = 2 ** 16;
export const waterCell = (a: number, b: number): number => b * CELLS + a;

/** Boils a chunk down to what a map shows of it. */
export function digest(chunk: VectorChunk, grid: ChunkGrid, x: number, y: number): Digest {
	const west = x * grid.size;
	const south = y * grid.size;
	const line = (points: readonly (readonly (number | null)[])[]): Line => {
		const found = new Float32Array(points.length * 2);
		for (const [k, [east, north]] of points.entries()) {
			found[k * 2] = west + east! / 100;
			found[k * 2 + 1] = south + north! / 100;
		}
		return found;
	};
	const rings = ({ outer, holes }: Polygon): Line[] => [outer, ...holes].map(line);
	const box = ([w, s, e, n]: readonly [number, number, number, number]): Box => [
		west + w / 100,
		south + s / 100,
		west + e / 100,
		south + n / 100,
	];

	const ways: MapWay[] = [];
	const roads = new Map<string, NamedRoad[]>();
	for (const way of chunk.ways) {
		if (way.tunnel || way.line.length < 2) continue;
		const kind = wayKind(way);
		const points = line(way.line);
		ways.push({ kind, width: way.width / 100, line: points });
		const text = way.reference ?? way.name;
		if (text === null || kind === "path") continue;
		const numbered = way.reference !== null && kind !== "track";
		const key = `${numbered} ${text}`;
		const road = { kind, text, numbered, line: points };
		const others = roads.get(key);
		if (others) others.push(road);
		else roads.set(key, [road]);
	}

	return {
		ways,
		named: [...roads.values()].flatMap(joinUp),
		buildings: chunk.buildings.map(({ id, name, use, type, footprint, bounds }) => {
			const around = box(bounds);
			const church = [use, type].some((each) => CHURCHES.has(each ?? ""));
			const pub = use === "pub" || type === "pub";
			return {
				id,
				name,
				kind: church ? "church" : pub ? "pub" : undefined,
				rings: rings(footprint),
				bounds: around,
				...middle(around),
			};
		}),
		sites: chunk.sites.map((site) => digestSite(site, box(site.bounds), rings)),
		stones: chunk.blocks.map(({ footprint }) => line(footprint.outer)),
		hedges: chunk.barriers
			// Those around gardens are made up, and too many.
			.filter(({ class: kind, kind: around }) => kind === "barrier.hedge" && around !== "garden")
			.map((barrier) => line(barrier.line)),
		waters: chunk.waters.map((water) => digestWater(water, west, south)),
		pylons: chunk.wires.filter(({ layout }) => ON_PYLONS.has(layout)).map(({ ends }) => line(ends)),
		things: chunk.things.map(({ class: kind, e, n, facing, attrs }) => ({
			class: kind,
			x: west + e / 100,
			y: south + n / 100,
			turn: ((900 - (facing ?? 900)) * Math.PI) / 1800,
			...(typeof attrs.variant === "string" && { variant: attrs.variant }),
		})),
	};
}

/** Lines on poles are too many, and too small, for a map. */
const ON_PYLONS = new Set(["400", "132"]);
const CHURCHES = new Set(["church", "chapel", "place_of_worship"]);

function middle([west, south, east, north]: Box): { x: number; y: number } {
	return { x: (west + east) / 2, y: (south + north) / 2 };
}

function digestSite(
	{ id, name, class: kind, outline }: SiteRecord,
	bounds: Box,
	rings: (polygon: Polygon) => Line[],
): MapSite {
	const shape = outline ? rings(outline) : undefined;
	return {
		id,
		name,
		kind: kind === "site.barrow" ? "barrow" : kind === "site.stone" ? "stone" : "monument",
		rings: shape,
		bounds,
		area: shape ? Math.abs(areaOf(shape[0]!)) : 0,
		...middle(bounds),
	};
}

function areaOf(ring: Line): number {
	let twice = 0;
	const n = ring.length;
	for (let k = 0; k < n; k += 2) {
		twice += ring[k]! * ring[(k + 3) % n]! - ring[(k + 2) % n]! * ring[k + 1]!;
	}
	return twice / 2;
}

function digestWater(
	{ runs, depths, flow, name }: WaterRecord,
	west: number,
	south: number,
): MapWater {
	const rows: number[] = [];
	const cells: MapWater["cells"] = new Map();
	let at = 0;
	for (const [row, first, count] of runs) {
		const y = south + row;
		let start = -1;
		for (let k = 0; k <= count; k++) {
			const wet = k < count && depths[at + k]! > 0;
			if (!wet) {
				if (start >= 0) rows.push(west + first + start - 0.5, west + first + k - 0.5, y - 0.5);
				start = -1;
				continue;
			}
			if (start < 0) start = k;
			const x = west + first + k;
			const key = waterCell(Math.floor(x / WATER_CELL), Math.floor(y / WATER_CELL));
			const cell = cells.get(key);
			if (cell) {
				cell[0] += x;
				cell[1] += y;
				cell[2]++;
			} else {
				cells.set(key, [x, y, 1]);
			}
		}
		at += count;
	}
	for (const cell of cells.values()) {
		cell[0] /= cell[2];
		cell[1] /= cell[2];
	}
	return { still: flow === "still", name, rows: Float32Array.from(rows), cells };
}

/** Joins lines that meet end to end, so that there is room for a name along them. */
export function joinUp(roads: NamedRoad[]): NamedRoad[] {
	const key = (line: Line, k: number) => `${line[k]!.toFixed(1)},${line[k + 1]!.toFixed(1)}`;
	const left = new Set(roads);
	const ends = new Map<string, NamedRoad[]>();
	for (const road of roads) {
		for (const k of [0, road.line.length - 2]) {
			const end = key(road.line, k);
			const there = ends.get(end);
			if (there) there.push(road);
			else ends.set(end, [road]);
		}
	}
	const found: NamedRoad[] = [];
	for (const road of roads) {
		if (!left.delete(road)) continue;
		let points = [...road.line];
		// Once from each end.
		for (let turn = 0; turn < 2; turn++) {
			for (;;) {
				const end = `${points.at(-2)!.toFixed(1)},${points.at(-1)!.toFixed(1)}`;
				const next = ends.get(end)?.find((each) => left.has(each));
				if (!next) break;
				left.delete(next);
				const more = key(next.line, 0) === end ? [...next.line] : reversed(next.line);
				points.push(...more.slice(2));
			}
			points = reversed(points);
		}
		found.push({ ...road, line: Float32Array.from(points) });
	}
	return found;
}

function reversed(line: ArrayLike<number>): number[] {
	const found: number[] = [];
	for (let k = line.length - 2; k >= 0; k -= 2) found.push(line[k]!, line[k + 1]!);
	return found;
}
