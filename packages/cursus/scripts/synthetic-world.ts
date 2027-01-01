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

/** The whole lattice, as the published world covers it. */
export const WHOLE_AREA: SampleRange = { i0: 0, i1: 44999, j0: 0, j1: 24999 };

/**
 * Where the whole-area world repeats the markers that `syntheticHeight` has
 * near Stonehenge, given as the south-west corner of the F: the original place,
 * then the middle, across easting 400000, and the four corners. In the
 * north-east corner the hole in the data runs off the edge of the area.
 */
export const LANDMARKS: readonly { i: number; j: number }[] = [
	LETTER,
	{ i: 22500, j: 12500 },
	{ i: 14970, j: 10000 },
	{ i: 300, j: 300 },
	{ i: 44200, j: 300 },
	{ i: 300, j: 24300 },
	{ i: 44300, j: 24500 },
];

/**
 * Made-up ground for the whole area, from about 40 m to 250 m: a rolling
 * plateau that rises to the east, a winding valley, a long scarp that drops to
 * the north, and the markers in `LANDMARKS`.
 */
export function wholeAreaHeight(i: number, j: number): number | undefined {
	let height = 135 + i * 0.0008 + 45 * Math.sin(i / 9000 + 0.6) * Math.cos(j / 7000);
	height += 14 * Math.sin(i / 1300 + Math.sin(j / 1700));
	height += 5 * Math.sin(j / 310 + i / 1700);
	height += 0.4 * Math.sin(i / 23) * Math.sin(j / 31);
	height -= 30 * Math.exp(-(((i - 22000 - 2500 * Math.sin(j / 4000)) / 900) ** 2));
	height -= 35 / (1 + Math.exp((20500 + 1500 * Math.sin(i / 5000) - j) / 120));
	for (const { i: markI, j: markJ } of LANDMARKS) {
		const a = i - markI;
		const b = j - markJ;
		if (a < -150 || a > 700 || b < -250 || b > 700) continue;
		if (Math.hypot(a - 570, b - 550) < HOLE.radius) return undefined;
		height += 10 * Math.exp(-(((a - 270) / 14) ** 2 + ((b + 150) / 14) ** 2));
		const ring = Math.hypot(a + 80, b - 40);
		height += 1.2 * Math.exp(-(((ring - 48) / 2.5) ** 2));
		height -= 1.5 * Math.exp(-(((ring - 55) / 2.5) ** 2));
		if (inLetter(a + LETTER.i, b + LETTER.j)) height += 2;
	}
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

/**
 * Which form to publish in. Worlds published before height tiles held
 * differences and names were shortened are in the old one, which clients still
 * read.
 */
export interface FormOptions {
	oldForm?: boolean;
}

function nameOf(bytes: Uint8Array, { oldForm = false }: FormOptions): string {
	const hash = createHash("sha256").update(bytes).digest("hex");
	return oldForm ? hash : hash.slice(0, 16);
}

/** Rearranges samples as `uint16-delta-planes`; see docs/formats/terrain.md. */
function deltaPlanes(samples: Uint16Array, stride: number): Uint8Array {
	const bytes = new Uint8Array(samples.length * 2);
	const at = (a: number, b: number) => (a < 0 || b < 0 ? 0 : samples[b * stride + a]!);
	for (let b = 0, k = 0; b < stride; b++) {
		for (let a = 0; a < stride; a++, k++) {
			const value = at(a, b) - at(a - 1, b) - at(a, b - 1) + at(a - 1, b - 1) + 128;
			bytes[k] = value;
			bytes[k + samples.length] = value >> 8;
		}
	}
	return bytes;
}

function plainBytes(samples: Uint16Array): Uint8Array {
	const view = new DataView(new ArrayBuffer(samples.length * 2));
	for (const [k, value] of samples.entries()) view.setUint16(k * 2, value, true);
	return new Uint8Array(view.buffer);
}

export interface SyntheticWorldOptions extends FormOptions {
	range?: SampleRange;
	height?: (i: number, j: number) => number | undefined;
}

/** Path of the release pointer within the published files. */
export const POINTER = "current/viewer/plain/present.json";

export interface WorldFile {
	path: string;
	bytes: Uint8Array;
}

/** Encoded height at a lattice sample; 65535 outside the data. */
export type EncodedSurface = (i: number, j: number) => number;

/** Every tile that holds a sample of `range`, coarsest last. */
export function tilesCovering(range: SampleRange): { level: number; x: number; y: number }[] {
	const tiles = [];
	for (let level = 0; level < LEVELS; level++) {
		const span = INTERVALS * 2 ** level;
		// A tile's last row and column are also the next tile's first.
		for (let y = Math.max(0, Math.ceil(range.j0 / span) - 1); y * span <= range.j1; y++) {
			for (let x = Math.max(0, Math.ceil(range.i0 / span) - 1); x * span <= range.i1; x++) {
				tiles.push({ level, x, y });
			}
		}
	}
	return tiles;
}

/** Bakes one tile, or returns `undefined` if it would hold no data. */
export function bakeTile(
	sample: EncodedSurface,
	level: number,
	x: number,
	y: number,
	form: FormOptions = {},
): (WorldFile & { hash: string }) | undefined {
	const step = 2 ** level;
	const stride = INTERVALS + 3;
	const samples = new Uint16Array(stride * stride);
	let hasData = false;
	let position = 0;
	for (let b = -1; b <= INTERVALS + 1; b++) {
		for (let a = -1; a <= INTERVALS + 1; a++) {
			const value = sample((x * INTERVALS + a) * step, (y * INTERVALS + b) * step);
			samples[position++] = value;
			const interior = a >= 0 && b >= 0 && a <= INTERVALS && b <= INTERVALS;
			if (interior && value !== NO_DATA) hasData = true;
		}
	}
	if (!hasData) return undefined;
	const bytes = form.oldForm ? plainBytes(samples) : deltaPlanes(samples, stride);
	const blob = brotliCompressSync(bytes, {
		params: {
			[constants.BROTLI_PARAM_QUALITY]: 5,
			[constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
		},
	});
	const hash = nameOf(blob, form);
	return { path: `blobs/${hash.slice(0, 2)}/${hash}.u16.br`, bytes: blob, hash };
}

/** The manifest for a tile index, and the pointer to it. */
export function releaseFiles(
	tiles: Record<string, Record<string, string>>,
	form: FormOptions = {},
): WorldFile[] {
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
				encoding: form.oldForm ? "uint16-le" : "uint16-delta-planes",
				scale: 0.005,
				offset: 0,
				noData: NO_DATA,
				rowOrder: "south-to-north",
				blobSuffix: ".u16.br",
				tiles,
			},
		}),
	);
	const path = `manifests/viewer/plain/present/${nameOf(manifest, form)}.json`;
	return [
		{ path, bytes: manifest },
		{ path: POINTER, bytes: new TextEncoder().encode(canonicalJson({ manifest: path })) },
	];
}

/**
 * Yields the files of a synthetic world in the published layout, in the order
 * they should be written: blobs, then the manifest, then the pointer. Holds
 * every sample of the range in memory, so suits one source tile or less.
 */
export function* syntheticWorld(options: SyntheticWorldOptions = {}): Generator<WorldFile> {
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
	for (const { level, x, y } of tilesCovering(range)) {
		const baked = bakeTile(sample, level, x, y, options);
		if (!baked) continue;
		(tiles[level] ??= {})[`${x},${y}`] = baked.hash;
		yield { path: baked.path, bytes: baked.bytes };
	}
	yield* releaseFiles(tiles, options);
}
