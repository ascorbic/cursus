import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
	decodeSamples,
	gridReference,
	heightAt,
	HeightTile,
	loadTile,
	loadWorld,
	ManifestError,
	parseManifest,
	TerrainGrid,
	tileId,
	tileLayout,
	type TileSource,
	World,
	type WorldManifest,
} from "../src/data.ts";
import {
	encodeHeight,
	releaseFiles,
	syntheticHeight,
	tilesCovering,
	WHOLE_AREA,
} from "../scripts/synthetic-world.ts";
import { BASE, memoryWorld, POINTER_URL } from "./helpers.ts";

const HASH = "a".repeat(16);

function manifest(): WorldManifest {
	return {
		format: "cursus-world",
		version: 0,
		game: "viewer",
		style: "plain",
		reconstruction: "present",
		crs: "EPSG:27700",
		verticalDatum: "ODN",
		lattice: { originE: 385000.5, originN: 135000.5, spacing: 1, width: 45000, height: 25000 },
		heights: {
			tileIntervals: 256,
			apron: 1,
			levels: 9,
			encoding: "uint16-delta-planes",
			scale: 0.005,
			offset: 0,
			noData: 65535,
			rowOrder: "south-to-north",
			blobSuffix: ".u16.br",
			tiles: { "0": { "97,19": HASH }, "8": { "0,0": HASH } },
		},
	};
}

describe("parseManifest", () => {
	it("accepts the example in the specification", () => {
		expect(parseManifest(structuredClone(manifest()))).toEqual(manifest());
	});

	it("accepts the older encoding and whole hashes", () => {
		const old = manifest();
		old.heights.encoding = "uint16-le";
		old.heights.tiles = { "8": { "0,0": "a".repeat(64) } };
		expect(parseManifest(structuredClone(old))).toEqual(old);
		expect(tileLayout(new TerrainGrid(old)).encoding).toBe("uint16-le");
	});

	it.each<[string, (m: Record<string, any>) => void]>([
		["an unknown format", (m) => (m.format = "other")],
		["a later version", (m) => (m.version = 1)],
		["a version as a string", (m) => (m.version = "0")],
		["another coordinate system", (m) => (m.crs = "EPSG:4326")],
		["another encoding", (m) => (m.heights.encoding = "float32")],
		["another row order", (m) => (m.heights.rowOrder = "north-to-south")],
		["a missing lattice", (m) => delete m.lattice],
		["a zero scale", (m) => (m.heights.scale = 0)],
		["no apron", (m) => (m.heights.apron = 0)],
		["a tile size that is not a power of two", (m) => (m.heights.tileIntervals = 250)],
		["a level that does not exist", (m) => (m.heights.tiles["9"] = {})],
		["a malformed tile key", (m) => (m.heights.tiles["0"]["1,-1"] = HASH)],
		["a tile outside the lattice", (m) => (m.heights.tiles["0"]["176,0"] = HASH)],
		["a missing encoding", (m) => delete m.heights.encoding],
		["a hash of another length", (m) => (m.heights.tiles["0"]["1,1"] = "a".repeat(32))],
		["a malformed hash", (m) => (m.heights.tiles["0"]["1,1"] = HASH.toUpperCase())],
	])("rejects %s", (_, change) => {
		const changed = structuredClone(manifest());
		change(changed);
		expect(() => parseManifest(changed)).toThrow(ManifestError);
	});

	it("rejects things that are not objects", () => {
		for (const value of [null, [], "x", 1]) {
			expect(() => parseManifest(value)).toThrow(ManifestError);
		}
	});
});

describe("TerrainGrid", () => {
	const grid = new TerrainGrid(manifest());

	it("matches the worked example", () => {
		expect(grid.toI(410000.5)).toBe(25000);
		expect(grid.toJ(140000.5)).toBe(5000);
		expect(grid.toEasting(25000)).toBe(410000.5);
		expect(grid.toNorthing(5000)).toBe(140000.5);
		expect([25000, 29999].map((i) => grid.tileAt(0, i))).toEqual([97, 117]);
		expect([5000, 9999].map((j) => grid.tileAt(0, j))).toEqual([19, 39]);
		expect(97 * grid.span(0)).toBe(24832);
		expect(grid.sampleIndex(168, 136)).toBe(137 * 259 + 169);
		expect(grid.tileBytes).toBe(134_162);
	});

	it("covers the whole lattice with one tile at the coarsest level", () => {
		expect(grid.span(8)).toBe(65_536);
		expect(grid.step(8)).toBe(256);
		expect(grid.tileAt(8, 44999)).toBe(0);
	});

	it("gives every tile a different id", () => {
		const ids = new Set<number>();
		for (let level = 0; level < 9; level++) {
			for (let x = 0; x < 176; x += 5) for (let y = 0; y < 98; y += 3) ids.add(tileId(level, x, y));
		}
		expect(ids.size).toBe(9 * 36 * 33);
	});
});

describe("decodeSamples", () => {
	const grid = new TerrainGrid(manifest());
	const layout = { ...tileLayout(grid), encoding: "uint16-le" as const };

	function file(value: (a: number, b: number) => number): ArrayBuffer {
		const view = new DataView(new ArrayBuffer(grid.tileBytes));
		let position = 0;
		for (let b = -1; b <= 257; b++) {
			for (let a = -1; a <= 257; a++, position += 2) view.setUint16(position, value(a, b), true);
		}
		return view.buffer;
	}

	it("reads rows from the south and columns from the west", () => {
		const decoded = decodeSamples(
			file((a, b) => 1000 + a + 100 * b),
			layout,
		);
		const tile = new HeightTile(grid, 0, 97, 19, decoded);
		expect(tile.heightAt(0, 0)).toBeCloseTo(5, 9);
		expect(tile.heightAt(3, 0)).toBeCloseTo(1003 * 0.005, 9);
		expect(tile.heightAt(0, 3)).toBeCloseTo(1300 * 0.005, 9);
		// The apron.
		expect(tile.heightAt(-1, 0)).toBeCloseTo(999 * 0.005, 9);
		expect(tile.heightAt(0, 257)).toBeCloseTo(26700 * 0.005, 9);
		expect(tile.min).toBeCloseTo(5, 9);
		expect(tile.max).toBeCloseTo((1000 + 256 + 25600) * 0.005, 9);
		expect(tile.hasNoData).toBe(false);
	});

	it("recognises no data, but ignores it in the apron", () => {
		const apron = decodeSamples(
			file((a) => (a < 0 ? 65535 : 2000)),
			layout,
		);
		expect(apron.hasNoData).toBe(false);
		const hole = decodeSamples(
			file((a, b) => (a === 5 && b === 7 ? 65535 : 2000)),
			layout,
		);
		const tile = new HeightTile(grid, 0, 0, 0, hole);
		expect(tile.hasNoData).toBe(true);
		expect(tile.heightAt(5, 7)).toBeUndefined();
		expect(tile.max).toBe(10);
		// The four cells around the missing sample have no surface.
		expect(tile.surfaceAt(4.5, 6.5)).toBeUndefined();
		expect(tile.surfaceAt(5.5, 7.5)).toBeUndefined();
		expect(tile.surfaceAt(6.5, 7.5)).toBe(10);
	});

	it("rejects a file of the wrong size", () => {
		for (const encoding of ["uint16-le", "uint16-delta-planes"] as const) {
			expect(() => decodeSamples(new ArrayBuffer(100), { ...layout, encoding })).toThrow(
				/Content-Encoding/,
			);
		}
	});

	// Written by the pipeline: see pipeline/tests/height_cases.py.
	const directory = join(import.meta.dirname, "fixtures/height-tiles");
	const read = (name: string) => {
		const bytes = brotliDecompressSync(readFileSync(join(directory, name)));
		return new Uint8Array(bytes).buffer;
	};
	const names = readdirSync(directory)
		.filter((name) => name.endsWith(".u16.br"))
		.map((name) => name.slice(0, -".u16.br".length));

	it.each(names)("reads differences in byte planes as the pipeline writes them: %s", (name) => {
		const decoded = decodeSamples(read(`${name}.u16.br`), tileLayout(grid));
		expect(decoded).toEqual(decodeSamples(read(`${name}.plain.br`), layout));
	});

	it("has tiles at the limits of the format to read", () => {
		const decode = (name: string) => decodeSamples(read(`${name}.u16.br`), tileLayout(grid));
		expect(names).toHaveLength(7);
		expect(decode("empty").samples.every((value) => value === 65535)).toBe(true);
		expect(decode("low")).toMatchObject({ min: 0, hasNoData: false });
		expect(decode("high").max).toBeCloseTo(327.67, 9);
		expect(decode("hole").hasNoData).toBe(true);
		const apron = decode("apron");
		expect(apron).toMatchObject({ min: 100, max: 100, hasNoData: false });
		expect(Array.from(apron.samples.slice(259, 261))).toEqual([65535, 20000]);
	});
});

describe("heightAt", () => {
	const range = { i0: 25000, i1: 25600, j0: 5000, j1: 5500 };
	const tiles = new Map<number, HeightTile>();
	let world: World;
	let source: TileSource;

	beforeAll(async () => {
		const { fetch } = memoryWorld({ range });
		world = await loadWorld(POINTER_URL, { fetch });
		for (const { level, x, y } of world.tiles) {
			tiles.set(tileId(level, x, y), (await loadTile(world, level, x, y, { fetch }))!);
		}
		source = { grid: world.grid, getTile: (l, x, y) => tiles.get(tileId(l, x, y)) };
	});

	const stored = (i: number, j: number) => encodeHeight(syntheticHeight(i, j)) * 0.005;
	const query = (i: number, j: number, level?: number) =>
		heightAt(source, world.grid.toEasting(i), world.grid.toNorthing(j), level);

	it("returns samples exactly, including on tile edges and the last row", () => {
		for (const [i, j] of [
			[25000, 5000],
			[25088, 5120],
			[25087, 5121],
			[25344, 5376],
			[25600, 5500],
			[25600, 5100],
			[25300, 5500],
		] as const) {
			expect(query(i, j)).toBeCloseTo(stored(i, j), 9);
		}
	});

	it("interpolates on two triangles split from south-west to north-east", () => {
		const [i, j] = [25087, 5119]; // The last cell before a corner of four tiles.
		const sw = stored(i, j);
		const se = stored(i + 1, j);
		const nw = stored(i, j + 1);
		const ne = stored(i + 1, j + 1);
		expect(query(i + 0.5, j + 0.5)).toBeCloseTo((sw + ne) / 2, 9);
		expect(query(i + 0.5, j)).toBeCloseTo((sw + se) / 2, 9);
		expect(query(i + 0.75, j + 0.25)).toBeCloseTo(0.25 * sw + 0.5 * se + 0.25 * ne, 9);
		expect(query(i + 0.25, j + 0.75)).toBeCloseTo(0.25 * sw + 0.5 * nw + 0.25 * ne, 9);
	});

	it("is continuous across tile edges", () => {
		for (const j of [5050.3, 5120, 5300.7]) {
			expect(query(25088 - 1e-7, j)! - query(25088 + 1e-7, j)!).toBeCloseTo(0, 5);
		}
	});

	it("has no height outside the data", () => {
		expect(query(24999.5, 5100)).toBeUndefined();
		expect(query(25600.5, 5100)).toBeUndefined();
		expect(query(25100, 5500.01)).toBeUndefined();
		expect(query(-5, -5)).toBeUndefined();
	});

	it("agrees between levels at shared samples", () => {
		for (let level = 1; level <= 6; level++) {
			expect(query(25344, 5376, level)).toBeCloseTo(stored(25344, 5376), 9);
		}
	});

	it("finds blobs relative to either the pointer or the manifest", async () => {
		const memory = memoryWorld({ range });
		const path = [...memory.files.keys()].find((name) => name.startsWith("manifests/"))!;
		const direct = await loadWorld(BASE + path, { fetch: memory.fetch });
		expect(direct.baseUrl).toBe(BASE);
		expect(direct.blobUrl(HASH)).toBe(`${BASE}blobs/aa/${HASH}.u16.br`);
		expect(world.baseUrl).toBe(BASE);
		expect(direct.manifest).toEqual(world.manifest);
	});
});

describe("a world in the old form", () => {
	it("has the same heights as one in the new form", async () => {
		const range = { i0: 24990, i1: 25300, j0: 5000, j1: 5130 };
		const [old, current] = [memoryWorld({ range, oldForm: true }), memoryWorld({ range })];
		const before = await loadWorld(POINTER_URL, { fetch: old.fetch });
		const after = await loadWorld(POINTER_URL, { fetch: current.fetch });
		expect(before.manifest.heights.encoding).toBe("uint16-le");
		expect(after.manifest.heights.encoding).toBe("uint16-delta-planes");
		expect(before.tiles.every(({ hash }) => hash.length === 64)).toBe(true);
		expect(after.tiles.every(({ hash }) => hash.length === 16)).toBe(true);
		expect(after.tiles.length).toBe(before.tiles.length);
		for (const { level, x, y } of before.tiles) {
			const tile = await loadTile(before, level, x, y, { fetch: old.fetch });
			const same = await loadTile(after, level, x, y, { fetch: current.fetch });
			expect(same!.samples).toEqual(tile!.samples);
		}
	});
});

describe("gridReference", () => {
	it("names squares", () => {
		expect(gridReference(412250, 142190)).toBe("SU 12250 42190");
		expect(gridReference(410000.5, 140000.5)).toBe("SU 10000 40000");
		expect(gridReference(385000, 135000)).toBe("ST 85000 35000");
		expect(gridReference(530047.9, 180422.9, 3)).toBe("TQ 300 804");
		expect(gridReference(432000, 1180000, 2)).toBe("HU 32 80");
		expect(gridReference(-1, 0)).toBeUndefined();
	});

	it("changes square at easting 400000, within the area", () => {
		expect(gridReference(399999.99, 145000)).toBe("ST 99999 45000");
		expect(gridReference(400000, 145000)).toBe("SU 00000 45000");
		expect(gridReference(385000.5, 135000.5)).toBe("ST 85000 35000");
		expect(gridReference(429999.5, 159999.5)).toBe("SU 29999 59999");
	});
});

describe("a world of the whole area", () => {
	it("indexes every tile", () => {
		const addresses = tilesCovering(WHOLE_AREA);
		const tiles: Record<string, Record<string, string>> = {};
		for (const [k, { level, x, y }] of addresses.entries()) {
			(tiles[level] ??= {})[`${x},${y}`] = k.toString(16).padStart(16, "0");
		}
		const manifest = releaseFiles(tiles)[0]!.bytes;
		const world = new World(parseManifest(JSON.parse(new TextDecoder().decode(manifest))), BASE);
		expect(world.tiles).toHaveLength(23_056);
		for (const [k, { level, x, y }] of addresses.entries()) {
			if (Number.parseInt(world.tileHash(level, x, y) ?? "", 16) !== k) {
				expect.fail(`Wrong hash for tile ${level}/${x},${y}`);
			}
		}
		expect(world.tileHash(0, 176, 0)).toBeUndefined();
		expect(world.tileHash(0, 0, 98)).toBeUndefined();
		expect(world.bounds()).toEqual({
			minE: 385000.5,
			minN: 135000.5,
			maxE: 429999.5,
			maxN: 159999.5,
		});
	});
});
