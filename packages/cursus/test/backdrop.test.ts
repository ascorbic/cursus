/** The land beyond the edge, mostly as the pipeline bakes it for the synthetic world. */
import { PerspectiveCamera, Vector3 } from "three/webgpu";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
	type BackdropLayer,
	backdropLayout,
	type BackdropLayout,
	decodeBackdrop,
	loadWorld,
	ManifestError,
	parseManifest,
	TileDecodeError,
	type World,
} from "../src/data.ts";
import { BackdropRenderer, TerrainRenderer } from "../src/rendering.ts";
import {
	type BackdropMeshData,
	buildBackdropMesh,
	InlineJobRunner,
	loadBackdrop,
	TileStreamer,
} from "../src/streaming.ts";
import { fixtureFetch, fixtureWorld, memoryWorld, POINTER_URL } from "./helpers.ts";

/** What OS Terrain 50 has in the synthetic world: `far_land` in pipeline/tests/synthetic.py. */
function farLand(easting: number, northing: number): number {
	return 300 - easting / 2000 - northing / 4000 + ((easting % 9000) - 4500) ** 2 / 1e6;
}

const jobs = new InlineJobRunner();
let world: World;
let data: BackdropMeshData;
beforeAll(async () => {
	world = await fixtureWorld();
	data = (await loadBackdrop(world, jobs, { fetch: fixtureFetch }))!;
});

/** The edge of the synthetic world: two source tiles in the middle of the area, side by side. */
const FRAME = { west: 25_000, south: 5_000, width: 9_999, height: 4_999 };

const reach = () => world.manifest.backdrop!.land.rows.at(-1)!;

/** Vertices of a side as world positions, with how far outside the edge each is. */
function vertices({ positions }: BackdropMeshData["sides"][number]) {
	const { grid } = world;
	return Array.from({ length: positions.length / 3 }, (_, k) => {
		const a = positions[k * 3]! + FRAME.width / 2;
		const b = FRAME.height / 2 - positions[k * 3 + 2]!;
		return {
			easting: grid.toEasting(FRAME.west + a),
			northing: grid.toNorthing(FRAME.south + b),
			height: positions[k * 3 + 1]!,
			out: Math.max(-a, -b, a - FRAME.width, b - FRAME.height),
		};
	});
}

describe("a world's backdrop", () => {
	it("has the land where the pipeline put it", () => {
		expect(data.sides).toHaveLength(4);
		const seen = { west: Infinity, east: -Infinity, south: Infinity, north: -Infinity };
		for (const side of data.sides) {
			for (const { easting, northing, height, out } of vertices(side)) {
				seen.west = Math.min(seen.west, easting);
				seen.east = Math.max(seen.east, easting);
				seen.south = Math.min(seen.south, northing);
				seen.north = Math.max(seen.north, northing);
				const lower = farLand(easting, northing) - height;
				// Interpolating between heights 50 m apart takes up to 0.2 m off the ridges.
				if (out > 1) expect(Math.abs(lower)).toBeLessThan(0.3);
				// The sheet under the terrain is half a metre lower, and then rounded down.
				else expect(Math.abs(lower)).toBeLessThan(0.9);
			}
		}
		expect(seen).toEqual({
			west: 410000.5 - reach(),
			east: 419999.5 + reach(),
			south: 140000.5 - reach(),
			north: 144999.5 + reach(),
		});
	});

	it("covers all the land once, facing up", () => {
		let area = 0;
		for (const { positions, index } of data.sides) {
			for (let k = 0; k < index.length; k += 3) {
				const [a, b, c] = [index[k]!, index[k + 1]!, index[k + 2]!];
				const at = (vertex: number, axis: number) => positions[vertex * 3 + axis]!;
				const up =
					(at(b, 2) - at(a, 2)) * (at(c, 0) - at(a, 0)) -
					(at(b, 0) - at(a, 0)) * (at(c, 2) - at(a, 2));
				// Only the upright part at the edge has no area from above.
				expect(up).toBeGreaterThan(-1);
				area += up / 2;
			}
		}
		const sheet = 256;
		const outer = (9999 + 2 * reach()) * (4999 + 2 * reach());
		const inner = (9999 - 2 * sheet) * (4999 - 2 * sheet);
		expect(area / (outer - inner)).toBeCloseTo(1, 5);
	});

	it("has unit normals that lean away from the slope, and how far out each vertex is", () => {
		let wrong = 0;
		let count = 0;
		for (const side of data.sides) {
			const places = vertices(side);
			for (let k = 0; k < places.length; k += 97) {
				const [x, y, z, away] = Array.from(
					side.normals.subarray(k * 4, k * 4 + 4),
					(value) => value / 32767,
				) as [number, number, number, number];
				expect(Math.hypot(x, y, z)).toBeCloseTo(1, 3);
				expect(y).toBeGreaterThan(0.99);
				const slope = ((places[k]!.easting % 9000) - 4500) / 500_000 - 1 / 2000;
				wrong += Math.abs(x + slope);
				count++;
				expect(away).toBeCloseTo(Math.max(0, places[k]!.out) / reach(), 3);
			}
		}
		// Slopes reach 0.0095. Heights are rounded to 0.1 m, which makes each a little wrong.
		expect(wrong / count).toBeLessThan(0.001);
	});

	it("is the same for every reconstruction whose edge is the same", async () => {
		const past = await fixtureWorld("past");
		expect(past.manifest.backdrop).toEqual(world.manifest.backdrop);
	});

	it("is left out of worlds that have none", async () => {
		const { fetch, requests } = memoryWorld({
			height: () => 100,
			range: { i0: 0, i1: 10, j0: 0, j1: 10 },
		});
		const bare = await loadWorld(POINTER_URL, { fetch });
		const before = requests.length;
		expect(bare.manifest).not.toHaveProperty("backdrop");
		expect(await loadBackdrop(bare, jobs, { fetch })).toBeUndefined();
		expect(requests).toHaveLength(before);
	});

	it("stays in place as the scene's origin moves", () => {
		const streamer = new TileStreamer({ world, jobs, fetch: fixtureFetch });
		const terrain = new TerrainRenderer({ streamer, jobs });
		const backdrop = new BackdropRenderer({ world, data, terrain, sky: 0xffffff });
		const camera = new PerspectiveCamera();
		const corner = new Vector3();
		for (const easting of [390000, 428000]) {
			const viewer = { easting, northing: 150000, height: 100, viewportHeight: 720, seconds: 0 };
			terrain.update(camera, viewer);
			backdrop.update();
			terrain.toScene(410000.5, 140000.5, 0, corner);
			expect(backdrop.object.position.x - 9999 / 2).toBe(corner.x);
			expect(backdrop.object.position.z + 4999 / 2).toBe(corner.z);
		}
		expect(backdrop.object.children).toHaveLength(4);
	});
});

describe("buildBackdropMesh", () => {
	// A lattice 20 m by 12 m, small enough to read.
	const layout: BackdropLayout = {
		encoding: "uint16-le",
		west: 0,
		south: 0,
		width: 20,
		height: 12,
		edge: { spacing: 4, scale: 0.5, offset: 0 },
		land: { spacing: 8, scale: 1, offset: -10, rows: [-2, 0, 10] },
	};
	const edgeCount = 2 * (6 + 4);
	const landCount = 2 * (4 + 3) * 3;
	const edge = Uint16Array.from({ length: edgeCount }, (_, k) => 100 + k);
	const land = Uint16Array.from({ length: landCount }, (_, k) => 40 + k);

	it("has each height of the edge, exactly, at its place", () => {
		const { sides } = buildBackdropMesh(
			decodeBackdrop(edge.slice().buffer, land.slice().buffer, layout),
		);
		const starts = [0, 6, 12, 16];
		const stops = [
			[0, 4, 8, 12, 16, 20],
			[0, 4, 8, 12],
		];
		for (const [s, { positions }] of sides.entries()) {
			const upright = s >= 2;
			const row = stops[upright ? 1 : 0]!;
			const floor = 2 * (upright ? 3 : 4);
			for (const [k, stop] of row.entries()) {
				const [x, y, z] = positions.subarray((floor + k) * 3, (floor + k) * 3 + 3);
				const far = s % 2 === 1;
				expect([x! + 10, 6 - z!]).toEqual(upright ? [far ? 20 : 0, stop] : [stop, far ? 12 : 0]);
				expect(y).toBe((100 + starts[s]! + k) * 0.5);
			}
		}
	});

	it("leaves no opening in a side", () => {
		const { sides } = buildBackdropMesh(
			decodeBackdrop(edge.slice().buffer, land.slice().buffer, layout),
		);
		for (const [s, { index, positions }] of sides.entries()) {
			// An edge of a triangle that no other shares is on the outline.
			const open = new Map<string, [number, number]>();
			for (let k = 0; k < index.length; k += 3) {
				for (const [p, q] of [
					[0, 1],
					[1, 2],
					[2, 0],
				]) {
					const [a, b] = [index[k + p!]!, index[k + q!]!];
					if (!open.delete(`${b},${a}`)) open.set(`${a},${b}`, [a, b]);
				}
			}
			const columns = s >= 2 ? 3 : 4;
			// Both long rows, and both ends: from -2 m to the edge, up it, and out.
			expect(open.size).toBe(2 * (columns - 1) + 2 * 3);
			expect(Math.max(...index)).toBe(positions.length / 3 - 1);
		}
	});

	it("rejects a file of another size", () => {
		expect(() => decodeBackdrop(edge.slice(1).buffer, land.slice().buffer, layout)).toThrow(
			TileDecodeError,
		);
	});
});

describe("the manifest's entry", () => {
	const change = (edit: (backdrop: Record<string, any>) => void) => {
		const json = structuredClone(world.manifest) as unknown as { backdrop: BackdropLayer };
		edit(json.backdrop);
		return () => parseManifest(json);
	};

	it("is kept as it is", () => {
		expect(change(() => {})().backdrop).toEqual(world.manifest.backdrop);
		expect(world.manifest.backdrop!.frame).toEqual(FRAME);
		expect(backdropLayout(world.manifest)).toMatchObject(FRAME);
	});

	it("is around the whole lattice in a world from before it said where its edge was", () => {
		const old = change((b) => delete b.frame)();
		expect(old.backdrop).not.toHaveProperty("frame");
		expect(backdropLayout(old)).toMatchObject({ west: 0, south: 0, width: 44999, height: 24999 });
	});

	it.each<[string, (backdrop: Record<string, any>) => void]>([
		["another encoding", (b) => (b.encoding = "float32")],
		["no edge", (b) => delete b.edge],
		["a bad hash", (b) => (b.land.hash = "../x")],
		["a zero scale", (b) => (b.edge.scale = 0)],
		["spacings that do not fit", (b) => (b.land.spacing = 60)],
		["rows that are not numbers", (b) => (b.land.rows = ["0", 50])],
		["rows out of order", (b) => (b.land.rows = [0, 100, 50])],
		["no row at the edge", (b) => (b.land.rows = [-64, 50])],
		["nothing outside", (b) => (b.land.rows = [-64, 0])],
		["an edge that is not on the lattice", (b) => (b.frame.width = 44_999)],
		["ground in an unknown form", (b) => (b.ground = { encoding: "uint16" })],
	])("is rejected with %s", (_, edit) => {
		expect(change(edit)).toThrow(ManifestError);
	});
});
