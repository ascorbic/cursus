import type { WayRecord } from "../data/vectors.ts";

/** A point in metres east and north of the corner of some square. */
export type Point = readonly [x: number, y: number];

/** A sealed way, whole or as much of it as is loaded, as what draws roads needs it. */
export interface RoadWay {
	id: string;
	class: string;
	line: Point[];
	/** For each point, its node in the way graph, or null. */
	nodes: (string | null)[];
	/** In metres. */
	width: number;
	/** In good repair, and not worn. */
	good: boolean;
	reference: string | null;
	/** Type of road as the map has it, such as `tertiary`, or null if the world does not say. */
	highway: string | null;
	oneWay: "no" | "forward" | "backward";
	lanes: number | null;
	laneMarkings: boolean;
	sidewalk: string | null;
	/** In miles an hour. */
	speedLimit: number | null;
	roundabout: boolean;
	/** What someone has seen down its middle, or the map says is there, or null. */
	centreLine: WayRecord["centreLine"];
	/** The same for what is across it where it meets others, by node. */
	marks: WayRecord["marks"];
	/** Of its nodes, those that are mini-roundabouts. */
	minis?: string[];
	/** Middles of bands of red surfacing, each in the lane that it is in. */
	redBands?: Point[];
	/** What the map says it is surfaced with, and the ground class or variant that it is made of. */
	surface?: string | null;
	ground?: string | null;
}

/** Where a deck is above the ground, and which ways are on it. */
export interface RoadDeck {
	carries: string[];
	/** Position of its south-west sample, in metres. */
	x: number;
	y: number;
	columns: number;
	/** 1 for each sample where the ground is lower, south row first. */
	open: number[];
}

/** What is known of the roads on and around a square of ground. */
export interface RoadInput {
	ways: RoadWay[];
	/** The same for ways that are not sealed. */
	tracks?: RoadWay[];
	decks: RoadDeck[];
}

/** A place on a road where others meet it. */
export interface RoadNode {
	id: string;
	/** Metres along the road. */
	at: number;
}

/**
 * Ways that follow on from each other, as one line with its corners rounded. All
 * have the same width.
 */
export interface Road {
	line: Point[];
	/** Metres along it to each point. */
	along: number[];
	/** For each piece between two points, which way it is, and whether that is drawn the other way round. */
	ways: { way: RoadWay; reversed: boolean }[];
	nodes: RoadNode[];
	half: number;
	/** How much right of way it has: see `rankOf`. */
	rank: number;
	length: number;
	/** West, south, east and north of its line. */
	bounds: [number, number, number, number];
	/** If it is a mini-roundabout that the map has as a ring: its middle, and metres from there to its outer edge. */
	mini?: { middle: Point; reach: number } | undefined;
}

const RANKS: Readonly<Record<string, number>> = {
	motorway: 7,
	trunk: 6,
	primary: 5,
	secondary: 4,
	tertiary: 3,
	unclassified: 2,
	residential: 2,
	road: 2,
	living_street: 1,
};
/** Ranks at and above this are streets and roads, and not the ways into yards and fields. */
export const STREET = 2;
const ROUNDABOUT = 9;

/** Which of two roads has priority: the higher. A world that does not say what type a road is has its class. */
export function rankOf({ highway, class: kind, roundabout }: RoadWay): number {
	if (roundabout) return ROUNDABOUT;
	if (highway !== null) return RANKS[highway.replace(/_link$/, "")] ?? 0;
	return kind === "way.road.major" ? RANKS.primary! : kind === "way.road.minor" ? STREET : 0;
}

/**
 * The ways whose tarmac is on a deck. Besides those that it carries they are what
 * these go on into, and so on, as a deck laps on to the road beyond the ends of
 * the way that is mapped as the bridge.
 */
export function waysOnDeck(
	ways: readonly RoadWay[],
	{ carries, under }: { carries: readonly string[]; under: readonly string[] },
): RoadWay[] {
	const found = new Set(ways.filter(({ id }) => carries.includes(id)));
	// A set that grows as it is gone through has what was added too.
	for (const { nodes } of found) {
		for (const other of ways) {
			if (under.includes(other.id) || found.has(other)) continue;
			if (other.nodes.some((node) => node !== null && nodes.includes(node))) found.add(other);
		}
	}
	return [...found];
}

/** Most that rounding a corner moves a line from where it was mapped, in metres. */
const MOST_MOVED = 0.4;
/** Furthest from a corner that rounding it starts, in metres. */
const MOST_CUT = 10;
/** Two ways that meet at more than this angle, as its cosine, are not one road. */
const STRAIGHT = Math.cos((50 * Math.PI) / 180);

interface End {
	way: RoadWay;
	/** Whether it is the way's last point that is at the node. */
	last: boolean;
	/** Away from the node. */
	direction: Point;
}

function directionFrom(a: Point, b: Point): Point {
	const [x, y] = [b[0] - a[0], b[1] - a[1]];
	const length = Math.hypot(x, y) || 1;
	return [x / length, y / length];
}

/** Whether a road could go on from one way into another with no change in what it is. */
function follows(a: End, b: End): boolean {
	if (a.way === b.way || a.way.width !== b.way.width) return false;
	if (a.way.roundabout !== b.way.roundabout) return false;
	/** Which way traffic goes, seen from the node: 1 is away from it. */
	const flow = ({ way, last }: End) =>
		way.oneWay === "no" ? 0 : (way.oneWay === "forward") === last ? -1 : 1;
	// What comes in on one has to go out on the other.
	if (flow(a) + flow(b) !== 0) return false;
	const [[x, y], [u, v]] = [a.direction, b.direction];
	return -(x * u + y * v) > STRAIGHT;
}

/** Joins ways where one is the continuation of another, and rounds their corners. */
export function joinRoads(ways: readonly RoadWay[]): Road[] {
	const ends = new Map<string, End[]>();
	const through = new Map<string, number>();
	const usable = [...ways]
		.filter(({ line }) => line.length > 1)
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	for (const way of usable) {
		const last = way.line.length - 1;
		for (const [k, node] of way.nodes.entries()) {
			if (node === null) continue;
			if (k > 0 && k < last) {
				through.set(node, Math.max(through.get(node) ?? 0, rankOf(way)));
				continue;
			}
			const direction = directionFrom(way.line[k]!, way.line[k === 0 ? 1 : last - 1]!);
			const here = ends.get(node) ?? [];
			here.push({ way, last: k === last, direction });
			ends.set(node, here);
		}
	}
	/** What each end of each way goes on into. */
	const next = { first: new Map<RoadWay, End>(), last: new Map<RoadWay, End>() };
	const beyond = ({ way, last }: Pick<End, "way" | "last">) =>
		(last ? next.last : next.first).get(way);
	const join = (from: End, to: End) => (from.last ? next.last : next.first).set(from.way, to);
	for (const [node, here] of ends) {
		let best: { a: End; b: End; score: number } | undefined;
		for (const [k, a] of here.entries()) {
			for (const b of here.slice(k + 1)) {
				if (!follows(a, b)) continue;
				const rank = Math.min(rankOf(a.way), rankOf(b.way));
				// A road does not go on across one that matters as much.
				if ((through.get(node) ?? -1) >= rank) continue;
				const [[x, y], [u, v]] = [a.direction, b.direction];
				const same = a.way.reference !== null && a.way.reference === b.way.reference;
				const score = rank * 4 + (same ? 2 : 0) - (x * u + y * v);
				if (!best || score > best.score) best = { a, b, score };
			}
		}
		if (!best) continue;
		join(best.a, best.b);
		join(best.b, best.a);
	}

	const roads: Road[] = [];
	const used = new Set<RoadWay>();
	for (const way of usable) {
		if (used.has(way)) continue;
		// Back to where the road starts, or all the way round if it is a ring.
		let start: { way: RoadWay; last: boolean } = { way, last: false };
		const seen = new Set<RoadWay>([way]);
		for (let to = beyond(start); to && !seen.has(to.way); to = beyond(start)) {
			seen.add(to.way);
			start = { way: to.way, last: !to.last };
		}
		const chain: { way: RoadWay; reversed: boolean }[] = [];
		let at: { way: RoadWay; last: boolean } | undefined = start;
		while (at && !used.has(at.way)) {
			used.add(at.way);
			chain.push({ way: at.way, reversed: at.last });
			at = beyond({ way: at.way, last: !at.last });
		}
		const road = lay(chain);
		if (road) roads.push(isRing(road) ? { ...openRing(road), mini: miniOf(road) } : road);
	}
	return partHalves(roads);
}

/** Whether a road goes all the way round a roundabout, and so has no ends. */
function isRing({ nodes, ways, length }: Road): boolean {
	const [first, last] = [nodes[0], nodes.at(-1)];
	const isWhole = first?.at === 0 && last !== undefined && last.at > length - 0.01;
	return isWhole && first.id === last.id && ways[0]!.way.roundabout;
}

/**
 * A mini-roundabout is paint on a flat road, but some are mapped as a ring, as a
 * true roundabout is. It is one if the ring is this small, in metres from its
 * middle, and its limit is as low as that of all of them has to be, in miles an
 * hour (Traffic Signs Manual, chapter 5, 6.3.2). Of 77 rings around Salisbury
 * Plain, one of 6.6 m with a limit of 40 has been seen to have an island with a
 * kerb. The pipeline has the same rule for the ground, in `classes.py`.
 */
const MINI = { reach: 8, limit: 30 } as const;

/** What a ring is as a mini-roundabout, if it is one. */
function miniOf({ line, along, length, half, ways }: Road): Road["mini"] {
	if (ways.some(({ way }) => way.speedLimit === null || way.speedLimit > MINI.limit))
		return undefined;
	// Its points are not evenly spaced, so each counts by how much of the ring it stands for.
	const middle = [0, 1].map(
		(axis) =>
			line.slice(1).reduce((sum, to, k) => {
				return sum + ((to[axis]! + line[k]![axis]!) / 2) * (along[k + 1]! - along[k]!);
			}, 0) / length,
	) as [number, number];
	const reach = length / (2 * Math.PI);
	return reach < MINI.reach ? { middle, reach: reach + half } : undefined;
}

/**
 * A road that comes back to where it starts, started again from where it is
 * furthest from any other, so that nothing that meets it is at an end of it.
 */
function openRing(road: Road): Road {
	const places = [...new Set(road.nodes.map(({ at }) => at))].sort((a, b) => a - b);
	let [from, gap] = [0, 0];
	for (const [k, at] of places.entries()) {
		const next = places[k + 1] ?? road.length;
		if (next - at > gap) [from, gap] = [at + (next - at) / 2, next - at];
	}
	const { point, piece } = placeAt(road, from);
	const count = road.ways.length;
	const order = Array.from({ length: count + 1 }, (_, k) => (piece + k) % count);
	const line = [point, ...order.slice(1).map((k) => road.line[k]!), point];
	const along = [0];
	for (const [k, to] of line.entries()) {
		const before = line[k - 1];
		if (before) along.push(along.at(-1)! + Math.hypot(to[0] - before[0], to[1] - before[1]));
	}
	const nodes = new Map(
		road.nodes.map(({ id, at }) => [id, { id, at: (at - from + road.length) % road.length }]),
	);
	return {
		...road,
		line,
		along,
		ways: order.map((k) => road.ways[k]!),
		nodes: [...nodes.values()],
	};
}

/** Metres between the places where half of a road that divides is moved over, and how far that can go on. */
const PARTING = { step: 3, most: 90 } as const;

/** An end of a road, by its first or last node. */
export interface RoadEnd {
	road: Road;
	/** Which way along it is away from the end. */
	away: 1 | -1;
}

/**
 * The two halves of a road that divides at a node into a way for each direction,
 * as it does where a dual carriageway starts or before an island, and what it is
 * until then. `undefined` if no road divides there.
 */
export function dividedAt(
	ends: readonly RoadEnd[],
): { whole: RoadEnd; halves: RoadEnd[] } | undefined {
	const wayOf = ({ road, away }: RoadEnd) => (away === 1 ? road.ways[0]! : road.ways.at(-1)!);
	/** 1 if traffic goes away from the node, -1 if it comes to it, and 0 for both. */
	const flow = (end: RoadEnd) => {
		const { way, reversed } = wayOf(end);
		if (way.oneWay === "no") return 0;
		return ((way.oneWay === "forward") !== reversed) === (end.away === 1) ? 1 : -1;
	};
	const streets = ends.filter((end) => end.road.rank >= STREET && !wayOf(end).way.roundabout);
	const wholes = streets.filter((end) => flow(end) === 0);
	const halves = streets.filter((end) => flow(end) !== 0);
	if (wholes.length !== 1 || halves.length !== 2 || halves[0]!.road === halves[1]!.road)
		return undefined;
	return flow(halves[0]!) + flow(halves[1]!) === 0 ? { whole: wholes[0]!, halves } : undefined;
}

/**
 * Moves the halves of each road that divides to their own sides of it. The map has
 * both start in its middle, where they would be on top of each other, and the road
 * only half as wide as just before. Their outer edges go on from those of the whole.
 */
function partHalves(roads: Road[]): Road[] {
	const ends = new Map<string, RoadEnd[]>();
	for (const road of roads) {
		for (const [node, away] of [
			[road.nodes[0], 1],
			[road.nodes.at(-1), -1],
		] as const) {
			if (!node || (away === 1 ? node.at > 0.01 : node.at < road.length - 0.01)) continue;
			ends.set(node.id, [...(ends.get(node.id) ?? []), { road, away }]);
		}
	}
	const moved = new Map<Road, Road>();
	const now = (road: Road) => moved.get(road) ?? road;
	for (const here of ends.values()) {
		const found = dividedAt(here);
		if (!found) continue;
		const [a, b] = found.halves.map(({ road, away }) => ({ road: now(road), away })) as [
			RoadEnd,
			RoadEnd,
		];
		const { half } = found.whole.road;
		moved.set(found.halves[0]!.road, moveOver(a, b, half));
		moved.set(found.halves[1]!.road, moveOver(b, a, half));
	}
	return roads.map(now);
}

/** One half of a road that divides, moved away from the other for as far as it has to be. */
function moveOver({ road, away }: RoadEnd, other: RoadEnd, half: number): Road {
	const wanted = Math.max(0, half - road.half);
	const most = Math.min(PARTING.most, road.length);
	const from = away === 1 ? 0 : road.length;
	// Which side the other is on does not change, and is plainest where they are furthest apart.
	const far = placeAt(road, from + away * most);
	const beside = placeAt(other.road, nearestOn(other.road, far.point).at).point;
	const across =
		far.direction[0] * (beside[1] - far.point[1]) - far.direction[1] * (beside[0] - far.point[0]);
	const side = across > 0 ? -1 : 1;
	const places = new Set<number>(road.along);
	for (let gone = PARTING.step; gone < most; gone += PARTING.step) places.add(from + away * gone);
	const ats = [...places].sort((a, b) => a - b);
	const line: Point[] = [];
	const along: number[] = [];
	const ways: Road["ways"] = [];
	for (const at of ats) {
		const { point, direction, piece } = placeAt(road, at);
		const gone = Math.abs(at - from);
		const apart = gone < most ? nearestOn(other.road, point).away / 2 : Infinity;
		const by = side * Math.max(0, wanted - apart);
		const to: Point = [point[0] - direction[1] * by, point[1] + direction[0] * by];
		const before = line.at(-1);
		if (before) {
			along.push(along.at(-1)! + Math.hypot(to[0] - before[0], to[1] - before[1]));
			ways.push(road.ways[at > road.along[piece]! ? piece : piece - 1]!);
		} else along.push(0);
		line.push(to);
	}
	const nodes = road.nodes.map(({ id, at }) => {
		const k = ats.findIndex((each) => each > at - 0.01);
		return { id, at: along[k === -1 ? along.length - 1 : k]! };
	});
	return { ...road, line, along, ways, nodes, length: along.at(-1)! };
}

/** One line from the ways of a road, with its corners rounded. */
function lay(chain: Road["ways"]): Road | undefined {
	const points: Point[] = [];
	const names: (string | null)[] = [];
	const owners: Road["ways"] = [];
	for (const each of chain) {
		const { line, nodes } = each.way;
		const order = line.map((_, k) => (each.reversed ? line.length - 1 - k : k));
		for (const [n, k] of order.entries()) {
			const point = line[k]!;
			const before = points.at(-1);
			if (before && Math.hypot(point[0] - before[0], point[1] - before[1]) < 0.02) {
				names[names.length - 1] ??= nodes[k]!;
				continue;
			}
			if (before && (n > 0 || points.length > 0)) owners.push(each);
			points.push(point);
			names.push(nodes[k]!);
		}
	}
	if (points.length < 2) return undefined;

	const line: Point[] = [points[0]!];
	const along = [0];
	const ways: Road["ways"] = [];
	const nodes: RoadNode[] = [];
	const add = (point: Point, owner: Road["ways"][number]) => {
		const before = line.at(-1)!;
		const length = Math.hypot(point[0] - before[0], point[1] - before[1]);
		if (length < 1e-6) return;
		line.push(point);
		along.push(along.at(-1)! + length);
		ways.push(owner);
	};
	if (names[0]) nodes.push({ id: names[0], at: 0 });
	for (let k = 1; k < points.length; k++) {
		const [from, here, to] = [points[k - 1]!, points[k]!, points[k + 1]];
		const owner = owners[k - 1]!;
		if (!to) {
			add(here, owner);
			if (names[k]) nodes.push({ id: names[k]!, at: along.at(-1)! });
			break;
		}
		const [into, out] = [directionFrom(from, here), directionFrom(here, to)];
		const turn = Math.acos(Math.min(1, Math.max(-1, into[0] * out[0] + into[1] * out[1])));
		const cut = Math.min(
			Math.hypot(here[0] - from[0], here[1] - from[1]) / 2,
			Math.hypot(to[0] - here[0], to[1] - here[1]) / 2,
			(2 * MOST_MOVED) / Math.max(Math.sin(turn / 2), 1e-6),
			MOST_CUT,
		);
		const steps = turn < 0.002 ? 1 : 2 * Math.min(5, Math.max(1, Math.ceil(turn / 0.14)));
		const start: Point = [here[0] - into[0] * cut, here[1] - into[1] * cut];
		const end: Point = [here[0] + out[0] * cut, here[1] + out[1] * cut];
		if (steps === 1) add(here, owner);
		else {
			add(start, owner);
			for (let n = 1; n <= steps; n++) {
				const t = n / steps;
				const [a, b, c] = [(1 - t) ** 2, 2 * t * (1 - t), t * t];
				add(
					[a * start[0] + b * here[0] + c * end[0], a * start[1] + b * here[1] + c * end[1]],
					n <= steps / 2 ? owner : owners[k]!,
				);
				if (n === steps / 2 && names[k]) nodes.push({ id: names[k]!, at: along.at(-1)! });
			}
			continue;
		}
		if (names[k]) nodes.push({ id: names[k]!, at: along.at(-1)! });
	}
	if (ways.length === 0) return undefined;
	const [xs, ys] = [line.map(([x]) => x), line.map(([, y]) => y)];
	return {
		line,
		along,
		ways,
		nodes,
		half: chain[0]!.way.width / 2,
		rank: Math.max(...chain.map(({ way }) => rankOf(way))),
		length: along.at(-1)!,
		bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
	};
}

/** A place on a road, and its direction there. */
export interface RoadPlace {
	point: Point;
	direction: Point;
	/** The piece that it is on. */
	piece: number;
}

/** The place some metres along a road. Its direction turns evenly from one piece to the next. */
export function placeAt({ line, along }: Pick<Road, "line" | "along">, at: number): RoadPlace {
	let [low, high] = [0, line.length - 2];
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if (along[middle]! <= at) low = middle;
		else high = middle - 1;
	}
	const [from, to] = [line[low]!, line[low + 1]!];
	const length = along[low + 1]! - along[low]!;
	const t = Math.min(1, Math.max(0, (at - along[low]!) / length));
	const own = directionFrom(from, to);
	const before = low > 0 ? directionFrom(line[low - 1]!, from) : own;
	const after = low < line.length - 2 ? directionFrom(to, line[low + 2]!) : own;
	// At each point it is between those of the pieces that meet there.
	const mixed = [0, 1].map((n) => (before[n]! + own[n]!) * (1 - t) + (own[n]! + after[n]!) * t) as [
		number,
		number,
	];
	return {
		point: [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t],
		direction: directionFrom([0, 0], mixed),
		piece: low,
	};
}

/** Metres from a point to the nearest place on a road's line, and how far along that is. */
export function nearestOn(
	road: Pick<Road, "line" | "along">,
	[x, y]: Point,
): { away: number; at: number } {
	let [away, at] = [Infinity, 0];
	const { line, along } = road;
	for (let k = 1; k < line.length; k++) {
		const [[x0, y0], [x1, y1]] = [line[k - 1]!, line[k]!];
		const [dx, dy] = [x1 - x0, y1 - y0];
		const length = along[k]! - along[k - 1]!;
		const t = Math.min(1, Math.max(0, ((x - x0) * dx + (y - y0) * dy) / (length * length)));
		const distance = Math.hypot(x0 + t * dx - x, y0 + t * dy - y);
		if (distance < away) [away, at] = [distance, along[k - 1]! + t * length];
	}
	return { away, at };
}

/** Whether a point is where a deck is above the ground, and if so whether a way is on that deck. */
export function deckAt(
	decks: readonly RoadDeck[],
	[x, y]: Point,
	way: string,
	spacing: number,
): "on" | "under" | undefined {
	let found: "on" | "under" | undefined;
	for (const deck of decks) {
		const a = Math.floor((x - deck.x) / spacing);
		const b = Math.floor((y - deck.y) / spacing);
		const { columns, open } = deck;
		if (a < 0 || b < 0 || a >= columns - 1 || (b + 2) * columns > open.length) continue;
		const k = b * columns + a;
		if (!(open[k] || open[k + 1] || open[k + columns] || open[k + columns + 1])) continue;
		if (deck.carries.includes(way)) return "on";
		found = "under";
	}
	return found;
}
