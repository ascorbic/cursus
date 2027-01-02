/**
 * Reads the synthetic world that the pipeline bakes, so these tests fail if
 * either side changes the format alone. To bake it again, see
 * pipeline/tests/fixtures/world/README.md.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
	ChunkDecodeError,
	ChunkGrid,
	decodeTrees,
	decodeVectors,
	type Fetch,
	loadClassTile,
	loadRedirects,
	loadTile,
	loadTreeChunk,
	loadVectorChunk,
	loadWorld,
	ManifestError,
	parseManifest,
	parseTileKey,
	TREE_TYPES,
	type VectorChunk,
	type WayRecord,
	type World,
	type WorldManifestV1,
} from "../src/data.ts";
import { extrudeSolid } from "../src/streaming.ts";
import { LINTEL, memoryWorld, POINTER_URL, STONE, TRILITHON, UPRIGHTS } from "./helpers.ts";

const COTTAGE = "f_e74d10d5413772a2";
const TRACK = "f_3e75152aaafb61ea";

const serve =
	(fixture: string): Fetch =>
	async (url) => {
		const bytes = readFileSync(
			join(import.meta.dirname, "fixtures", fixture, new URL(url).pathname),
		);
		return new Response(new Uint8Array(url.endsWith(".br") ? brotliDecompressSync(bytes) : bytes));
	};

const fetch = serve("synthetic-world");

const load = (reconstruction: string) =>
	loadWorld(`https://example.test/current/patch/plain/${reconstruction}.json`, { fetch });

function manifestOf(world: World): WorldManifestV1 {
	if (world.manifest.version !== 1) throw new Error("not version 1");
	return world.manifest;
}

async function chunksOf(world: World): Promise<Map<string, VectorChunk>> {
	const found = new Map<string, VectorChunk>();
	for (const key of Object.keys(manifestOf(world).vectors.chunks)) {
		const { x, y } = parseTileKey(key)!;
		found.set(key, (await loadVectorChunk(world, x, y, { fetch }))!);
	}
	return found;
}

let present: World;
let past: World;
beforeAll(async () => {
	[present, past] = await Promise.all([load("present"), load("past")]);
});

describe("a version 1 world", () => {
	it("still has its heights, and every class tile", async () => {
		for (const { level, x, y } of present.tiles) {
			expect(await loadTile(present, level, x, y, { fetch })).toBeDefined();
		}
		for (const [level, tiles] of Object.entries(manifestOf(present).classes.tiles)) {
			for (const key of Object.keys(tiles)) {
				const { x, y } = parseTileKey(key)!;
				expect(await loadClassTile(present, Number(level), x, y, { fetch })).toBeDefined();
			}
		}
		expect(await loadClassTile(present, 0, 0, 0, { fetch })).toBeUndefined();
	});

	it("says what the ground is where a feature is", async () => {
		const at = async (world: World, easting: number, northing: number) => {
			const { grid } = world;
			const [i, j] = [Math.round(grid.toI(easting)), Math.round(grid.toJ(northing))];
			const [x, y] = [grid.tileAt(0, i), grid.tileAt(0, j)];
			const tile = await loadClassTile(world, 0, x, y, { fetch });
			return tile?.classAt(i - x * grid.intervals, j - y * grid.intervals)?.name;
		};
		expect(await at(present, 414876.5, 142204.5)).toBe("building");
		expect(await at(present, 415060.5, 142230.5)).toBe("tarmac");
		expect(await at(present, 414990.5, 142150.5)).toBe("chalk_track");
		expect(await at(present, 414970.5, 142220.5)).toBe("rough_grassland");
		expect(await at(past, 414970.5, 142220.5)).toBe("woodland");
		// Outside the invented place, in a tile that is partly in it.
		expect(await at(present, 414790.5, 142100.5)).toBeUndefined();
	});

	it("gives a feature the same ID in both reconstructions", async () => {
		const buildings = async (world: World) => {
			const chunks = [...(await chunksOf(world)).values()];
			return new Map(chunks.flatMap((chunk) => chunk.buildings.map((each) => [each.id, each])));
		};
		const [now, then] = await Promise.all([buildings(present), buildings(past)]);
		expect([...now.keys()]).toEqual([COTTAGE]);
		expect([...then.keys()].sort()).toEqual(["a_barn", COTTAGE]);
		expect(now.get(COTTAGE)).toMatchObject({
			name: "Made-up Cottage",
			state: "intact",
			version: "observed",
			confidence: "mapped",
			height: 650,
			heightSource: "measured",
		});
		expect(then.get(COTTAGE)).toMatchObject({
			state: "ruin",
			version: "burnt",
			height: 250,
			heightSource: "authored",
		});
	});

	it("puts records where they are on the ground", async () => {
		const chunks = await chunksOf(present);
		const grid = new ChunkGrid(manifestOf(present).vectors);
		expect(grid.chunkAt(414870, 142200)).toEqual({ x: 29, y: 7 });
		const cottage = chunks.get("29,7")!.buildings[0]!;
		const [west, south, east, north] = cottage.bounds;
		expect(grid.toEasting(29, west)).toBeCloseTo(414870, 1);
		expect(grid.toNorthing(7, south)).toBeCloseTo(142200, 1);
		expect([east - west, north - south]).toEqual([1200, 800]);
		expect(cottage.footprint.outer).toHaveLength(4);
		const block = chunks.get("29,7")!.blocks.find(({ id }) => id === STONE)!;
		expect(block.confidence).toBe("conjectural");
		expect(chunks.get("29,7")!.sites.map((site) => site.id)).toContain(block.id);
	});

	it("joins a way up again across the edge of a chunk", async () => {
		const chunks = await chunksOf(present);
		const grid = new ChunkGrid(manifestOf(present).vectors);
		const pieces: { y: number; way: WayRecord }[] = [];
		for (const [key, chunk] of chunks) {
			for (const way of chunk.ways) {
				if (way.id === TRACK) pieces.push({ y: parseTileKey(key)!.y, way });
			}
		}
		pieces.sort((a, b) => a.way.part - b.way.part);
		expect(pieces.map(({ way }) => way.part)).toEqual([0, 1]);
		const [end, start] = [pieces[0]!.way.line.at(-1)!, pieces[1]!.way.line[0]!];
		expect([end[0], end[2]]).toEqual([start[0], start[2]]);
		expect(grid.toNorthing(pieces[0]!.y, end[1])).toBe(grid.toNorthing(pieces[1]!.y, start[1]));
		// Cut, so there is no node. Where the road joins there is one, and it is the road's too.
		expect([pieces[0]!.way.nodes.at(-1), pieces[1]!.way.nodes[0]]).toEqual([null, null]);
		const road = chunks.get("29,7")!.ways.find((way) => way.class === "way.road.minor")!;
		expect(pieces[1]!.way.nodes).toContain(road.nodes[0]);
	});

	it("says what a road is made of, and what lines and pavements it has", async () => {
		const ways = [...(await chunksOf(present)).values()].flatMap((chunk) => chunk.ways);
		const named = (name: string) => ways.find((way) => way.name === name)!;
		expect(named("Imaginary Road")).toMatchObject({
			ground: "tarmac",
			highway: "unclassified",
			lanes: null,
			laneMarkings: false,
			sidewalk: "left",
			speedLimit: 30,
			roundabout: false,
		});
		expect(named("Pretend Bypass")).toMatchObject({
			highway: "secondary",
			lanes: 2,
			laneMarkings: true,
			sidewalk: null,
			speedLimit: 60,
		});
		expect(named("Invented Track")).toMatchObject({ ground: "chalk_track", highway: "track" });
	});

	it("reads ways from before they said so", async () => {
		const [chunk] = (await chunksOf(present)).values();
		const old = structuredClone(chunk!) as unknown as { ways: Record<string, unknown>[] };
		const added = ["ground", "highway", "lanes", "laneMarkings", "sidewalk", "speedLimit"];
		for (const way of old.ways) for (const field of [...added, "roundabout"]) delete way[field];
		const bytes = new TextEncoder().encode(JSON.stringify(old));
		const { ways } = decodeVectors(bytes.buffer);
		expect(ways.length).toBeGreaterThan(0);
		for (const way of ways) {
			expect(added.map((field) => way[field as keyof WayRecord])).toEqual([
				null,
				null,
				null,
				true,
				null,
				null,
			]);
			expect(way.roundabout).toBe(false);
		}
	});

	it("has trees on the ground, in order", async () => {
		const trees = (await loadTreeChunk(past, 29, 7, { fetch }))!;
		expect(trees.count).toBeGreaterThan(80);
		expect(TREE_TYPES[trees.type[0]!]).toBe("broadleaved");
		expect([...trees.north]).toEqual([...trees.north].sort((a, b) => a - b));
		const grid = new ChunkGrid(manifestOf(past).trees);
		const { grid: lattice } = past;
		for (let k = 0; k < trees.count; k++) {
			const i = Math.floor(lattice.toI(grid.toEasting(29, trees.east[k]!)) + 0.5);
			const j = Math.floor(lattice.toJ(grid.toNorthing(7, trees.north[k]!)) + 0.5);
			const [x, y] = [lattice.tileAt(0, i), lattice.tileAt(0, j)];
			const tile = (await loadTile(past, 0, x, y, { fetch }))!;
			const height = tile.heightAt(i - x * 256, j - y * 256)!;
			// Rounding can put a tree in the cell next door.
			expect(Math.abs(trees.ground[k]! / 100 - height)).toBeLessThan(0.15);
		}
		expect(await loadTreeChunk(past, 29, 6, { fetch })).toBeUndefined();
	});

	it("says what kind of tree each one in a wood is, and nothing of the others", async () => {
		const trees = (await loadTreeChunk(present, 29, 7, { fetch }))!;
		const { kinds } = manifestOf(present).trees;
		const beech = { habit: "deciduous", genus: "beech", genusConfidence: "conjectural" };
		for (let k = 0; k < trees.count; k++) {
			const kind = kinds![trees.kind[k]!];
			if (TREE_TYPES[trees.type[k]!] === "broadleaved") expect(kind).toMatchObject(beech);
			else expect(trees.kind[k]).toBe(0);
		}
		expect([...trees.kind].filter((kind) => kind > 0)).toHaveLength(2);
		expect(manifestOf(past).trees.kinds).toBeUndefined();
	});

	it("has a lintel above the ground, on uprights that stand on it", async () => {
		const { blocks } = (await chunksOf(present)).get("29,7")!;
		const lintel = blocks.find(({ id }) => id === LINTEL)!;
		expect([lintel.minHeight, lintel.height]).toEqual([400, 500]);
		const uprights = UPRIGHTS.map((id) => blocks.find((block) => block.id === id)!);
		for (const { base, minHeight, height } of uprights) {
			expect(minHeight).toBe(0);
			expect(base + height).toBe(lintel.base + lintel.minHeight);
		}
		expect([lintel, ...uprights].map(({ material }) => material)).toEqual([
			"sarsen",
			null,
			"bluestone",
		]);
		// The eastern one narrows and leans, and its top is still within the lintel's outline.
		const east = uprights[1]!;
		expect([east.taper, east.lean, east.slope]).toEqual([250, [-10, 0], [0, 0]]);
		const top = east.base + east.height;
		const [west, , right] = lintel.bounds;
		const { positions } = extrudeSolid(east);
		const corners = [...positions.keys()].filter(
			(k) => k % 3 === 0 && Math.abs(positions[k + 1]! * 100 - top) < 0.01,
		);
		expect(corners.length).toBeGreaterThanOrEqual(4);
		for (const k of corners) {
			expect(positions[k]! * 100).toBeGreaterThan(west);
			expect(positions[k]! * 100).toBeLessThan(right);
		}
	});

	it("says what became of a stone that is several now, where it was lost", async () => {
		const split = { fate: "split", into: [...UPRIGHTS, LINTEL] };
		expect(await loadRedirects(present, { fetch })).toEqual(new Map([[TRILITHON, split]]));
		expect(await loadRedirects(past, { fetch })).toEqual(new Map());
	});
});

/**
 * A release as the pipeline made it when height tiles held plain samples and
 * names were whole hashes. Worlds like it are still published, so it is never
 * baked again.
 */
describe("barriers", () => {
	it("are hedges found in lidar, and fences and walls as they are mapped", async () => {
		const chunks = await chunksOf(await load("present"));
		const all = [...chunks.values()].flatMap(({ barriers }) => barriers);
		const found = all.filter(({ kind }) => kind === null);
		const of = (name: string) => found.filter((each) => each.class === `barrier.${name}`);
		expect(new Set(of("hedge").map((each) => each.confidence))).toEqual(new Set(["inferred"]));
		expect(new Set(of("hedge").map((each) => each.heightSource))).toEqual(new Set(["measured"]));
		for (const { heights, widths } of of("hedge")) {
			expect(Math.min(...heights)).toBeGreaterThan(170);
			expect(Math.max(...heights)).toBeLessThan(230);
			expect(Math.max(...widths)).toBeLessThan(350);
		}
		expect(
			of("fence").every(({ form, confidence }) => form === "rails" && confidence === "mapped"),
		).toBe(true);
		expect(of("wall")).toMatchObject([{ material: "brick", heightSource: "mapped" }]);
		expect(new Set(of("wall")[0]!.heights)).toEqual(new Set([140]));
		for (const { line } of found) {
			for (let k = 1; k < line.length; k++) {
				const [a, b] = [line[k - 1]!, line[k]!];
				expect(Math.hypot(b[0] - a[0], b[1] - a[1])).toBeLessThanOrEqual(402);
			}
		}
	});

	it("are made up around the cottage's garden, whose yard lidar shows", async () => {
		const chunks = [...(await chunksOf(await load("present"))).values()];
		const garden = chunks.flatMap(({ barriers }) => barriers.filter(({ kind }) => kind));
		expect(garden.length).toBeGreaterThan(0);
		expect(new Set(garden.map(({ kind }) => kind))).toEqual(new Set(["garden"]));
		expect(new Set(garden.map(({ confidence }) => confidence))).toEqual(new Set(["inferred"]));
		const yards = chunks.flatMap((chunk) => chunk.yards);
		expect(yards.map(({ source, class: name }) => [source, name])).toContainEqual([
			"measured",
			"yard.tarmac",
		]);
		// What admits nothing that is seen today has none of it.
		for (const { barriers, yards: none } of (await chunksOf(await load("past"))).values()) {
			expect(barriers.some(({ kind }) => kind)).toBe(false);
			expect(none).toEqual([]);
		}
	});

	it("are open where the track goes through and at the gate, and meet at the edge of a chunk", async () => {
		const world = await load("present");
		const grid = new ChunkGrid(manifestOf(world).vectors);
		const fence = [...(await chunksOf(world))].flatMap(([key, { barriers }]) =>
			barriers
				.filter((each) => each.class === "barrier.fence" && each.kind === null)
				.map(({ part, line }) => {
					const { y } = parseTileKey(key)!;
					const ends = [line[0]!, line.at(-1)!].map(([, north]) => grid.toNorthing(y, north));
					return { part, from: Math.min(...ends), to: Math.max(...ends) };
				}),
		);
		fence.sort((a, b) => a.from - b.from);
		expect(fence).toHaveLength(4);
		const gaps = fence.slice(1).map(({ from }, k) => from - fence[k]!.to);
		// The gate, the edge of the chunks and the track.
		expect(gaps[0]).toBeCloseTo(3.6, 1);
		expect(gaps[1]).toBeCloseTo(0, 6);
		expect(gaps[2]).toBeGreaterThan(3.9);
		expect(new Set(fence.map(({ part }) => part)).size).toBe(4);
	});

	it("are in no world from before there were any, nor in one that has none", async () => {
		const past = await chunksOf(await load("past"));
		expect([...past.values()].every(({ barriers }) => barriers.length === 0)).toBe(true);
		const empty = { blocks: [], buildings: [], sites: [], ways: [] };
		const bytes = (chunk: unknown) => new TextEncoder().encode(JSON.stringify(chunk)).buffer;
		expect(decodeVectors(bytes(empty)).barriers).toEqual([]);
		const [one] = [...(await chunksOf(await load("present"))).values()].flatMap(
			({ barriers }) => barriers,
		);
		const broken = { ...one!, heights: one!.heights.slice(1) };
		expect(() => decodeVectors(bytes({ ...empty, barriers: [broken] }))).toThrow(ChunkDecodeError);
	});
});

describe("a world in the old form", () => {
	it("can still be read, in every layer", async () => {
		const fetch = serve("old-form-world");
		const old = await loadWorld("https://example.test/current/patch/plain/past.json", { fetch });
		const manifest = manifestOf(old);
		expect(manifest.heights.encoding).toBe("uint16-le");
		expect(old.tiles).toHaveLength(14);
		for (const { level, x, y, hash } of old.tiles) {
			expect(hash).toHaveLength(64);
			expect(await loadTile(old, level, x, y, { fetch })).toBeDefined();
		}
		for (const [level, tiles] of Object.entries(manifest.classes.tiles)) {
			for (const key of Object.keys(tiles)) {
				const { x, y } = parseTileKey(key)!;
				expect(await loadClassTile(old, Number(level), x, y, { fetch })).toBeDefined();
			}
		}
		const chunks = Object.keys(manifest.vectors.chunks).map((key) => parseTileKey(key)!);
		const vectors = await Promise.all(
			chunks.map(({ x, y }) => loadVectorChunk(old, x, y, { fetch })),
		);
		const buildings = vectors.flatMap((chunk) => chunk!.buildings.map((each) => each.id));
		expect(buildings.sort()).toEqual(["a_barn", COTTAGE]);
		// It is from before there was a `minHeight`, so everything in it stands on the ground.
		const solids = vectors.flatMap((chunk) => [...chunk!.buildings, ...chunk!.blocks]);
		expect(solids.map(({ minHeight }) => minHeight)).toEqual(solids.map(() => 0));
		expect(solids.length).toBeGreaterThan(2);
		// Nor does it say what any stone is.
		const blocks = vectors.flatMap((chunk) => chunk!.blocks);
		expect(blocks.map(({ material }) => material)).toEqual(blocks.map(() => null));
		// Nor has any a shape, so they are drawn as buildings are.
		for (const { taper, lean, slope, ...block } of blocks) {
			expect([taper, lean, slope]).toEqual([0, [0, 0], [0, 0]]);
			expect(extrudeSolid({ ...block, taper, lean, slope })).toEqual(extrudeSolid(block));
		}
		expect(blocks.length).toBeGreaterThan(0);
		expect(await loadRedirects(old, { fetch })).toEqual(new Map());

		// Trees carry the height of the ground, so they say whether the heights are right.
		const trees = (await loadTreeChunk(old, 29, 7, { fetch }))!;
		const grid = new ChunkGrid(manifest.trees);
		expect(trees.count).toBeGreaterThan(80);
		// It is from before there were kinds, so all that it says of a tree is its type.
		expect(manifest.trees.kinds).toBeUndefined();
		expect(new Set(trees.kind)).toEqual(new Set([0]));
		for (let k = 0; k < trees.count; k++) {
			const i = Math.round(old.grid.toI(grid.toEasting(29, trees.east[k]!)));
			const j = Math.round(old.grid.toJ(grid.toNorthing(7, trees.north[k]!)));
			const [x, y] = [old.grid.tileAt(0, i), old.grid.tileAt(0, j)];
			const tile = (await loadTile(old, 0, x, y, { fetch }))!;
			const height = tile.heightAt(i - x * 256, j - y * 256)!;
			expect(Math.abs(trees.ground[k]! / 100 - height)).toBeLessThan(0.15);
		}
	});
});

describe("a version 0 world", () => {
	it("loads, and has nothing but terrain", async () => {
		const { fetch } = memoryWorld({
			range: { i0: 25000, i1: 25010, j0: 5000, j1: 5010 },
			height: () => 100,
		});
		const world = await loadWorld(POINTER_URL, { fetch });
		expect(world.manifest.version).toBe(0);
		expect(await loadTile(world, 0, 97, 19, { fetch })).toBeDefined();
		expect(await loadClassTile(world, 0, 97, 19, { fetch })).toBeUndefined();
		expect(await loadVectorChunk(world, 24, 4, { fetch })).toBeUndefined();
		expect(await loadTreeChunk(world, 24, 4, { fetch })).toBeUndefined();
		expect(await loadRedirects(world, { fetch })).toEqual(new Map());
	});
});

describe("bad data", () => {
	const changed = (change: (manifest: WorldManifestV1) => void) => {
		const manifest = structuredClone(manifestOf(present));
		change(manifest);
		return () => parseManifest(manifest);
	};

	it("rejects manifests it cannot read", () => {
		expect(changed(() => {})).not.toThrow();
		expect(changed((m) => Object.assign(m, { version: 2 }))).toThrow(ManifestError);
		expect(changed((m) => Object.assign(m.trees, { recordBytes: 20 }))).toThrow(/recordBytes/);
		const tree = { habit: "evergreen", habitConfidence: "inferred" };
		expect(changed((m) => Object.assign(m.trees, { kinds: { 7: tree } }))).not.toThrow();
		expect(changed((m) => Object.assign(m.trees, { kinds: { 0: tree } }))).toThrow(/code/);
		expect(changed((m) => Object.assign(m.trees, { kinds: { 7: { ...tree, habit: 4 } } }))).toThrow(
			/habit/,
		);
		expect(changed((m) => Object.assign(m.classes, { apron: 2 }))).toThrow(/apron/);
		expect(changed((m) => (m.classes.table["0"] = { name: "x", priority: 1 }))).toThrow(/code/);
		expect(changed((m) => (m.vectors.chunks["99,0"] = "a".repeat(16)))).toThrow(/99,0/);
		expect(changed((m) => (m.redirects.hash = "x"))).toThrow(/hash/);
	});

	it("rejects chunks it cannot read", () => {
		const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;
		expect(() => decodeTrees(new ArrayBuffer(17))).toThrow(ChunkDecodeError);
		expect(() => decodeVectors(new ArrayBuffer(4))).toThrow(/Content-Encoding/);
		expect(() => decodeVectors(encode({ blocks: [] }))).toThrow(/list of buildings/);
		const chunk = { blocks: [], buildings: [], sites: [], ways: [{ id: "f_x" }] };
		expect(() => decodeVectors(encode(chunk))).toThrow(/ways has no "part"/);
	});
});
