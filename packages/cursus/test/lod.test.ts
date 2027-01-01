import { describe, expect, it } from "vite-plus/test";
import { parseManifest, TerrainGrid, type TileAddress } from "../src/data.ts";
import {
	EAST,
	type LodNode,
	type LodOptions,
	NORTH,
	SOUTH,
	TerrainLod,
	WEST,
} from "../src/rendering/lod.ts";
import { tilesCovering, WHOLE_AREA } from "../scripts/synthetic-world.ts";

const grid = new TerrainGrid(
	parseManifest({
		format: "cursus-world",
		version: 0,
		game: "g",
		style: "s",
		reconstruction: "r",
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
			tiles: {},
		},
	}),
);

/** Every tile touching SU14SW. */
function firstTile(): TileAddress[] {
	const tiles: TileAddress[] = [];
	for (let level = 0; level < 9; level++) {
		for (let x = grid.tileAt(level, 25000); x <= grid.tileAt(level, 29999); x++) {
			for (let y = grid.tileAt(level, 5000); y <= grid.tileAt(level, 9999); y++) {
				tiles.push({ level, x, y });
			}
		}
	}
	return tiles;
}

function load(node: LodNode): void {
	node.ready = true;
	node.min = 60;
	node.max = 130;
	node.error = 0.05 * 2 ** node.level;
}

const shownOf = (lod: TerrainLod) => lod.shown.slice(0, lod.shownCount);

function contains(node: LodNode, level: number, x: number, y: number): boolean {
	const shift = 2 ** (node.level - level);
	return (
		node.level >= level && Math.floor(x / shift) === node.x && Math.floor(y / shift) === node.y
	);
}

/** Checks that the selection covers each finest tile once and obeys the level rule. */
function checkSelection(lod: TerrainLod, tiles: TileAddress[]): void {
	const shown = shownOf(lod);
	const owner = new Map<string, LodNode>();
	for (const { level, x, y } of tiles) {
		if (level !== 0) continue;
		const owners = shown.filter((node) => contains(node, 0, x, y));
		expect(owners).toHaveLength(1);
		owner.set(`${x},${y}`, owners[0]!);
	}
	for (const [key, node] of owner) {
		const [x, y] = key.split(",").map(Number) as [number, number];
		const pairs = [
			[owner.get(`${x + 1},${y}`), EAST, WEST],
			[owner.get(`${x},${y + 1}`), NORTH, SOUTH],
		] as const;
		for (const [other, side, opposite] of pairs) {
			if (!other || other === node) continue;
			const difference = node.level - other.level;
			expect(Math.abs(difference)).toBeLessThanOrEqual(1);
			if (difference === 0) {
				expect(node.edgeMorph[side]).toBe(other.edgeMorph[opposite]);
			} else {
				const [fine, fineSide, coarse, coarseSide] =
					difference < 0 ? [node, side, other, opposite] : [other, opposite, node, side];
				expect(fine.edgeMorph[fineSide]).toBe(1);
				expect(coarse.edgeMorph[coarseSide]).toBe(0);
			}
		}
	}
}

function run(options: LodOptions = {}) {
	const tiles = firstTile();
	return { tiles, lod: new TerrainLod(grid, tiles, options) };
}

const view = (easting: number, northing: number, height = 100) => ({
	easting,
	northing,
	height,
	pixelScale: 800,
});

describe("TerrainLod over the whole area", () => {
	const tiles = tilesCovering(WHOLE_AREA);
	const places = {
		"the middle": [407500, 147500],
		"easting 400000": [400000, 145000],
		"the south-west corner": [385001, 135001],
		"the north-east corner": [429999, 159999],
		"the east edge": [429999, 147500],
		"outside the area": [380000, 150000],
	} as const;

	it.each(Object.entries(places))("selects a bounded number of tiles at %s", (_, [e, n]) => {
		const lod = new TerrainLod(grid, tiles);
		expect(lod.nodes).toHaveLength(23_056);
		for (const node of lod.nodes) {
			load(node);
			// Ground so rough that every tile splits as far away as it may.
			node.error = 1e6;
		}
		for (let k = 0; k < 10; k++) lod.update(view(e, n), 1 / 60, true);
		expect(lod.settled).toBe(true);
		expect(lod.requiredCount).toBeLessThan(250);
		expect(lod.shownCount).toBeLessThan(200);
		const shown = shownOf(lod);
		// Together they cover the area, which is 176 by 98 finest tiles, once.
		const finest = shown.reduce((sum, { level, x, y }) => {
			const size = 2 ** level;
			return (
				sum + (Math.min((x + 1) * size, 176) - x * size) * (Math.min((y + 1) * size, 98) - y * size)
			);
		}, 0);
		expect(finest).toBe(176 * 98);
	});

	it("does not ask for fine tiles far below the viewer", () => {
		const lod = new TerrainLod(grid, tiles);
		load(lod.roots[0]!);
		const asked = new Set<LodNode>();
		for (let round = 0; round < 20; round++) {
			lod.update(view(407500, 147500, 3000), 1 / 60, true);
			for (const node of lod.required.slice(0, lod.requiredCount)) asked.add(node);
			for (const node of asked) load(node);
		}
		expect(lod.settled).toBe(true);
		expect(Math.min(...[...asked].map((node) => node.level))).toBeGreaterThanOrEqual(3);
		expect(asked.size).toBeLessThan(60);
	});

	it("keeps the selection whole beside tiles that do not exist", () => {
		// A missing 5 km source tile, and everything that lay wholly inside it.
		const some = tiles.filter(({ level, x, y }) => {
			const span = 256 * 2 ** level;
			const inside = (at: number, from: number) =>
				at * span >= from && (at + 1) * span < from + 5000;
			return !(inside(x, 20000) && inside(y, 10000));
		});
		expect(some.length).toBeLessThan(tiles.length - 300);
		const near = some.filter(
			({ level, x, y }) => level === 0 && x > 70 && x < 100 && y > 30 && y < 65,
		);
		const lod = new TerrainLod(grid, some);
		for (const node of lod.nodes) load(node);
		for (const [e, n] of [
			[404990, 147000],
			[407500, 147500],
		] as const) {
			for (let k = 0; k < 10; k++) lod.update(view(e, n), 1 / 60, true);
			expect(lod.settled).toBe(true);
			checkSelection(lod, near);
		}
	});
});

describe("TerrainLod", () => {
	it("shows the finest level near the viewer once everything has loaded", () => {
		const { tiles, lod } = run();
		for (const node of lod.nodes) load(node);
		for (let k = 0; k < 4; k++) lod.update(view(412250, 142190), 1 / 60, true);
		checkSelection(lod, tiles);
		expect(lod.settled).toBe(true);
		const shown = shownOf(lod);
		for (const node of shown) {
			if (node.distance < 200) expect(node.level).toBe(0);
		}
		expect(shown.length).toBeLessThan(120);
		expect(Math.max(...shown.map((node) => node.level))).toBeGreaterThan(1);
	});

	it("keeps the selection whole while tiles load in any order on a fast flight", () => {
		const { tiles, lod } = run();
		let seed = 7;
		const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
		const previous = new Map<LodNode, number[]>();
		for (let frame = 0; frame < 1500; frame++) {
			const t = frame / 1500;
			lod.update(
				view(409500 + 6000 * t, 142500 + 2400 * Math.sin(t * 9), 100 + 400 * t * t),
				1 / 60,
			);
			for (let k = 0; k < lod.requiredCount; k++) {
				if (!lod.required[k]!.ready && random() < 0.05) load(lod.required[k]!);
			}
			// Evict tiles that are not required, as a full memory pool would.
			if (frame % 10 === 0) {
				for (const node of lod.nodes) if (node.requiredFrame !== lod.frame) node.ready = false;
			}
			if (frame % 5 === 0) checkSelection(lod, tiles);

			// Nothing may jump: a tile still shown blends gradually on every edge.
			const shown = shownOf(lod);
			for (const node of shown) {
				expect(node.ready || node.parent === undefined).toBe(true);
				const before = previous.get(node);
				if (!before) continue;
				for (let side = 0; side < 4; side++) {
					const jump = Math.abs(node.edgeMorph[side]! - before[side]!);
					expect(jump).toBeLessThan(0.05);
				}
			}
			previous.clear();
			for (const node of shown) previous.set(node, [...node.edgeMorph]);
		}
		// A 1,500-frame simulation: about 2 s on a laptop and over 5 s on a CI runner.
	}, 30_000);

	it("starts children in their parent's shape", () => {
		const { lod } = run({ morphSeconds: 0.5 });
		for (const node of lod.nodes) load(node);
		lod.update(view(412250, 142190), 0.1);
		const first = shownOf(lod);
		expect(first.every((node) => node.morph === 1 && node.level === 7)).toBe(true);
		lod.update(view(412250, 142190), 0.1);
		expect(shownOf(lod)[0]!.morph).toBeCloseTo(0.8, 9);
	});

	it("merges again when the viewer leaves, and then settles", () => {
		const { tiles, lod } = run();
		for (const node of lod.nodes) load(node);
		for (let k = 0; k < 600; k++) lod.update(view(412250, 142190), 1 / 60);
		const near = lod.shownCount;
		for (let k = 0; k < 600; k++) lod.update(view(412250, 142190, 30_000), 1 / 60);
		checkSelection(lod, tiles);
		expect(lod.settled).toBe(true);
		expect(lod.shownCount).toBeLessThan(near / 4);
	});

	it("reaches fine tiles whose coarser tiles were never published", () => {
		const lod = new TerrainLod(grid, [{ level: 0, x: 97, y: 19 }]);
		expect(lod.nodes).toHaveLength(9);
		expect(lod.nodes.filter((node) => node.published)).toHaveLength(1);
		lod.update(view(410050, 140050), 1 / 60, true);
		expect(lod.required.slice(0, lod.requiredCount).some((node) => node.level === 0)).toBe(true);
		for (const node of lod.nodes) load(node);
		for (let k = 0; k < 3; k++) lod.update(view(410050, 140050), 1 / 60, true);
		expect(shownOf(lod).map((node) => node.level)).toEqual([0]);
	});
});
