import { cornerRadius, roundedCorner } from "./road-field.ts";
import { type GiveWay, giveWayOf } from "./road-rules.ts";
import {
	nearestOn,
	placeAt,
	type Point,
	type Road,
	type RoadWay,
	rankOf,
	STREET,
} from "./roads.ts";

/** Where a road stops for another that it meets. */
export interface Stop {
	/** Metres along it to the edge of the other, and which way from there is away from the junction. */
	at: number;
	away: 1 | -1;
	/** Metres along it to where the two meet. */
	node: number;
}

/** The opening in the edge of a road where another comes into it. */
export interface Mouth {
	/** Which side of the road that goes past: 1 is the left of its line, and -1 the right. */
	side: 1 | -1;
	/** Metres along that road, at its edge, to both ends of the opening and the middle of the other road. */
	from: number;
	to: number;
	at: number;
	/** The same for the line of the two that is further from the road that goes past. */
	back: [from: number, to: number];
	/** The road that comes in, where it gets to the edge, and which way along it is away from there. */
	minor: Road;
	stop: number;
	away: 1 | -1;
	giveWay: GiveWay | undefined;
}

/** What the junctions along a road do to its lines. */
export interface Junctions {
	stops: Stop[];
	/** Metres along it to where another street meets it. */
	at: number[];
	/** Of those, where it gives way, or where another gives way to it, by what is painted. */
	warned: number[];
	/** In order, and none overlaps another on its side. */
	mouths: Mouth[];
	/** Where it parts from the other half of a road that divides here: which road that is, and up to where. */
	splits: Split[];
}

/** A stretch of one half of a road that divides, from there to where the two no longer overlap. */
export interface Split {
	from: number;
	to: number;
}

interface Meeting {
	node: string;
	road: Road;
	at: number;
	ends: boolean;
	rank: number;
}

/** Metres beyond the edge of a road at which the ends of an opening are, and the same for its second line. */
const MOUTH_DEPTHS = [0.3, 0.8] as const;
/** Furthest that an opening goes along a road from the middle of the other, in metres. */
const MOST_OPEN = 20;
/** Metres along a road that are looked at around where it meets another. */
const AROUND = 60;

/**
 * Decides who gives way. A roundabout has priority, and then the road of higher
 * rank. Where a road of some importance ends at the side of one that is its
 * equal, the one that ends gives way.
 */
export function readJunctions(roads: readonly Road[]): Map<Road, Junctions> {
	const meetings = new Map<string, Meeting[]>();
	const found = new Map<Road, Junctions>();
	for (const road of roads) {
		found.set(road, { stops: [], at: [], warned: [], mouths: [], splits: [] });
		for (const { id, at } of road.nodes) {
			const here = meetings.get(id) ?? [];
			const ends = at < 0.01 || at > road.length - 0.01;
			here.push({ node: id, road, at, ends, rank: rankAt(road, at) });
			meetings.set(id, here);
		}
	}
	for (const here of meetings.values()) {
		if (new Set(here.map(({ road }) => road)).size < 2) continue;
		const halves = halvesOf(here);
		for (const meeting of halves) {
			for (const other of halves) {
				if (other !== meeting) found.get(meeting.road)!.splits.push(parting(meeting, other));
			}
		}
		for (const meeting of here) {
			const others = here.filter((other) => other.road !== meeting.road);
			const over = readStops(meeting, others, found.get(meeting.road)!);
			for (const major of others) {
				if (major.rank < STREET || major.rank < meeting.rank) continue;
				// One goes on into the other, and is no opening in its edge.
				if (halves.includes(major) && meeting.ends) continue;
				if (halves.includes(meeting) && major.ends) continue;
				for (const away of [1, -1] as const) {
					const mouth = openingIn(major, meeting, away, major === over);
					if (!mouth) continue;
					const its = found.get(major.road)!;
					its.mouths.push(mouth);
					if (!mouth.giveWay) continue;
					its.warned.push(major.at);
					found.get(meeting.road)!.warned.push(meeting.at);
				}
			}
		}
	}
	for (const junctions of found.values()) junctions.mouths = separate(junctions.mouths);
	return found;
}

/** Finds where the lines along a road stop for a junction, and which road it gives way to there. */
function readStops(
	{ road, at, ends, rank }: Meeting,
	all: readonly Meeting[],
	mine: Junctions,
): Meeting | undefined {
	const others = all.filter((other) => other.rank >= STREET);
	if (rank < STREET || others.length === 0) return undefined;
	mine.at.push(at);
	const over = others
		.filter(
			(other) => other.rank > rank || (ends && !other.ends && other.rank === rank && rank > STREET),
		)
		.sort((a, b) => b.rank - a.rank)[0];
	const crossing = others.find((other) => !other.ends && !ends && other.rank === rank);
	const blocked = over ?? crossing;
	if (!blocked) return undefined;
	if (wayAt(blocked.road, blocked.at).roundabout) mine.warned.push(at);
	for (const away of [1, -1] as const) {
		const edge = leaves(road, at, away, near(blocked), blocked.road.half);
		if (edge !== undefined) mine.stops.push({ at: edge, away, node: at });
	}
	return over;
}

/**
 * The two halves of a road that divides into a way for each direction, as it does
 * where a dual carriageway starts or before an island, or nothing if none does here.
 */
function halvesOf(here: readonly Meeting[]): Meeting[] {
	const isOneWay = ({ road, at }: Meeting) => wayAt(road, at).oneWay !== "no";
	const whole = here.filter((each) => each.ends && each.rank >= STREET && !isOneWay(each));
	const halves = here.filter((each) => each.ends && isOneWay(each) && !isRing(each));
	if (whole.length !== 1 || halves.length !== 2 || halves[0]!.road === halves[1]!.road) return [];
	return flowOf(halves[0]!) + flowOf(halves[1]!) === 0 ? halves : [];
}

const isRing = ({ road, at }: Meeting) => wayAt(road, at).roundabout;

/** Which way traffic goes on a one-way road that ends at a node: 1 is away from it. */
function flowOf({ road, at }: Meeting): number {
	const { way, reversed } = road.ways[placeAt(road, at).piece]!;
	const forwards = (way.oneWay === "forward") !== reversed;
	return forwards === at < road.length / 2 ? 1 : -1;
}

/** How far along one half of a road the other is still beside it with no gap between the two. */
function parting(mine: Meeting, other: Meeting): Split {
	const { road, at } = mine;
	const away = at < road.length / 2 ? 1 : -1;
	const beside = near(other, other.at < other.road.length / 2 ? 1 : -1);
	const edge = leaves(road, at, away, beside, road.half + other.road.half);
	const end = edge ?? at + away * Math.min(AROUND * 0.7, road.length);
	return { from: Math.min(at, end), to: Math.max(at, end) };
}

/** The rank of a road at a place along it. */
function rankAt(road: Road, at: number): number {
	const { piece } = placeAt(road, at);
	return Math.max(rankOf(road.ways[piece]!.way), rankOf(road.ways[Math.max(0, piece - 1)]!.way));
}

function wayAt(road: Road, at: number): RoadWay {
	return road.ways[placeAt(road, at).piece]!.way;
}

type Line = Pick<Road, "line" | "along">;

/** The part of a road around where it meets others, or only the part that goes one way from there. */
function near({ road, at }: Pick<Meeting, "road" | "at">, away?: 1 | -1): Line {
	const from = away === 1 ? at : Math.max(0, at - AROUND);
	const to = away === -1 ? at : Math.min(road.length, at + AROUND);
	const along = [from, ...road.along.filter((each) => each > from && each < to), to];
	return { along, line: along.map((each) => placeAt(road, each).point) };
}

/** Metres along a road to where it comes out of another, going one way from where they meet. */
function leaves(
	road: Road,
	from: number,
	away: 1 | -1,
	other: Line,
	half: number,
): number | undefined {
	const isOut = (gone: number) =>
		nearestOn(other, placeAt(road, from + away * gone).point).away > half;
	const most = Math.min(AROUND * 0.7, away === 1 ? road.length - from : from);
	for (let gone = 0.25; gone < most; gone += 0.25) {
		if (!isOut(gone)) continue;
		let [low, high] = [gone - 0.25, gone];
		while (high - low > 0.01) {
			const middle = (low + high) / 2;
			if (isOut(middle)) high = middle;
			else low = middle;
		}
		return from + away * high;
	}
	return undefined;
}

/** The opening that a road makes in the edge of one that goes past where they meet, if it goes that way. */
function openingIn(
	major: Meeting,
	minor: Meeting,
	away: 1 | -1,
	isOver: boolean,
): Mouth | undefined {
	const [past, arm] = [near(major), near(minor, away)];
	if (arm.along.at(-1)! - arm.along[0]! < 0.5) return undefined;
	const stop = leaves(minor.road, minor.at, away, past, major.road.half);
	if (stop === undefined) return undefined;
	const { point } = placeAt(minor.road, stop);
	const { at } = nearestOn(past, point);
	const beside = placeAt(major.road, at);
	const across =
		(point[1] - beside.point[1]) * beside.direction[0] -
		(point[0] - beside.point[0]) * beside.direction[1];
	const side = across > 0 ? 1 : -1;
	const radius = cornerRadius(major.road, minor.road);

	/** Whether there is tarmac just beyond the edge of the one that goes past. */
	const isOpen = (along: number, depth: number) => {
		const place = placeAt(major.road, along);
		const normal: Point = [-place.direction[1] * side, place.direction[0] * side];
		const out = major.road.half + depth;
		const here: Point = [place.point[0] + normal[0] * out, place.point[1] + normal[1] * out];
		const nearest = nearestOn(arm, here);
		const [x, y] = placeAt(arm, nearest.at).point;
		const gap = nearest.away || 1;
		const facing = (normal[0] * (here[0] - x) + normal[1] * (here[1] - y)) / gap;
		return roundedCorner(depth, nearest.away - minor.road.half, radius, facing) < 0;
	};
	const reach = (depth: number, sign: 1 | -1) => {
		const most = Math.min(MOST_OPEN, sign === 1 ? major.road.length - at : at);
		let gone = 0;
		while (gone < most && isOpen(at + sign * (gone + 0.1), depth)) gone += 0.1;
		return at + sign * Math.min(gone, most);
	};
	const [[from, to], back] = MOUTH_DEPTHS.map((depth) => [reach(depth, -1), reach(depth, 1)]) as [
		[number, number],
		[number, number],
	];
	const { piece } = placeAt(minor.road, stop);
	const { way, reversed } = minor.road.ways[piece]!;
	const out = way.oneWay === "no" ? 0 : (way.oneWay === "forward") !== reversed ? 1 : -1;
	const flow = out === 0 ? "both" : out === away ? "away" : "towards";
	// Two that run together for this long are not at a junction where one stops for the other.
	const merges = to - from > MOST_OPEN && !isRing(major);
	const giveWay =
		isOver && !major.ends && !merges
			? giveWayOf(way, wayAt(major.road, at), flow, way.marks[minor.node])
			: undefined;
	return { side, from, to, at, back, minor: minor.road, stop, away, giveWay };
}

/** Puts openings in order, and divides what two on the same side have in common between them. */
function separate(mouths: readonly Mouth[]): Mouth[] {
	const sorted = [...mouths].sort((a, b) => a.at - b.at);
	for (const side of [1, -1]) {
		const mine = sorted.filter((mouth) => mouth.side === side);
		for (const [k, mouth] of mine.entries()) {
			const next = mine[k + 1];
			if (!next || next.from >= mouth.to) continue;
			const middle = Math.min(next.at, Math.max(mouth.at, (next.from + mouth.to) / 2));
			mouth.to = mouth.back[1] = middle;
			next.from = middle;
			next.back[0] = Math.max(middle, next.back[0]);
		}
	}
	return sorted;
}
