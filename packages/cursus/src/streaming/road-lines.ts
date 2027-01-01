import { scatter } from "./scatter.ts";
import {
	deckAt,
	nearestOn,
	placeAt,
	type Point,
	type Road,
	type RoadDeck,
	type RoadWay,
	rankOf,
	STREET,
} from "./roads.ts";

/** Where a stroke is: on the ground only, on a deck only, or on both, which are one surface there. */
export const LEVELS = { ground: 0, deck: 1, both: 2 } as const;

/** A straight piece of a painted line. */
export interface Stroke {
	from: Point;
	to: Point;
	/** Half its width, in metres. */
	half: number;
	/** Marks for each metre along it, or 0 if it is solid. */
	often: number;
	/** How many marks have gone by at its start. */
	phase: number;
	/** Share of the line that is painted. */
	painted: number;
	level: (typeof LEVELS)[keyof typeof LEVELS];
	/** What it is, if not paint. */
	kind?: "seam" | "patch";
	/** How much lighter or darker a patch is. */
	tone?: number;
}

/** Numbers for the kinds of stroke in what `packStrokes` makes. */
export const STROKE_KINDS = { paint: 0, seam: 1, patch: 2 } as const;

interface Pattern {
	/** Metres from the start of one mark to the start of the next, and how much of that is painted. */
	every: number;
	painted: number;
}

/**
 * Patterns of broken lines. Each has one for speeds of up to 40 miles an hour
 * and one for above. A centre line has the same spacing where it gives a warning
 * of a junction or a bend, with longer marks and shorter gaps.
 */
const CENTRE = [
	{ every: 6, painted: 1 / 3 },
	{ every: 9, painted: 1 / 3 },
] as const satisfies Pattern[];
const WARNING = 2 / 3;
const LANE = [
	{ every: 6, painted: 1 / 3 },
	{ every: 9, painted: 2 / 9 },
] as const satisfies Pattern[];
/** Across the mouth of a side road, and for giving way. */
const MOUTH: Pattern = { every: 0.9, painted: 2 / 3 };
const SOLID: Pattern = { every: 0, painted: 1 };

/** Metres before a junction, or a sharp bend, that a centre line gives a warning. */
const WARN = [30, 50] as const;
/** A bend is sharp if the road turns by this much, in radians, within `BEND` metres. */
const SHARP = 0.4;
const BEND = 20;
/** Metres from the edge of the road to the middle of the line along it. */
const EDGE_IN = 0.3;
/** Half the width of the narrowest road with a joint down its middle, in metres. */
const SEAMED = 2.5;
/** Narrowest lane that can have a line beside it, in metres. */
const LANE_WIDTH = 2.5;
/** Patterns are made to fit whole marks between junctions that are at least this many marks apart. */
const LEAST_MARKS = 3;
/** Metres between places along a road that are looked at. */
const STEP = 1;
/** Most that a stroke is off a curve, and its greatest length, in metres. */
const OFF = 0.015;
const LONGEST = 40;

/** What is painted along a way. */
export interface Markings {
	centre: boolean;
	/** Lines between lanes that go the same way. */
	lanes: number;
	edges: boolean;
	fast: boolean;
}

const NONE: Markings = { centre: false, lanes: 0, edges: false, fast: false };

/**
 * Which lines a way has. None if it is worn, if the map says that it has none,
 * or if it is a way into somewhere and not a street or road.
 */
export function markingsOf(way: RoadWay): Markings {
	const rank = rankOf(way);
	const { highway, lanes, reference, oneWay, width } = way;
	if (!way.good || !way.laneMarkings || rank < STREET) return NONE;
	const major = way.class === "way.road.major";
	const limit = way.speedLimit ?? (major ? 60 : 30);
	const fast = limit > 40;
	// Of the lanes, only those that there is room for.
	const room = lanes !== null && width / lanes >= LANE_WIDTH ? lanes : 1;
	// Photographs show none on a smaller road, even a `tertiary` one, unless its lanes are mapped.
	const through = major || (lanes ?? 0) >= 2;
	// Other main roads here have only the line down the middle.
	const isMain =
		highway === null
			? major && /^[AM]\d/.test(reference ?? "")
			: /^(motorway|trunk)$/.test(highway);
	return {
		centre: oneWay === "no" && !way.roundabout && through && lanes !== 1,
		lanes: oneWay !== "no" && major && !way.roundabout ? room - 1 : 0,
		// In a town or village the kerb is the edge.
		edges: isMain && limit > 30,
		fast,
	};
}

/** Finds the roads near a place quickly. */
class Nearby {
	readonly #cells = new Map<string, Set<Road>>();
	readonly #size = 32;

	constructor(roads: readonly Road[], reach: number) {
		for (const road of roads) {
			for (const [k, to] of road.line.entries()) {
				const from = road.line[Math.max(0, k - 1)]!;
				const cell = (n: number) => Math.floor(n / this.#size);
				const [low, high] = [0, 1].map((axis) => [
					cell(Math.min(from[axis]!, to[axis]!) - reach),
					cell(Math.max(from[axis]!, to[axis]!) + reach),
				]) as [[number, number], [number, number]];
				for (let y = high[0]; y <= high[1]; y++) {
					for (let x = low[0]; x <= low[1]; x++) {
						const key = `${x},${y}`;
						const here = this.#cells.get(key);
						if (here) here.add(road);
						else this.#cells.set(key, new Set([road]));
					}
				}
			}
		}
	}

	at([x, y]: Point): Iterable<Road> {
		return this.#cells.get(`${Math.floor(x / this.#size)},${Math.floor(y / this.#size)}`) ?? [];
	}
}

/** Where a road stops for another that it meets. */
interface Stop {
	/** Metres along it to the edge of the other, and which way from there is away from the junction. */
	at: number;
	away: 1 | -1;
	node: number;
	/** The road that it gives way to, or undefined if neither has priority. */
	to: Road | undefined;
}

/** What the junctions along a road do to its lines. */
interface Junctions {
	stops: Stop[];
	/** Metres along it to where another street meets it. */
	at: number[];
	/** Roads that give way to this one. */
	yielding: Set<Road>;
}

/**
 * Decides who gives way. A roundabout has priority, and then the road of higher
 * rank. Where a road of some importance ends at the side of one that is its
 * equal, the one that ends gives way.
 */
function readJunctions(roads: readonly Road[]): Map<Road, Junctions> {
	const meeting = new Map<string, { road: Road; at: number; ends: boolean }[]>();
	const found = new Map<Road, Junctions>();
	for (const road of roads) {
		found.set(road, { stops: [], at: [], yielding: new Set() });
		for (const { id, at } of road.nodes) {
			const here = meeting.get(id) ?? [];
			here.push({ road, at, ends: at < 0.01 || at > road.length - 0.01 });
			meeting.set(id, here);
		}
	}
	for (const here of meeting.values()) {
		const streets = here.filter(({ road, at }) => rankAt(road, at) >= STREET);
		if (new Set(streets.map(({ road }) => road)).size < 2) continue;
		for (const { road, at, ends } of streets) {
			const mine = found.get(road)!;
			const rank = rankAt(road, at);
			mine.at.push(at);
			const others = streets.filter((other) => other.road !== road);
			const over = others
				.filter((other) => {
					const its = rankAt(other.road, other.at);
					return its > rank || (ends && !other.ends && its === rank && rank > STREET);
				})
				.sort((a, b) => rankAt(b.road, b.at) - rankAt(a.road, a.at))[0];
			const crossing = others.find((other) => !other.ends && !ends);
			const to = over?.road;
			const blocked =
				to ?? (crossing && rankAt(crossing.road, crossing.at) === rank && crossing.road);
			if (!blocked) continue;
			if (to) found.get(to)!.yielding.add(road);
			for (const away of [1, -1] as const) {
				const edge = leaves(road, at, away, blocked);
				if (edge !== undefined) mine.stops.push({ at: edge, away, node: at, to });
			}
		}
	}
	return found;
}

/** The rank of a road at a place along it. */
function rankAt(road: Road, at: number): number {
	const { piece } = placeAt(road, at);
	return Math.max(rankOf(road.ways[piece]!.way), rankOf(road.ways[Math.max(0, piece - 1)]!.way));
}

/** Metres along a road to where it comes out of another, going one way from where they meet. */
function leaves(road: Road, from: number, away: 1 | -1, other: Road): number | undefined {
	for (let gone = 0.25; gone < 40; gone += 0.25) {
		const at = from + away * gone;
		if (at < 0 || at > road.length) return undefined;
		if (nearestOn(other, placeAt(road, at).point).away > other.half + 0.1) return at;
	}
	return undefined;
}

/** Metres along a road to the start of each mark, with whole marks between junctions. */
function rhythm(road: Road, junctions: readonly number[], { every }: Pattern) {
	const fixed = [0];
	for (const at of [...junctions].sort((a, b) => a - b)) {
		const room = LEAST_MARKS * every;
		if (at - fixed.at(-1)! >= room && road.length - at >= room) fixed.push(at);
	}
	fixed.push(road.length);
	return (at: number): { often: number; phase: number } => {
		let k = 0;
		while (k < fixed.length - 2 && fixed[k + 1]! <= at) k++;
		const [start, end] = [fixed[k]!, fixed[k + 1]!];
		const count = Math.max(1, Math.round((end - start) / every));
		const often = count / Math.max(end - start, 1e-3);
		return { often, phase: (at - start) * often };
	};
}

export interface LineInput {
	roads: readonly Road[];
	decks: readonly RoadDeck[];
	/** Metres along each side of the square that lines are wanted in, and between the samples of decks. */
	metres: number;
	spacing: number;
	/** Metres to the edge of where vehicles go at a place, below 0 on it. */
	edgeAt: (point: Point) => number;
}

/** Everything that is painted on the roads of a square. */
export function buildLines(input: LineInput): Stroke[] {
	const { roads, metres } = input;
	const strokes: Stroke[] = [];
	const streets = roads.filter(({ rank }) => rank >= STREET);
	const junctions = readJunctions(streets);
	const nearby = new Nearby(streets, 6);
	for (const road of streets) {
		const [west, south, east, north] = road.bounds;
		if (west > metres || south > metres || east < 0 || north < 0) continue;
		const marks = road.ways.map(({ way }) => markingsOf(way));
		const here = junctions.get(road)!;
		giveWay(road, here, input, strokes);
		alongRoad(road, marks, here, nearby, input, strokes);
	}
	return strokes;
}

/** The lines that run along a road. */
function alongRoad(
	road: Road,
	marks: readonly Markings[],
	{ stops, at: meetings, yielding }: Junctions,
	nearby: Nearby,
	input: LineInput,
	strokes: Stroke[],
): void {
	const inJunction = (at: number) =>
		stops.some(({ at: edge, away, node }) =>
			away === 1 ? at > node - 0.01 && at < edge + 0.6 : at < node + 0.01 && at > edge - 0.6,
		);
	const turn = (at: number) => {
		const a = placeAt(road, Math.max(0, at - BEND / 2)).direction;
		const b = placeAt(road, Math.min(road.length, at + BEND / 2)).direction;
		return Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1])));
	};
	const warns = (at: number, fast: boolean) => {
		const reach = WARN[fast ? 1 : 0];
		return meetings.some((each) => Math.abs(each - at) < reach) || turn(at) > SHARP;
	};
	const beats = [CENTRE, LANE].map((patterns) =>
		patterns.map((pattern) => rhythm(road, meetings, pattern)),
	);

	const good = road.ways.map(({ way }) => way.good);
	if (road.half >= SEAMED) {
		// The two halves of a road are laid one after the other. The joint is beside the paint.
		const seam: Style = { half: 0.01, often: 0, phase: 0, painted: 1, kind: "seam" };
		trace(
			road,
			input,
			strokes,
			0.12,
			(at, _, __, piece) => (good[piece] && !inJunction(at) ? seam : undefined),
			marks,
		);
	}
	mendRoad(road, input, strokes);

	trace(
		road,
		input,
		strokes,
		0,
		(at, { fast, centre }) => {
			if (!centre || inJunction(at)) return undefined;
			const { often, phase } = beats[0]![fast ? 1 : 0]!(at);
			const painted = warns(at, fast) ? WARNING : CENTRE[fast ? 1 : 0].painted;
			return { half: fast ? 0.075 : 0.05, often, phase, painted };
		},
		marks,
	);

	const most = Math.max(...marks.map(({ lanes }) => lanes));
	for (let lane = 1; lane <= most; lane++) {
		const offset = road.half * ((2 * lane) / (most + 1) - 1);
		trace(
			road,
			input,
			strokes,
			offset,
			(at, { lanes, fast }) => {
				if (lanes !== most || inJunction(at)) return undefined;
				const { often, phase } = beats[1]![fast ? 1 : 0]!(at);
				return { half: 0.05, often, phase, painted: LANE[fast ? 1 : 0].painted };
			},
			marks,
		);
	}

	for (const side of [1, -1]) {
		const offset = side * (road.half - EDGE_IN);
		trace(
			road,
			input,
			strokes,
			offset,
			(at, { edges, fast }, point) => {
				if (!edges) return undefined;
				for (const other of nearby.at(point)) {
					if (other === road || nearestOn(other, point).away > other.half) continue;
					// The edge goes on in short marks past a road that gives way, and is not on any other.
					if (!yielding.has(other)) return undefined;
					return {
						half: 0.05,
						often: 1 / MOUTH.every,
						phase: at / MOUTH.every,
						painted: MOUTH.painted,
					};
				}
				return { half: fast ? 0.075 : 0.05, often: 0, phase: 0, painted: SOLID.painted };
			},
			marks,
		);
	}
}

type Style = Pick<Stroke, "half" | "often" | "phase" | "painted" | "kind">;

/** How a road of each grade is mended: metres between places where it may be, and how many of those are. */
const PATCHES = { good: { every: 19, share: 0.45 }, worn: { every: 11, share: 0.6 } } as const;

/**
 * Lays rectangles of other tarmac along the lanes of a road, where it has been
 * dug up or surfaced again. Each way has its own, counted from where it was
 * drawn from, so they are in the same places however much of the road is loaded.
 */
function mendRoad(road: Road, { metres, decks, spacing }: LineInput, strokes: Stroke[]): void {
	const outside = (n: 0 | 1, ...points: Point[]) =>
		points.every((point) => point[n] < 0) || points.every((point) => point[n] > metres);
	for (let first = 0; first < road.ways.length;) {
		const { way, reversed } = road.ways[first]!;
		let next = first + 1;
		while (next < road.ways.length && road.ways[next]!.way === way) next++;
		const [begins, ends] = [road.along[first]!, road.along[next]!];
		first = next;
		const seed = Number.parseInt(way.id.slice(-7), 16) || 0;
		const { every, share } = PATCHES[way.good ? "good" : "worn"];
		for (let n = 0; (n + 1) * every < ends - begins; n++) {
			const random = (salt: number) => scatter(n, seed, 400 + salt);
			if (random(0) >= share) continue;
			const gone = (n + 0.4 * random(1)) * every;
			const length = Math.min(0.8 + random(2) ** 2 * every, ends - begins - gone);
			const start = reversed ? ends - gone - length : begins + gone;
			// Some are the width of a lane, and the rest are the line of a pipe or a cable.
			const isLane = random(3) < 0.45;
			const half = isLane ? road.half * 0.48 : 0.2 + random(4) * 0.4;
			const room = road.half - 2 * half - 0.5;
			const out = isLane ? road.half * 0.5 : half + 0.25 + random(6) * Math.max(0, room);
			const offset = (random(5) < 0.5 ? 1 : -1) * (reversed ? -out : out);
			const spot = (at: number): Point => {
				const { point, direction } = placeAt(road, at);
				return [point[0] - direction[1] * offset, point[1] + direction[0] * offset];
			};
			const [from, to] = [spot(start), spot(start + length)];
			if (outside(0, from, to) || outside(1, from, to)) continue;
			if ([from, to].some((point) => deckAt(decks, point, way.id, spacing))) continue;
			const tone = random(7) < 0.72 ? -0.1 - 0.2 * random(8) : 0.06 + 0.1 * random(8);
			const painted = { often: 0, phase: 0, painted: 1, level: LEVELS.both };
			strokes.push({ ...painted, from, to, half, kind: "patch", tone });
		}
	}
}

/** Adds strokes along a road, some metres to the left of its middle, wherever `styleAt` gives one. */
function trace(
	road: Road,
	{ metres, decks, spacing }: LineInput,
	strokes: Stroke[],
	offset: number,
	styleAt: (at: number, marks: Markings, point: Point, piece: number) => Style | undefined,
	marks: readonly Markings[],
): void {
	const place = (at: number): Point => {
		const { point, direction } = placeAt(road, at);
		return [point[0] - direction[1] * offset, point[1] + direction[0] * offset];
	};
	let open: { stroke: Stroke; start: number; points: Point[] } | undefined;
	const close = () => {
		if (open) strokes.push(open.stroke);
		open = undefined;
	};
	const count = Math.max(1, Math.ceil(road.length / STEP));
	const step = road.length / count;
	const margin = 2;
	for (let n = 0; n < count; n++) {
		const [start, end] = [n * step, (n + 1) * step];
		const middle = placeAt(road, (start + end) / 2);
		const point = place((start + end) / 2);
		const out = (value: number) => value < -margin || value > metres + margin;
		const style =
			out(point[0]) || out(point[1])
				? undefined
				: styleAt((start + end) / 2, marks[middle.piece]!, point, middle.piece);
		if (!style) {
			close();
			continue;
		}
		// Of the pattern, it is where the marks are at the start of the step that counts.
		const phase = style.phase - ((end - start) / 2) * style.often;
		const deck = deckAt(decks, point, road.ways[middle.piece]!.way.id, spacing);
		const level = deck === "on" ? LEVELS.deck : deck === "under" ? LEVELS.ground : LEVELS.both;
		const to = place(end);
		if (open) {
			const { stroke } = open;
			const same =
				stroke.level === level &&
				stroke.half === style.half &&
				stroke.painted === style.painted &&
				Math.abs(stroke.often - style.often) < 1e-9;
			if (same && end - open.start <= LONGEST && isStraight(stroke.from, to, open.points)) {
				open.points.push(to);
				stroke.to = to;
				continue;
			}
			close();
		}
		const from = place(start);
		open = { stroke: { ...style, phase, level, from, to }, start, points: [to] };
	}
	close();
}

function isStraight([x0, y0]: Point, [x1, y1]: Point, points: readonly Point[]): boolean {
	const length = Math.hypot(x1 - x0, y1 - y0) || 1;
	return points.every(
		([x, y]) => Math.abs((x - x0) * (y1 - y0) - (y - y0) * (x1 - x0)) / length < OFF,
	);
}

/** The two broken lines across the side of a road that comes up to a junction where it gives way. */
function giveWay(road: Road, { stops }: Junctions, input: LineInput, strokes: Stroke[]): void {
	for (const { at, away, to } of stops) {
		const { point, direction, piece } = placeAt(road, at);
		const { way, reversed } = road.ways[piece]!;
		if (!to || !way.good || !way.laneMarkings || rankOf(way) < STREET) continue;
		if ([0, 1].some((n) => point[n]! < 0 || point[n]! > input.metres)) continue;
		const flow = way.oneWay === "no" ? 0 : (way.oneWay === "forward") !== reversed ? 1 : -1;
		// Nobody comes up to it on a road that leads away.
		if (flow === away) continue;
		const out: Point = [direction[0] * away, direction[1] * away];
		// To the left of someone who is driving towards the junction.
		const left: Point = [out[1], -out[0]];
		const edge = nearestOn(to, point);
		const along = placeAt(to, edge.at).direction;
		const facing = along[0] * left[0] + along[1] * left[1];
		// It lies along the edge of the other road, unless the two meet at too sharp an angle.
		const line: Point =
			Math.abs(facing) < 0.5 ? left : [along[0] * Math.sign(facing), along[1] * Math.sign(facing)];
		for (const back of [0.15, 0.65]) {
			const base: Point = [point[0] + out[0] * back, point[1] + out[1] * back];
			const reach = (sign: 1 | -1) => {
				let gone = 0;
				const next = (by: number): Point => [
					base[0] + line[0] * by * sign,
					base[1] + line[1] * by * sign,
				];
				while (gone < road.half * 2 && input.edgeAt(next(gone + 0.25)) < -0.15) gone += 0.25;
				return gone;
			};
			const [from, upTo] = [flow === 0 ? 0 : -reach(-1), reach(1)];
			if (upTo - from < 0.9) continue;
			// Whole marks, with one at each end.
			const count = Math.max(1, Math.round((upTo - from) / MOUTH.every));
			const often = (count - 1 + MOUTH.painted) / (upTo - from);
			const spot = (by: number): Point => [base[0] + line[0] * by, base[1] + line[1] * by];
			strokes.push({
				from: spot(from),
				to: spot(upTo),
				half: 0.1,
				often,
				phase: 0,
				painted: MOUTH.painted,
				level: LEVELS.both,
			});
		}
	}
}

/** Numbers in a pixel of the picture of strokes, pixels along its side, and metres along a cell. */
export const STROKE_PICTURE = { width: 256, height: 64, cell: 4, margin: 1 } as const;
/** Most strokes that are looked at in one cell. */
export const MOST_STROKES = 12;

/**
 * Packs strokes for the ground's material, which has to find those near a pixel.
 * The first pixels have one for each cell of the square, south row first: where
 * its strokes start, and how many it has. Each stroke has two: its ends, and
 * then its phase, or the tone of a patch, its marks for each metre, half its
 * width, and a code. That is its level, plus 4 times its kind, plus 16 times its
 * share of paint in hundredths. One in several cells is there once for each.
 */
export function packStrokes(strokes: readonly Stroke[], metres: number): Float32Array<ArrayBuffer> {
	const { width, height, cell, margin } = STROKE_PICTURE;
	const pixels = new Float32Array(width * height * 4);
	const across = Math.ceil(metres / cell);
	const cells: Stroke[][] = Array.from({ length: across * across }, () => []);
	for (const stroke of strokes) {
		const { from, to, half } = stroke;
		const beyond = margin + half;
		const range = (axis: 0 | 1) => [
			Math.max(0, Math.floor((Math.min(from[axis], to[axis]) - beyond) / cell)),
			Math.min(across - 1, Math.floor((Math.max(from[axis], to[axis]) + beyond) / cell)),
		];
		const [west, east] = range(0) as [number, number];
		const [south, north] = range(1) as [number, number];
		const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
		const [dx, dy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
		for (let y = south; y <= north; y++) {
			for (let x = west; x <= east; x++) {
				// Too far to the side of the cell's middle to come within the margin of any of it.
				const [u, v] = [(x + 0.5) * cell - from[0], (y + 0.5) * cell - from[1]];
				const reach = (cell / 2) * (Math.abs(dx) + Math.abs(dy)) + beyond;
				if (Math.abs(u * dy - v * dx) <= reach) cells[y * across + x]!.push(stroke);
			}
		}
	}
	let next = cells.length;
	for (const [k, here] of cells.entries()) {
		const count = Math.min(here.length, MOST_STROKES, Math.floor((width * height - next) / 2));
		pixels.set([next, count], k * 4);
		for (const { from, to, phase, often, half, painted, level, kind, tone } of here.slice(
			0,
			count,
		)) {
			// A phase can lose its whole marks, which keeps it exact.
			const start = tone ?? phase - Math.floor(phase);
			const code = Math.round(painted * 100) * 16 + STROKE_KINDS[kind ?? "paint"] * 4 + level;
			pixels.set([...from, ...to, start, often, half, code], next * 4);
			next += 2;
		}
	}
	return pixels;
}
