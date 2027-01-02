import { scatter, smoothScatter } from "./scatter.ts";
import { insideOf } from "./road-field.ts";
import { isGrass, type TrackMouth, WHEELS } from "./tracks.ts";
import {
	type Junctions,
	type MiniRoundabout,
	miniRoundabouts,
	type Mouth,
	miniSize,
	readJunctions,
} from "./junctions.ts";
import { type Markings, markingsOf } from "./road-rules.ts";
import {
	deckAt,
	nearestOn,
	placeAt,
	type Point,
	type Road,
	type RoadDeck,
	type RoadWay,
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
	kind?: "seam" | "patch" | "kerb" | "mud" | "crack" | "mini" | "red";
	/** How much lighter or darker a patch is. */
	tone?: number;
	/** Radius of the corners of a patch, or of the disc of a mini-roundabout, in metres. */
	round?: number;
}

/**
 * Numbers for the kinds of stroke in what `packStrokes` makes. Of what is not paint,
 * `painted` is how strong it is, or for a patch how much tar there is around its edge.
 */
export const STROKE_KINDS = {
	paint: 0,
	kerb: 1,
	seam: 2,
	crack: 3,
	patch: 4,
	mud: 5,
	mini: 6,
	red: 7,
} as const;

/**
 * The three arrows round the disc of a mini-roundabout, in metres: diagram 1003.4 of
 * the Traffic Signs Manual, chapter 5. `length` is straight from the tail to the point,
 * and `inside` from the outside of the circle to the middle of each. They go the way
 * that traffic does, which is clockwise.
 */
export const MINI_ARROWS = {
	length: 3.025,
	inside: 0.3,
	half: 0.1,
	head: 0.85,
	wide: 0.3,
} as const;

/**
 * A band of red surfacing in the lane into a village, and the yellow bars across it, in
 * metres, as photographs of the A360 at Tilshead show them.
 */
const RED_BAND = { length: 6, bars: 4, bar: 0.1, edge: 0.3 } as const;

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
/**
 * Across the end of a side road: diagrams 1003A and 1009A, which are for giving
 * way and for the rest of its width. An edge line goes past a way into somewhere
 * in the marks of diagram 1010. Manual, chapter 3, 3.2.3 and chapter 5, 2.5.4.
 */
/** `MOUTH` is also what is across the ways in to a mini-roundabout: diagram 1003.3. */
const MOUTH: Pattern = { every: 0.9, painted: 2 / 3 };
const ACCESS: Pattern = { every: 2, painted: 1 / 2 };
/** Half the width of each line of diagram 1003A, and metres between the middles of the two. */
const GIVE_WAY = { half: 0.1, apart: 0.5 } as const;
/** Across the ways in to a roundabout: diagram 1003.1. Manual, chapter 5, 6.2.2. */
const ROUNDABOUT: Pattern = { every: 2, painted: 1 / 2 };
/** Half the width of the kerb round the island of a roundabout, in metres. */
const ISLAND_KERB = 0.07;
/** Half the width of a kerb that is laid flush across the end of a road. */
const FLUSH_KERB = 0.065;
/** From the middle of a road to the middle of each of two solid lines, which are 0.175 apart: manual, chapter 5, 3.2.1. */
const DOUBLE = { half: 0.075, out: 0.1625 } as const;
/**
 * The hatched strip down the middle of a road: diagram 1040 (manual, chapter 5, 2.7).
 * `half` is from the middle to each of the two broken lines along it, as photographs of
 * the A303 show. A bar goes across in each mark and in each gap, `skew` metres further on
 * at its left end, which is towards the lane of whoever comes along. It narrows to
 * nothing over `taper` metres at its ends.
 */
const HATCHED = {
	slow: { every: 6, painted: 2 / 3 },
	fast: { every: 9, painted: 2 / 3 },
	half: 0.55,
	line: 0.075,
	bar: 0.1,
	skew: 1.1,
	taper: 30,
} as const;
/** Shortest line for giving way across half a road: manual, chapter 3, 3.2.3. If it would be less, it goes all the way. */
const LEAST_HALF = 2.75;
/**
 * The triangle of diagram 1023A: its length, the widths of its base and of the
 * sides, and metres from there to the line. Manual, chapter 3, 3.2.5: it can be as
 * much as `most` from the line.
 */
const TRIANGLE = { length: 3.75, width: 1.25, base: 0.6, side: 0.2, back: 2.1, most: 15 } as const;

/** Metres before a junction, or a sharp bend, that a centre line gives a warning. */
const WARN = [30, 50] as const;
/** A bend is sharp if the road turns by this much, in radians, within `BEND` metres. */
const SHARP = 0.4;
const BEND = 20;
/** Metres from the edge of the road to the middle of the line along it, as photographs of the A303 show. */
const EDGE_IN = 0.45;
/** Half the width of the narrowest road with a joint down its middle, in metres. */
const SEAMED = 2.5;
/** Patterns are made to fit whole marks between junctions that are at least this many marks apart. */
const LEAST_MARKS = 3;
/** Metres between places along a road that are looked at. */
const STEP = 1;
/** Most that a stroke is off a curve, and its greatest length, in metres. */
const OFF = 0.015;
const LONGEST = 40;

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

/**
 * How marks are spaced along a road, with whole ones between junctions. Where the
 * road stops at a line across its end, the last of them goes right up to that.
 */
function rhythm(road: Road, { at: meetings, stops }: Junctions, { every }: Pattern) {
	const fixed = [{ at: 0, stops: false }];
	const places = [
		...meetings
			.filter((at) => !stops.some(({ node }) => node === at))
			.map((at) => ({ at, stops: false })),
		...stops.map(({ at, away }) => ({ at, stops: away === -1 })),
	];
	for (const place of places.sort((a, b) => a.at - b.at)) {
		const room = LEAST_MARKS * every;
		if (place.at - fixed.at(-1)!.at >= room && road.length - place.at >= room) fixed.push(place);
		// The end of a road that gives way counts however little is left of it beyond that.
		else if (place.stops && place.at - fixed.at(-1)!.at >= every) fixed.push(place);
		else if (stops.some(({ at, away }) => away === 1 && at === place.at) && place.at < room) {
			fixed[0] = place;
		}
	}
	fixed.push({ at: road.length, stops: false });
	return (at: number): { often: number; phase: number } => {
		let k = 0;
		while (k < fixed.length - 2 && fixed[k + 1]!.at <= at) k++;
		const [start, end] = [fixed[k]!.at, fixed[k + 1]!.at];
		// Before a junction marks are long, and the gap after the last one is left out.
		const less = fixed[k + 1]!.stops ? 1 - WARNING : 0;
		const count = Math.max(1, Math.round((end - start) / every + less));
		const often = (count - less) / Math.max(end - start, 1e-3);
		return { often, phase: (at - start) * often };
	};
}

export interface LineInput {
	/** Every sealed road, as a way into a yard breaks the line along the edge of a main road too. */
	roads: readonly Road[];
	decks: readonly RoadDeck[];
	/** Metres along each side of the square that lines are wanted in, and between the samples of decks. */
	metres: number;
	spacing: number;
	/** Where tracks come out on to them. */
	mouths?: readonly TrackMouth[];
}

/** Everything that is painted on the roads of a square. */
export function buildLines(input: LineInput): Stroke[] {
	const { roads, metres } = input;
	const strokes: Stroke[] = [];
	const streets = roads.filter(({ rank }) => rank >= STREET);
	const junctions = readJunctions(roads);
	const nearby = new Nearby(streets, 6);
	for (const road of streets) {
		const [west, south, east, north] = road.bounds;
		if (west > metres || south > metres || east < 0 || north < 0) continue;
		const marks = road.ways.map(({ way }) => markingsOf(way));
		const here = junctions.get(road)!;
		for (const mouth of here.mouths) crossMouth(road, mouth, marks, input, strokes);
		alongRoad(road, marks, here, nearby, input, strokes);
		if (!road.mini && road.ways.every(({ way }) => way.roundabout)) {
			// The island of a roundabout has a kerb round it, wherever there is no pavement.
			const out = insideOf(road) * (road.half - ISLAND_KERB);
			const kerb: Style = { half: ISLAND_KERB, often: 0, phase: 0, painted: 1, kind: "kerb" };
			trace(road, input, strokes, out, () => kerb, marks);
		}
	}
	for (const road of roads) surfaceRed(road, input, strokes);
	for (const mini of miniRoundabouts(roads)) paintMini(mini, input, strokes);
	// Last, as what there is no room for in a cell is taken from these first.
	for (const road of roads) {
		const [west, south, east, north] = road.bounds;
		if (west > metres || south > metres || east < 0 || north < 0) continue;
		mendRoad(road, input, strokes);
		crackRoad(road, input, strokes);
	}
	for (const mouth of input.mouths ?? []) dirtyRoad(mouth, input, strokes);
	return strokes;
}

/** The lines that run along a road. */
function alongRoad(
	road: Road,
	marks: readonly Markings[],
	junctions: Junctions,
	nearby: Nearby,
	input: LineInput,
	strokes: Stroke[],
): void {
	const { stops, mouths, warned, splits } = junctions;
	/** Where the other half of a road that divides is still under this one, lines for lanes would cross. */
	const splitAt = (at: number) => splits.find(({ from, to }) => at > from && at < to)?.other;
	const inJunction = (at: number) =>
		stops.some(({ at: edge, away, node }) =>
			away === 1 ? at > node - 0.01 && at < edge : at < node + 0.01 && at > edge,
		);
	const turn = (at: number) => {
		const a = placeAt(road, Math.max(0, at - BEND / 2)).direction;
		const b = placeAt(road, Math.min(road.length, at + BEND / 2)).direction;
		return Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1])));
	};
	const warns = (at: number, fast: boolean) => {
		const reach = WARN[fast ? 1 : 0];
		return warned.some((each) => Math.abs(each - at) < reach) || turn(at) > SHARP;
	};
	const beats = [CENTRE, LANE].map((patterns) =>
		patterns.map((pattern) => rhythm(road, junctions, pattern)),
	);

	const good = road.ways.map(({ way }) => way.good);
	if (road.half >= SEAMED) {
		// The two halves of a road are laid one after the other. The joint is beside the paint.
		const seam: Style = { half: 0.006, often: 0, phase: 0, painted: 0.6, kind: "seam" };
		const open = road.ways.map(({ way }) => seamsOf(way));
		trace(
			road,
			input,
			strokes,
			0.12,
			(at, _, point, piece) =>
				good[piece] && !inJunction(at) && open[piece]!(point) ? seam : undefined,
			marks,
		);
	}
	trace(
		road,
		input,
		strokes,
		0,
		(at, { fast, centre }) => {
			if (centre !== "broken" || inJunction(at)) return undefined;
			const { often, phase } = beats[0]![fast ? 1 : 0]!(at);
			const painted = warns(at, fast) ? WARNING : CENTRE[fast ? 1 : 0].painted;
			return { half: fast ? 0.075 : 0.05, often, phase, painted };
		},
		marks,
	);

	for (const side of marks.some(({ centre }) => centre === "double") ? [1, -1] : []) {
		const solid: Style = { half: DOUBLE.half, often: 0, phase: 0, painted: 1 };
		const at = (place: number, { centre }: Markings) =>
			centre === "double" && !inJunction(place) ? solid : undefined;
		trace(road, input, strokes, side * DOUBLE.out, at, marks);
	}

	if (marks.some(({ centre }) => centre === "hatched")) {
		hatch(road, marks, junctions, inJunction, input, strokes);
	}

	const most = Math.max(...marks.map(({ lanes }) => lanes));
	for (let lane = 1; lane <= most; lane++) {
		const offset = road.half * ((2 * lane) / (most + 1) - 1);
		trace(
			road,
			input,
			strokes,
			offset,
			(at, { lanes, fast }, point) => {
				if (lanes !== most || inJunction(at)) return undefined;
				// Each half has the lanes on its own side, and one that is still on the other opens later.
				const other = splitAt(at);
				if (other && nearestOn(other, point).away < other.half + 0.3) return undefined;
				const { often, phase } = beats[1]![fast ? 1 : 0]!(at);
				return { half: 0.05, often, phase, painted: LANE[fast ? 1 : 0].painted };
			},
			marks,
		);
	}

	for (const side of [1, -1]) {
		const offset = side * (road.half - EDGE_IN);
		const mine = mouths.filter((mouth) => mouth.side === side);
		trace(
			road,
			input,
			strokes,
			offset,
			(at, { edges, fast }, point) => {
				if (!edges) return undefined;
				// What is across the end of another road is not this line; see `crossMouth`.
				if (mine.some(({ from, to }) => at > from && at < to)) return undefined;
				const half = splitAt(at);
				for (const other of nearby.at(point)) {
					// The line that parts the two directions is the inner edge of the narrower half.
					if (other === road || (other === half && isNarrower(road, other))) continue;
					const nearest = nearestOn(other, point);
					// What is beyond the end of another road is not on it.
					const isBeyond = nearest.at <= 0 || nearest.at >= other.length;
					if (!isBeyond && nearest.away <= other.half) return undefined;
				}
				return { half: fast ? 0.075 : 0.05, often: 0, phase: 0, painted: 1 };
			},
			marks,
			mine.flatMap(({ from, to }) => [from, to]),
		);
	}
}

const isNarrower = (road: Road, other: Road) =>
	road.half < other.half ||
	(road.half === other.half && road.ways[0]!.way.id < other.ways[0]!.way.id);

/** Paints the hatched strip down the middle of a road, wherever it has one. */
function hatch(
	road: Road,
	marks: readonly Markings[],
	junctions: Junctions,
	inJunction: (at: number) => boolean,
	input: LineInput,
	strokes: Stroke[],
): void {
	const isHatched = (at: number) =>
		marks[placeAt(road, at).piece]!.centre === "hatched" && !inJunction(at);
	const beats = [HATCHED.slow, HATCHED.fast].map((pattern) => rhythm(road, junctions, pattern));
	const beat = (at: number) => beats[marks[placeAt(road, at).piece]!.fast ? 1 : 0]!(at);
	// Where it starts and stops, other than at the end of what is loaded of the road.
	const ends: number[] = [];
	for (const [k, { centre }] of marks.entries()) {
		if (k > 0 && (centre === "hatched") !== (marks[k - 1]!.centre === "hatched")) {
			ends.push(road.along[k]!);
		}
	}
	ends.push(...junctions.stops.map(({ at }) => at));
	const width = (at: number) => {
		const gone = Math.min(...ends.map((end) => Math.abs(end - at)));
		return HATCHED.half * Math.min(1, Math.max(0.15, gone / HATCHED.taper));
	};
	for (const side of [1, -1]) {
		trace(
			road,
			input,
			strokes,
			(at) => side * width(at),
			(at) => {
				if (!isHatched(at)) return undefined;
				return { half: HATCHED.line, ...beat(at), painted: HATCHED.fast.painted };
			},
			marks,
		);
	}
	const step = 0.25;
	const { painted } = HATCHED.fast;
	for (let at = step; at < road.length; at += step) {
		if (!isHatched(at) || width(at) < HATCHED.half * 0.4) continue;
		const [before, after] = [at - step, at].map((each) => {
			const { often, phase } = beat(each);
			return { often, bars: phase - painted / 2, gaps: phase - (1 + painted) / 2 };
		}) as [Bars, Bars];
		if (before.often !== after.often) continue;
		if (
			Math.floor(before.bars) === Math.floor(after.bars) &&
			Math.floor(before.gaps) === Math.floor(after.gaps)
		) {
			continue;
		}
		const out = width(at) - HATCHED.line;
		const inside = (place: number) => Math.min(road.length, Math.max(0, place));
		const from = beside(road, inside(at - HATCHED.skew / 2), -out);
		const to = beside(road, inside(at + HATCHED.skew / 2), out);
		paint(
			{ from, to, half: HATCHED.bar, often: 0, phase: 0, painted: 1 },
			road,
			at,
			input,
			strokes,
		);
	}
}

/** How many bars have gone by in the marks, and how many in the gaps, at a place on a hatched strip. */
interface Bars {
	often: number;
	bars: number;
	gaps: number;
}

type Style = Pick<Stroke, "half" | "often" | "phase" | "painted" | "kind">;

/** Share of the joints between two widths of tarmac that have opened, and metres that one goes on for. */
const SEAMS = { share: 0.36, over: 34 } as const;

/**
 * Where along a way the joint down its middle has opened enough to see, by where it is.
 * Some were laid in one width and have none.
 */
function seamsOf(way: RoadWay): (point: Point) => boolean {
	const seed = seedOf(way);
	const [x, y] = way.line[0]!;
	return (point) => {
		// By how far it is from where the way starts, which does not vary with how much is loaded.
		const gone = Math.hypot(point[0] - x, point[1] - y);
		return smoothScatter(gone / SEAMS.over, seed % 4096, 430) < SEAMS.share;
	};
}

const seedOf = ({ id }: Pick<RoadWay, "id">) => Number.parseInt(id.slice(-7), 16) || 0;

/**
 * Places along a road where something may have been done to it, as the metres
 * along it and a source of random numbers for each. Each way has its own, counted
 * from where it was drawn from, so they are in the same places however much of the
 * road is loaded.
 */
function* placesAlong(road: Road, every: (way: RoadWay) => number, salt: number) {
	for (let first = 0; first < road.ways.length;) {
		const { way, reversed } = road.ways[first]!;
		let next = first + 1;
		while (next < road.ways.length && road.ways[next]!.way === way) next++;
		const [begins, ends] = [road.along[first]!, road.along[next]!];
		first = next;
		const seed = seedOf(way);
		const step = every(way);
		for (let n = 0; (n + 1) * step < ends - begins; n++) {
			const random = (which: number) => scatter(n, seed, salt + which);
			const gone = (n + 0.5 * random(0)) * step;
			yield {
				way,
				random,
				at: reversed ? ends - gone : begins + gone,
				/** Metres that are left of the way beyond it, and which way along the road they go. */
				room: ends - begins - gone,
				onwards: reversed ? -1 : 1,
			};
		}
	}
}

/** Lays strokes that are not paint, other than where the road is on a deck or beneath one. */
function lay(
	{ metres, decks, spacing }: LineInput,
	way: RoadWay,
	strokes: Stroke[],
	stroke: Omit<Stroke, "level" | "often" | "phase">,
): void {
	const ends = [stroke.from, stroke.to];
	const reach = stroke.half + 1;
	const isOut = ([0, 1] as const).some(
		(axis) =>
			ends.every((point) => point[axis] < -reach) ||
			ends.every((point) => point[axis] > metres + reach),
	);
	if (isOut || ends.some((point) => deckAt(decks, point, way.id, spacing))) return;
	strokes.push({ ...stroke, often: 0, phase: 0, level: LEVELS.both });
}

/**
 * Most that the corners of a mend can be rounded, in metres, for it to have been cut with a
 * saw. Its sides are straight then, where those of a hole that was filled are not.
 */
export const SAWN = 0.05;
/** Metres between places where a road of each grade may be mended, and how many of those are. */
const PATCHES = {
	good: { every: 17, share: 0.5 },
	worn: { every: 6.5, share: 0.62 },
} as const;

/**
 * Lays other tarmac where a road has been dug up or has broken: the trench of a pipe
 * or a cable along it or across it, a lane that has been surfaced again, a hole that has
 * been filled, or a patch of no particular shape.
 */
function mendRoad(road: Road, input: LineInput, strokes: Stroke[]): void {
	const grade = ({ good }: RoadWay) => PATCHES[good ? "good" : "worn"];
	for (const place of placesAlong(road, (way) => grade(way).every, 400)) {
		const { way, random, at, room, onwards } = place;
		if (random(1) >= grade(way).share) continue;
		const side = (random(2) < 0.5 ? 1 : -1) * onwards;
		const tone = random(3) < 0.72 ? -0.05 - 0.13 * random(4) : 0.04 + 0.08 * random(4);
		const { half } = road;
		const sort = random(5);
		const along = (length: number, width: number, out: number, round: number, tar: number) => {
			const end = at + onwards * Math.min(length, room);
			lay(input, way, strokes, {
				from: beside(road, at, side * out),
				to: beside(road, end, side * out),
				half: width,
				round: Math.min(round, width),
				painted: tar,
				tone,
				kind: "patch",
			});
		};
		if (sort < 0.24) {
			// Across all of it, or from one side to somewhere past its middle, and not quite square.
			const far = random(6) < 0.5 ? half - 0.15 : half * (0.1 + 0.5 * random(6));
			const skew = (random(7) - 0.5) * 0.9;
			lay(input, way, strokes, {
				from: beside(road, at, side * (half - 0.1)),
				to: beside(road, Math.min(road.length, Math.max(0, at + skew)), -side * far),
				half: 0.2 + 0.28 * random(8),
				round: 0.05,
				painted: 0.4 + 0.6 * random(9),
				tone,
				kind: "patch",
			});
		} else if (sort < 0.42) {
			const width = 0.18 + 0.2 * random(6);
			const out = width + 0.3 + random(7) * Math.max(0, half - 2 * width - 0.6);
			along(5 + 22 * random(8) ** 2, width, out, 0.05, 0.3 + 0.7 * random(9));
		} else if (sort < 0.52 && way.good) {
			along(5 + 14 * random(6), half * 0.48, half * 0.5, SAWN, 0.25);
		} else if (sort < 0.8) {
			const width = 0.3 + 0.75 * random(6) ** 2;
			const out = random(7) * Math.max(0, half - width - 0.1);
			along(0.5 + 2.2 * random(8), width, out, SAWN, 0.7 * random(9));
		} else {
			// Holes start near the edge, and there is seldom only one.
			for (let n = 0; n < 1 + Math.floor(random(6) * 3); n++) {
				const size = 0.14 + 0.2 * random(10 + n);
				const place = at + onwards * Math.min(room, n * 0.9 + random(20 + n));
				const out = side * (half - 0.35 - random(30 + n) ** 2 * half * 1.1);
				lay(input, way, strokes, {
					from: beside(road, place, out),
					to: beside(road, place + size * (0.9 + random(40 + n)), out),
					half: size,
					round: size * 0.75,
					painted: 0.4,
					tone: tone - 0.03,
					kind: "patch",
				});
			}
		}
	}
}

/** The same for cracks that run from one side of a road towards the other. */
const CRACKS = { good: { every: 13, share: 0.32 }, worn: { every: 4.6, share: 0.6 } } as const;

/** Lays the long cracks of a road, which the ground's material makes wander. */
function crackRoad(road: Road, input: LineInput, strokes: Stroke[]): void {
	const grade = ({ good }: RoadWay) => CRACKS[good ? "good" : "worn"];
	for (const { way, random, at } of placesAlong(road, (way) => grade(way).every, 460)) {
		if (random(1) >= grade(way).share) continue;
		const side = random(2) < 0.5 ? 1 : -1;
		const inside = (place: number) => Math.min(road.length, Math.max(0, place));
		const end = road.half * (random(3) < 0.3 ? -0.9 : 0.6 - 0.9 * random(4));
		const skew = (random(5) - 0.5) * 2.6;
		const from = beside(road, at, side * (road.half - 0.05));
		const to = beside(road, inside(at + skew), side * end);
		const painted = 0.45 + 0.5 * random(6);
		lay(input, way, strokes, { from, to, half: 0.009, painted, kind: "crack" });
		if (random(7) > 0.4) continue;
		// Some of them fork.
		const middle: Point = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
		const on = beside(road, inside(at + skew + (random(8) < 0.5 ? 1 : -1) * 1.5), side * end * 0.4);
		lay(input, way, strokes, {
			from: middle,
			to: on,
			half: 0.006,
			painted: painted * 0.8,
			kind: "crack",
		});
	}
}

/** Lays the chalk and mud that wheels bring out of a track, across its mouth and away along the road. */
function dirtyRoad({ road, at, side, way }: TrackMouth, input: LineInput, strokes: Stroke[]): void {
	// What is on a main road is soon swept off it by what goes by.
	const much = (isGrass(way) ? 0.45 : 0.9) * (road.rank > STREET ? 0.65 : 1);
	const inside = (place: number) => Math.min(road.length, Math.max(0, place));
	const random = (salt: number) => scatter(Math.round(at), seedOf(way), 480 + salt);
	const mud = (from: Point, to: Point, half: number, painted: number) =>
		lay(input, way, strokes, { kind: "mud", from, to, half, painted });
	// What falls off right at the edge.
	const wide = way.width / 2 + 0.6;
	const edge = side * (road.half - 0.35);
	mud(
		beside(road, inside(at - wide), edge),
		beside(road, inside(at + wide), edge),
		0.5,
		much * 0.8,
	);
	// Traffic keeps left, so what turns left out of a track goes this way along its side of the road, and
	// what turns right goes the other way along the far side. Both leave a line for each wheel.
	for (const [turn, reach] of [
		[side, 1],
		[-side, 0.45],
	] as const) {
		const isNear = turn === side;
		for (const [n, wheel] of [0.75, 2.3].entries()) {
			const out = isNear ? wheel : road.half * 2 - 2.9 + wheel;
			if (!isNear && road.half < 2.4) continue;
			if (out > road.half * 2 - 0.5) continue;
			const length = (7 + 9 * random(n + turn + 1)) * reach;
			const start = at - turn * (WHEELS - 2 * WHEELS * n);
			const cut = isNear ? 2.2 + wheel : 3.5 + wheel * 0.6;
			const bend = beside(road, inside(start + turn * cut), side * (road.half - out));
			mud(beside(road, inside(start), side * road.half), bend, 0.17, much * 0.7);
			const end = beside(road, inside(start + turn * (cut + length)), side * (road.half - out));
			// It is thickest in the middle, so it has to start before the bend to be thick there.
			mud(
				beside(road, inside(start + turn * cut * 0.4), side * (road.half - out)),
				end,
				0.17,
				much * 0.6,
			);
		}
	}
}

/** The place some metres to the left of the middle of a road. */
function beside(road: Road, at: number, offset: number): Point {
	const { point, direction } = placeAt(road, at);
	return [point[0] - direction[1] * offset, point[1] + direction[0] * offset];
}

function levelAt(decks: readonly RoadDeck[], point: Point, way: string, spacing: number) {
	const deck = deckAt(decks, point, way, spacing);
	return deck === "on" ? LEVELS.deck : deck === "under" ? LEVELS.ground : LEVELS.both;
}

/** Adds strokes along a road, some metres to the left of its middle, wherever `styleAt` gives one. */
function trace(
	road: Road,
	{ metres, decks, spacing }: LineInput,
	strokes: Stroke[],
	offset: number | ((at: number) => number),
	styleAt: (at: number, marks: Markings, point: Point, piece: number) => Style | undefined,
	marks: readonly Markings[],
	/** Places along the road where a step has to end, for what starts or stops exactly there. */
	breaks: readonly number[] = [],
): void {
	const place = (at: number) => beside(road, at, typeof offset === "number" ? offset : offset(at));
	let open: { stroke: Stroke; start: number; points: Point[] } | undefined;
	const close = () => {
		if (open) strokes.push(open.stroke);
		open = undefined;
	};
	const count = Math.max(1, Math.ceil(road.length / STEP));
	const steps = Array.from({ length: count + 1 }, (_, n) => (n * road.length) / count);
	if (breaks.length > 0) steps.push(...breaks.filter((at) => at > 0 && at < road.length));
	steps.sort((a, b) => a - b);
	const margin = 2;
	for (const [n, end] of steps.entries()) {
		const start = steps[n - 1] ?? end;
		if (end - start < 1e-6) continue;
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
		const level = levelAt(decks, point, road.ways[middle.piece]!.way.id, spacing);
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

/**
 * Paints what goes across the end of a road where it meets one that goes past,
 * which is all along the edge of that one, at whatever angle they meet. Traffic
 * keeps left, so it comes up to the line on the half that is further along the
 * other road if it comes in from that road's left, and otherwise on the other half.
 */
function crossMouth(
	road: Road,
	mouth: Mouth,
	marks: readonly Markings[],
	input: LineInput,
	strokes: Stroke[],
): void {
	const { side, at, giveWay } = mouth;
	const { edges, fast } = marks[placeAt(road, at).piece]!;
	if (!giveWay && !edges) return;
	// Everything continues the line along the edge, or the edge itself if there is none.
	const half = edges && fast ? 0.075 : 0.05;
	const edge = edges ? road.half - EDGE_IN - half : road.half;
	const lay = (out: number, from: number, to: number, pattern: Pattern, width: number) =>
		dash(road, side * (edge + out), from, to, pattern, width, input, strokes);
	if (!giveWay) {
		lay(half, mouth.from, mouth.to, ACCESS, half);
		return;
	}
	const ends = (from: number, to: number): [near: number, far: number] =>
		side === 1 ? [at, to] : [at, from];
	if (giveWay.kind === "kerb") {
		const kerb = { half: FLUSH_KERB, often: 0, phase: 0, painted: 1, kind: "kerb" } as const;
		const count = Math.max(1, Math.ceil((mouth.to - mouth.from) / MOUTH.every));
		const place = (k: number) => mouth.from + ((mouth.to - mouth.from) * k) / count;
		for (let k = 0; k < count; k++) {
			const [from, to] = [place(k), place(k + 1)].map((along) =>
				beside(road, along, side * (road.half + FLUSH_KERB)),
			) as [Point, Point];
			paint({ ...kerb, from, to }, road, place(k), input, strokes);
		}
		return;
	}
	const isRing = giveWay.kind === "roundabout" || giveWay.kind === "mini";
	const marking = giveWay.kind === "roundabout" ? ROUNDABOUT : MOUTH;
	// What is measured along the middle of a ring is longer at its outer edge.
	const around = isRing ? 1 + (2 * Math.PI * road.half) / road.length : 1;
	const pattern = { ...marking, every: marking.every / around };
	const [, far] = ends(mouth.from, mouth.to);
	const whole = giveWay.whole || Math.abs(far - at) < LEAST_HALF;
	const rows = [[mouth.from, mouth.to] as const, mouth.back];
	for (const [row, [from, to]] of rows.slice(0, giveWay.kind === "double" ? 2 : 1).entries()) {
		const end = ends(from, to)[1];
		const out = GIVE_WAY.half + row * GIVE_WAY.apart;
		const [start, stop] = whole ? [from, to] : [Math.min(at, end), Math.max(at, end)];
		lay(out, start, stop, pattern, GIVE_WAY.half);
	}
	// Nothing is across the way out of a roundabout.
	if (whole || isRing) return;
	const gap = MOUTH.every * (1 - MOUTH.painted);
	if (side === 1) lay(half, mouth.from, at - gap, MOUTH, half);
	else lay(half, at + gap, mouth.to, MOUTH, half);
	if (giveWay.triangle)
		pointBack(road, mouth, edge + GIVE_WAY.apart + 2 * GIVE_WAY.half, input, strokes);
}

/** Lays the bands of red surfacing that someone has seen on a road. */
function surfaceRed(road: Road, input: LineInput, strokes: Stroke[]): void {
	for (const { redBands = [] } of new Set(road.ways.map(({ way }) => way))) {
		for (const middle of redBands) {
			const { at } = nearestOn(road, middle);
			const { point, direction } = placeAt(road, at);
			const [x, y] = [middle[0] - point[0], middle[1] - point[1]];
			const side = direction[0] * y - direction[1] * x > 0 ? 1 : -1;
			const { length, bars, bar, edge } = RED_BAND;
			const inside = (place: number) => Math.min(road.length, Math.max(0, place));
			const half = road.half / 2 - edge;
			const solid = { often: 0, phase: 0, painted: 1 };
			const [from, to] = [-1, 1].map((sign) =>
				beside(road, inside(at + (sign * length) / 2), (side * road.half) / 2),
			) as [Point, Point];
			paint({ ...solid, from, to, half, kind: "red", round: 0.02 }, road, at, input, strokes);
			for (let n = 0; n < bars; n++) {
				const place = inside(at + ((n + 0.5) / bars - 0.5) * length);
				const [near, far] = [edge, road.half - edge].map((out) => beside(road, place, side * out));
				paint({ ...solid, from: near!, to: far!, half: bar }, road, place, input, strokes);
			}
		}
	}
}

/** Paints the disc and arrows of a mini-roundabout, and the line across each road that comes up to it. */
function paintMini(
	{ middle, clear, approaches }: MiniRoundabout,
	input: LineInput,
	strokes: Stroke[],
): void {
	const [x, y] = middle;
	const { arrows, disc } = miniSize(clear);
	const reach = arrows / 2;
	if (Math.max(-x, -y, x - input.metres, y - input.metres) < reach + 1) {
		strokes.push({
			from: [x - reach, y],
			to: [x + reach, y],
			half: reach,
			round: disc / 2,
			often: 0,
			phase: 0,
			painted: 1,
			level: LEVELS.both,
			kind: "mini",
		});
	}
	for (const { road, at, away } of approaches) {
		const { way, reversed } = road.ways[placeAt(road, at).piece]!;
		if (!way.class.startsWith("way.road.") || !way.laneMarkings) continue;
		const flow = (way.oneWay === "forward") !== reversed ? 1 : -1;
		const comes = way.oneWay === "no" || flow !== away;
		if (!comes) continue;
		// Traffic keeps left, which is right of the way from the junction.
		const side = -away;
		const whole = way.oneWay !== "no";
		const [near, far] = [whole ? -side * (road.half - 0.1) : side * 0.1, side * (road.half - 0.1)];
		const { every, painted } = MOUTH;
		const count = Math.max(1, Math.round(Math.abs(far - near) / every + 1 - painted));
		const [from, to] = [beside(road, at, near), beside(road, at, far)];
		const often = (count - 1 + painted) / distance(from, to);
		const line = { from, to, half: GIVE_WAY.half, often, phase: 0, painted };
		paint(line, road, at, input, strokes);
	}
}

/** Adds a line of whole marks along a road, with one at each end. */
function dash(
	road: Road,
	offset: number,
	from: number,
	to: number,
	{ every, painted }: Pattern,
	half: number,
	input: LineInput,
	strokes: Stroke[],
): void {
	// There is no room for a mark in an opening that is hardly there.
	if (to - from < (every * painted) / 2) return;
	const count = Math.max(1, Math.round((to - from) / every + 1 - painted));
	const each = (to - from) / (count - 1 + painted);
	/** Marks from one to before another, in as few strokes as follow the road. */
	const lay = (first: number, last: number) => {
		const [start, end] = [from + first * each, from + (last - 1 + painted) * each];
		const ends = [beside(road, start, offset), beside(road, end, offset)] as const;
		const between = Array.from({ length: 2 * (last - first) - 1 }, (_, k) =>
			beside(road, start + ((k + 1) * (end - start)) / (2 * (last - first)), offset),
		);
		if (last - first > 1 && !isStraight(...ends, between)) {
			const middle = (first + last) >> 1;
			lay(first, middle);
			lay(middle, last);
			return;
		}
		const often = (last - first - 1 + painted) / distance(...ends);
		paint(
			{ from: ends[0], to: ends[1], half, often, phase: 0, painted },
			road,
			start,
			input,
			strokes,
		);
	};
	lay(0, count);
}

const distance = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** Adds a stroke, on the deck or the ground as the road is there, if any of it is in the square. */
function paint(
	stroke: Omit<Stroke, "level">,
	road: Road,
	at: number,
	{ decks, metres, spacing }: LineInput,
	strokes: Stroke[],
): void {
	const { from, to } = stroke;
	const isOut = ([0, 1] as const).some(
		(axis) => Math.max(from[axis], to[axis]) < -1 || Math.min(from[axis], to[axis]) > metres + 1,
	);
	if (isOut) return;
	const middle: Point = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
	const { way } = road.ways[placeAt(road, at).piece]!;
	strokes.push({ ...stroke, level: levelAt(decks, middle, way.id, spacing) });
}

/** The triangle in the lane that comes up to a line for giving way, with its point towards who sees it. */
function pointBack(
	past: Road,
	{ minor, stop, away }: Mouth,
	edge: number,
	input: LineInput,
	strokes: Stroke[],
): void {
	// Left of someone who comes up to the junction is right of the way from it.
	const lane = (-away * minor.half) / 2;
	const end = away === 1 ? minor.length : 0;
	let gone = TRIANGLE.back;
	while (nearestOn(past, beside(minor, stop + away * gone, lane)).away < edge + TRIANGLE.back) {
		gone += 0.25;
		if (gone > TRIANGLE.most) return;
	}
	if (Math.abs(end - stop) < gone + TRIANGLE.length) return;
	const solid = { often: 0, phase: 0, painted: 1 };
	const at = (back: number) => stop + away * (gone + back);
	const spot = (back: number, out: number) => beside(minor, at(back), lane + out);
	const { base, side, length, width } = TRIANGLE;
	const middle = (width - side) / 2;
	const add = (from: Point, to: Point, half: number) =>
		paint({ ...solid, from, to, half }, minor, at(0), input, strokes);
	add(spot(base / 2, -width / 2), spot(base / 2, width / 2), base / 2);
	for (const sign of [1, -1]) add(spot(base / 2, sign * middle), spot(length, 0), side / 2);
}

/** Numbers in a pixel of the picture of strokes, pixels along its side, and metres along a cell. */
export const STROKE_PICTURE = { width: 256, height: 64, cell: 4, margin: 1 } as const;
/** Most strokes that are looked at in one cell. */
export const MOST_STROKES = 12;

/**
 * Packs strokes for the ground's material, which has to find those near a pixel.
 * The first pixels have one for each cell of the square, south row first: where
 * its strokes start, and how many it has. Each stroke has two: its ends, and
 * then its phase, or the tone of a patch, its marks for each metre, or the
 * radius of a patch's corners, half its width, and a code. That is its level, plus
 * 4 times its kind, plus 32 times its share of paint in hundredths. One in several cells is there once for each.
 */
export function packStrokes(strokes: readonly Stroke[], metres: number): Float32Array<ArrayBuffer> {
	const { width, height, cell, margin } = STROKE_PICTURE;
	const pixels = new Float32Array(width * height * 4);
	const across = Math.ceil(metres / cell);
	const cells: Stroke[][] = Array.from({ length: across * across }, () => []);
	for (const stroke of strokes) {
		const { from, to, half } = stroke;
		// One with no length has no direction, and would be painted all over its cells.
		if (!(distance(from, to) > 1e-3)) continue;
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
	for (const [k, all] of cells.entries()) {
		// Where there are too many, it is paint that has to stay.
		const spare = all.length > MOST_STROKES ? all.filter(({ kind }) => kind !== undefined) : [];
		const less = new Set(spare.slice(0, all.length - MOST_STROKES));
		const here = all.filter((stroke) => !less.has(stroke));
		const count = Math.min(here.length, MOST_STROKES, Math.floor((width * height - next) / 2));
		pixels.set([next, count], k * 4);
		for (const { from, to, phase, often, half, painted, level, kind, tone, round } of here.slice(
			0,
			count,
		)) {
			// A phase can lose its whole marks, which keeps it exact.
			const start = tone ?? phase - Math.floor(phase);
			const code = Math.round(painted * 100) * 32 + STROKE_KINDS[kind ?? "paint"] * 4 + level;
			pixels.set([...from, ...to, start, round ?? often, half, code], next * 4);
			next += 2;
		}
	}
	return pixels;
}
