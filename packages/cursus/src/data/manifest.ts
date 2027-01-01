/** Version 0 of the Cursus world manifest. See docs/formats/terrain.md. */
export interface WorldManifest {
	format: "cursus-world";
	version: 0;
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
		encoding: "uint16-le";
		scale: number;
		offset: number;
		noData: number;
		rowOrder: "south-to-north";
		blobSuffix: string;
		/** Level, then `"x,y"`, to the SHA-256 of the tile's blob. */
		tiles: Record<string, Record<string, string>>;
	};
}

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

const KEY = /^(0|[1-9]\d*),(0|[1-9]\d*)$/;
const HASH = /^[0-9a-f]{64}$/;

/** Parses the `"x,y"` key of the manifest's tile index. */
export function parseTileKey(key: string): { x: number; y: number } | undefined {
	const match = KEY.exec(key);
	return match ? { x: Number(match[1]), y: Number(match[2]) } : undefined;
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
	if (json.version !== 0) {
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

	const tiles = object(heights, "tiles");
	const checked: Record<string, Record<string, string>> = {};
	for (const levelKey of Object.keys(tiles)) {
		const level = Number(levelKey);
		if (String(level) !== levelKey || !Number.isInteger(level) || level < 0 || level >= levels) {
			throw new ManifestError(`Unknown level in the tile index: ${JSON.stringify(levelKey)}`);
		}
		const span = tileIntervals * 2 ** level;
		const entries = object(tiles, levelKey);
		const level_: Record<string, string> = {};
		for (const [key, hash] of Object.entries(entries)) {
			const tile = parseTileKey(key);
			if (!tile || tile.x * span >= width || tile.y * span >= height) {
				throw new ManifestError(`Invalid tile ${JSON.stringify(key)} at level ${levelKey}`);
			}
			if (typeof hash !== "string" || !HASH.test(hash)) {
				throw new ManifestError(`Invalid blob hash for tile ${levelKey}/${key}`);
			}
			level_[key] = hash;
		}
		checked[levelKey] = level_;
	}

	return {
		format: "cursus-world",
		version: 0,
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
			encoding: exactly(heights, "encoding", "uint16-le"),
			scale,
			offset: number(heights, "offset"),
			noData,
			rowOrder: exactly(heights, "rowOrder", "south-to-north"),
			blobSuffix: string(heights, "blobSuffix"),
			tiles: checked,
		},
	};
}
