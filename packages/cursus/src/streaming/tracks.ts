import { type OpenRange, openRangeAt } from "./open-range.ts";
import { scatter, smoothScatter } from "./scatter.ts";
import { nearestOn, placeAt, type Point, type Road, type RoadWay } from "./roads.ts";

// What an unsealed way is like: nothing that is published says, beyond what it is surfaced with, so
// this is made up from that, from where it is, and from a repeatable hash of its identifier.

/** What vehicles, feet or hooves have made of a way, 0 to 1 each. */
export interface TrackLook {
	/** How much grass there is down the middle, or how faint the wheel lines are on a way through grass. */
	grassy: number;
	/** From clean white chalk to earth and stone that is trodden in. */
	earthy: number;
}

/** Metres from the middle of a track to where its wheels go. */
export const WHEELS = 0.85;
/** Half the width of a wheel line, in metres. */
export const WHEEL_LINE = 0.26;
/** Metres from the middle of a track that are told apart. */
export const TRACK_REACH = 4;
/** Metres from a track to which what it is like is known. */
const AROUND = 6;
/** Metres from where tracks meet within which there is less grass on them. */
const MEETING = 8;
/** Metres over which a track changes along its length, and by how much. */
const CHANGES = { over: 27, by: 0.55 } as const;

type TrackWay = Pick<RoadWay, "id" | "class" | "surface" | "ground">;

/** Whether a way is walked or ridden on in single file, and so has one line worn along it. */
const isPath = ({ class: kind }: Pick<RoadWay, "class">) => kind.startsWith("way.path");

/**
 * Whether a way goes through grass, with no surface of its own. That is what a path is
 * that is only walked, whatever the map says of its earth.
 */
export const isGrass = ({ ground, class: kind, surface }: TrackWay): boolean =>
	ground === "grassland" ||
	ground === "path" ||
	(isPath({ class: kind }) && /dirt|ground|earth|mud/.test(surface ?? ""));

/** What a way is like as a whole. `onRange` is whether it is on open range, where tanks go. */
export function trackLook(way: TrackWay, onRange: boolean): TrackLook {
	const seed = Number.parseInt(way.id.slice(-7), 16) || 0;
	const random = (salt: number) => scatter(seed, 0, 700 + salt);
	const some = ([low, high]: readonly [number, number], salt: number) =>
		low + (high - low) * random(salt);
	const look = ([grassy, earthy]: readonly (readonly [number, number])[]): TrackLook => ({
		grassy: some(grassy!, 1),
		earthy: some(earthy!, 2),
	});
	if (isPath(way) && isGrass(way)) {
		return look([
			[0.75, 1],
			[0.45, 0.85],
		]);
	}
	if (isGrass(way)) {
		return look([
			[0.25, 0.75],
			[0.3, 0.8],
		]);
	}
	if (way.ground === "grassy_track") {
		return look([
			[0.75, 1],
			[0.3, 0.75],
		]);
	}
	// A road into an estate or a yard, which someone has put stone on.
	const isMade = /gravel|compacted|paving|stone/.test(way.surface ?? "");
	if (isMade || way.class.startsWith("way.road.")) {
		return look([
			[0, 0.3],
			[0.45, 0.9],
		]);
	}
	if (/dirt|ground|earth|mud/.test(way.surface ?? "")) {
		return look([
			[0.2, 0.8],
			[0.6, 1],
		]);
	}
	if (onRange) {
		return look([
			[0, 0.15],
			[0, 0.3],
		]);
	}
	return look([
		[0.1, 0.95],
		[0.1, 0.7],
	]);
}

/**
 * The same at a place, in metres on the lattice, as no track is the same all along.
 * `open` is how far the place is on open range.
 */
export function lookAt(
	[off, on]: readonly [off: TrackLook, on: TrackLook],
	open: number,
	x: number,
	y: number,
): TrackLook {
	const grassy = off.grassy + (on.grassy - off.grassy) * open;
	const earthy = off.earthy + (on.earthy - off.earthy) * open;
	const change = (salt: number) =>
		(smoothScatter(x / CHANGES.over, y / CHANGES.over, salt) - 0.5) * CHANGES.by;
	const limit = (value: number) => Math.min(1, Math.max(0, value));
	// Where there is hardly any grass at all, it is because too much goes along it.
	const spread = Math.min(1, grassy * 3);
	return { grassy: limit(grassy + change(710) * spread), earthy: limit(earthy + change(711)) };
}

/** Where unsealed ways are by their own lines, for each sample of a square. */
export interface TrackField {
	/**
	 * Metres from the middle of the nearest, up to `TRACK_REACH`. For a path it is
	 * `WHEELS` more, which puts its one line where a track has those of its wheels. For
	 * one through grass it is less than that on its left and more on its right, as far as
	 * 0: a distance that turned back at the middle would not be there between samples.
	 */
	middle: Float32Array<ArrayBuffer>;
	grassy: Float32Array<ArrayBuffer>;
	earthy: Float32Array<ArrayBuffer>;
}

export interface TrackInput {
	/** From `joinRoads`, as sealed ones are. */
	tracks: readonly Road[];
	/** Samples along a side, and metres between them. */
	size: number;
	spacing: number;
	/** Lattice position of the south-west sample. */
	corner: readonly [i: number, j: number];
	range?: OpenRange | undefined;
}

/** The pieces of ways near a square, which starts at 0, 0. */
function* piecesNear(tracks: readonly Road[], metres: number, reach: number) {
	for (const { line, ways, bounds } of tracks) {
		const [west, south, east, north] = bounds;
		if (west > metres + reach || south > metres + reach || east < -reach || north < -reach)
			continue;
		for (const [k, { way }] of ways.entries()) {
			const [from, to] = [line[k]!, line[k + 1]!];
			const isOut = ([0, 1] as const).some(
				(axis) =>
					Math.max(from[axis], to[axis]) < -reach ||
					Math.min(from[axis], to[axis]) > metres + reach,
			);
			if (!isOut) yield { from, to, way };
		}
	}
}

/** What a way is like off the range and on it, by which a place on it is blended. */
function looksOf() {
	const known = new Map<string, readonly [off: TrackLook, on: TrackLook]>();
	return (way: RoadWay) => {
		const found = known.get(way.id) ?? ([trackLook(way, false), trackLook(way, true)] as const);
		known.set(way.id, found);
		return found;
	};
}

function toPiece([x0, y0]: Point, [x1, y1]: Point, x: number, y: number): number {
	const [dx, dy] = [x1 - x0, y1 - y0];
	const t = Math.min(1, Math.max(0, ((x - x0) * dx + (y - y0) * dy) / (dx * dx + dy * dy || 1)));
	return Math.hypot(x0 + dx * t - x, y0 + dy * t - y);
}

/**
 * Metres from a path through grass to which its line is drawn, and to which the distance
 * is less on its left. Beyond that it has to go back to what is there without a path, and
 * it passes the value of the line on the way, where nothing of that may show.
 */
const LINE = { shown: 1.6, left: 3.2 } as const;

/** What `TrackField.middle` is for a path through grass. */
function lineOf([x0, y0]: Point, [x1, y1]: Point, x: number, y: number, away: number): number {
	if (away > LINE.left) return TRACK_REACH;
	const isLeft = (x1 - x0) * (y - y0) - (y1 - y0) * (x - x0) > 0;
	return Math.max(0, WHEELS + (isLeft ? -away : away));
}

export function buildTrackField(input: TrackInput): TrackField {
	const { tracks, size, spacing, corner, range: open } = input;
	const count = size * size;
	const field = {
		middle: new Float32Array(count).fill(TRACK_REACH),
		grassy: new Float32Array(count),
		earthy: new Float32Array(count).fill(0.4),
	};
	const nearest = new Float32Array(count).fill(AROUND);
	const look = looksOf();
	const metres = (size - 1) * spacing;
	for (const { from, to, way } of piecesNear(tracks, metres, AROUND)) {
		const looks = look(way);
		const path = isPath(way);
		const range = (axis: 0 | 1) => [
			Math.max(0, Math.ceil((Math.min(from[axis], to[axis]) - AROUND) / spacing)),
			Math.min(size - 1, Math.floor((Math.max(from[axis], to[axis]) + AROUND) / spacing)),
		];
		const [west, east] = range(0) as [number, number];
		const [south, north] = range(1) as [number, number];
		for (let b = south; b <= north; b++) {
			for (let a = west; a <= east; a++) {
				const k = b * size + a;
				const away = toPiece(from, to, a * spacing, b * spacing);
				if (away >= nearest[k]!) continue;
				nearest[k] = away;
				const isLine = path && isGrass(way);
				field.middle[k] = isLine
					? lineOf(from, to, a * spacing, b * spacing, away)
					: Math.min(TRACK_REACH, away + (path ? WHEELS : 0));
				const [i, j] = [corner[0] + a, corner[1] + b];
				const here = lookAt(looks, openRangeAt(open, i, j), i * spacing, j * spacing);
				// Nobody leaves grass down the middle of a path, which is where they walk.
				field.grassy[k] = path && (!isLine || away > LINE.shown) ? 0 : here.grassy;
				field.earthy[k] = here.earthy;
			}
		}
	}
	// Where tracks meet, something goes over all of it.
	const met = new Map<string, Point>();
	const names = new Set<string>();
	for (const track of tracks) {
		for (const { id, at } of track.nodes) {
			if (names.has(id)) met.set(id, placeAt(track, at).point);
			names.add(id);
		}
	}
	for (const [x, y] of met.values()) {
		const range = (at: number) => [
			Math.max(0, Math.ceil((at - MEETING) / spacing)),
			Math.min(size - 1, Math.floor((at + MEETING) / spacing)),
		];
		const [west, east] = range(x) as [number, number];
		const [south, north] = range(y) as [number, number];
		for (let b = south; b <= north; b++) {
			for (let a = west; a <= east; a++) {
				const away = Math.hypot(a * spacing - x, b * spacing - y) / MEETING;
				field.grassy[b * size + a]! *= Math.min(1, Math.max(0, 2 * away - 1));
			}
		}
	}
	return field;
}

/** Numbers for each piece of `trackPieces`. */
export const PIECE = 8;

/**
 * Pieces of the unsealed ways near a square, for what grows on them: both ends in
 * metres from its corner, half the width, 1 for a path, and how much grass it has off
 * the range and on it, or -1 for a way that is all grass.
 */
export function trackPieces(tracks: readonly Road[], metres: number): Float32Array<ArrayBuffer> {
	const look = looksOf();
	const found: number[] = [];
	for (const { from, to, way } of piecesNear(tracks, metres, TRACK_REACH)) {
		const grassy = isGrass(way) ? [-1, -1] : look(way).map((each) => each.grassy);
		found.push(...from, ...to, way.width / 2, isPath(way) ? 1 : 0, ...grassy);
	}
	return new Float32Array(found);
}

/** What a place is to the ways near it: metres to the middle of the nearest, and that one's numbers. */
export function nearTrack(pieces: Float32Array, x: number, y: number) {
	let [away, at] = [TRACK_REACH, -1];
	for (let k = 0; k < pieces.length; k += PIECE) {
		const distance = toPiece([pieces[k]!, pieces[k + 1]!], [pieces[k + 2]!, pieces[k + 3]!], x, y);
		if (distance < away) [away, at] = [distance, k];
	}
	if (at < 0) return undefined;
	return {
		away,
		half: pieces[at + 4]!,
		/** How far it is in the line of a wheel, or of feet. */
		wheel: Math.abs(away - (pieces[at + 5]! > 0 ? 0 : WHEELS)) < WHEEL_LINE,
		isGrass: pieces[at + 6]! < 0,
		/** How much grass it has off the range, and on it. */
		grassy: [pieces[at + 6]!, pieces[at + 7]!] as const,
	};
}

/** Where an unsealed way comes out on to a road. */
export interface TrackMouth {
	road: Road;
	/** Metres along the road, and the side of it: 1 is the left of its line. */
	at: number;
	side: 1 | -1;
	/** Of the track. */
	way: RoadWay;
	/** Where it meets the edge of the road, and the way from there along the track. */
	edge: Point;
	direction: Point;
}

/** Finds where unsealed ways meet roads. */
export function trackMouths(roads: readonly Road[], tracks: readonly Road[]): TrackMouth[] {
	const at = new Map<string, { road: Road; at: number }[]>();
	for (const road of roads) {
		for (const node of road.nodes) {
			at.set(node.id, [...(at.get(node.id) ?? []), { road, at: node.at }]);
		}
	}
	const found: TrackMouth[] = [];
	for (const track of tracks) {
		for (const node of track.nodes) {
			// Of several roads there, it is the one that matters most that it comes out on.
			const here = [...(at.get(node.id) ?? [])].sort((a, b) => b.road.rank - a.road.rank)[0];
			if (!here) continue;
			const { road } = here;
			const place = placeAt(road, here.at);
			for (const away of [1, -1] as const) {
				const room = away === 1 ? track.length - node.at : node.at;
				if (room < road.half + 1) continue;
				let gone = road.half;
				while (
					gone < room &&
					nearestOn(road, placeAt(track, node.at + away * gone).point).away < road.half
				) {
					gone += 0.25;
				}
				if (gone >= room) continue;
				const edge = placeAt(track, node.at + away * gone);
				const direction: Point = [edge.direction[0] * away, edge.direction[1] * away];
				const across =
					place.direction[0] * (edge.point[1] - place.point[1]) -
					place.direction[1] * (edge.point[0] - place.point[0]);
				found.push({
					road,
					at: nearestOn(road, edge.point).at,
					side: across > 0 ? 1 : -1,
					way: track.ways[edge.piece]!.way,
					edge: edge.point,
					direction,
				});
			}
		}
	}
	return found;
}

/** How far a mouth opens to each side at the edge of the road, and how far back along the track, in metres. */
const SPLAY = { wide: 2.4, deep: 4.5 } as const;

/** Sine of the angle below which a track comes up to a road so sharply that there is no grass left between them. */
const SHARP = 0.6;

/**
 * Whether a place is where wheels cut the corner between a track and the road that it
 * meets, at some metres from the edge of the road.
 */
export function inSplay(mouth: TrackMouth, [x, y]: Point, fromRoad = 0): boolean {
	const { edge, direction, way, road, at } = mouth;
	const past = placeAt(road, at).direction;
	const angle = Math.abs(past[0] * direction[1] - past[1] * direction[0]);
	const [u, v] = [x - edge[0], y - edge[1]];
	const back = u * direction[0] + v * direction[1];
	const aside = Math.abs(v * direction[0] - u * direction[1]);
	const half = way.width / 2;
	if (angle < SHARP && fromRoad < 1.4 && back > -1 && back < SPLAY.deep * 2 && aside < half + 1.3) {
		return true;
	}
	// It does not go along the road for any further than the track is wide there.
	const along = Math.abs(u * past[0] + v * past[1]);
	if (along > half / Math.max(angle, 0.5) + SPLAY.wide * angle) return false;
	if (back < -SPLAY.wide || back > SPLAY.deep) return false;
	const open = SPLAY.wide * angle * (1 - Math.max(0, back) / SPLAY.deep) ** 2;
	return aside < half + open;
}
