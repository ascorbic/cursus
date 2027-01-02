import { cornerRadius, roundedCorner } from "./road-field.ts";
import { type GiveWay, giveWayOf } from "./road-rules.ts";
import {
	dividedAt,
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

/** A mini-roundabout: a disc of paint, and the roads that come up to it. */
export interface MiniRoundabout {
	middle: Point;
	/** Metres from there to the nearest edge of the tarmac. */
	clear: number;
	/** Where a road that gives way there has its line, and which way from there is away from the junction. */
	approaches: { road: Road; at: number; away: 1 | -1 }[];
}

/** A stretch of one half of a road that divides, from there to where the two no longer overlap. */
export interface Split {
	from: number;
	to: number;
	/** The other half. */
	other: Road;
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
	const minis = new Set(roads.flatMap(({ ways }) => ways.flatMap(({ way }) => way.minis ?? [])));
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
	for (const [node, here] of meetings) {
		if (new Set(here.map(({ road }) => road)).size < 2) continue;
		if (minis.has(node)) {
			// Nobody has priority, and the lines of all of them stop short of it.
			for (const { road, at, away } of miniAt(here).approaches) {
				const mine = found.get(road)!;
				mine.stops.push({ at, away, node: nodeAt(road, node) });
				mine.at.push(nodeAt(road, node));
			}
			continue;
		}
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

/** The size of the marking in the middle of a mini-roundabout, in metres: see `miniSize`. */
const MINI_MARK = {
	/** Across the circle of arrows, and what the disc is smaller than that by: manual, chapter 5, 6.3.3. */
	across: [3.5, 5],
	around: 2.5,
	disc: 2.4,
	/** From the edge of the tarmac, and from the arrows to the line that a road stops at. */
	edge: 0.25,
	stop: 0.8,
} as const;

/**
 * How large the circle of arrows of a mini-roundabout is, and the disc in it, in
 * metres across. That is the smaller of the two sizes of diagram 1003.4. Where there
 * is room it is as large as the one at Shrewton, as photographs show that.
 */
export function miniSize(clear: number): { arrows: number; disc: number } {
	const [least, most] = MINI_MARK.across;
	const arrows = Math.min(most, Math.max(least, 2 * (clear - MINI_MARK.edge)));
	return { arrows, disc: Math.min(MINI_MARK.disc, arrows - MINI_MARK.around) };
}

const nodeAt = (road: Road, node: string) => road.nodes.find(({ id }) => id === node)!.at;

/** A mini-roundabout that is a node on the map, from the roads that meet there. */
function miniAt(here: readonly Meeting[]): MiniRoundabout {
	const clear = Math.max(...here.map(({ road }) => road.half));
	const approaches: MiniRoundabout["approaches"] = [];
	for (const meeting of here) {
		const { road, at } = meeting;
		for (const away of [1, -1] as const) {
			const room = away === 1 ? road.length - at : at;
			let gone = miniSize(clear).arrows / 2 + MINI_MARK.stop;
			for (const other of here) {
				if (other.road === road) continue;
				const edge = leaves(road, at, away, near(other), other.road.half);
				if (edge !== undefined) gone = Math.max(gone, Math.abs(edge - at));
			}
			if (gone < room - 1) approaches.push({ road, at: at + away * gone, away });
		}
	}
	return { middle: placeAt(here[0]!.road, here[0]!.at).point, clear, approaches };
}

/** Every mini-roundabout, whether the map has it as a node or as a ring. */
export function miniRoundabouts(roads: readonly Road[]): MiniRoundabout[] {
	const minis = new Set(roads.flatMap(({ ways }) => ways.flatMap(({ way }) => way.minis ?? [])));
	const meetings = new Map<string, Meeting[]>();
	const found: MiniRoundabout[] = [];
	for (const road of roads) {
		// What is across the roads into a ring is as at any other junction: see `crossMouth`.
		if (road.mini) found.push({ middle: road.mini.middle, clear: road.mini.reach, approaches: [] });
		for (const { id, at } of road.nodes) {
			if (!minis.has(id)) continue;
			const ends = at < 0.01 || at > road.length - 0.01;
			const here = meetings.get(id) ?? [];
			here.push({ node: id, road, at, ends, rank: rankAt(road, at) });
			meetings.set(id, here);
		}
	}
	return [...found, ...[...meetings.values()].map(miniAt)];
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

/** The two halves of a road that divides here, or nothing if none does. */
function halvesOf(here: readonly Meeting[]): Meeting[] {
	const ends = here.filter((each) => each.ends);
	const found = dividedAt(
		ends.map(({ road, at }) => ({ road, away: at < road.length / 2 ? 1 : -1 })),
	);
	return ends.filter(({ road }) => found?.halves.some((half) => half.road === road));
}

const isMini = ({ road }: Meeting) => road.mini !== undefined;
const isRing = ({ road, at }: Meeting) => wayAt(road, at).roundabout;

/** How far along one half of a road the other is still beside it with no gap between the two. */
function parting(mine: Meeting, other: Meeting): Split {
	const { road, at } = mine;
	const away = at < road.length / 2 ? 1 : -1;
	const beside = near(other, other.at < other.road.length / 2 ? 1 : -1);
	const edge = leaves(road, at, away, beside, road.half + other.road.half - 0.1);
	const end = edge ?? at + away * Math.min(AROUND * 0.7, road.length);
	return { from: Math.min(at, end), to: Math.max(at, end), other: other.road };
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
			? giveWayOf(way, wayAt(major.road, at), flow, way.marks[minor.node], isMini(major))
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
