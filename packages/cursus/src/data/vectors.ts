import { ChunkDecodeError, fullManifest } from "./chunks.ts";
import { fetchBlob, type LoadOptions, type World } from "./world.ts";

// Every number here is a whole number of centimetres. Positions are from the
// chunk's south-west corner (see `ChunkGrid`), and heights that are not of
// something above the ground are above Ordnance Datum Newlyn.

export type Position = [east: number, north: number];

export interface Polygon {
	/** Anticlockwise. The first point is not repeated at the end. */
	outer: Position[];
	/** Clockwise. */
	holes: Position[][];
}

export type Confidence = "surveyed" | "mapped" | "inferred" | "conjectural";
export type HeightSource = "measured" | "mapped" | "inferred" | "authored";

interface BaseRecord {
	/** Persistent feature ID, the same in every reconstruction that has the feature. */
	id: string;
	/** Which polygon of the feature this is, or which piece of a way, from 0. */
	part: number;
	class: string;
	name: string | null;
	/** Such as `intact` or `ruin`. */
	state: string;
	/** Which version of the feature this is. */
	version: string;
	confidence: Confidence;
	/** West, south, east and north. */
	bounds: [number, number, number, number];
}

/** One that is `conical` rises from every side of its outline to the middle. */
export type RoofForm = "flat" | "gabled" | "hipped" | "mono-pitch" | "conical";

/** The roof over a building, or over one of the parts that make it up. */
export interface RoofRecord {
	form: RoofForm;
	/**
	 * Tenths of a degree clockwise from north: the line of the ridge, which runs along the
	 * middle, or the way up a roof with one slope. It means nothing if the roof is flat.
	 */
	direction: number;
	/** Whether it slopes down to the start of the ridge, and to the end that `direction` points to. */
	hips: [start: boolean, end: boolean];
	/** Heights of its lowest and highest edges above `base`. They are the same if it is flat. */
	eaves: number;
	ridge: number;
	/** `inferred` if it goes by the part that this one is joined to. */
	source: HeightSource;
	/** Anticlockwise, or null if it covers the whole footprint. */
	outline: Position[] | null;
}

/** An entry on the National Heritage List for England. */
export interface Listing {
	/** Number of the entry. */
	entry: string;
	/** `I`, `II*` or `II`. */
	grade: string;
	/** What the list calls it, which need not be the name in its record. */
	name: string;
}

/** A footprint raised into a solid. It is whole in every chunk that it is in. */
export interface BuildingRecord extends BaseRecord {
	footprint: Polygon;
	/** Height of the ground under it. */
	base: number;
	/** Height of its top above `base`. */
	height: number;
	/** Height of its underside above `base`: 0 unless it is held up, as a lintel is. */
	minHeight: number;
	heightSource: HeightSource;
	/**
	 * Its roofs, which cover the footprint between them, the largest first. It is not known what
	 * its roof is like if there are none: it is level at `height`.
	 */
	roofs: RoofRecord[];
	/** What the map says that it is, such as `house` or `barn`, or null if only that it is a building. */
	type: string | null;
	/**
	 * What it is used for, such as `shop` or `barn`, or null if nothing says. A client must expect
	 * words that it does not know.
	 */
	use: string | null;
	/**
	 * `seen` is from looking at it, `mapped` from its own tags on the map, `point` from a place such
	 * as a shop that is mapped inside it, and `land` from what it stands in, such as a farmyard.
	 */
	useSource: "seen" | "mapped" | "point" | "land" | null;
	/** Tenths of a storey, if somebody has said: 15 is one, and rooms in the roof. */
	storeys: number | null;
	/** Whether it is a roof on posts without walls. `minHeight` is then the underside of its roof. */
	open: boolean;
	/**
	 * What its walls are made of, such as `brick`, and what covers its roof, such as `thatch`, if
	 * somebody has said. Most are null, and a client may choose. `seen` is from looking at the
	 * building, and `mapped` from a tag on the map.
	 */
	wall: string | null;
	wallSource: "seen" | "mapped" | null;
	/** Such as `white` or `cream` for render, and `red` or `buff` for brick, if somebody has said. */
	wallColour: string | null;
	/** What somebody saw on it, such as `porch`. Empty if nobody has looked, or saw nothing. */
	details: string[];
	cover: string | null;
	coverSource: "seen" | "mapped" | null;
	/**
	 * Null for a building that is not listed. Missing for a stone, and in a world
	 * from before it was said.
	 */
	listing?: Listing | null;
}

/** A stone, as a solid. The site that it is for has the same ID. */
export interface BlockRecord extends Omit<
	BuildingRecord,
	| "roofs"
	| "type"
	| "use"
	| "useSource"
	| "storeys"
	| "open"
	| "wall"
	| "wallSource"
	| "wallColour"
	| "details"
	| "cover"
	| "coverSource"
> {
	/** Such as `sarsen`, `bluestone` or `sandstone`, or null if it is not known. */
	material: string | null;
	/** Thousandths by which its top is smaller than its footprint, about the footprint's centroid. */
	taper: number;
	/** How far the middle of its top is east and north of the footprint's. */
	lean: Position;
	/**
	 * Thousandths of a metre that its top rises for each metre east and north.
	 * `height` is that of its highest corner.
	 */
	slope: Position;
}

/** A place of interest. It has either a point or an outline. */
export interface SiteRecord extends BaseRecord {
	point: Position | null;
	outline: Polygon | null;
}

/**
 * A piece of a way. Ways are cut at the edges of chunks: to join one up again,
 * put the pieces with its ID in order of `part`.
 */
export interface WayRecord extends BaseRecord {
	/** The centreline, with a height at each vertex, or null where there is no terrain. */
	line: [east: number, north: number, height: number | null][];
	/**
	 * For each vertex, the identifier of its node if the way ends there or meets
	 * another, and otherwise null. Ways join only where they have a node in common.
	 */
	nodes: (string | null)[];
	width: number;
	reference: string | null;
	surface: string | null;
	access: string | null;
	/** Which way traffic may go, along the whole way from part 0. */
	oneWay: "no" | "forward" | "backward";
	bridge: boolean;
	tunnel: boolean;
	/** Above 0 passes over what is on the ground, and below 0 passes under it. */
	layer: number;
	/** Name or variant of the ground class that it is made of, such as `worn_tarmac`, or null if the world is from before it was said. */
	ground: string | null;
	/** Type of road or path as the source has it, such as `tertiary`, or null if it is not known. */
	highway: string | null;
	/** How many lanes it has, both ways together, or null if it is not known. */
	lanes: number | null;
	/** False if the source says that no lines are painted on it. */
	laneMarkings: boolean;
	/** Which sides have a pavement, along the whole way from part 0, or null if it is not known. */
	sidewalk: "no" | "left" | "right" | "both" | null;
	/** In miles an hour, or null if it is not known. */
	speedLimit: number | null;
	roundabout: boolean;
	/** What is painted down the middle, if the source or someone who looked says, or null. */
	centreLine: "broken" | "double" | "hatched" | "none" | null;
	/** What is across an end of the way where it gives way, by the node there, if that is known. */
	marks: Record<string, WayMark>;
	/** Nodes on this piece that are mini-roundabouts, which are paint on a flat road, with no island. */
	miniRoundabouts: string[];
	/** Middles of the bands of red surfacing with bars across them on this piece, each in the lane that it is in. */
	redBands: Position[];
}

/** Two broken lines for giving way, one, a kerb laid flush and no paint, or nothing. */
export type WayMark = "double" | "single" | "kerb" | "none";

/**
 * A surface that carries ways over a gap in the ground, which is as it was
 * surveyed beneath. It is whole in every chunk that it is in. Its ID is that of
 * a way on it, and its `part` tells it from any others on that way. `Deck` reads it.
 */
export interface DeckRecord extends BaseRecord {
	/** It laps on to the road at each end, where the ground is the same surface. */
	outline: Polygon;
	/** Lattice position of the south-west sample. */
	origin: [i: number, j: number];
	/** Samples in a row. */
	columns: number;
	/**
	 * Heights as the manifest encodes those of the terrain, south row first. Each
	 * is the difference from the one before, starting from 0.
	 */
	heights: number[];
	/** For each sample, 1 if the ground is lower than the deck there, and otherwise 0. */
	open: number[];
	/** For each sample, the code of its ground class. */
	classes: number[];
	/** From the surface down to the underside. */
	thickness: number;
	/** IDs of the ways on it, and of those that pass beneath. */
	carries: string[];
	under: string[];
	heightSource: HeightSource;
}

/**
 * A stretch of a hedge, a fence or a wall with no gap in it: it has been opened
 * at gates and where ways go through. It is cut at the edges of chunks, as ways
 * are, but its pieces need not join up: a gap is where one ends.
 */
export interface BarrierRecord extends BaseRecord {
	/** Its middle, with the height of the ground at each vertex. None is over 4 m from the next. */
	line: [east: number, north: number, ground: number][];
	/** How high it is above the ground at each vertex. */
	heights: number[];
	/** How wide it is at each vertex. */
	widths: number[];
	/** What `heights` rest on. `confidence` is in its being there at all: hedges seen only in lidar are `inferred`. */
	heightSource: HeightSource;
	/**
	 * How a fence is made, such as `wire`, `mesh`, `rails`, `bars`, `boards` or `pickets`, or null if
	 * it is not known. Around a garden, also what a hedge is of, such as `privet`, that a wall is
	 * `banded`, and what sort of gate a `barrier.gate` is: `garden` or `field`.
	 */
	form: string | null;
	/** Such as `brick` or `wood`, or null if it is not known. */
	material: string | null;
	/** `garden` if it is at the edge of a building's plot and made up, or null. */
	kind: string | null;
}

/**
 * A single object that stands at a point, such as a gate, a guidepost or a pylon. It is in
 * the one chunk that its point is in.
 */
export interface ThingRecord extends BaseRecord {
	/** One word for what it is, such as `gate`. A client must expect words that it does not know. */
	class: string;
	e: number;
	n: number;
	/** Height of the ground under it. */
	ground: number;
	/**
	 * Tenths of a degree clockwise from north: the line that it is along, for what stands in a
	 * barrier or across a way, and otherwise the way that it looks. Null if nobody knows.
	 */
	facing: number | null;
	/** Above the ground, if somebody has said or the lidar shows it, and which of the two. */
	height: number | null;
	heightSource: HeightSource | null;
	/** What only some classes have, as the format says. Lengths are in centimetres. */
	attrs: Readonly<Record<string, unknown>>;
}

/**
 * The wires of some spans of an overhead line, one after the other. They are in the chunk that the
 * middle of each span is in, whole, so they can reach a few hundred metres out of it.
 */
export interface WireRecord extends BaseRecord {
	/** `wire.bare`, or `wire.cable` for wires that are twisted together in one black cable. */
	class: string;
	/** What carries them: `400`, `132`, `33x2`, `33`, `11`, `11x2wire` or `low`. A client must expect others. */
	layout: string;
	/** How far to the right of a support each wire is held, going along the line, and how far below its top. */
	strands: [across: number, below: number][];
	/** Length of the insulators that hang from there, or less than 0 where the wire stands on them. */
	string: number;
	/** How many wires each strand is of, side by side. */
	bundle: number;
	/** Of a wire, in millimetres. */
	radius: number;
	/**
	 * For each support: where it is, the height that `strands` are below, tenths of a degree clockwise
	 * from north that the line goes there, 1 if the line pulls on it, so that its insulators lie along the
	 * wires, and how far that height is above the ground.
	 */
	ends: (readonly [
		east: number,
		north: number,
		level: number,
		facing: number,
		pulls: number,
		rise: number,
	])[];
	/** For each span, how far the middle of a wire is below the straight line between its ends. */
	sags: number[];
}

/** Ground that goes with a building and is no road: a yard, a drive, a path, or a bed of flowers. It is whole in every chunk that it is in. */
export interface YardRecord {
	id: string;
	part: number;
	/** `yard.` and then `tarmac`, `concrete`, `gravel`, `paving` or `bed`. */
	class: string;
	/** ID of the building that it goes with, or null. */
	building: string | null;
	/** What says so: `seen` in a photograph, `mapped`, `measured` in lidar, or `inferred`. */
	source: string;
	confidence: Confidence;
	bounds: [number, number, number, number];
	outline: Polygon;
}

/**
 * A stretch of a river, a stream or a pond, as the samples of the lattice that are
 * water or next to it. It is level from side to side, and a river falls all the way
 * along. Neighbouring chunks both have the samples on the edge between them.
 */
export interface WaterRecord {
	id: string;
	part: number;
	/** `water.` and then the source's word for it, such as `water.river` or `water.pond`. */
	class: string;
	name: string | null;
	/** Whether it runs, and whether it does so all year: a `seasonal` one is dry by late summer. */
	flow: "still" | "steady" | "seasonal";
	bounds: [number, number, number, number];
	/** Where its samples are, in samples from the chunk's corner: a row, the first in it, and how many. */
	runs: [row: number, first: number, count: number][];
	/** Height of the surface at each sample, as `DeckRecord.heights` has those of a deck. */
	levels: number[];
	/** How deep it is at each, or 0 for one on the bank. */
	depths: number[];
	/** Which way it runs at each, in steps of 2 degrees clockwise from north, as the difference from the one before. Empty if it is still. */
	headings: number[];
}

export type VectorRecord =
	| BuildingRecord
	| BlockRecord
	| SiteRecord
	| WayRecord
	| BarrierRecord
	| ThingRecord;

/** The features in a chunk. Each list is in order of ID and then part. */
export interface VectorChunk {
	/** Empty for a chunk from before there were any, or that has none. */
	barriers: BarrierRecord[];
	blocks: BlockRecord[];
	buildings: BuildingRecord[];
	/** Empty for a chunk from before there were any, or that has none. */
	decks: DeckRecord[];
	sites: SiteRecord[];
	/** Empty for a chunk from before there were any, or that has none. */
	things: ThingRecord[];
	/** Whether the world says what things there are. One that does not has gaps where its gates are, and no more. */
	hasThings: boolean;
	/** Empty for a chunk from before there were any, or that has none. */
	wires: WireRecord[];
	/** Empty for a chunk from before there were any, or that has none. */
	waters: WaterRecord[];
	ways: WayRecord[];
	/** Empty for a chunk from before there were any, or that has none. */
	yards: YardRecord[];
}

const KINDS = ["blocks", "buildings", "sites", "ways"] as const;

// Fields that only some records have, by kind.
const FIELDS = {
	blocks: ["footprint", "base", "height", "heightSource"],
	buildings: ["footprint", "base", "height", "heightSource"],
	sites: ["point", "outline"],
	ways: ["line", "nodes", "width", "oneWay", "bridge", "tunnel", "layer"],
} as const satisfies Record<(typeof KINDS)[number], readonly string[]>;
const DECK_FIELDS = ["outline", "origin", "columns", "thickness", "carries", "under"];
const WATER_FIELDS = [
	"id",
	"part",
	"class",
	"name",
	"flow",
	"bounds",
	"runs",
	"levels",
	"depths",
	"headings",
];
const YARD_FIELDS = ["id", "part", "class", "bounds", "outline"];
const THING_FIELDS = ["id", "class", "e", "n", "ground"];
const WIRE_FIELDS = ["id", "class", "strands", "string", "bundle", "radius", "ends", "sags"];
const BARRIER_FIELDS = ["line", "heights", "widths", "heightSource"];
/** Lists that a deck has an entry in for each of its samples. */
const DECK_SAMPLES = ["heights", "open", "classes"] as const;
const COMMON = ["id", "part", "class", "name", "state", "version", "confidence", "bounds"];

function parseJson(buffer: ArrayBuffer, what: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder().decode(buffer));
	} catch (cause) {
		throw new ChunkDecodeError(
			`${what} is not JSON. The server may be missing the "Content-Encoding: br" header.`,
			{ cause },
		);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new ChunkDecodeError(`${what} must be a JSON object`);
	}
	return value as Record<string, unknown>;
}

function checkRecords(
	chunk: Record<string, unknown>,
	kind: string,
	fields: readonly string[],
	common: readonly string[] = COMMON,
): void {
	const records = chunk[kind];
	if (!Array.isArray(records)) {
		throw new ChunkDecodeError(`A vector chunk must have a list of ${kind}`);
	}
	for (const record of records as Record<string, unknown>[]) {
		for (const field of [...common, ...fields]) {
			if (record[field] === undefined) {
				throw new ChunkDecodeError(`A record in ${kind} has no "${field}"`);
			}
		}
	}
}

/**
 * Decodes the uncompressed bytes of a vector chunk. Blobs are named by the hash
 * of their contents, so this checks that each record has the fields of its
 * kind, which a client of another version might not expect, but not every value.
 * Solids from before there was a `minHeight` all stand on the ground, and the
 * material of blocks from before there was a `material` is not known. Blocks
 * with no `taper`, `lean` or `slope` are their footprints raised straight up, and
 * so are buildings with no `roofs`. Ways from before there was a `ground`, a
 * `highway` and the fields after them say nothing of those. Only chunks with decks,
 * barriers, water, yards or wires have a list of them. What a thing does not say of itself goes without saying.
 */
export function decodeVectors(buffer: ArrayBuffer): VectorChunk {
	const chunk = parseJson(buffer, "A vector chunk");
	for (const kind of KINDS) {
		checkRecords(chunk, kind, FIELDS[kind]);
	}
	chunk.decks ??= [];
	checkRecords(chunk, "decks", DECK_FIELDS);
	chunk.barriers ??= [];
	checkRecords(chunk, "barriers", BARRIER_FIELDS);
	chunk.waters ??= [];
	checkRecords(chunk, "waters", WATER_FIELDS, []);
	chunk.yards ??= [];
	checkRecords(chunk, "yards", YARD_FIELDS, []);
	chunk.hasThings = chunk.things !== undefined;
	chunk.things ??= [];
	checkRecords(chunk, "things", THING_FIELDS, []);
	chunk.wires ??= [];
	checkRecords(chunk, "wires", WIRE_FIELDS, []);
	const decoded = chunk as unknown as VectorChunk;
	for (const thing of decoded.things) {
		thing.part ??= 0;
		thing.name ??= null;
		thing.state ??= "intact";
		thing.version ??= "observed";
		thing.confidence ??= "mapped";
		thing.bounds ??= [thing.e, thing.n, thing.e, thing.n];
		thing.facing ??= null;
		thing.height ??= null;
		thing.heightSource ??= null;
		thing.attrs ??= {};
	}
	for (const { id, runs, levels, depths, headings } of decoded.waters) {
		const samples = runs.reduce((total, [, , count]) => total + count, 0);
		const whole = levels.length === samples && depths.length === samples;
		if (!whole || (headings.length !== 0 && headings.length !== samples)) {
			throw new ChunkDecodeError(`The samples of the water ${id} do not fill its rows`);
		}
	}
	for (const barrier of decoded.barriers) {
		const { line, heights, widths } = barrier;
		if (heights.length !== line.length || widths.length !== line.length || line.length < 2) {
			throw new ChunkDecodeError(`The barrier ${barrier.id} does not have a size at each vertex`);
		}
		barrier.form ??= null;
		barrier.material ??= null;
		barrier.kind ??= null;
	}
	for (const deck of decoded.decks) {
		const samples = deck.heights?.length;
		const whole = samples % deck.columns === 0 && deck.columns >= 2 && samples >= 2 * deck.columns;
		if (!whole || DECK_SAMPLES.some((list) => deck[list]?.length !== samples)) {
			throw new ChunkDecodeError(`The samples of the deck ${deck.id} do not make whole rows`);
		}
	}
	for (const solids of [decoded.blocks, decoded.buildings]) {
		for (const solid of solids) solid.minHeight ??= 0;
	}
	for (const way of decoded.ways) {
		way.ground ??= null;
		way.highway ??= null;
		way.lanes ??= null;
		way.laneMarkings ??= true;
		way.sidewalk ??= null;
		way.speedLimit ??= null;
		way.roundabout ??= false;
		way.centreLine ??= null;
		way.marks ??= {};
		way.miniRoundabouts ??= [];
		way.redBands ??= [];
	}
	for (const building of decoded.buildings) {
		building.roofs ??= [];
		building.type ??= null;
		building.use ??= null;
		building.useSource ??= null;
		building.storeys ??= null;
		building.open ??= false;
		building.wall ??= null;
		building.wallSource ??= null;
		building.wallColour ??= null;
		building.details ??= [];
		building.cover ??= null;
		building.coverSource ??= null;
	}
	for (const block of decoded.blocks) {
		block.material ??= null;
		block.taper ??= 0;
		block.lean ??= [0, 0];
		block.slope ??= [0, 0];
	}
	return decoded;
}

/** Downloads the features of a chunk, or gives `undefined` if it has none. */
export async function loadVectorChunk(
	world: World,
	x: number,
	y: number,
	options: LoadOptions = {},
): Promise<VectorChunk | undefined> {
	const layer = fullManifest(world)?.vectors;
	const hash = layer?.chunks[`${x},${y}`];
	if (!layer || hash === undefined) return undefined;
	return decodeVectors(await fetchBlob(world, hash, layer.blobSuffix, options));
}

/** What became of a feature ID that is no longer used. */
export interface Redirect {
	/**
	 * `continues` is the same feature under another ID, `merged` is now part of
	 * another, `split` is now several, and `gone` is nothing.
	 */
	fate: "continues" | "merged" | "split" | "gone";
	/** IDs that it went into, which may be retired themselves. */
	into: string[];
}

const FATES: readonly unknown[] = ["continues", "merged", "split", "gone"];

/**
 * Downloads the table of retired feature IDs, for reading old saves. What to do
 * with saved state is up to the game. It is empty for a world with only terrain.
 */
export async function loadRedirects(
	world: World,
	options: LoadOptions = {},
): Promise<Map<string, Redirect>> {
	const layer = fullManifest(world)?.redirects;
	if (!layer) return new Map();
	const buffer = await fetchBlob(world, layer.hash, layer.blobSuffix, options);
	const table = parseJson(buffer, "The table of redirects") as Record<string, Redirect>;
	for (const [id, redirect] of Object.entries(table)) {
		if (!FATES.includes(redirect.fate) || !Array.isArray(redirect.into)) {
			throw new ChunkDecodeError(`The redirect of ${id} is not valid`);
		}
	}
	return new Map(Object.entries(table));
}
