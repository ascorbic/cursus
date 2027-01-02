import type { ChunkGrid } from "../data/chunks.ts";
import type {
	BarrierRecord,
	BuildingRecord,
	Confidence,
	Listing,
	SiteRecord,
	ThingRecord,
	VectorChunk,
	VectorRecord,
	WayRecord,
} from "../data/vectors.ts";
import { polygonArea, polygonDistance, segmentDistance } from "./polygon.ts";

export type FeatureKind = "building" | "stone" | "site" | "way" | "barrier" | "thing";

/** A record, and the chunk that its positions are relative to. */
export interface Placed<R extends VectorRecord = VectorRecord> {
	readonly x: number;
	readonly y: number;
	readonly record: R;
}

/** A feature put together from the chunks that are loaded. */
export interface Feature {
	readonly id: string;
	/** A stone is both a site and a block; it counts as a stone. */
	readonly kind: FeatureKind;
	readonly class: string;
	readonly name: string | null;
	readonly state: string;
	readonly version: string;
	readonly confidence: Confidence;
	/** Its entry on the National Heritage List, if it is a listed building. */
	readonly listing: Listing | null;
	/** Each polygon once, in order of part. */
	readonly solids: readonly Placed<BuildingRecord>[];
	readonly sites: readonly Placed<SiteRecord>[];
	/** Pieces of a way in order of part. Those in chunks that are not loaded are missing. */
	readonly ways: readonly Placed<WayRecord>[];
	/** Stretches of a hedge, a fence or a wall, in the same way. */
	readonly barriers: readonly Placed<BarrierRecord>[];
	/** One at most. */
	readonly things: readonly Placed<ThingRecord>[];
}

/** A stretch of a way, in world coordinates: metres east, north and above datum. */
export type WayLine = [easting: number, northing: number, height: number | null][];

type List = "solids" | "sites" | "ways" | "barriers" | "things";

interface Entry {
	id: string;
	/** The same record from each chunk that has it, by part. */
	copies: Record<List, Map<number, Placed[]>>;
	/** Built when asked for, and dropped when a chunk comes or goes. */
	feature: Feature | undefined;
	/** Whether its solids are buildings and not blocks. */
	building: boolean;
}

const LISTS = [
	["buildings", "solids"],
	["blocks", "solids"],
	["sites", "sites"],
	["ways", "ways"],
	["barriers", "barriers"],
	["things", "things"],
] as const;

/**
 * The features in the loaded chunks, by ID. A feature that is in several
 * chunks is one feature here, whichever of them come and go.
 */
export class FeatureIndex {
	readonly grid: ChunkGrid;
	readonly #entries = new Map<string, Entry>();

	constructor(grid: ChunkGrid) {
		this.grid = grid;
	}

	/** How many features there are. */
	get size(): number {
		return this.#entries.size;
	}

	add(x: number, y: number, chunk: VectorChunk): void {
		for (const [from, to] of LISTS) {
			for (const record of chunk[from]) {
				let entry = this.#entries.get(record.id);
				if (!entry) {
					const copies = {
						solids: new Map(),
						sites: new Map(),
						ways: new Map(),
						barriers: new Map(),
						things: new Map(),
					};
					entry = { id: record.id, copies, feature: undefined, building: false };
					this.#entries.set(record.id, entry);
				}
				entry.feature = undefined;
				if (from === "buildings") entry.building = true;
				const placed: Placed = { x, y, record };
				const same = entry.copies[to].get(record.part);
				if (same) same.push(placed);
				else entry.copies[to].set(record.part, [placed]);
			}
		}
	}

	remove(x: number, y: number, chunk: VectorChunk): void {
		for (const [from, to] of LISTS) {
			for (const record of chunk[from]) {
				const entry = this.#entries.get(record.id);
				if (!entry) continue;
				entry.feature = undefined;
				const copies = entry.copies[to];
				const left = copies.get(record.part)?.filter((copy) => copy.x !== x || copy.y !== y);
				if (left && left.length > 0) copies.set(record.part, left);
				else copies.delete(record.part);
				const used = Object.values(entry.copies).some((each) => each.size > 0);
				if (!used) this.#entries.delete(record.id);
			}
		}
	}

	get(id: string): Feature | undefined {
		const entry = this.#entries.get(id);
		if (!entry) return undefined;
		entry.feature ??= assemble(entry);
		return entry.feature;
	}

	/** Every feature, in no particular order. */
	*[Symbol.iterator](): Generator<Feature> {
		for (const id of this.#entries.keys()) yield this.get(id)!;
	}

	/**
	 * Joins the pieces of a way up again. There is one line if every piece
	 * between the first and the last is loaded, and otherwise one for each run.
	 */
	wayLines(feature: Feature): WayLine[] {
		const lines: WayLine[] = [];
		let before: number | undefined;
		for (const { x, y, record } of feature.ways) {
			const points = record.line.map(([east, north, height]): WayLine[number] => [
				this.grid.toEasting(x, east),
				this.grid.toNorthing(y, north),
				height === null ? null : height / 100,
			]);
			// The point where a way is cut is in the pieces on both sides.
			if (before === record.part - 1) lines.at(-1)!.push(...points.slice(1));
			else lines.push(points);
			before = record.part;
		}
		return lines;
	}

	/** Metres on the level from a position to the nearest part of a feature: 0 on or in it. */
	distanceTo(feature: Feature, easting: number, northing: number): number {
		let nearest = Infinity;
		const each = (placed: Placed, measure: (east: number, north: number) => number) => {
			const east = (easting - this.grid.toEasting(placed.x, 0)) * 100;
			const north = (northing - this.grid.toNorthing(placed.y, 0)) * 100;
			nearest = Math.min(nearest, measure(east, north) / 100);
		};
		for (const solid of feature.solids) {
			each(solid, (east, north) => polygonDistance(solid.record.footprint, east, north));
		}
		for (const site of feature.sites) {
			each(site, (east, north) => siteDistance(site.record, east, north));
		}
		for (const way of feature.ways) {
			each(way, (east, north) => Math.max(0, wayDistance(way.record, east, north)));
		}
		for (const barrier of feature.barriers) {
			each(barrier, (east, north) => barrierDistance(barrier.record, east, north));
		}
		for (const thing of feature.things) {
			const { e, n } = thing.record;
			each(thing, (east, north) => Math.hypot(e - east, n - north));
		}
		return nearest;
	}
}

/** Centimetres from a position in a site's chunk to the site: 0 inside it. */
export function siteDistance(site: SiteRecord, east: number, north: number): number {
	if (site.outline) return polygonDistance(site.outline, east, north);
	return site.point ? Math.hypot(site.point[0] - east, site.point[1] - north) : Infinity;
}

/** Centimetres from a position in a way's chunk to the way's edge: negative on it. */
export function wayDistance({ line, width }: WayRecord, east: number, north: number): number {
	let nearest = Infinity;
	for (let k = 1; k < line.length; k++) {
		const [x0, y0] = line[k - 1]!;
		const [x1, y1] = line[k]!;
		nearest = Math.min(nearest, segmentDistance(east, north, x0, y0, x1, y1));
	}
	return nearest - width / 2;
}

/** Centimetres from a position in a barrier's chunk to the barrier: 0 on it. */
export function barrierDistance(
	{ line, widths }: BarrierRecord,
	east: number,
	north: number,
): number {
	let nearest = Infinity;
	for (let k = 1; k < line.length; k++) {
		const [x0, y0] = line[k - 1]!;
		const [x1, y1] = line[k]!;
		const half = Math.max(widths[k - 1]!, widths[k]!) / 2;
		nearest = Math.min(nearest, segmentDistance(east, north, x0, y0, x1, y1) - half);
	}
	return Math.max(0, nearest);
}

/** Square centimetres inside a site's outline, or 0 if it is a point. */
export function siteArea(site: SiteRecord): number {
	return site.outline ? polygonArea(site.outline) : 0;
}

function assemble({ id, copies, building }: Entry): Feature {
	const inOrder = <R extends VectorRecord>(list: List) =>
		[...copies[list].entries()].sort(([a], [b]) => a - b).map(([, [first]]) => first as Placed<R>);
	const solids = inOrder<BuildingRecord>("solids");
	const sites = inOrder<SiteRecord>("sites");
	const ways = inOrder<WayRecord>("ways");
	const barriers = inOrder<BarrierRecord>("barriers");
	const things = inOrder<ThingRecord>("things");
	const { record } = (solids[0] ?? sites[0] ?? ways[0] ?? barriers[0] ?? things[0])!;
	const kind = (): FeatureKind => {
		if (solids.length > 0) return building ? "building" : "stone";
		if (sites.length > 0) return "site";
		if (ways.length > 0) return "way";
		return barriers.length > 0 ? "barrier" : "thing";
	};
	return {
		id,
		kind: kind(),
		class: record.class,
		name: record.name,
		state: record.state,
		version: record.version,
		confidence: record.confidence,
		listing: solids[0]?.record.listing ?? null,
		solids,
		sites,
		ways,
		barriers,
		things,
	};
}
