import { createHash } from "node:crypto";
import { brotliCompressSync, constants } from "node:zlib";

const NO_DATA = 65535;
const INTERVALS = 256;
const LEVELS = 9;

/** Lattice samples `i0..i1` by `j0..j1`, inclusive. */
export interface SampleRange {
	i0: number;
	i1: number;
	j0: number;
	j1: number;
}

/** The samples of the first real tile, SU14SW. */
export const FIRST_TILE: SampleRange = { i0: 25000, i1: 29999, j0: 5000, j1: 9999 };

/** Centre of the round hole in the data, and its radius, in lattice samples. */
export const HOLE = { i: 27900, j: 7700, radius: 120 };

/** Lattice position of the south-west corner of the raised letter F, near Stonehenge. */
export const LETTER = { i: 27330, j: 7150 };

/** Strokes of an F, 6 m wide, reading correctly from the south with north up. */
function inLetter(i: number, j: number): boolean {
	const a = i - LETTER.i;
	const b = j - LETTER.j;
	if (a < 0 || b < 0 || b >= 100) return false;
	return a < 12 || (b >= 88 && a < 60) || (b >= 48 && b < 60 && a < 42);
}

/**
 * Made-up ground height in metres at a lattice sample, or `undefined` for no
 * data. It climbs steadily to the east and only slightly to the north, so that
 * mirrored or swapped axes are obvious, and has an F that reads correctly only
 * the right way round.
 */
export function syntheticHeight(i: number, j: number): number | undefined {
	if (Math.hypot(i - HOLE.i, j - HOLE.j) < HOLE.radius) return undefined;
	const u = i - FIRST_TILE.i0;
	const v = j - FIRST_TILE.j0;
	let height = 75 + u * 0.006 + v * 0.0015;
	height += 9 * Math.sin(u / 420 + 0.7 * Math.sin(v / 900));
	height += 6 * Math.sin(v / 310 + u / 1700);
	height += 0.5 * Math.sin(u / 23) * Math.sin(v / 31);
	// A scarp running north-east, with a drop of 7 m over 6 m.
	const scarp = (v - 0.45 * u - 1100) / Math.hypot(1, 0.45);
	height += 7 / (1 + Math.exp(-scarp));
	// A ring bank and ditch with its entrance to the north-east.
	const ringE = i - 27250;
	const ringN = j - 7190;
	const ring = Math.hypot(ringE, ringN);
	const entrance = Math.abs(Math.atan2(ringN, ringE) - Math.PI / 4) < 0.12;
	if (!entrance) {
		height += 1.2 * Math.exp(-(((ring - 48) / 2.5) ** 2));
		height -= 1.5 * Math.exp(-(((ring - 55) / 2.5) ** 2));
	}
	// A steep mound.
	height += 10 * Math.exp(-(((i - 27600) / 14) ** 2 + ((j - 7000) / 14) ** 2));
	if (inLetter(i, j)) height += 2;
	return height;
}

/** Rounds to the nearest integer, with ties going to the even one. */
function roundHalfEven(value: number): number {
	const floor = Math.floor(value);
	const rest = value - floor;
	if (rest !== 0.5) return Math.round(value);
	return floor % 2 === 0 ? floor : floor + 1;
}

export function encodeHeight(height: number | undefined): number {
	if (height === undefined) return NO_DATA;
	const value = roundHalfEven(height / 0.005);
	if (value < 0 || value >= NO_DATA) throw new RangeError(`Height ${height} m cannot be encoded`);
	return value;
}

/** JSON with keys sorted by code point and no spaces, as the format requires. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export interface SyntheticWorldOptions {
	range?: SampleRange;
	height?: (i: number, j: number) => number | undefined;
}

/** Path of the release pointer within the published files. */
export const POINTER = "current/viewer/plain/present.json";

/**
 * Yields the files of a synthetic world in the published layout, in the order
 * they should be written: blobs, then the manifest, then the pointer.
 */
export function* syntheticWorld(
	options: SyntheticWorldOptions = {},
): Generator<{ path: string; bytes: Uint8Array }> {
	const range = options.range ?? FIRST_TILE;
	const surface = options.height ?? syntheticHeight;
	const columns = range.i1 - range.i0 + 1;
	const lattice = new Uint16Array(columns * (range.j1 - range.j0 + 1));
	for (let j = range.j0; j <= range.j1; j++) {
		for (let i = range.i0; i <= range.i1; i++) {
			lattice[(j - range.j0) * columns + i - range.i0] = encodeHeight(surface(i, j));
		}
	}
	const sample = (i: number, j: number) =>
		i < range.i0 || i > range.i1 || j < range.j0 || j > range.j1
			? NO_DATA
			: lattice[(j - range.j0) * columns + i - range.i0]!;

	const tiles: Record<string, Record<string, string>> = {};
	const stride = INTERVALS + 3;
	for (let level = 0; level < LEVELS; level++) {
		const step = 2 ** level;
		const span = INTERVALS * step;
		const index: Record<string, string> = {};
		// A tile's last row and column are also the next tile's first.
		for (let y = Math.max(0, Math.ceil(range.j0 / span) - 1); y * span <= range.j1; y++) {
			for (let x = Math.max(0, Math.ceil(range.i0 / span) - 1); x * span <= range.i1; x++) {
				const bytes = new Uint8Array(stride * stride * 2);
				const view = new DataView(bytes.buffer);
				let hasData = false;
				let position = 0;
				for (let b = -1; b <= INTERVALS + 1; b++) {
					for (let a = -1; a <= INTERVALS + 1; a++) {
						const value = sample((x * INTERVALS + a) * step, (y * INTERVALS + b) * step);
						view.setUint16(position, value, true);
						position += 2;
						const interior = a >= 0 && b >= 0 && a <= INTERVALS && b <= INTERVALS;
						if (interior && value !== NO_DATA) hasData = true;
					}
				}
				if (!hasData) continue;
				const blob = brotliCompressSync(bytes, {
					params: {
						[constants.BROTLI_PARAM_QUALITY]: 5,
						[constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
					},
				});
				const hash = sha256(blob);
				index[`${x},${y}`] = hash;
				yield { path: `blobs/${hash.slice(0, 2)}/${hash}.u16.br`, bytes: blob };
			}
		}
		if (Object.keys(index).length > 0) tiles[level] = index;
	}

	const manifest = new TextEncoder().encode(
		canonicalJson({
			format: "cursus-world",
			version: 0,
			game: "viewer",
			style: "plain",
			reconstruction: "present",
			crs: "EPSG:27700",
			verticalDatum: "ODN",
			lattice: { originE: 385000.5, originN: 135000.5, spacing: 1, width: 45000, height: 25000 },
			heights: {
				tileIntervals: INTERVALS,
				apron: 1,
				levels: LEVELS,
				encoding: "uint16-le",
				scale: 0.005,
				offset: 0,
				noData: NO_DATA,
				rowOrder: "south-to-north",
				blobSuffix: ".u16.br",
				tiles,
			},
		}),
	);
	const path = `manifests/viewer/plain/present/${sha256(manifest)}.json`;
	yield { path, bytes: manifest };
	yield { path: POINTER, bytes: new TextEncoder().encode(canonicalJson({ manifest: path })) };
}
