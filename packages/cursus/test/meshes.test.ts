import { Color } from "three/webgpu";
import { describe, expect, it } from "vite-plus/test";
import {
	type BlockRecord,
	type BuildingRecord,
	type Polygon,
	TreeChunk,
	type VectorChunk,
} from "../src/data.ts";
import type { Position } from "../src/data/vectors.ts";
import { GROUND_COLOURS, groundPalette } from "../src/rendering/palette.ts";
import {
	buildGroundColours,
	buildSoftStones,
	buildSolidMesh,
	buildTreeInstances,
	extrudeSolid,
	treeShape,
} from "../src/streaming.ts";
import { castToPrism, castToSolid } from "../src/streaming/pick.ts";
import { polygonDistance } from "../src/streaming/polygon.ts";
import { solidDistance } from "../src/streaming/solid-shape.ts";
import { buildContact, contactShade } from "../src/streaming/stone-contact.ts";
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
	roofs: [],
	type: null,
	use: null,
	useSource: null,
	storeys: null,
	open: false,
	wall: null,
	wallSource: null,
	wallColour: null,
	details: [],
	cover: null,
	coverSource: null,
});
const block = (outer: Position[], shape: Partial<BlockRecord> = {}): BlockRecord => ({
	...building(outer),
	bounds: [
		Math.min(...outer.map(([x]) => x)),
		Math.min(...outer.map(([, y]) => y)),
		Math.max(...outer.map(([x]) => x)),
		Math.max(...outer.map(([, y]) => y)),
	],
	material: null,
	taper: 0,
	lean: [0, 0],
	slope: [0, 0],
	...shape,
});
const chunkOf = (buildings: BuildingRecord[]): VectorChunk => ({
	barriers: [],
	blocks: [],
	buildings,
	decks: [],
	sites: [],
	things: [],
	hasThings: true,
	waters: [],
	wires: [],
	yards: [],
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
		chunk.blocks = [block(square(2000, 100, 100))];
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
		chunk.blocks = [{ ...block(square(100, 100, 100)), material }];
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

/** The corners of a mesh at a height in metres, as eastings and northings in metres. */
function cornersAt(positions: Float32Array, height: number): string[] {
	const found = new Set<string>();
	for (let k = 0; k < positions.length; k += 3) {
		if (Math.abs(positions[k + 1]! - height) > 1e-4) continue;
		found.add(`${positions[k]!.toFixed(3)},${(-positions[k + 2]!).toFixed(3)}`);
	}
	return [...found].sort();
}

describe("the shape of a block", () => {
	const foot = square(100, 100, 200);

	it("is its footprint raised straight up, if it has no taper, lean or slope", () => {
		const { positions, index } = extrudeSolid(block(square(0, 0, 100)));
		// As it was written before blocks had shapes: one wall, and the roof.
		expect(Array.from(positions.slice(0, 12), (each) => +each.toFixed(3))).toEqual([
			0, -0.3, 0, 1, -0.3, 0, 1, 3, 0, 0, 3, 0,
		]);
		expect(Array.from(index.slice(0, 6))).toEqual([0, 1, 2, 0, 2, 3]);
		expect(cornersAt(positions, 3)).toEqual(
			["0.000,0.000", "0.000,1.000", "1.000,0.000", "1.000,1.000"].sort(),
		);
		const plain = { footprint: { outer: foot, holes: [] }, base: 0, height: 300, minHeight: 0 };
		expect(extrudeSolid(block(foot))).toEqual(extrudeSolid(plain));
	});

	it("narrows about the middle of its foot, and leans", () => {
		const { positions } = extrudeSolid(block(foot, { taper: 500, lean: [80, -30] }));
		expect(cornersAt(positions, 3)).toEqual(
			["2.300,1.200", "2.300,2.200", "3.300,1.200", "3.300,2.200"].sort(),
		);
		// At the ground, which is a tenth of the way up from the bottom of the mesh, it is its footprint.
		const wall = positions.slice(0, 12);
		const atGround = (axis: number) => wall[axis]! + (wall[9 + axis]! - wall[axis]!) * (0.3 / 3.3);
		expect([atGround(0), -atGround(2)]).toEqual([expect.closeTo(1, 4), expect.closeTo(1, 4)]);
	});

	it("slopes from its highest corner, and its faces look the way that they are wound", () => {
		const shape = { taper: 300, lean: [40, 20], slope: [500, -250] } as const;
		const solid = block(foot, { ...shape, lean: [40, 20], slope: [500, -250] });
		const chunk = chunkOf([]);
		chunk.blocks = [solid];
		const { positions, surfaces, index } = buildSolidMesh(chunk, 1024)!;
		// The top is 1.4 m across, so it falls by 0.7 m to the west and 0.35 m to the north.
		const roof = [...positions].filter((_, k) => k % 3 === 1).slice(-4);
		expect(Math.max(...roof)).toBeCloseTo(3, 4);
		expect(Math.min(...roof)).toBeCloseTo(3 - 1.05, 4);
		for (const [k, { normal }] of triangles(positions, index).entries()) {
			for (let n = 0; n < 3; n++) {
				const vertex = index[k * 3 + n]!;
				const facing = normal.reduce(
					(sum, v, axis) => sum + (v * surfaces[vertex * 4 + axis]!) / 127,
					0,
				);
				expect(facing).toBeGreaterThan(0.97);
			}
		}
	});

	it("leaves a tapered upright under its lintel", () => {
		const upright = block(foot, { taper: 300 });
		const lintel = block(
			[
				[150, 150],
				[800, 150],
				[800, 250],
				[150, 250],
			],
			{ minHeight: 300, height: 400 },
		);
		const top = cornersAt(extrudeSolid(upright).positions, 3);
		expect(top).toHaveLength(4);
		const resting = top.filter((corner) => {
			const [x, y] = corner.split(",").map((each) => Number(each) * 100);
			return polygonDistance(lintel.footprint, x!, y!) < 50;
		});
		expect(resting).toHaveLength(4);
	});

	it("is found by distance at the height asked about", () => {
		const leaning = block(foot, { lean: [300, 0] });
		// Beyond its foot and beneath its top.
		expect(solidDistance(leaning, 450, 200, 0, 50)).toBeGreaterThan(90);
		expect(solidDistance(leaning, 450, 200, 200, 300)).toBe(0);
		expect(solidDistance(leaning, 200, 200, 250, 300)).toBeGreaterThan(100);
		expect(solidDistance(leaning, 200, 200, 300, 400)).toBe(Infinity);
		expect(solidDistance(block(foot, { minHeight: 200 }), 200, 200, 0, 200)).toBe(Infinity);
	});

	it("is what a ray meets", () => {
		const down = (x: number) => ({ x, y: 200, z: 1000, dx: 0, dy: 0, dz: -1 });
		const leaning = block(foot, { lean: [300, 0] });
		expect(castToSolid(leaning, down(550))).toBeCloseTo(700, 2);
		// The back of it slopes away from over its foot.
		expect(castToSolid(leaning, down(150))).toBeCloseTo(950, 2);
		expect(castToSolid(leaning, down(650))).toBeUndefined();
		// Triangle by triangle comes to the same as the prism.
		const plain = block(foot);
		const nearly = block(foot, { slope: [1e-9, 0] });
		for (let k = 0; k < 40; k++) {
			const angle = k / 3;
			const [dx, dy, dz] = [Math.cos(angle) * 0.8, Math.sin(angle) * 0.8, -0.6];
			const ray = { x: 200 - dx * 500 + k, y: 200 - dy * 500, z: 400, dx, dy, dz };
			const expected = castToPrism(plain.footprint, 0, 300, ray);
			const found = castToSolid(nearly, ray);
			if (expected === undefined) expect(found).toBeUndefined();
			else expect(found).toBeCloseTo(expected, 1);
		}
	});
});

describe("buildSoftStones", () => {
	const upright = block(
		[
			[100, 100],
			[300, 100],
			[300, 200],
			[100, 200],
		],
		{ id: "a", base: 1000, height: 400, taper: 200 },
	);
	const lintel = block(
		[
			[120, 110],
			[700, 110],
			[700, 190],
			[120, 190],
		],
		{ id: "b", base: 1000, minHeight: 400, height: 480 },
	);
	const only = (data: NonNullable<ReturnType<typeof buildSoftStones>>, form: "fine" | "coarse") => {
		const [start, count] = data.forms[form];
		return data.index.slice(start, start + count);
	};

	it.each(["fine", "coarse"] as const)(
		"closes every stone, facing outwards, near its shape: %s",
		(form) => {
			for (const stone of [
				upright,
				{ ...upright, lean: [60, 30] as Position, slope: [100, 50] as Position },
				lintel,
			]) {
				const data = buildSoftStones([stone], 1024)!;
				const index = only(data, form);
				expect(index.length / 3).toBeLessThan(form === "fine" ? 900 : 160);
				// Every edge is there once each way round, if vertices at the same place are one.
				const edges = new Map<string, number>();
				const name = (n: number) =>
					[0, 1, 2].map((axis) => data.positions[n * 3 + axis]!.toFixed(5)).join();
				for (let k = 0; k < index.length; k += 3) {
					for (const [a, b] of [
						[0, 1],
						[1, 2],
						[2, 0],
					] as const) {
						const ends = [name(index[k + a]!), name(index[k + b]!)];
						if (ends[0] === ends[1]) continue;
						const key = ends.join(" ");
						const back = [...ends].reverse().join(" ");
						if (edges.get(back)) edges.set(back, edges.get(back)! - 1);
						else edges.set(key, (edges.get(key) ?? 0) + 1);
					}
				}
				const open = [...edges].filter(([, count]) => count > 0).map(([key]) => key);
				// A stone that stands on the ground has no underside, and nothing else is open.
				const bottom = (stone.base - 30) / 100;
				for (const key of open) {
					for (const end of key.split(" "))
						expect(Number(end.split(",")[1])).toBeCloseTo(bottom, 3);
				}
				expect(open.length > 0).toBe(stone.minHeight === 0);
				let volume = 0;
				for (const { area, normal, middle } of triangles(data.positions, index)) {
					if (area > 1e-9)
						volume +=
							(area *
								(normal[0]! * middle[0]! +
									normal[1]! * (middle[1]! - bottom) +
									normal[2]! * middle[2]!)) /
							3;
				}
				const plain = extrudeSolid(stone);
				let expected = 0;
				for (const { area, normal, middle } of triangles(plain.positions, plain.index)) {
					if (area > 1e-9)
						expected +=
							(area *
								(normal[0]! * middle[0]! +
									normal[1]! * (middle[1]! - bottom) +
									normal[2]! * middle[2]!)) /
							3;
				}
				expect(volume / expected).toBeGreaterThan(0.85);
				expect(volume / expected).toBeLessThan(1.05);
				// No part of it is much more than a decimetre outside its recorded shape.
				for (const n of new Set(index)) {
					const [x, y, z] = [0, 1, 2].map(
						(axis) => data.positions[n * 3 + axis]! * 100,
					) as Position & number[];
					expect(y!).toBeLessThanOrEqual(stone.base + stone.height + 0.01);
					const away = solidDistance(stone, x!, -z!, y! - 1, y! + 1);
					if (y! > stone.base && away !== Infinity) expect(away).toBeLessThan(12);
				}
			}
		},
	);

	it("is the same every time, and different for another stone", () => {
		const first = buildSoftStones([upright], 1024);
		expect(buildSoftStones([upright], 1024)).toEqual(first);
		const other = buildSoftStones([{ ...upright, id: "c" }], 1024)!;
		expect(other.positions).not.toEqual(first!.positions);
	});

	it("keeps the top of a stone level where a lintel rests on it, and no other", () => {
		const highest = (stones: BlockRecord[]) => {
			const data = buildSoftStones(stones, 1024)!;
			const [start, count] = data.forms.fine;
			const first = data.index.slice(start, start + count / stones.length);
			return Math.max(...[...first].map((n) => data.positions[n * 3 + 1]!));
		};
		const data = buildSoftStones([upright, lintel], 1024)!;
		// Its rim and its middle are all at 14 m, which is where the lintel's underside is.
		expect(cornersAt(data.positions, 14).length).toBeGreaterThan(20);
		expect(highest([upright])).toBeLessThan(13.999);
	});

	it("spreads a stone at its foot, and wears a bluestone rounder than a sarsen", () => {
		/** Mean distance outside the recorded outline, between two heights in metres above the base. */
		const outside = (stone: BlockRecord, low: number, high: number) => {
			const data = buildSoftStones([stone], 1024)!;
			const found = [...new Set(only(data, "fine"))].flatMap((n) => {
				const [x, y, z] = [0, 1, 2].map((axis) => data.positions[n * 3 + axis]!) as number[];
				if (y! - 10 < low || y! - 10 > high) return [];
				const [dx, dy] = [Math.abs(x! - 2) - 1, Math.abs(-z! - 1.5) - 0.5];
				return [Math.max(dx, dy)];
			});
			return found.reduce((sum, each) => sum + each, 0) / found.length;
		};
		const straight = { ...upright, taper: 0, material: "sarsen" };
		expect(outside(straight, -0.01, 0.01)).toBeGreaterThan(outside(straight, 0.25, 1) + 0.02);
		const narrowest = (material: string) =>
			outside({ ...straight, material } as BlockRecord, 3.4, 4);
		expect(narrowest("bluestone")).toBeLessThan(narrowest("sarsen") - 0.02);
	});

	it("makes a boulder of a stone that comes nearly to a point: broad above a narrow foot", () => {
		const heel: BlockRecord = { ...upright, material: "sarsen", taper: 550 };
		const wider = (stone: BlockRecord, low: number, high: number) => {
			const data = buildSoftStones([stone], 1024)!;
			const xs = [...new Set(only(data, "fine"))]
				.filter((n) => {
					const y = data.positions[n * 3 + 1]! - 10;
					return y >= low && y <= high;
				})
				.map((n) => data.positions[n * 3]!);
			return Math.max(...xs) - Math.min(...xs);
		};
		expect(wider(heel, 0.8, 1.6)).toBeGreaterThan(wider(heel, -0.01, 0.01));
		// What was worked, such as an upright of the circle, is not.
		const worked = { ...heel, taper: 220 };
		expect(wider(worked, 0.8, 1.6)).toBeLessThan(wider(worked, -0.01, 0.01));
	});

	it("leaves out what another chunk draws", () => {
		expect(
			buildSoftStones(
				[{ ...upright, footprint: { outer: square(-900, 100, 200), holes: [] } }],
				1024,
			),
		).toBeUndefined();
		expect(buildSoftStones([], 1024)).toBeUndefined();
	});
});

describe("the ground beside stones", () => {
	const stones = [{ outline: square(2, 2, 1), height: 3 }];

	it("is dark at the foot of one, and not further off", () => {
		expect(contactShade(stones, 2.5, 2.5)).toBe(1);
		const [near, further] = [contactShade(stones, 3.1, 2.5), contactShade(stones, 3.5, 2.5)];
		expect(near).toBeGreaterThan(further);
		expect(further).toBeGreaterThan(0);
		expect(contactShade(stones, 4.2, 2.5)).toBe(0);
		// One that lies low does not reach as far.
		expect(contactShade([{ ...stones[0]!, height: 0.2 }], 3.5, 2.5)).toBe(0);
	});

	it("has a picture of it, with nothing at the edge", () => {
		const size = 20;
		const picture = buildContact({
			stones: [...stones, { outline: square(-1, -1, 3), height: 3 }],
			size,
			spacing: 0.25,
		});
		const at = (x: number, y: number) =>
			picture[Math.floor(y / 0.25) * size + Math.floor(x / 0.25)]!;
		expect(at(2.6, 2.6)).toBe(255);
		expect(at(4.5, 4.5)).toBe(0);
		expect(at(3.1, 2.6)).toBe(Math.round(contactShade(stones, 3.125, 2.625) * 255));
		const edge = [...picture].filter((_, k) => k < size || k % size === 0 || k % size === size - 1);
		expect(Math.max(...edge)).toBe(0);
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
		const names = Object.values(manifest.classes.table).flatMap(({ name, variant }) =>
			variant === undefined ? [name] : [name, variant],
		);
		expect(names).toContain("worn_tarmac");
		expect(names.filter((name) => !(name in GROUND_COLOURS))).toEqual([]);
	});

	it("gives a sort of a class its own colour, or that of the class if it is not known", () => {
		const sorts = {
			"2": { name: "tarmac", priority: 110 },
			"18": { name: "tarmac", variant: "worn_tarmac", priority: 105 },
			"19": { name: "tarmac", variant: "red_tarmac", priority: 104 },
		};
		const colours = groundPalette(sorts);
		const of = (code: number) => [...colours.subarray(code * 8, code * 8 + 4)];
		expect(of(19)).toEqual(of(2));
		const worn = new Color(GROUND_COLOURS.worn_tarmac!.colour).toArray();
		for (const [n, value] of worn.entries()) expect(of(18)[n]).toBeCloseTo(value, 5);
		// Paler than what is in good repair.
		expect(of(18)[1]).toBeGreaterThan(of(2)[1]! * 1.3);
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
