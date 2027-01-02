import type { WayRecord } from "../data/vectors.ts";
import type { FeatureStreamer } from "./feature-streamer.ts";
import type { Placed } from "./feature-index.ts";
import { trackPieces } from "./tracks.ts";
import {
	joinRoads,
	type Point,
	rankOf,
	type RoadDeck,
	type RoadInput,
	type RoadWay,
} from "./roads.ts";

/** Metres around a square that have to be loaded before its roads are known. */
const AROUND = 32;
/** Rank from which a road can have lines along it, so that all of it is wanted up to where it ends. */
const LINED = 3;

/** A way in metres on the national grid. */
interface Found extends RoadWay {
	bounds: [west: number, south: number, east: number, north: number];
}

/**
 * Whether a way is sealed, and in good repair. A world from before ways said
 * what they are made of has only their classes: its roads are taken to be
 * sealed, which the classes of the ground then have to bear out.
 */
export function madeOf({ ground, class: kind }: WayRecord): "good" | "worn" | undefined {
	if (ground === "tarmac") return "good";
	if (ground === "worn_tarmac") return "worn";
	if (ground !== null) return undefined;
	if (kind === "way.road.service") return "worn";
	return kind.startsWith("way.road.") ? "good" : undefined;
}

/** Whether a way is one that is not sealed, and that wheels or feet have worn. */
export function isTrack({ ground, class: kind, highway, tunnel }: WayRecord): boolean {
	if (tunnel || ground === null) return false;
	if (/^(chalk|grassy)_track$/.test(ground) || ground === "path") return true;
	// A path that is mapped as grass is as often no more than a line on the map.
	return ground === "grassland" && (!kind.startsWith("way.path") || highway === "bridleway");
}

function move(way: Found, easting: number, northing: number): RoadWay {
	const to = ([x, y]: Point): Point => [x - easting, y - northing];
	return { ...way, line: way.line.map(to), redBands: way.redBands?.map(to) ?? [] };
}

/** The ways of the chunks that are loaded, which are only put together again when those change. */
export class RoadWays {
	readonly #features: FeatureStreamer;
	#changes = -1;
	#ways: Found[] = [];
	#tracks: Found[] = [];
	#at = new Map<string, Found[]>();

	constructor(features: FeatureStreamer) {
		this.#features = features;
	}

	/** Goes up whenever there may be something new. */
	get changes(): number {
		return this.#features.vectors.changes;
	}

	/**
	 * The roads on a square of ground, with positions from its south-west corner,
	 * or `undefined` if it is not known yet what is there. Main roads come with what
	 * they go on into, as far as it is loaded, so that the marks along them are in
	 * the same places whichever square is asked for.
	 */
	around(easting: number, northing: number, size: number): RoadInput | undefined {
		const isNear = this.#settled(easting, northing, size);
		if (!isNear) return undefined;
		const { decks } = this.#features;
		const moved = (way: Found) => move(way, easting, northing);
		const chosen = new Set(this.#ways.filter(isNear));
		// A set that grows as it is gone through has what was added too.
		for (const way of chosen) {
			if (rankOf(way) < LINED) continue;
			for (const node of way.nodes) {
				if (node !== null) for (const other of this.#at.get(node)!) chosen.add(other);
			}
		}
		return {
			ways: [...chosen].map(moved),
			tracks: this.#tracks.filter(isNear).map(moved),
			decks: [...decks]
				.filter((deck) => deck.distanceTo(easting + size / 2, northing + size / 2) < size + AROUND)
				.map(({ record, i, j, columns, grid: lattice }): RoadDeck => ({
					carries: record.carries,
					x: lattice.toEasting(i) - easting,
					y: lattice.toNorthing(j) - northing,
					columns,
					open: record.open,
				})),
		};
	}

	/** The unsealed ways on a square of ground, for what grows there, or `undefined` if that is not known yet. */
	tracksOn(easting: number, northing: number, size: number): Float32Array<ArrayBuffer> | undefined {
		const isNear = this.#settled(easting, northing, size);
		if (!isNear) return undefined;
		const near = this.#tracks.filter(isNear).map((way) => move(way, easting, northing));
		return near.length > 0 ? trackPieces(joinRoads(near), size) : new Float32Array();
	}

	/** What tells the ways near a square of ground, once all that there are have loaded. */
	#settled(easting: number, northing: number, size: number) {
		const { vectors } = this.#features;
		const { grid } = vectors;
		const [west, south] = [easting - AROUND, northing - AROUND];
		const [east, north] = [easting + size + AROUND, northing + size + AROUND];
		const [first, last] = [grid.chunkAt(west, south), grid.chunkAt(east, north)];
		for (let y = first.y; y <= last.y; y++) {
			for (let x = first.x; x <= last.x; x++) {
				if (!vectors.settledAt(grid.toEasting(x, 1), grid.toNorthing(y, 1))) return undefined;
			}
		}
		this.#read();
		return ({ bounds: [w, s, e, n] }: Found) => w < east && s < north && e > west && n > south;
	}

	#read(): void {
		const { index, vectors } = this.#features;
		if (this.#changes === vectors.changes) return;
		this.#changes = vectors.changes;
		this.#ways = [];
		this.#tracks = [];
		this.#at = new Map();
		for (const { id, ways } of index) {
			const made = ways[0] && madeOf(ways[0].record);
			if (made) this.#ways.push(...this.#join(id, ways, made === "good"));
			else if (ways[0] && isTrack(ways[0].record)) {
				this.#tracks.push(...this.#join(id, ways, false));
			}
		}
		for (const way of this.#ways) {
			for (const node of new Set(way.nodes)) {
				if (node === null) continue;
				const here = this.#at.get(node);
				if (here) here.push(way);
				else this.#at.set(node, [way]);
			}
		}
	}

	/** One way for each run of pieces that are all loaded. */
	*#join(id: string, pieces: readonly Placed<WayRecord>[], good: boolean): Generator<Found> {
		const { grid } = this.#features.vectors;
		const runs: Placed<WayRecord>[][] = [];
		for (const piece of pieces) {
			const run = runs.at(-1);
			if (run && run.at(-1)!.record.part === piece.record.part - 1) run.push(piece);
			else runs.push([piece]);
		}
		for (const run of runs) {
			const line: [number, number][] = [];
			const nodes: (string | null)[] = [];
			for (const [n, { x, y, record }] of run.entries()) {
				for (const [k, [east, north]] of record.line.entries()) {
					const node = record.nodes[k] ?? null;
					// The point where a way is cut is in the pieces on both sides.
					if (n > 0 && k === 0) {
						nodes[nodes.length - 1] ??= node;
						continue;
					}
					line.push([grid.toEasting(x, east), grid.toNorthing(y, north)]);
					nodes.push(node);
				}
			}
			const { record } = run[0]!;
			const [xs, ys] = [line.map(([x]) => x), line.map(([, y]) => y)];
			yield {
				id,
				class: record.class,
				line,
				nodes,
				width: record.width / 100,
				good,
				reference: record.reference,
				highway: record.highway,
				oneWay: record.oneWay,
				lanes: record.lanes,
				laneMarkings: record.laneMarkings,
				sidewalk: record.sidewalk,
				speedLimit: record.speedLimit,
				roundabout: record.roundabout,
				centreLine: record.centreLine,
				surface: record.surface,
				ground: record.ground,
				redBands: run.flatMap(({ x, y, record: { redBands } }) =>
					redBands.map(([east, north]): Point => [
						grid.toEasting(x, east),
						grid.toNorthing(y, north),
					]),
				),
				minis: run.flatMap((piece) => piece.record.miniRoundabouts),
				marks: Object.assign({}, ...run.map((piece) => piece.record.marks)) as WayRecord["marks"],
				bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
			};
		}
	}
}
