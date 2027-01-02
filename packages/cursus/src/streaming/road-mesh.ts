import type { TileLayout } from "../data/tile.ts";
import { buildRoadField, FAR, type RoadField } from "./road-field.ts";
import { buildLines, MINI_ARROWS, type Stroke } from "./road-lines.ts";
import { joinRoads, nearestOn, type Point, type Road, type RoadInput, STREET } from "./roads.ts";

// What of roads is drawn as shapes of its own, and not by the ground's material: pavements near the
// viewer, which stand above the road, and all of a road where the ground has no close-up detail.

/** Triangles on the ground, with positions from the south-west sample of a square, and datum. */
export interface RoadMeshData {
	positions: Float32Array<ArrayBuffer>;
	normals: Float32Array<ArrayBuffer>;
	/** Per vertex: metres from the edge of where vehicles go, and its number in `ROAD_PART`. */
	looks: Float32Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
}

/** What a triangle is a part of. */
export const ROAD_PART = {
	pavement: 0,
	kerb: 1,
	back: 2,
	good: 3,
	dark: 4,
	worn: 5,
	paint: 6,
} as const;

/** Heights of a square of ground, as a tile encodes them. */
export interface Ground {
	samples: Uint16Array;
	layout: Pick<TileLayout, "scale" | "offset" | "noData">;
	size: number;
	spacing: number;
}

/** Metres that a pavement stands above the road, and where it is dropped for what crosses it. */
export const KERB_RISE = { whole: 0.1, dropped: 0.02 } as const;
/** Least that a pavement is above the ground that it is laid on, which may be a bank. */
const LAID = 0.03;
/** Metres beside a way into somewhere over which a kerb comes back up. */
const RAMP = 1.3;
/** Metres that faces go into the ground, so that no gap shows beneath them. */
const SUNK = 0.06;
/** Metres above the ground at which a road is drawn where the ground has no detail, and paint above that. */
const RAISED = { road: 0.015, paint: 0.03 } as const;
/** Longest piece of a painted line that is laid on the ground as one, in metres. */
const PAINT_STEP = 2;

/** Height of the surface that is drawn and walked on, as `HeightTile.surfaceInCell` has it. */
export function groundAt({ samples, layout, size, spacing }: Ground, x: number, y: number): number {
	const limit = (n: number) => Math.min(size - 1.001, Math.max(0, n / spacing));
	const [u, v] = [limit(x), limit(y)];
	const [a, b] = [Math.floor(u), Math.floor(v)];
	const k = b * size + a;
	const value = (n: number) => layout.offset + samples[n]! * layout.scale;
	const [sw, ne] = [value(k), value(k + size + 1)];
	const [s, t] = [u - a, v - b];
	if (s >= t) {
		const se = value(k + 1);
		return sw + s * (se - sw) + t * (ne - se);
	}
	const nw = value(k + size);
	return sw + t * (nw - sw) + s * (ne - nw);
}

/** A corner of what is left of a cell: where it is, and what the fields have there. */
type Corner = readonly [x: number, y: number, ...fields: number[]];

/** What is left of a shape where one of its fields is not above 0. */
function below(shape: readonly Corner[], field: number, sign: 1 | -1): Corner[] {
	const kept: Corner[] = [];
	for (const [k, to] of shape.entries()) {
		const from = shape.at(k - 1)!;
		const [a, b] = [from[field]! * sign, to[field]! * sign];
		if (a > 0 !== b > 0) {
			const t = a / (a - b);
			kept.push(
				from.map((value, n) =>
					n === field ? 0 : value + (to[n]! - value) * t,
				) as unknown as Corner,
			);
		}
		if (b <= 0) kept.push(to);
	}
	return kept;
}

/** Collects triangles. */
class Builder {
	readonly positions: number[] = [];
	readonly normals: number[] = [];
	readonly looks: number[] = [];
	readonly index: number[] = [];

	vertex(
		x: number,
		height: number,
		y: number,
		normal: readonly number[],
		look: number,
		part: number,
	): number {
		this.positions.push(x, height, -y);
		this.normals.push(...normal);
		this.looks.push(look, part);
		return this.positions.length / 3 - 1;
	}

	/** The corners are counterclockwise as seen from outside. */
	polygon(corners: readonly number[]): void {
		for (let k = 2; k < corners.length; k++) {
			this.index.push(corners[0]!, corners[k - 1]!, corners[k]!);
		}
	}

	get data(): RoadMeshData | undefined {
		if (this.index.length === 0) return undefined;
		return {
			positions: new Float32Array(this.positions),
			normals: new Float32Array(this.normals),
			looks: new Float32Array(this.looks),
			index: new Uint32Array(this.index),
		};
	}
}

/** Both halves of each cell of a square for which `wanted` holds, divided as the ground's are. */
function* halves(
	size: number,
	spacing: number,
	fields: readonly ArrayLike<number>[],
	wanted: (corners: readonly number[]) => boolean,
): Generator<Corner[]> {
	for (let b = 0; b < size - 1; b++) {
		for (let a = 0; a < size - 1; a++) {
			const k = b * size + a;
			const cell = [k, k + 1, k + size + 1, k + size];
			if (!wanted(cell)) continue;
			const corner = (n: number): Corner => {
				const at = cell[n]!;
				const [x, y] = [at % size, Math.floor(at / size)];
				return [x * spacing, y * spacing, ...fields.map((field) => field[at]!)];
			};
			yield [corner(0), corner(1), corner(2)];
			yield [corner(0), corner(2), corner(3)];
		}
	}
}

/** Which way a field rises at a place, as a direction. */
function rise(field: Float32Array, size: number, spacing: number, x: number, y: number): Point {
	const at = (u: number, v: number) => {
		const limit = (n: number) => Math.min(size - 1.001, Math.max(0, n / spacing));
		const [p, q] = [limit(u), limit(v)];
		const [a, b] = [Math.floor(p), Math.floor(q)];
		const k = b * size + a;
		const south = field[k]! + (field[k + 1]! - field[k]!) * (p - a);
		const north = field[k + size]! + (field[k + size + 1]! - field[k + size]!) * (p - a);
		return south + (north - south) * (q - b);
	};
	const by = spacing / 2;
	const [east, north] = [at(x + by, y) - at(x - by, y), at(x, y + by) - at(x, y - by)];
	const length = Math.hypot(east, north) || 1;
	return [east / length, north / length];
}

/** How far the kerb is dropped at each sample, 0 to 1, for a way into somewhere that crosses it. */
function droppedKerbs(
	roads: readonly Road[],
	ways: readonly Road[],
	size: number,
	spacing: number,
) {
	const dropped = new Float32Array(size * size);
	const drop = (way: Road, [x, y]: Point) => {
		const reach = way.half + 6;
		const range = (at: number) => [
			Math.max(0, Math.ceil((at - reach) / spacing)),
			Math.min(size - 1, Math.floor((at + reach) / spacing)),
		];
		const [west, east] = range(x) as [number, number];
		const [south, north] = range(y) as [number, number];
		for (let b = south; b <= north; b++) {
			for (let a = west; a <= east; a++) {
				const beyond = nearestOn(way, [a * spacing, b * spacing]).away - way.half - 0.7;
				const much = Math.min(1, Math.max(0, 1 - beyond / RAMP));
				dropped[b * size + a] = Math.max(dropped[b * size + a]!, much);
			}
		}
	};
	const at = new Map<string, Point>();
	for (const road of roads) {
		if (road.rank < STREET) continue;
		for (const { id, at: along } of road.nodes) {
			const k = road.along.findIndex((each) => each >= along - 1e-6);
			at.set(id, road.line[k === -1 ? road.line.length - 1 : k]!);
		}
	}
	for (const way of ways) {
		if (way.rank >= STREET) continue;
		for (const { id } of way.nodes) {
			const point = at.get(id);
			if (point) drop(way, point);
		}
	}
	return dropped;
}

/**
 * Pavements as strips that stand above the road behind a kerb. Each is level across
 * with the road beside it, other than where the ground is a bank that is higher,
 * and is dropped where a drive or a track crosses it. `others` is the unsealed ways.
 */
export function buildPavements(
	roads: readonly Road[],
	others: readonly Road[],
	{ edge, carriageway }: Pick<RoadField, "edge" | "carriageway">,
	ground: Ground,
): RoadMeshData | undefined {
	const { size, spacing, samples, layout } = ground;
	const built = new Builder();
	const isPaved = (k: number) => edge[k]! < carriageway[k]! - 0.4;
	let any = false;
	for (let k = 0; k < edge.length && !any; k++) any = edge[k]! < 0 && isPaved(k);
	if (!any) return undefined;
	const dropped = droppedKerbs(roads, [...roads, ...others], size, spacing);
	const [ROAD, EDGE, DROP] = [2, 3, 4];
	const wanted = (cell: readonly number[]) =>
		cell.some((k) => edge[k]! < 0) &&
		cell.some((k) => carriageway[k]! > 0) &&
		cell.some(isPaved) &&
		cell.every((k) => samples[k] !== layout.noData);
	for (const half of halves(size, spacing, [carriageway, edge, dropped], wanted)) {
		const shape = below(below(half, ROAD, -1), EDGE, 1);
		if (shape.length < 3) continue;
		const corners = shape.map((corner) => {
			const [x, y] = corner;
			const from = Math.max(0, corner[ROAD]!);
			const out = rise(carriageway, size, spacing, x, y);
			const lift = KERB_RISE.whole + (KERB_RISE.dropped - KERB_RISE.whole) * corner[DROP]!;
			const beside = groundAt(ground, x - out[0] * from, y - out[1] * from);
			const own = groundAt(ground, x, y);
			return {
				x,
				y,
				from,
				out,
				own,
				top: Math.max(own + LAID * (from > 0.01 ? 1 : 0), beside + lift),
			};
		});
		built.polygon(
			corners.map(({ x, y, top, from }) =>
				built.vertex(x, top, y, [0, 1, 0], from, ROAD_PART.pavement),
			),
		);
		for (const [k, corner] of corners.entries()) {
			const before = corners.at(k - 1)!;
			const [p, q] = [shape.at(k - 1)!, shape[k]!];
			const isKerb = p[ROAD] === 0 && q[ROAD] === 0;
			const isBack = !isKerb && p[EDGE] === 0 && q[EDGE] === 0;
			if (!isKerb && !isBack) continue;
			if ([before, corner].every(({ top, own }) => top - own < LAID + 0.005)) continue;
			const part = isKerb ? ROAD_PART.kerb : ROAD_PART.back;
			const face = [before, corner].flatMap(({ x, y, own, top, out }) => {
				const sign = isKerb ? -1 : 1;
				const normal = [out[0] * sign, 0, -out[1] * sign];
				return [
					built.vertex(x, top, y, normal, 0, part),
					built.vertex(x, Math.min(own, top) - SUNK, y, normal, 1, part),
				];
			}) as [number, number, number, number];
			built.polygon([face[0], face[1], face[3], face[2]]);
		}
	}
	return built.data;
}

export interface PlainRoadInput extends Ground {
	ways: RoadInput;
	codes: Uint8Array<ArrayBuffer>;
	/** For each class code, which of `ROAD_PART` it is if it is sealed, or 0. */
	grades: Uint8Array<ArrayBuffer>;
	builtUp: Uint8Array<ArrayBuffer>;
}

/**
 * Roads as flat shapes with clean edges, and what is painted on them, for where the
 * ground has only the colours of its classes. Meant to run in a worker.
 */
export function buildPlainRoads(input: PlainRoadInput): RoadMeshData | undefined {
	const { ways, codes, grades, builtUp, size, spacing, samples, layout } = input;
	const roads = joinRoads(ways.ways);
	const { decks } = ways;
	const field = buildRoadField({
		roads,
		decks,
		size,
		spacing,
		isSealed: (a, b) => grades[codes[b * size + a]!]! > 0,
		isBuiltUp: (a, b) => builtUp[codes[b * size + a]!]! > 0,
	});
	const { edge, carriageway } = field;
	const built = new Builder();
	const isThere = (cell: readonly number[]) => cell.every((k) => samples[k] !== layout.noData);
	const up = [0, 1, 0];
	const lay = (shape: readonly Corner[], part: number) =>
		built.polygon(
			shape.map(([x, y]) => built.vertex(x, groundAt(input, x, y) + RAISED.road, y, up, 0, part)),
		);
	/** At its edge a road can be beyond what its class covers, so it is that of the nearest sample that has one. */
	const gradeOf = (x: number, y: number) => {
		const [a, b] = [Math.floor(x / spacing), Math.floor(y / spacing)];
		for (let reach = 0; reach < 4; reach++) {
			for (let v = Math.max(0, b - reach); v <= Math.min(size - 1, b + reach); v++) {
				for (let u = Math.max(0, a - reach); u <= Math.min(size - 1, a + reach); u++) {
					const grade = grades[codes[v * size + u]!]!;
					if (grade > 0) return grade;
				}
			}
		}
		return field.good[b * size + a] ? ROAD_PART.good : ROAD_PART.worn;
	};
	const wanted = (cell: readonly number[]) =>
		cell.some((k) => edge[k]! < 0) && cell.some((k) => edge[k]! < FAR) && isThere(cell);
	for (const half of halves(size, spacing, [carriageway, edge], wanted)) {
		const road = below(half, 2, 1);
		if (road.length > 2) lay(road, gradeOf(half[0]![0], half[0]![1]));
		if (half.every((corner) => corner[2]! <= 0)) continue;
		const pavement = below(below(half, 2, -1), 3, 1);
		if (pavement.length > 2) lay(pavement, ROAD_PART.pavement);
	}
	const metres = (size - 1) * spacing;
	for (const stroke of buildLines({ roads, decks, metres, spacing })) {
		if (stroke.kind === undefined) layPaint(stroke, input, metres, built);
		if (stroke.kind === "mini") layMini(stroke, input, metres, built);
	}
	return built.data;
}

/** Lays the disc and the three arrows of a mini-roundabout on the ground. */
function layMini(
	{ from, half, round = 0 }: Stroke,
	ground: Ground,
	metres: number,
	built: Builder,
) {
	const middle: Point = [from[0] + half, from[1]];
	/** A place so far from the middle, and so far round clockwise from east. */
	const at = (away: number, turn: number): Point => [
		middle[0] + away * Math.cos(turn),
		middle[1] - away * Math.sin(turn),
	];
	/** From points that go round clockwise. */
	const lay = (points: Point[]) => {
		if (points.some(([x, y]) => x < 0 || y < 0 || x > metres || y > metres)) return;
		built.polygon(
			points
				.toReversed()
				.map(([x, y]) =>
					built.vertex(x, groundAt(ground, x, y) + RAISED.paint, y, [0, 1, 0], 0, ROAD_PART.paint),
				),
		);
	};
	const sides = 24;
	for (let k = 0; k < sides; k++) {
		const turn = (n: number) => (n / sides) * 2 * Math.PI;
		lay([middle, at(round, turn(k)), at(round, turn(k + 1))]);
	}
	const { length, inside, head, half: thin, wide } = MINI_ARROWS;
	const reach = half - inside;
	const whole = 2 * Math.asin(Math.min(1, length / 2 / half));
	const neck = whole - head / reach;
	const steps = 5;
	for (let arrow = 0; arrow < 3; arrow++) {
		const start = (arrow / 3) * 2 * Math.PI;
		for (let k = 0; k < steps; k++) {
			const [a, b] = [k, k + 1].map((n) => start + (neck * n) / steps) as [number, number];
			lay([at(reach - thin, a), at(reach + thin, a), at(reach + thin, b), at(reach - thin, b)]);
		}
		lay([at(reach - wide, start + neck), at(reach + wide, start + neck), at(reach, start + whole)]);
	}
}

/** Lays a painted line on the ground, mark by mark. */
function layPaint(stroke: Stroke, ground: Ground, metres: number, built: Builder): void {
	const { from, to, half, often, phase, painted } = stroke;
	const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
	if (length < 1e-3) return;
	const [dx, dy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
	const mark = (start: number, end: number) => {
		const count = Math.max(1, Math.ceil((end - start) / PAINT_STEP));
		for (let n = 0; n < count; n++) {
			const corners = [
				[n, -1],
				[n + 1, -1],
				[n + 1, 1],
				[n, 1],
			].map(([step, side]): Point => {
				const at = start + ((end - start) * step!) / count;
				return [from[0] + dx * at - dy * half * side!, from[1] + dy * at + dx * half * side!];
			});
			if (corners.some(([x, y]) => x < 0 || y < 0 || x > metres || y > metres)) continue;
			built.polygon(
				corners.map(([x, y]) =>
					built.vertex(x, groundAt(ground, x, y) + RAISED.paint, y, [0, 1, 0], 0, ROAD_PART.paint),
				),
			);
		}
	};
	if (often === 0) return mark(0, length);
	for (let n = Math.floor(phase); (n - phase) / often < length; n++) {
		const start = Math.max(0, (n - phase) / often);
		const end = Math.min(length, (n + painted - phase) / often);
		if (end - start > 0.02) mark(start, end);
	}
}
