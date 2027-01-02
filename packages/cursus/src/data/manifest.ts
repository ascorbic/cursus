/**
 * How the bytes of a height tile are arranged, before compression. Worlds
 * published before `uint16-delta-planes` existed have `uint16-le`.
 */
export type HeightEncoding = (typeof HEIGHT_ENCODINGS)[number];

const HEIGHT_ENCODINGS = ["uint16-le", "uint16-delta-planes"] as const;

/** Heights of one file of the backdrop. */
interface BackdropHeights {
	/** Metres between heights along the edge of the lattice. */
	spacing: number;
	scale: number;
	offset: number;
	hash: string;
}

/** One grid of ground classes of the land beyond a world. Each row runs from west to east, the south one first. */
export interface BackdropGrid {
	/** Metres between samples. */
	spacing: number;
	/** Metres from the world's first sample to the grid's, both eastwards and northwards. */
	start: number;
	columns: number;
	rows: number;
	hash: string;
}

/** Land beyond a world's edge. See "Backdrop" in docs/formats/terrain.md. */
export interface BackdropLayer {
	/**
	 * The edge that it is around, as a rectangle of the lattice: its first sample, and how many
	 * intervals it is across. Without one it is the whole lattice.
	 */
	frame?: { west: number; south: number; width: number; height: number };
	/** What the land is covered with: `near` is finer, and by the edge, and `far` is all of it. */
	ground?: { blobSuffix: string; near: BackdropGrid; far: BackdropGrid };
	/** Roads, railways and rivers that run on over the land. */
	lines?: { blobSuffix: string; hash: string };
	encoding: HeightEncoding;
	blobSuffix: string;
	/** The published heights along the edge of the lattice. */
	edge: BackdropHeights;
	/** Rows of heights at a distance from the edge in metres: inside it if negative. */
	land: BackdropHeights & { rows: number[] };
}

/** What every version of the Cursus world manifest has. See docs/formats/terrain.md. */
interface BaseManifest {
	format: "cursus-world";
	game: string;
	style: string;
	reconstruction: string;
	crs: string;
	verticalDatum: string;
	lattice: {
		originE: number;
		originN: number;
		spacing: number;
		width: number;
		height: number;
	};
	heights: {
		tileIntervals: number;
		apron: number;
		levels: number;
		encoding: HeightEncoding;
		scale: number;
		offset: number;
		noData: number;
		rowOrder: "south-to-north";
		blobSuffix: string;
		/** Level, then `"x,y"`, to the hash that names the tile's blob. */
		tiles: Record<string, Record<string, string>>;
	};
	/** Worlds need not have one. */
	backdrop?: BackdropLayer;
}

/** Version 0: bare terrain. */
export interface WorldManifestV0 extends BaseManifest {
	version: 0;
}

/** A ground class, as the manifest's table describes it. */
export interface GroundClass {
	/** Several codes can have one name, if they are sorts of the same thing. */
	name: string;
	/** Which sort of `name` this is, such as `worn_tarmac` of `tarmac`, for a client that knows of it. */
	variant?: string;
	/** Which class wins where two cover as much of a coarse sample: the higher. */
	priority: number;
	/** Whether it has a surface of its own over the ground, in the vector chunks, as water can. */
	surface?: boolean;
}

/** A layer stored in square chunks. */
export interface ChunkedLayer {
	chunkLevel: number;
	/** Side of a chunk in metres. */
	chunkSize: number;
	/** South-west corner of chunk `(0, 0)`. */
	originE: number;
	originN: number;
	/** Positions in a chunk are whole centimetres from its south-west corner. */
	coordinateUnit: "cm";
	blobSuffix: string;
	/** `"x,y"` to the hash that names the chunk's blob. A chunk with nothing in it is left out. */
	chunks: Record<string, string>;
}

/** What is known of a tree in a wood, and how sure it is. See "Kinds of tree" in docs/formats/world.md. */
export interface TreeKind {
	/**
	 * `evergreen`, `deciduous`, or `mixed` for a tree that could be either. There
	 * may be more of them in time.
	 */
	habit: string;
	/** `surveyed`, `mapped`, `inferred` or `conjectural`. */
	habitConfidence: string;
	/** An English name, such as `beech`. There may be more of them in time. */
	genus?: string;
	genusConfidence?: string;
}

/** Kinds of tree by their code in `TreeChunk.kind`, where 0 is none. */
export type TreeKinds = Readonly<Record<number, TreeKind>>;

/** Version 1: terrain with ground classes, features and trees. See docs/formats/world.md. */
export interface WorldManifestV1 extends BaseManifest {
	version: 1;
	classes: {
		tileIntervals: number;
		apron: number;
		levels: number;
		encoding: "uint8";
		noData: number;
		rowOrder: "south-to-north";
		blobSuffix: string;
		/** Class code to what it means. */
		table: Record<string, GroundClass>;
		/** Level, then `"x,y"`, to the hash that names the tile's blob. */
		tiles: Record<string, Record<string, string>>;
	};
	vectors: ChunkedLayer & { encoding: "json" };
	trees: ChunkedLayer & { encoding: "binary-le"; recordBytes: 16; kinds?: TreeKinds };
	/** The table of retired feature IDs. */
	redirects: { blobSuffix: string; hash: string };
	/** The names of places. Worlds need not have any. */
	places?: { blobSuffix: string; hash: string };
}

/** A manifest of any version that this client reads. */
export type WorldManifest = WorldManifestV0 | WorldManifestV1;

export class ManifestError extends Error {
	override name = "ManifestError";
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(parent: Json, key: string): Json {
	const value = parent[key];
	if (!isObject(value)) throw new ManifestError(`Manifest field "${key}" must be an object`);
	return value;
}

function string(parent: Json, key: string): string {
	const value = parent[key];
	if (typeof value !== "string" || value === "") {
		throw new ManifestError(`Manifest field "${key}" must be a non-empty string`);
	}
	return value;
}

function exactly<T extends string>(parent: Json, key: string, expected: T): T {
	if (parent[key] !== expected) {
		throw new ManifestError(
			`Unsupported manifest field "${key}": expected ${JSON.stringify(expected)}, found ${JSON.stringify(parent[key])}`,
		);
	}
	return expected;
}

function heightEncoding(heights: Json): HeightEncoding {
	const found = HEIGHT_ENCODINGS.find((encoding) => encoding === heights.encoding);
	if (!found) {
		throw new ManifestError(`Unsupported height encoding: ${JSON.stringify(heights.encoding)}`);
	}
	return found;
}

function number(parent: Json, key: string, { min = -Infinity, integer = false } = {}): number {
	const value = parent[key];
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value < min ||
		(integer && !Number.isInteger(value))
	) {
		throw new ManifestError(
			`Manifest field "${key}" must be ${integer ? "an integer" : "a number"}${min === -Infinity ? "" : ` of at least ${min}`}`,
		);
	}
	return value;
}

function hash(parent: Json, key: string, what: string): string {
	const value = parent[key];
	if (typeof value !== "string" || !HASH.test(value)) {
		throw new ManifestError(`Invalid blob hash for ${what}`);
	}
	return value;
}

const KEY = /^(0|[1-9]\d*),(0|[1-9]\d*)$/;
/** The start of a SHA-256, or the whole of it in worlds published before names were shortened. */
const HASH = /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/;

/** Parses the `"x,y"` key of the manifest's tile index. */
export function parseTileKey(key: string): { x: number; y: number } | undefined {
	const match = KEY.exec(key);
	return match ? { x: Number(match[1]), y: Number(match[2]) } : undefined;
}

interface Extent {
	/** Samples in the lattice. */
	width: number;
	height: number;
}

/** Checks the index of a layer of tiles: level, then `"x,y"`, to a hash. */
function tileIndex(
	layer: Json,
	{ width, height, tileIntervals, levels }: Extent & { tileIntervals: number; levels: number },
): Record<string, Record<string, string>> {
	const tiles = object(layer, "tiles");
	const checked: Record<string, Record<string, string>> = {};
	for (const levelKey of Object.keys(tiles)) {
		const level = Number(levelKey);
		if (String(level) !== levelKey || !Number.isInteger(level) || level < 0 || level >= levels) {
			throw new ManifestError(`Unknown level in the tile index: ${JSON.stringify(levelKey)}`);
		}
		const span = tileIntervals * 2 ** level;
		const entries = object(tiles, levelKey);
		const level_: Record<string, string> = {};
		for (const key of Object.keys(entries)) {
			const tile = parseTileKey(key);
			if (!tile || tile.x * span >= width || tile.y * span >= height) {
				throw new ManifestError(`Invalid tile ${JSON.stringify(key)} at level ${levelKey}`);
			}
			level_[key] = hash(entries, key, `tile ${levelKey}/${key}`);
		}
		checked[levelKey] = level_;
	}
	return checked;
}

function backdropLayer(json: Json): BackdropLayer {
	const layer = object(json, "backdrop");
	const heights = (name: string): BackdropHeights => {
		const part = object(layer, name);
		const scale = number(part, "scale");
		if (scale <= 0) throw new ManifestError('Manifest field "scale" must be positive');
		return {
			spacing: number(part, "spacing", { min: 1, integer: true }),
			scale,
			offset: number(part, "offset"),
			hash: hash(part, "hash", `the ${name} of the backdrop`),
		};
	};
	const edge = heights("edge");
	const land = heights("land");
	if (land.spacing % edge.spacing !== 0) {
		throw new ManifestError("The backdrop's land must be spaced at a multiple of its edge");
	}
	const { rows } = object(layer, "land");
	if (
		!Array.isArray(rows) ||
		!rows.every(
			(row, k): row is number => Number.isFinite(row) && (k === 0 || row > (rows[k - 1] as number)),
		) ||
		!rows.includes(0) ||
		rows.at(-1) === 0
	) {
		throw new ManifestError(
			'Manifest field "rows" must be rising distances that include 0 and end above it',
		);
	}
	return {
		encoding: heightEncoding(layer),
		blobSuffix: string(layer, "blobSuffix"),
		edge,
		land: { ...land, rows },
		...(layer.frame !== undefined && { frame: backdropFrame(json, layer) }),
		...(layer.ground !== undefined && { ground: backdropGround(layer) }),
		...(layer.lines !== undefined && {
			lines: {
				blobSuffix: string(object(layer, "lines"), "blobSuffix"),
				hash: hash(object(layer, "lines"), "hash", "the lines of the backdrop"),
			},
		}),
	};
}

function backdropFrame(json: Json, layer: Json): NonNullable<BackdropLayer["frame"]> {
	const frame = object(layer, "frame");
	const lattice = object(json, "lattice");
	const whole = { min: 0, integer: true };
	const [west, south] = [number(frame, "west", whole), number(frame, "south", whole)];
	const size = { min: 1, integer: true };
	const [width, height] = [number(frame, "width", size), number(frame, "height", size)];
	if (west + width >= number(lattice, "width") || south + height >= number(lattice, "height")) {
		throw new ManifestError("The backdrop's frame must be on the lattice");
	}
	return { west, south, width, height };
}

function backdropGround(layer: Json): NonNullable<BackdropLayer["ground"]> {
	const ground = object(layer, "ground");
	if (ground.encoding !== "uint8") {
		throw new ManifestError('The ground of the backdrop must have the encoding "uint8"');
	}
	const grid = (name: string): BackdropGrid => {
		const part = object(ground, name);
		const size = { min: 1, integer: true };
		return {
			spacing: number(part, "spacing", { min: 1 }),
			start: number(part, "start"),
			columns: number(part, "columns", size),
			rows: number(part, "rows", size),
			hash: hash(part, "hash", `the ${name} ground of the backdrop`),
		};
	};
	return { blobSuffix: string(ground, "blobSuffix"), near: grid("near"), far: grid("far") };
}

function classLayer(json: Json, extent: Extent): WorldManifestV1["classes"] {
	const classes = object(json, "classes");
	const heights = object(json, "heights");
	// Class tiles are on the same grid as height tiles, so one set of arithmetic does for both.
	for (const key of ["tileIntervals", "apron", "levels"]) {
		if (classes[key] !== heights[key]) {
			throw new ManifestError(`Manifest field "${key}" must be the same for classes and heights`);
		}
	}
	const tileIntervals = number(classes, "tileIntervals");
	const levels = number(classes, "levels");
	const noData = number(classes, "noData", { min: 0, integer: true });
	const entries = object(classes, "table");
	const table: Record<string, GroundClass> = {};
	for (const code of Object.keys(entries)) {
		const value = Number(code);
		if (String(value) !== code || !Number.isInteger(value) || value > 255 || value === noData) {
			throw new ManifestError(`Invalid ground class code: ${JSON.stringify(code)}`);
		}
		const entry = object(entries, code);
		table[code] = {
			name: string(entry, "name"),
			...(entry.variant === undefined ? {} : { variant: string(entry, "variant") }),
			priority: number(entry, "priority"),
			...(entry.surface === true && { surface: true }),
		};
	}
	return {
		tileIntervals,
		apron: number(classes, "apron"),
		levels,
		encoding: exactly(classes, "encoding", "uint8"),
		noData,
		rowOrder: exactly(classes, "rowOrder", "south-to-north"),
		blobSuffix: string(classes, "blobSuffix"),
		table,
		tiles: tileIndex(classes, { ...extent, tileIntervals, levels }),
	};
}

function chunkedLayer(json: Json, name: string, { width, height }: Extent): ChunkedLayer {
	const layer = object(json, name);
	const spacing = number(object(json, "lattice"), "spacing");
	const chunkSize = number(layer, "chunkSize");
	if (chunkSize <= 0) throw new ManifestError('Manifest field "chunkSize" must be positive');
	const index = object(layer, "chunks");
	const chunks: Record<string, string> = {};
	for (const key of Object.keys(index)) {
		const chunk = parseTileKey(key);
		if (
			!chunk ||
			chunk.x * chunkSize >= width * spacing ||
			chunk.y * chunkSize >= height * spacing
		) {
			throw new ManifestError(`Invalid chunk ${JSON.stringify(key)} in ${name}`);
		}
		chunks[key] = hash(index, key, `chunk ${key} of ${name}`);
	}
	return {
		chunkLevel: number(layer, "chunkLevel", { min: 0, integer: true }),
		chunkSize,
		originE: number(layer, "originE"),
		originN: number(layer, "originN"),
		coordinateUnit: exactly(layer, "coordinateUnit", "cm"),
		blobSuffix: string(layer, "blobSuffix"),
		chunks,
	};
}

function treeKinds(layer: Json): TreeKinds {
	const entries = object(layer, "kinds");
	const kinds: Record<number, TreeKind> = {};
	for (const code of Object.keys(entries)) {
		const value = Number(code);
		if (String(value) !== code || !Number.isInteger(value) || value < 1 || value > 255) {
			throw new ManifestError(`Invalid code of a kind of tree: ${JSON.stringify(code)}`);
		}
		const entry = object(entries, code);
		kinds[value] = {
			habit: string(entry, "habit"),
			habitConfidence: string(entry, "habitConfidence"),
			...(entry.genus !== undefined && {
				genus: string(entry, "genus"),
				genusConfidence: string(entry, "genusConfidence"),
			}),
		};
	}
	return kinds;
}

/**
 * Validates parsed manifest JSON. Throws a `ManifestError` for a format or
 * version this client does not know, and for values it cannot interpret.
 */
export function parseManifest(json: unknown): WorldManifest {
	if (!isObject(json)) throw new ManifestError("The manifest must be a JSON object");
	if (json.format !== "cursus-world") {
		throw new ManifestError(`Unknown manifest format: ${JSON.stringify(json.format)}`);
	}
	if (json.version !== 0 && json.version !== 1) {
		throw new ManifestError(`Unsupported manifest version: ${JSON.stringify(json.version)}`);
	}

	const lattice = object(json, "lattice");
	const width = number(lattice, "width", { min: 2, integer: true });
	const height = number(lattice, "height", { min: 2, integer: true });
	const spacing = number(lattice, "spacing");
	if (spacing <= 0) throw new ManifestError('Manifest field "spacing" must be positive');

	const heights = object(json, "heights");
	const tileIntervals = number(heights, "tileIntervals", { min: 2, integer: true });
	if ((tileIntervals & (tileIntervals - 1)) !== 0) {
		throw new ManifestError('Manifest field "tileIntervals" must be a power of two');
	}
	const levels = number(heights, "levels", { min: 1, integer: true });
	if (levels > 20) throw new ManifestError('Manifest field "levels" is too large');
	const scale = number(heights, "scale");
	if (scale <= 0) throw new ManifestError('Manifest field "scale" must be positive');
	const noData = number(heights, "noData", { min: 0, integer: true });
	if (noData > 65535) throw new ManifestError('Manifest field "noData" must fit in 16 bits');

	const extent = { width, height };
	const base: BaseManifest = {
		format: "cursus-world",
		game: string(json, "game"),
		style: string(json, "style"),
		reconstruction: string(json, "reconstruction"),
		crs: exactly(json, "crs", "EPSG:27700"),
		verticalDatum: exactly(json, "verticalDatum", "ODN"),
		lattice: {
			originE: number(lattice, "originE"),
			originN: number(lattice, "originN"),
			spacing,
			width,
			height,
		},
		heights: {
			tileIntervals,
			// Normals need at least one sample beyond the tile's edge.
			apron: number(heights, "apron", { min: 1, integer: true }),
			levels,
			encoding: heightEncoding(heights),
			scale,
			offset: number(heights, "offset"),
			noData,
			rowOrder: exactly(heights, "rowOrder", "south-to-north"),
			blobSuffix: string(heights, "blobSuffix"),
			tiles: tileIndex(heights, { ...extent, tileIntervals, levels }),
		},
		...(json.backdrop !== undefined && { backdrop: backdropLayer(json) }),
	};
	if (json.version === 0) return { ...base, version: 0 };

	const redirects = object(json, "redirects");
	const trees = chunkedLayer(json, "trees", extent);
	if (object(json, "trees").recordBytes !== 16) {
		throw new ManifestError('Unsupported manifest field "recordBytes": expected 16');
	}
	return {
		...base,
		version: 1,
		classes: classLayer(json, extent),
		vectors: {
			...chunkedLayer(json, "vectors", extent),
			encoding: exactly(object(json, "vectors"), "encoding", "json"),
		},
		trees: {
			...trees,
			encoding: exactly(object(json, "trees"), "encoding", "binary-le"),
			recordBytes: 16,
			...(object(json, "trees").kinds !== undefined && { kinds: treeKinds(object(json, "trees")) }),
		},
		redirects: {
			blobSuffix: string(redirects, "blobSuffix"),
			hash: hash(redirects, "hash", "the redirects"),
		},
		...(json.places !== undefined && {
			places: {
				blobSuffix: string(object(json, "places"), "blobSuffix"),
				hash: hash(object(json, "places"), "hash", "the names of places"),
			},
		}),
	};
}
