import { Color } from "three/webgpu";
import { describe, expect, it } from "vite-plus/test";
import { type BuildingRecord, type Polygon, TreeChunk, type VectorChunk } from "../src/data.ts";
import type { Position } from "../src/data/vectors.ts";
import { GROUND_COLOURS, groundPalette } from "../src/rendering/palette.ts";
import {
	buildGroundColours,
	buildSolidMesh,
	buildTreeInstances,
	extrudeSolid,
	treeShape,
} from "../src/streaming.ts";
import { polygonDistance } from "../src/streaming/polygon.ts";
import { fixtureWorld } from "./helpers.ts";

const square = (west: number, south: number, size: number): Position[] => [
	[west, south],
	[west + size, south],
	[west + size, south + size],
	[west, south + size],
];
const COURTYARD: Polygon = {
	outer: square(0, 0, 1000),
	holes: [square(300, 300, 400).reverse()],
};

/** Area, and the normal that the winding gives, of each triangle. */
function triangles(positions: Float32Array, index: Uint32Array) {
	const corner = (k: number) => [0, 1, 2].map((axis) => positions[index[k]! * 3 + axis]!);
	return Array.from({ length: index.length / 3 }, (_, k) => {
		const [a, b, c] = [corner(k * 3), corner(k * 3 + 1), corner(k * 3 + 2)];
		const u = b!.map((value, axis) => value - a![axis]!);
		const v = c!.map((value, axis) => value - a![axis]!);
		const cross = [
			u[1]! * v[2]! - u[2]! * v[1]!,
			u[2]! * v[0]! - u[0]! * v[2]!,
			u[0]! * v[1]! - u[1]! * v[0]!,
		];
		const length = Math.hypot(...cross);
		const middle = a!.map((value, axis) => (value + b![axis]! + c![axis]!) / 3);
		return { area: length / 2, normal: cross.map((value) => value / length), middle };
	});
}

describe("extrudeSolid", () => {
	const solid = { footprint: COURTYARD, base: 10_000, height: 500, minHeight: 0 };

	it("raises walls and a flat roof, leaving holes open", () => {
		const { positions, index } = extrudeSolid(solid);
		const all = triangles(positions, index);
		const roof = all.filter(({ normal }) => normal[1]! > 0.9);
		const walls = all.filter(({ normal }) => Math.abs(normal[1]!) < 0.1);
		expect(roof.length + walls.length).toBe(all.length);
		const sum = (list: typeof all) => list.reduce((total, { area }) => total + area, 0);
		expect(sum(roof)).toBeCloseTo(100 - 16, 3);
		// 40 m outside and 16 m in the courtyard, 5 m high and 0.3 m into the ground.
		expect(sum(walls)).toBeCloseTo((40 + 16) * 5.3, 3);
		for (const { middle } of roof) expect(middle[1]).toBeCloseTo(105, 4);
	});

	it("closes the underside of what is held up, and leaves the gap below it open", () => {
		const { positions, index } = extrudeSolid({ ...solid, minHeight: 400 });
		const all = triangles(positions, index);
		const sum = (list: typeof all) => list.reduce((total, { area }) => total + area, 0);
		const under = all.filter(({ normal }) => normal[1]! < -0.9);
		expect(sum(under)).toBeCloseTo(100 - 16, 3);
		for (const { middle } of under) expect(middle[1]).toBeCloseTo(104, 4);
		const walls = all.filter(({ normal }) => Math.abs(normal[1]!) < 0.1);
		expect(sum(walls)).toBeCloseTo((40 + 16) * 1, 3);
		const heights = positions.filter((_, k) => k % 3 === 1);
		expect([Math.min(...heights), Math.max(...heights)]).toEqual([104, 105]);
	});

	it("faces outwards, from the courtyard too, whichever way the rings run", () => {
		const backwards = {
			...solid,
			footprint: { outer: square(0, 0, 1000).reverse(), holes: [square(300, 300, 400)] },
		};
		for (const each of [solid, backwards]) {
			const { positions, index } = extrudeSolid(each);
			for (const { normal, middle } of triangles(positions, index)) {
				if (normal[1]! > 0.9) continue;
				// A step out from a wall is off the footprint, and a step in is on it.
				const beside = (step: number) =>
					polygonDistance(
						COURTYARD,
						(middle[0]! + normal[0]! * step) * 100,
						-(middle[2]! + normal[2]! * step) * 100,
					);
				expect(beside(0.1)).toBeGreaterThan(0);
				expect(beside(-0.1)).toBe(0);
			}
		}
	});
});

const building = (outer: Position[]): BuildingRecord => ({
	id: "f_1",
	part: 0,
	class: "building",
	name: null,
	state: "intact",
	version: "observed",
	confidence: "mapped",
	bounds: [0, 0, 0, 0],
	footprint: { outer, holes: [] },
	base: 0,
	height: 300,
	minHeight: 0,
	heightSource: "measured",
});
const chunkOf = (buildings: BuildingRecord[]): VectorChunk => ({
	blocks: [],
	buildings,
	sites: [],
	ways: [],
});

describe("buildSolidMesh", () => {
	it("draws a building that is in several chunks once", () => {
		const size = 102_400;
		// An L around the corner where four chunks meet, and none of it in the north-east one.
		const ell: Position[] = [
			[-900, -900],
			[700, -900],
			[700, -100],
			[-100, -100],
			[-100, 800],
			[-900, 800],
		];
		for (const shift of [0, 50, -50, 100]) {
			let drawn = 0;
			for (const [x, y] of [
				[0, 0],
				[1, 0],
				[0, 1],
			] as const) {
				const outer = ell.map(([east, north]): Position => [
					east + shift + (1 - x) * size,
					north + shift + (1 - y) * size,
				]);
				drawn += buildSolidMesh(chunkOf([building(outer)]), 1024)?.count ?? 0;
			}
			expect(drawn).toBe(1);
		}
	});

	it("marks stone, and is nothing for a chunk with nothing to draw", () => {
		const chunk = chunkOf([building(square(100, 100, 500))]);
		chunk.blocks = [{ ...building(square(2000, 100, 100)), material: null }];
		const { surfaces, count, sphere } = buildSolidMesh(chunk, 1024)!;
		expect(count).toBe(2);
		expect(new Set(surfaces.filter((_, k) => k % 4 === 3))).toEqual(new Set([0, 127]));
		expect(sphere[0]).toBeCloseTo(11, 4);
		expect(buildSolidMesh(chunkOf([]), 1024)).toBeUndefined();
		// A footprint with no area has nothing to show.
		const flat: Position[] = [
			[0, 0],
			[100, 0],
			[200, 0],
		];
		expect(buildSolidMesh(chunkOf([building(flat)]), 1024)).toBeUndefined();
	});
});

describe("the surface of a block", () => {
	const surfaceOf = (material: string | null) => {
		const chunk = chunkOf([]);
		chunk.blocks = [{ ...building(square(100, 100, 100)), material }];
		const { surfaces } = buildSolidMesh(chunk, 1024)!;
		const found = new Set(surfaces.filter((_, k) => k % 4 === 3));
		expect(found.size).toBe(1);
		return [...found][0]!;
	};

	it("tells kinds of stone apart, and takes one it does not know as plain stone", () => {
		const known = ["sarsen", "bluestone", "sandstone"].map(surfaceOf);
		expect(new Set([0, 127, ...known]).size).toBe(5);
		expect([surfaceOf(null), surfaceOf("granite")]).toEqual([127, 127]);
	});
});

describe("trees", () => {
	it("makes up a crown where none was measured, and takes an unknown type as broadleaved", () => {
		expect(treeShape(20, 3.5, 0).crownRadius).toBe(3.5);
		expect(treeShape(20, 0, 0)).toEqual(treeShape(20, 0, 1));
		expect(treeShape(20, 0, 0).crownRadius).toBeCloseTo(6, 6);
		expect(treeShape(20, 0, 2).crownRadius).toBeLessThan(5);
		expect(treeShape(45, 0, 0).crownRadius).toBe(8);
	});

	it("lays out a chunk's trees in metres", () => {
		const trees = new TreeChunk(2);
		trees.east.set([1000, 5000]);
		trees.north.set([2000, 9000]);
		trees.ground.set([10_000, 11_000]);
		trees.height.set([1000, 2000]);
		trees.type.set([0, 2]);
		const { feet, shapes, count, sphere } = buildTreeInstances(trees)!;
		expect(count).toBe(2);
		expect([...feet]).toEqual([10, 100, -20, 10, 50, 110, -90, 20]);
		expect(shapes[3]).toBeLessThan(1);
		expect(shapes[7]).toBeGreaterThanOrEqual(1);
		for (const tree of [0, 1]) {
			const top = [feet[tree * 4]!, feet[tree * 4 + 1]! + feet[tree * 4 + 3]!, feet[tree * 4 + 2]!];
			const away = Math.hypot(...top.map((value, axis) => value - sphere[axis]!));
			expect(away).toBeLessThanOrEqual(sphere[3]);
		}
		expect(buildTreeInstances(new TreeChunk(0))).toBeUndefined();
	});
});

describe("ground colours", () => {
	const TABLE = {
		"2": { name: "tarmac", priority: 110 },
		"8": { name: "arable", priority: 50 },
		"9": { name: "grassland", priority: 40 },
		"77": { name: "lava", priority: 1 },
	};
	const LAYOUT = { intervals: 16, apron: 1 };
	const STRIDE = 19;
	const palette = groundPalette(TABLE);
	type At = { i?: number; j?: number; step?: number };
	/** Paints a tile whose classes come from a function of lattice position. */
	const paint = (
		classAt: (i: number, j: number) => number,
		{ i = 0, j = 0, step = 1 }: At = {},
	) => {
		const codes = new Uint8Array(STRIDE * STRIDE);
		for (let k = 0; k < codes.length; k++) {
			codes[k] = classAt(i + ((k % STRIDE) - 1) * step, j + (Math.floor(k / STRIDE) - 1) * step);
		}
		const picture = buildGroundColours({ codes, palette, i, j, step }, LAYOUT);
		return (a: number, b: number) => {
			const pixel = ((b + 1) * STRIDE + a + 1) * 4;
			return [...picture.subarray(pixel, pixel + 4)];
		};
	};
	const bytes = (name: string) => {
		const hex = new Color(GROUND_COLOURS[name]!.colour).getHex();
		return [hex >> 16, (hex >> 8) & 255, hex & 255, Math.round(GROUND_COLOURS[name]!.varies * 255)];
	};

	it("gives each class its colour, by its name in the manifest's table", () => {
		expect(paint(() => 2)(5, 5)).toEqual(bytes("tarmac"));
		expect(paint(() => 9)(0, 16)).toEqual(bytes("grassland"));
		// No data, a class that is not in the table, and one that this client has no colour for.
		for (const code of [0, 200, 77]) expect(paint(() => code)(5, 5)).toEqual(bytes("grassland"));
	});

	it("has a colour for every class that the pipeline publishes", async () => {
		const { manifest } = await fixtureWorld();
		if (manifest.version !== 1) throw new Error("not version 1");
		const names = Object.values(manifest.classes.table).map(({ name }) => name);
		expect(names.filter((name) => !(name in GROUND_COLOURS))).toEqual([]);
	});

	it("spreads an edge between two classes over several samples", () => {
		const at = paint((i) => (i < 8 ? 2 : 9));
		const reds = [5, 6, 7, 8, 9, 10].map((a) => at(a, 8)[3]!);
		const [tarmac, grass] = [bytes("tarmac")[3]!, bytes("grassland")[3]!];
		expect(reds.slice(0, 2)).toEqual([tarmac, tarmac]);
		expect(reds.slice(4)).toEqual([grass, grass]);
		expect(reds[2]).toBeCloseTo(tarmac + (grass - tarmac) / 4, -0.5);
		expect(reds[3]).toBeCloseTo(tarmac + ((grass - tarmac) * 3) / 4, -0.5);
	});

	it("agrees between tiles along the edge that they share", () => {
		const ground = (i: number, j: number) => [2, 8, 9][(i * 7 + j * 13 + ((i * j) % 5)) % 3]!;
		const west = paint(ground, { i: 1600, j: 800 });
		const east = paint(ground, { i: 1616, j: 800 });
		for (let b = 0; b <= 16; b++) expect(west(16, b)).toEqual(east(0, b));
	});

	it("shows a second colour in patches, in the same places at every level", () => {
		const fine = paint(() => 8, { i: 3200, j: 800 });
		const coarse = paint(() => 8, { i: 3200, j: 800, step: 16 });
		expect(fine(0, 0)).toEqual(coarse(0, 0));
		expect(fine(16, 16)).toEqual(coarse(1, 1));
		const seen = new Set<string>();
		for (let k = 0; k < 20; k++) seen.add(paint(() => 8, { i: k * 150, j: 0 })(0, 0).join());
		expect(seen.size).toBeGreaterThan(5);
	});
});
