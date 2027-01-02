import { DataUtils } from "three";
import { describe, expect, it } from "vite-plus/test";
import { parseManifest, TerrainGrid } from "../src/data.ts";
import { type LodNode, TerrainLod } from "../src/rendering/lod.ts";
import {
	doublingsBeside,
	EDGE_BASE,
	TileBlocks,
	holesBeside,
} from "../src/rendering/terrain-blocks.ts";
import { blockDoublings, measureBlocks } from "../src/streaming/terrain-blocks.ts";
import { halfFloat } from "../src/streaming/terrain-mesh.ts";

const CELLS = 64;
const PATCH = 16;

/** Ground with a smooth hill and rough places, in metres east and north. */
const ground = (e: number, n: number) =>
	80 +
	6 * Math.sin(e / 70) * Math.cos(n / 90) +
	(Math.floor(e / 40) % 3 === 0 && n > 50 ? 0.4 * Math.sin(e * 2.1 + n * 1.7) : 0);

interface Tile {
	node: LodNode;
	blocks: TileBlocks;
	frame: { x: number; z: number; step: number };
}

/** A tile whose south-west corner is at a place, with a sample every `step` metres, and perhaps a hole in it. */
function tile(e: number, n: number, step: number, hole = false, height = ground): Tile {
	const measured = measureBlocks(CELLS, (a, b) =>
		hole && a === 40 && b === 39 ? undefined : height(e + a * step, n + b * step),
	);
	const node = { x: e / (CELLS * step), y: n / (CELLS * step), children: [], split: false };
	return {
		node: { ...node, neighbours: [] } as unknown as LodNode,
		blocks: new TileBlocks(CELLS, measured, hole),
		frame: { x: e, z: -n, step },
	};
}

const view = { x: 20, y: 90, z: -20, pixelScale: 900, tolerance: 0.5 };
const always = () => true;

/** Edge vertices of a tile's blocks that the shader would draw, as "east,north". */
function corners({ blocks, frame }: Tile): { inner: Set<string>; area: number } {
	const inner = new Set<string>();
	let area = 0;
	for (let k = 0; k < blocks.count; k++) {
		const [i, j, step, edges] = blocks.values.subarray(k * 4, k * 4 + 4) as unknown as number[];
		const ratio = (side: number) => Math.max(1, Math.floor(edges! / EDGE_BASE ** side) % EDGE_BASE);
		area += (PATCH * step!) ** 2;
		for (let b = 0; b <= PATCH; b++) {
			for (let a = 0; a <= PATCH; a++) {
				if (a % PATCH !== 0 && b % PATCH !== 0) continue;
				const along = b === 0 ? ratio(2) : b === PATCH ? ratio(3) : 1;
				const up = a === 0 ? ratio(0) : a === PATCH ? ratio(1) : 1;
				const east = i! + Math.floor(a / along) * along * step!;
				const north = j! + Math.floor(b / up) * up * step!;
				inner.add(`${frame.x + east * frame.step},${-frame.z + north * frame.step}`);
			}
		}
	}
	return { inner, area };
}

/** Of a tile's vertices, those on a line of constant easting. */
const along = (each: Tile, e: number) =>
	[...corners(each).inner].filter((at) => at.startsWith(`${e},`)).toSorted();

describe("blocks of ground", () => {
	it("says how far off ground is with samples left out", () => {
		const flat = measureBlocks(64, (a, b) => 10 + a * 0.5 - b * 0.25);
		// 16 of the finest, 4, and 1.
		expect(blockDoublings(64)).toBe(2);
		expect(flat).toHaveLength(21 * 3);
		for (let k = 0; k < 21; k++) expect(flat[k * 3 + 2]).toBeCloseTo(0, 5);
		const spike = measureBlocks(64, (a, b) => (a === 21 && b === 5 ? 13 : 10));
		expect([spike[1 * 3], spike[1 * 3 + 1], spike[1 * 3 + 2]]).toEqual([10, 13, 0]);
		expect(spike[16 * 3 + 2]).toBe(3);
		expect(spike[17 * 3 + 2]).toBe(0);
		// Ground with a hole in it is only right in full.
		const hole = measureBlocks(64, (a, b) => (a === 40 && b === 8 ? undefined : 10));
		expect([0, 1, 2, 3].map((i) => hole[i * 3 + 2])).toEqual([0, 0, Infinity, 0]);
		// So is what is beside it, but not what is further away.
		expect([16, 17, 18, 19].map((i) => hole[i * 3 + 2])).toEqual([Infinity, Infinity, 0, 0]);
	});

	it("draws every sample when none may be left out, and far fewer when they would not be seen", () => {
		const near = tile(0, 0, 1);
		near.blocks.select(near.frame, { ...view, tolerance: 0 }, [], always);
		near.blocks.stitch(() => undefined);
		expect(near.blocks.count).toBe((CELLS / PATCH) ** 2);
		const far = tile(640, 0, 1);
		far.blocks.select(far.frame, view, [], always);
		far.blocks.stitch(() => undefined);
		expect(far.blocks.count).toBeLessThan(8);
		expect(corners(far).area).toBe(CELLS ** 2);
	});

	it("leaves out what is out of view", () => {
		const near = tile(0, 0, 1);
		near.blocks.select(near.frame, { ...view, tolerance: 0 }, [], (x) => x <= 32);
		near.blocks.stitch(() => undefined);
		expect(near.blocks.count).toBe(8);
		expect(near.blocks.doublings(3, 0)).toBeUndefined();
	});

	it("has the same samples on both sides wherever two blocks meet", () => {
		const one = tile(64, 64, 1);
		one.blocks.select(one.frame, view, [], always);
		one.blocks.stitch(() => undefined);
		const steps = new Set<number>();
		for (let k = 0; k < one.blocks.count; k++) steps.add(one.blocks.values[k * 4 + 2]!);
		expect(steps.size).toBeGreaterThan(1);
		// Any sample inside an edge that only one of two blocks has is a crack.
		for (let k = 0; k < one.blocks.count; k++) {
			for (let n = 0; n < one.blocks.count; n++) {
				const [a, b] = [k, n].map((at) => one.blocks.values.subarray(at * 4, at * 4 + 4));
				if (a![0]! + a![2]! * PATCH !== b![0]!) continue;
				const only = (values: Float32Array): Tile => ({
					...one,
					blocks: { count: 1, values } as unknown as TileBlocks,
				});
				const from = Math.max(a![1]!, b![1]!);
				const to = Math.min(a![1]! + a![2]! * PATCH, b![1]! + b![2]! * PATCH);
				const shared = (values: Float32Array) =>
					along(only(values), 64 + b![0]!).filter((at) => {
						const north = Number(at.split(",")[1]) - 64;
						return north >= from && north <= to;
					});
				expect(shared(a!)).toEqual(shared(b!));
			}
		}
	});

	it("meets tiles of the same level, and coarser ones, without cracks", () => {
		const west = tile(64, 0, 1);
		const same = tile(128, 0, 1);
		// Two levels' worth of steps apart, as a coarse tile can also have its steps doubled.
		const coarse = tile(128, 0, 2);
		for (const east of [same, coarse]) {
			const isCoarse = east === coarse;
			west.node.neighbours[1] = (
				isCoarse ? { x: 2, y: 0, split: false, parent: east.node } : east.node
			) as LodNode;
			east.node.split = false;
			for (const each of [west, east]) each.blocks.select(each.frame, view, [], always);
			const blocksOf = (node: LodNode) => (node === east.node ? east.blocks : undefined);
			west.blocks.stitch((side, at) => doublingsBeside(west.node, side, at, 4, blocksOf));
			// What is finer beside it keeps to it, and not the other way about.
			east.blocks.stitch((side, at) =>
				side === 0 && !isCoarse ? west.blocks.doublings(3, at) : undefined,
			);
			const shared = along(east, 128).filter((at) => Number(at.split(",")[1]) <= 64);
			expect(along(west, 128)).toEqual(shared);
		}
	});

	it("has no cracks anywhere between the tiles of a whole view, however their steps differ", () => {
		const grid = new TerrainGrid(
			parseManifest({
				format: "cursus-world",
				version: 0,
				game: "g",
				style: "s",
				reconstruction: "r",
				crs: "EPSG:27700",
				verticalDatum: "ODN",
				lattice: { originE: 0.5, originN: 0.5, spacing: 1, width: 1024, height: 1024 },
				heights: {
					tileIntervals: CELLS,
					apron: 1,
					levels: 5,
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
		const tiles = [0, 1, 2, 3, 4].flatMap((level) =>
			Array.from({ length: (16 >> level) ** 2 }, (_, k) => ({
				level,
				x: k % (16 >> level),
				y: Math.floor(k / (16 >> level)),
			})),
		);
		const lod = new TerrainLod(grid, tiles);
		// Rough in places and smooth in others, and with a hole in one tile.
		const rough = (e: number, n: number) =>
			80 +
			4 * Math.sin(e / 90) * Math.cos(n / 110) +
			(e % 230 < 25 && n % 190 > 120 ? 0.5 * Math.sin(e * 2.1 + n * 1.7) : 0);
		const made = new Map<LodNode, Tile>();
		for (const node of lod.nodes) {
			const step = 2 ** node.level;
			const size = CELLS * step;
			const hole = node.level === 0 && node.x === 5 && node.y === 6;
			made.set(node, tile(node.x * size, node.y * size, step, hole, rough));
			Object.assign(node, { ready: true, min: 70, max: 90, error: node.x % 3 === 0 ? 0.6 : 0.001 });
		}
		const blocksOf = (node: LodNode) => made.get(node)?.blocks;
		const across = CELLS / PATCH;
		let mixed = 0;
		for (const [east, north] of [
			[300.3, 410.7],
			[20.2, 1000.9],
			[650.1, 300.4],
		] as const) {
			const eye = { easting: east, northing: north, height: 92, pixelScale: 900 };
			for (let n = 0; n < 8; n++) lod.update(eye, 1, true);
			const shown = lod.shown.slice(0, lod.shownCount);
			for (const each of made.values()) each.blocks.clear();
			const hasHoles = (node: LodNode) => made.get(node)!.blocks.holes;
			const at = { ...view, x: east, y: 92, z: -north };
			for (const node of shown) {
				const { blocks, frame } = made.get(node)!;
				blocks.select(frame, at, holesBeside(node, hasHoles, []), always);
			}
			for (const node of shown) {
				made
					.get(node)!
					.blocks.stitch((side, along) => doublingsBeside(node, side, along, across, blocksOf));
			}
			expect(new Set(shown.map(({ level }) => level)).size).toBeGreaterThan(1);
			/** How many blocks have each piece of an edge, which are two but at the ends of the world. */
			const pieces = new Map<string, number>();
			for (const node of shown) {
				const { blocks, frame } = made.get(node)!;
				const drawn = Array.from({ length: blocks.count }, (_, k) => [
					...blocks.values.subarray(k * 4, k * 4 + 4),
				]);
				// Blocks with holes are not among them, and are drawn sample by sample.
				const own = drawn.length;
				for (let n = 0; n < across ** 2; n++) {
					const [i, j] = [(n % across) * PATCH, Math.floor(n / across) * PATCH];
					const isDrawn = drawn.slice(0, own).some(([a, b, step]) => {
						const size = PATCH * step!;
						return i >= a! && j >= b! && i < a! + size && j < b! + size;
					});
					if (!isDrawn) drawn.push([i, j, 1, 0]);
				}
				expect(drawn.length > own).toBe(blocks.holesShown);
				for (const [k, [i, j, step, edges]] of drawn.entries()) {
					for (let side = 0; side < 4; side++) {
						// The edge of a tile beside a coarser one is fitted to that by how far it is morphed.
						const other = node.neighbours[side];
						const end = side % 2 === 0 ? 0 : CELLS - PATCH;
						const atEnd = (side < 2 ? i : j) === end;
						const coarser = atEnd && other?.parent && !other.parent.split;
						const fitted = k >= own && coarser ? 2 : 1;
						const ratio = Math.max(fitted, Math.floor(edges! / EDGE_BASE ** side) % EDGE_BASE);
						if (ratio > 1 && step! > 1) mixed++;
						const place = (n: number) => {
							const kept = Math.floor(n / ratio) * ratio;
							const [a, b] = [
								[0, kept],
								[PATCH, kept],
								[kept, 0],
								[kept, PATCH],
							][side]! as [number, number];
							return `${frame.x + (i! + a * step!) * frame.step},${-frame.z + (j! + b * step!) * frame.step}`;
						};
						for (let n = 0; n < PATCH; n++) {
							const [from, to] = [place(n), place(n + 1)];
							if (from === to) continue;
							pieces.set(`${from} ${to}`, (pieces.get(`${from} ${to}`) ?? 0) + 1);
						}
					}
				}
			}
			const cracks = [...pieces].filter(([piece, count]) => {
				const [a, b] = piece.split(" ").map((end) => end.split(",").map(Number)) as number[][];
				const outside = [0, 1].some((n) => a![n] === b![n] && (a![n] === 0 || a![n] === 1024));
				return count !== (outside ? 1 : 2);
			});
			expect(cracks).toEqual([]);
		}
		expect(mixed).toBeGreaterThan(0);
	});

	it("has only the finest blocks beside a hole, or a tile with one", () => {
		const holed = tile(704, 0, 1, true);
		const west = tile(640, 0, 1);
		west.node.neighbours[1] = holed.node;
		const beside = holesBeside(west.node, (node) => node === holed.node, []);
		expect(beside).toEqual([false, true, false, false]);
		west.blocks.select(west.frame, view, beside, always);
		west.blocks.stitch(() => undefined);
		for (let j = 0; j < 4; j++) expect(west.blocks.doublings(3, j)).toBe(0);
		holed.blocks.select(holed.frame, { ...view, tolerance: 50 }, [], always);
		holed.blocks.stitch(() => undefined);
		expect(holed.blocks.holesShown).toBe(true);
		for (let j = 0; j < 4; j++) {
			for (let i = 0; i < 4; i++) expect(holed.blocks.doublings(i, j)).toBe(0);
		}
		// All but the one that has the hole in it.
		expect(holed.blocks.count).toBe(15);
	});

	it("says whether what is drawn has changed", () => {
		const near = tile(0, 0, 1);
		const draw = (x: number) => {
			near.blocks.select(near.frame, { ...view, x }, [], always);
			near.blocks.stitch(() => undefined);
			const { changed } = near.blocks;
			near.blocks.changed = false;
			return changed;
		};
		expect([draw(20), draw(20), draw(9000)]).toEqual([true, false, true]);
	});

	it("makes 16-bit floats as three.js does", () => {
		for (const value of [0, 1, -1, 0.5, 0.1, -0.3333, 1e-5, -4e-8, 0.9999, 0.0123]) {
			expect(DataUtils.fromHalfFloat(halfFloat(value))).toBeCloseTo(value, 3);
			expect(Math.abs(halfFloat(value) - DataUtils.toHalfFloat(value))).toBeLessThanOrEqual(1);
		}
	});
});
