import {
	deckAt,
	placeAt,
	type Point,
	type Road,
	type RoadDeck,
	type RoadWay,
	STREET,
} from "./roads.ts";

/** Metres from the edge of a road across its pavement. */
export const PAVEMENT = 1.7;
/** What a field has where no road is near, in metres. */
export const FAR = 9;

/** Radius of the corner where two roads meet, by the lesser of them: a street, or a way into a yard. */
const CORNERS = { street: 4, other: 2 } as const;
/** Furthest along a road from where its edge meets another's that the corner starts, in metres. */
const MOST_CORNER = 8;
/** Metres from where two roads meet within which the corner between them is rounded. */
const MEETING = 25;
/** Metres each way along a street that decide whether its pavement goes on, and how much must be built up. */
const LOOK = 12;
/** That share. */
const BUILT_UP = 0.6;
/** Metres of street that are too little to have a pavement, or to be without one between two. */
const LEAST_PAVEMENT = 18;
/**
 * Metres over which a pavement narrows where it ends beside a street that goes on, and how
 * wide it still is there, as a share. It ends square: samples a metre apart cannot hold a point.
 */
const TAPER = { over: 3, least: 0.6 } as const;
/** Metres from its end over which a pavement comes down to the road. */
const RAMP = 1.5;
/** Furthest beyond a straight pavement that it goes to keep its width around a corner, in metres. */
const TURN = 0.9;

export interface FieldInput {
	roads: readonly Road[];
	decks: readonly RoadDeck[];
	/** Samples along a side, and metres between them. Positions are from the south-west sample. */
	size: number;
	spacing: number;
	/** Whether there is a sealed way at a sample by the classes of the ground, south row first. */
	isSealed: (a: number, b: number) => boolean;
	/** Whether the ground at a sample is built up. */
	isBuiltUp: (a: number, b: number) => boolean;
	/** For the surface of a deck, and not for the ground. */
	onDeck?: boolean;
}

/** Where sealed roads are, from their own lines, for each sample of a square. */
export interface RoadField {
	size: number;
	/** Metres to the nearest edge of tarmac, pavements too: below 0 on it, and up to `FAR`. */
	edge: Float32Array<ArrayBuffer>;
	/** The same to the edge of where vehicles go. */
	carriageway: Float32Array<ArrayBuffer>;
	/** How far across the nearest road it is from its middle, as a share of half its width. */
	across: Float32Array<ArrayBuffer>;
	/** How far a pavement has come down to the road because it ends here, 0 to 1. */
	ending: Float32Array<ArrayBuffer>;
	/** Whether the nearest road is in good repair. */
	good: Uint8Array<ArrayBuffer>;
}

/** Which sides of a way have a pavement, from left to right along the way as it was drawn. */
export type Pavement = "yes" | "if built up" | "no";

/**
 * A road has the pavements that the map gives it, or that someone has seen. Where
 * nobody says, only a residential street in good repair can have them, or an A road
 * where the limit is 30 miles an hour, and only on a side that is built up. Smaller
 * main roads have seldom been seen to have any. Which side a street has one on is
 * not to be told from what is beside it: see `test/fixtures/pavement-checks.json`.
 */
export function pavementsOf(
	way: Pick<RoadWay, "sidewalk" | "class" | "speedLimit" | "highway" | "good">,
): [left: Pavement, right: Pavement] {
	const { sidewalk } = way;
	if (sidewalk !== null) {
		const has = (side: string) => (sidewalk === side || sidewalk === "both" ? "yes" : "no");
		return [has("left"), has("right")];
	}
	const isMain = way.highway === null || /^(trunk|primary)$/.test(way.highway);
	const inVillage = way.class === "way.road.major" && isMain && (way.speedLimit ?? 60) <= 30;
	return (way.highway === "residential" || inVillage) && way.good
		? ["if built up", "if built up"]
		: ["no", "no"];
}

/** Radius of the corner between two roads. */
export function cornerRadius(a: Pick<Road, "rank">, b: Pick<Road, "rank">): number {
	return Math.min(a.rank, b.rank) >= STREET ? CORNERS.street : CORNERS.other;
}

/**
 * Distance to the edge of two roads together, given the distance to each, with
 * the corner between them rounded to a radius. `facing` is the cosine of the
 * angle between the directions straight out from each. Where the roads meet at a
 * sharp angle the radius is less, so that the corner does not start more than
 * `MOST_CORNER` metres along them.
 */
export function roundedCorner(a: number, b: number, radius: number, facing = 0): number {
	const edge = Math.min(a, b);
	// The roads go on from each other, or are side by side, so there is no corner.
	if (Math.abs(facing) > 0.985) return edge;
	// The tangent of half the angle of the ground between the roads.
	const wedge = Math.sqrt((1 + facing) / (1 - facing));
	const r = Math.min(radius, MOST_CORNER * wedge);
	const [u, v] = [r - a, r - b];
	// Between the places where the corner leaves the edge of each road, the edge is part of a circle.
	if (u <= v * facing || v <= u * facing) return edge;
	const away = Math.sqrt((u * u + v * v - 2 * u * v * facing) / (1 - facing * facing));
	return Math.min(edge, r - away);
}

/** Calls `each` with every sample within reach of a line, and where it is from the line's start. */
function around(
	size: number,
	spacing: number,
	[x0, y0]: Point,
	[x1, y1]: Point,
	reach: number,
	each: (k: number, x: number, y: number) => void,
): void {
	const range = (p: number, q: number) => [
		Math.max(0, Math.ceil((Math.min(p, q) - reach) / spacing)),
		Math.min(size - 1, Math.floor((Math.max(p, q) + reach) / spacing)),
	];
	const [west, east] = range(x0, x1) as [number, number];
	const [south, north] = range(y0, y1) as [number, number];
	for (let b = south; b <= north; b++) {
		for (let a = west; a <= east; a++) {
			each(b * size + a, a * spacing - x0, b * spacing - y0);
		}
	}
}

/**
 * Works out how far each sample is from the edge of a sealed road, by the roads'
 * own lines and widths. A stretch counts only where the classes of the ground
 * have a sealed way along its middle too, so bridges and tunnels that leave no
 * mark on the ground are left out, and so is what a deck carries above it.
 */
export function buildRoadField(input: FieldInput): RoadField {
	const { roads, decks, size, spacing, isSealed, isBuiltUp, onDeck = false } = input;
	const count = size * size;
	const field = {
		size,
		edge: new Float32Array(count).fill(FAR),
		carriageway: new Float32Array(count).fill(FAR),
		across: new Float32Array(count).fill(1),
		ending: new Float32Array(count),
		good: new Uint8Array(count),
	};
	/** For the nearest two roads to each sample: the distance, that for rounding corners, and which. */
	const nearest = [0, 1].map(() => ({
		away: new Float32Array(count).fill(FAR),
		rounding: new Float32Array(count).fill(FAR),
		road: new Int16Array(count).fill(-1),
		east: new Float32Array(count),
		north: new Float32Array(count),
	})) as [Nearest, Nearest];
	const pavement = new Float32Array(count).fill(FAR);

	const inside = (n: number) => Math.min(size - 1, Math.max(0, Math.round(n / spacing)));
	const sealedAt = ([x, y]: Point) => {
		const [a, b] = [inside(x), inside(y)];
		for (let db = -1; db <= 1; db++) {
			for (let da = -1; da <= 1; da++) {
				const [i, j] = [a + da, b + db];
				if (i >= 0 && j >= 0 && i < size && j < size && isSealed(i, j)) return true;
			}
		}
		return false;
	};
	const metres = (size - 1) * spacing;
	const near = roads.map(({ bounds: [west, south, east, north], half }) => {
		const reach = half + FAR;
		return west < metres + reach && south < metres + reach && east > -reach && north > -reach;
	});

	for (const [index, road] of roads.entries()) {
		if (!near[index]) continue;
		const { line, along, ways, half } = road;
		const reach = half + FAR;
		for (let k = 1; k < line.length; k++) {
			const [from, to] = [line[k - 1]!, line[k]!];
			const length = along[k]! - along[k - 1]!;
			const [dx, dy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
			const { way } = ways[k - 1]!;
			const outside = (n: 0 | 1) =>
				Math.max(from[n], to[n]) < -reach || Math.min(from[n], to[n]) > metres + reach;
			if (outside(0) || outside(1)) continue;
			for (const [start, end] of runs(length, spacing, (at) => {
				const point: Point = [from[0] + dx * at, from[1] + dy * at];
				if (!onDeck && deckAt(decks, point, way.id, spacing) === "on") return false;
				return sealedAt(point);
			})) {
				const first: Point = [from[0] + dx * start, from[1] + dy * start];
				const last: Point = [from[0] + dx * end, from[1] + dy * end];
				around(size, spacing, first, last, reach, (sample, x, y) => {
					const t = x * dx + y * dy;
					const over = t - Math.min(end - start, Math.max(0, t));
					const side = y * dx - x * dy;
					const middle = Math.hypot(over, side);
					const away = middle - half;
					if (away >= FAR) return;
					// Beyond the end of a road there is nothing to round a corner with, or the far side of
					// the road that it meets would bulge.
					const at = along[k - 1]! + start + t;
					const short = Math.max(0, 2 - at, at - road.length + 2);
					const rounding = away + 2 * short;
					const east = (over * dx - side * dy) / (middle || 1);
					const north = (over * dy + side * dx) / (middle || 1);
					if (keep(nearest, sample, { road: index, away, rounding, east, north })) {
						field.good[sample] = way.good ? 1 : 0;
						field.across[sample] = Math.min(1, (away + half) / half);
					}
				});
			}
		}
		if (!onDeck) {
			layPavements(
				road,
				{ size, spacing, sealedAt, isBuiltUp, metres, inside },
				pavement,
				field.ending,
			);
		}
	}

	const meets = meetings(roads, near);
	const [first, second] = nearest;
	for (let k = 0; k < count; k++) {
		let away = first.away[k]!;
		let aroundCorner = false;
		const [a, b] = [first.road[k]!, second.road[k]!];
		const here = b < 0 ? undefined : meets.get(a * roads.length + b);
		const [x, y] = [(k % size) * spacing, Math.floor(k / size) * spacing];
		if (here?.some(([u, v]) => Math.hypot(x - u, y - v) < MEETING)) {
			const radius = cornerRadius(roads[a]!, roads[b]!);
			const facing = first.east[k]! * second.east[k]! + first.north[k]! * second.north[k]!;
			const corner = roundedCorner(first.rounding[k]!, second.rounding[k]!, radius, facing);
			aroundCorner = corner < away - 0.01 || corner < PAVEMENT;
			away = Math.min(away, corner);
		}
		field.carriageway[k] = away;
		field.edge[k] = Math.min(away, aroundCorner ? turned(away, pavement[k]!) : pavement[k]!);
	}
	for (const { mini } of roads) {
		if (!mini) continue;
		const { middle, reach } = mini;
		// It is tarmac all the way across.
		around(size, spacing, middle, middle, reach, (k, x, y) => {
			const away = Math.hypot(x, y) - reach;
			field.carriageway[k] = Math.min(field.carriageway[k]!, away);
			field.edge[k] = Math.min(field.edge[k]!, field.carriageway[k]!);
		});
	}
	return field;
}

/** Which side of a road it always turns to, as the ring of a roundabout does: 1 is the left of its line. */
export function insideOf({ line }: Road): 1 | -1 {
	let turned = 0;
	for (let k = 2; k < line.length; k++) {
		const [[x0, y0], [x1, y1], [x2, y2]] = [line[k - 2]!, line[k - 1]!, line[k]!];
		turned += (x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1);
	}
	return turned > 0 ? 1 : -1;
}

/**
 * Distance to the edge of a pavement near a corner, where the tarmac is this far
 * away and the pavements beside the two roads that far. The corner of the tarmac
 * cuts into where those would meet, so they go out as far as keeps their width.
 */
function turned(away: number, straight: number): number {
	return Math.min(straight, Math.max(away - PAVEMENT, straight - TURN));
}

interface Nearest {
	away: Float32Array;
	rounding: Float32Array;
	road: Int16Array;
	/** The direction straight out from the road. */
	east: Float32Array;
	north: Float32Array;
}

/** What a road is to a sample: how far its edge is, and the direction straight out from it. */
interface Reach {
	road: number;
	away: number;
	rounding: number;
	east: number;
	north: number;
}

/** Puts a road among the two nearest to a sample, and says whether it is the nearest at this place. */
function keep([first, second]: readonly [Nearest, Nearest], k: number, found: Reach): boolean {
	const { road, away, rounding } = found;
	const round = (to: Nearest, { rounding: value, east, north }: Omit<Reach, "road" | "away">) => {
		to.rounding[k] = value;
		to.east[k] = east;
		to.north[k] = north;
	};
	const copy = (to: Nearest, from: Nearest) => {
		to.away[k] = from.away[k]!;
		to.road[k] = from.road[k]!;
		round(to, { rounding: from.rounding[k]!, east: from.east[k]!, north: from.north[k]! });
	};
	if (first.road[k] === road) {
		if (rounding < first.rounding[k]!) round(first, found);
		if (away >= first.away[k]!) return false;
		first.away[k] = away;
		return true;
	}
	if (away < first.away[k]!) {
		// What was nearest is now second. If this road was second, that is where it comes from.
		const isSecond = second.road[k] === road && second.rounding[k]! < rounding;
		const before = {
			rounding: second.rounding[k]!,
			east: second.east[k]!,
			north: second.north[k]!,
		};
		copy(second, first);
		round(first, isSecond ? before : found);
		first.away[k] = away;
		first.road[k] = road;
		return true;
	}
	if (second.road[k] === road) {
		second.away[k] = Math.min(second.away[k]!, away);
		if (rounding < second.rounding[k]!) round(second, found);
	} else if (away < second.away[k]!) {
		second.away[k] = away;
		second.road[k] = road;
		round(second, found);
	}
	return false;
}

/** Stretches of a length, in steps of about `step`, along which something holds. */
export function runs(
	length: number,
	step: number,
	holds: (at: number) => boolean,
): [start: number, end: number][] {
	const count = Math.max(1, Math.ceil(length / step));
	const found: [number, number][] = [];
	for (let n = 0; n < count; n++) {
		const [start, end] = [(n / count) * length, ((n + 1) / count) * length];
		if (!holds((start + end) / 2)) continue;
		const before = found.at(-1);
		if (before && before[1] > start - 1e-6) before[1] = end;
		else found.push([start, end]);
	}
	return found;
}

/** Where each pair of roads have a node in common, both ways round. */
function meetings(roads: readonly Road[], near: readonly boolean[]): Map<number, Point[]> {
	const at = new Map<string, number[]>();
	const pairs = new Map<number, Point[]>();
	for (const [index, road] of roads.entries()) {
		if (!near[index]) continue;
		for (const { id, at: along } of road.nodes) {
			const here = at.get(id) ?? [];
			const { point } = placeAt(road, along);
			for (const other of here) {
				for (const pair of [index * roads.length + other, other * roads.length + index]) {
					pairs.set(pair, [...(pairs.get(pair) ?? []), point]);
				}
			}
			here.push(index);
			at.set(id, here);
		}
	}
	return pairs;
}

interface Street {
	size: number;
	spacing: number;
	metres: number;
	sealedAt: (point: Point) => boolean;
	isBuiltUp: (a: number, b: number) => boolean;
	inside: (n: number) => number;
}

/** Takes out short runs of some value from a list, other than at its ends. */
function without(values: Uint8Array, value: 0 | 1, least: number): void {
	for (let from = 0; from < values.length;) {
		let to = from;
		while (to < values.length && values[to] === values[from]) to++;
		const isInside = from > 0 && to < values.length;
		if (values[from] === value && isInside && to - from < least) values.fill(1 - value, from, to);
		from = to;
	}
}

/**
 * Adds the distance to the edge of each pavement of a road, and where it comes down at an end. They end square with
 * it at its ends and where the map has another way there, and otherwise narrow a
 * little first.
 */
function layPavements(
	road: Road,
	{ size, spacing, metres, sealedAt, isBuiltUp, inside }: Street,
	pavement: Float32Array,
	ending: Float32Array,
): void {
	if (road.ways.every(({ way }) => pavementsOf(way).every((side) => side === "no"))) return;
	const wide = road.half + PAVEMENT;
	const count = Math.max(1, Math.ceil(road.length / spacing));
	const step = road.length / count;
	for (const side of [1, -1] as const) {
		// Nobody walks round the island of a roundabout.
		if (road.ways[0]!.way.roundabout && side === insideOf(road)) continue;
		/** For each step, whether the map has a pavement here, and how built up the far side of one is. */
		const known = new Uint8Array(count);
		const built = new Float32Array(count + 1);
		for (let n = 0; n < count; n++) {
			const { point, direction, piece } = placeAt(road, (n + 0.5) * step);
			const { way, reversed } = road.ways[piece]!;
			const pavements = pavementsOf(way);
			const mine = pavements[(side === 1) === reversed ? 1 : 0];
			known[n] = mine === "no" ? 0 : mine === "yes" ? 2 : 1;
			let up = 0;
			if (mine === "if built up") {
				const out = side * (wide + 1);
				const x = inside(point[0] - direction[1] * out);
				up = isBuiltUp(x, inside(point[1] + direction[0] * out)) ? 1 : 0;
			}
			built[n + 1] = built[n]! + up;
		}
		const look = Math.round(LOOK / step);
		const has = (n: number) => {
			if (known[n] !== 1) return known[n] === 2;
			const [from, to] = [Math.max(0, n - look), Math.min(count, n + look + 1)];
			return built[to]! - built[from]! >= BUILT_UP * (to - from);
		};
		const laid = Uint8Array.from({ length: count }, (_, n) => (has(n) ? 1 : 0));
		// What the map says stands, however short it is.
		const guessed = known.some((each) => each === 1) && known.every((each) => each !== 2);
		if (guessed) {
			without(laid, 0, LEAST_PAVEMENT / step);
			without(laid, 1, LEAST_PAVEMENT / step);
		}
		/** How wide it is at each place between steps, as a share. */
		const width = new Float32Array(count + 1).fill(1);
		for (let n = 1; n < count; n++) {
			if (laid[n - 1] === laid[n] || known[n - 1] !== known[n]) continue;
			for (let k = 0; k * step < TAPER.over; k++) {
				const at = laid[n] === 1 ? n + k : n - k;
				const share = TAPER.least + ((1 - TAPER.least) * k * step) / TAPER.over;
				if (at >= 0 && at <= count) width[at] = Math.min(width[at]!, share);
			}
		}
		/** Metres along the road from its step to the nearest end of the pavement. */
		const toEnd = new Float32Array(count).fill(Infinity);
		for (let n = 0; n < count; n++) {
			const isFirst = n === 0 || !laid[n - 1];
			toEnd[n] = isFirst ? 0 : toEnd[n - 1]! + step;
		}
		for (let n = count - 1; n >= 0; n--) {
			const isLast = n === count - 1 || !laid[n + 1];
			toEnd[n] = Math.min(toEnd[n]!, isLast ? 0 : toEnd[n + 1]! + step);
		}
		for (let n = 0; n < count; n++) {
			if (!laid[n]) continue;
			const from = placeAt(road, n * step);
			const [x0, y0] = from.point;
			const off = (p: number) => p < -FAR - wide || p > metres + FAR + wide;
			if (off(x0) || off(y0)) continue;
			const to = placeAt(road, (n + 1) * step).point;
			if (!sealedAt([(x0 + to[0]) / 2, (y0 + to[1]) / 2])) continue;
			const length = Math.hypot(to[0] - x0, to[1] - y0) || 1;
			const [dx, dy] = [(to[0] - x0) / length, (to[1] - y0) / length];
			// Steps overlap a little, so that none shows on the outside of a bend.
			const more = [
				n > 0 && laid[n - 1] ? 0.5 : 0,
				n < count - 1 && laid[n + 1] ? 0.5 : 0,
			] as const;
			around(size, spacing, from.point, to, wide + 2.5, (k, x, y) => {
				const t = x * dx + y * dy;
				const out = (y * dx - x * dy) * side;
				const ends = Math.max(-more[0] - t, t - length - more[1]);
				const share = Math.min(1, Math.max(0, t / length));
				const reach = width[n]! + (width[n + 1]! - width[n]!) * share;
				const away = Math.max(out - road.half - PAVEMENT * reach, -out, ends);
				if (away >= pavement[k]!) return;
				pavement[k] = away;
				ending[k] = Math.max(0, 1 - toEnd[n]! / RAMP);
			});
		}
	}
}
