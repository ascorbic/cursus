import { DataUtils } from "three";
import { describe, expect, it } from "vite-plus/test";
import { loadWorld } from "../src/data.ts";
import {
	buildTerrainMesh,
	FrameBudget,
	gridIndex,
	InlineJobRunner,
	MemoryPool,
	NO_MORPH,
	RequestQueue,
	TileStreamer,
} from "../src/streaming.ts";
import { memoryWorld, plane, POINTER_URL, tick } from "./helpers.ts";

/** A queue whose requests finish only when told to. */
function manualQueue(concurrency: number, maxPending: number) {
	const started: string[] = [];
	const failed: string[] = [];
	const settle = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
	const signals = new Map<string, AbortSignal>();
	const queue = new RequestQueue<string>({
		concurrency,
		maxPending,
		run(item, signal) {
			started.push(item);
			signals.set(item, signal);
			return new Promise((resolve, reject) => settle.set(item, { resolve, reject }));
		},
		onError: (item) => failed.push(item),
	});
	return { queue, started, failed, settle, signals };
}

describe("RequestQueue", () => {
	it("starts the most urgent first, within its concurrency", async () => {
		const { queue, started, settle } = manualQueue(2, 10);
		queue.request("c", 3);
		queue.request("a", 1);
		queue.request("d", 4);
		queue.request("b", 2);
		queue.pump();
		expect(started).toEqual(["a", "b"]);
		expect([queue.activeCount, queue.pendingCount]).toEqual([2, 2]);
		queue.request("d", 0);
		settle.get("a")!.resolve();
		await tick();
		expect(started).toEqual(["a", "b", "d"]);
	});

	it("drops the least urgent when full", () => {
		const { queue, started } = manualQueue(5, 2);
		expect(queue.request("a", 5)).toBe(true);
		expect(queue.request("b", 1)).toBe(true);
		expect(queue.request("c", 9)).toBe(false);
		expect(queue.request("d", 2)).toBe(true);
		expect(queue.pendingCount).toBe(2);
		queue.pump();
		expect(started).toEqual(["b", "d"]);
	});

	it("aborts running requests and frees their slot once they stop", async () => {
		const { queue, started, settle, signals, failed } = manualQueue(1, 5);
		queue.request("a", 1);
		queue.pump();
		queue.request("b", 2);
		queue.request("c", 3);
		queue.cancelUnless((item) => item === "c");
		expect(signals.get("a")!.aborted).toBe(true);
		queue.pump();
		expect(started).toEqual(["a"]);
		settle.get("a")!.reject(new Error("aborted"));
		await tick();
		expect(started).toEqual(["a", "c"]);
		expect(failed).toEqual([]);
	});

	it("reports failures and carries on", async () => {
		const { queue, started, settle, failed } = manualQueue(1, 5);
		queue.request("a", 1);
		queue.request("b", 2);
		queue.pump();
		settle.get("a")!.reject(new Error("broken"));
		await tick();
		expect(failed).toEqual(["a"]);
		expect(started).toEqual(["a", "b"]);
	});
});

describe("FrameBudget", () => {
	it("limits each frame, but always allows one piece of work", () => {
		const budget = new FrameBudget(10);
		expect(budget.take(25)).toBe(true);
		expect(budget.take(1)).toBe(false);
		budget.beginFrame();
		expect([budget.take(6), budget.take(4), budget.take(1)]).toEqual([true, true, false]);
	});
});

describe("MemoryPool", () => {
	it("evicts the longest unused, never what is in use", () => {
		const evicted: string[] = [];
		const pool = new MemoryPool<string>({ budget: 20, evict: (item) => evicted.push(item) });
		pool.add("a", 10, 1);
		pool.add("b", 10, 2);
		pool.add("c", 10, 3);
		pool.add("d", 10, 4);
		pool.touch("a", 4);
		expect(pool.trim(5)).toBe(2);
		expect(evicted).toEqual(["b", "c"]);
		expect([pool.bytes, pool.count]).toEqual([20, 2]);
		pool.add("e", 10, 5);
		pool.touch("a", 5);
		pool.touch("d", 5);
		pool.trim(5);
		expect(evicted).toEqual(["b", "c"]);
		expect(pool.trim(6, 1)).toBe(1);
	});
});

describe("TileStreamer", () => {
	const range = { i0: 25000, i1: 25600, j0: 5000, j1: 5500 };

	async function setup(options: { memoryBudget?: number } = {}) {
		const memory = memoryWorld({ range, height: plane });
		const world = await loadWorld(POINTER_URL, { fetch: memory.fetch });
		memory.requests.length = 0;
		let time = 0;
		const streamer = new TileStreamer({
			world,
			jobs: new InlineJobRunner(),
			fetch: (url, init) => memory.fetch(url, init),
			now: () => time,
			concurrency: 2,
			...options,
		});
		const frame = async (wanted: [number, number, number][]) => {
			streamer.beginFrame();
			for (const [x, y, priority] of wanted) streamer.want(streamer.entry(0, x, y)!, priority);
			streamer.endFrame();
			for (let k = 0; k < 10; k++) await tick();
		};
		return { memory, world, streamer, frame, advance: (ms: number) => (time += ms) };
	}

	it("loads wanted tiles in order and answers height queries", async () => {
		const { world, streamer, frame, memory } = await setup();
		expect(streamer.heightAt(410100.5, 140100.5)).toBeUndefined();
		await frame([
			[98, 20, 3],
			[97, 19, 1],
			[97, 20, 2],
		]);
		expect(
			memory.requests.map((path) => path.slice("blobs/00/".length, -".u16.br".length)),
		).toEqual([world.tileHash(0, 97, 19), world.tileHash(0, 97, 20), world.tileHash(0, 98, 20)]);
		expect(streamer.stats).toMatchObject({ loaded: 3, pending: 0, active: 0, failed: 0 });
		expect(streamer.heightAt(410050.5, 140030.5)).toBeCloseTo(80 + 0.5 + 0.9, 2);
		expect(streamer.entry(0, 1, 1)).toBeUndefined();
	});

	it("evicts unwanted tiles over budget", async () => {
		const { world, streamer, frame } = await setup({ memoryBudget: 2 * 134_162 });
		await frame([[97, 19, 1]]);
		await frame([
			[97, 20, 1],
			[98, 20, 1],
		]);
		await frame([[98, 20, 1]]);
		expect(streamer.stats.loaded).toBe(2);
		expect(streamer.getTile(0, 97, 19)).toBeUndefined();
		expect(streamer.getTile(0, 98, 20)).toBeDefined();
		expect(world.tiles.length).toBeGreaterThan(3);
	});

	it("retries failed tiles only after a delay", async () => {
		const { memory, world, streamer, frame, advance } = await setup();
		const hash = world.tileHash(0, 97, 19)!;
		const path = `blobs/${hash.slice(0, 2)}/${hash}.u16.br`;
		const bytes = memory.files.get(path)!;
		memory.files.delete(path);
		await frame([[97, 19, 1]]);
		await frame([[97, 19, 1]]);
		expect(memory.requests).toHaveLength(1);
		expect(streamer.stats.failed).toBe(1);
		expect(String(streamer.lastError)).toMatch(/404/);
		memory.files.set(path, bytes);
		advance(1001);
		await frame([[97, 19, 1]]);
		expect(streamer.stats).toMatchObject({ loaded: 1, failed: 0 });
	});

	it("does not count failures among tiles no longer wanted", async () => {
		const { memory, world, streamer, frame, advance } = await setup();
		const hash = world.tileHash(0, 97, 19)!;
		const path = `blobs/${hash.slice(0, 2)}/${hash}.u16.br`;
		const bytes = memory.files.get(path)!;
		memory.files.delete(path);
		await frame([[97, 19, 1]]);
		expect(streamer.stats.failed).toBe(1);
		await frame([[98, 20, 1]]);
		expect(streamer.stats).toMatchObject({ loaded: 1, failed: 0 });
		// Coming back counts it again, and still waits before retrying.
		memory.files.set(path, bytes);
		await frame([[97, 19, 1]]);
		expect(streamer.stats).toMatchObject({ loaded: 1, failed: 1 });
		advance(1001);
		await frame([[97, 19, 1]]);
		expect(streamer.stats).toMatchObject({ loaded: 2, failed: 0 });
	});
});

describe("buildTerrainMesh", () => {
	const layout = { intervals: 4, apron: 1, scale: 0.01, offset: 5, noData: 65535 };
	/** Samples of a 4-interval tile whose south-west sample is lattice `(i0, j0)` at a level. */
	function tile(height: (i: number, j: number) => number, i0: number, j0: number, step: number) {
		const samples = new Uint16Array(49);
		for (let b = -1; b <= 5; b++) {
			for (let a = -1; a <= 5; a++) {
				samples[(b + 1) * 7 + a + 1] = height(i0 + a * step, j0 + b * step);
			}
		}
		return samples;
	}
	const bumps = (i: number, j: number) => 1000 + 7 * i + 11 * j + ((i * i * 31 + j * 17) % 50);

	it("morphs exactly to the parent's heights and normals", () => {
		const parentSamples = tile(bumps, 16, 24, 2);
		const parent = buildTerrainMesh({ layout, spacing: 2, samples: parentSamples });
		for (const east of [0, 1] as const) {
			for (const north of [0, 1] as const) {
				const child = buildTerrainMesh({
					layout,
					spacing: 1,
					samples: tile(bumps, 16 + 4 * east, 24 + 4 * north, 1),
					parent: { samples: parentSamples, east, north },
				});
				for (let b = 0; b <= 4; b++) {
					for (let a = 0; a <= 4; a++) {
						const vertex = b * 5 + a;
						const above = ((b >> 1) + 2 * north) * 5 + (a >> 1) + 2 * east;
						expect(child.heights[vertex * 2 + 1]).toBe(parent.heights[above * 2]);
						const own = [2, 3].map((n) => DataUtils.fromHalfFloat(child.normals[vertex * 4 + n]!));
						// Between its samples the parent's surface has the mean of theirs.
						const next = above + (a & 1) + (b & 1) * 5;
						for (const n of [0, 1]) {
							const [from, to] = [above, next].map((at) =>
								DataUtils.fromHalfFloat(parent.normals[at * 4 + n]!),
							) as [number, number];
							expect(own[n]).toBeCloseTo((from + to) / 2, 3);
						}
						if (a % 2 === 0 && b % 2 === 0) {
							expect(child.heights[vertex * 2]).toBe(child.heights[vertex * 2 + 1]);
						}
					}
				}
			}
		}
	});

	it("gives neighbouring tiles identical edges", () => {
		const west = buildTerrainMesh({ layout, spacing: 1, samples: tile(bumps, 0, 0, 1) });
		const east = buildTerrainMesh({ layout, spacing: 1, samples: tile(bumps, 4, 0, 1) });
		for (let b = 0; b <= 4; b++) {
			for (let k = 0; k < 2; k++) {
				expect(west.heights[(b * 5 + 4) * 2 + k]).toBe(east.heights[b * 5 * 2 + k]);
				expect(west.normals[(b * 5 + 4) * 4 + k]).toBe(east.normals[b * 5 * 4 + k]);
			}
		}
	});

	it("points normals away from rising ground, with z southwards", () => {
		const slope = buildTerrainMesh({
			layout,
			spacing: 1,
			samples: tile((i, j) => 1000 + 100 * i + 50 * j, 0, 0, 1),
		});
		const length = Math.hypot(1, 0.5, 1);
		expect(DataUtils.fromHalfFloat(slope.normals[0]!)).toBeCloseTo(-1 / length, 3);
		expect(DataUtils.fromHalfFloat(slope.normals[1]!)).toBeCloseTo(0.5 / length, 3);
		expect(slope.error).toBeCloseTo(0, 9);
		expect(slope.index).toBeUndefined();
	});

	it("measures the error of the parent's surface", () => {
		const spike = tile((i, j) => (i === 1 && j === 2 ? 1300 : 1000), 0, 0, 1);
		expect(buildTerrainMesh({ layout, spacing: 1, samples: spike }).error).toBeCloseTo(3, 9);
	});

	it("leaves out cells without data, and does not morph towards them", () => {
		const samples = tile((i, j) => (i === 2 && j === 2 ? 65535 : 1000), 0, 0, 1);
		const mesh = buildTerrainMesh({ layout, spacing: 1, samples });
		expect(mesh.index).toHaveLength((16 - 4) * 6);
		expect([...mesh.index!]).not.toContain(2 * 5 + 2);
		expect(mesh.heights[(2 * 5 + 3) * 2 + 1]).toBe(NO_MORPH);
		expect(mesh.heights[(2 * 5 + 1) * 2 + 1]).toBe(15);
	});

	it("covers the grid once with triangles facing up", () => {
		const index = gridIndex(32);
		let area = 0;
		for (let k = 0; k < index.length; k += 3) {
			const [p, q, r] = [index[k]!, index[k + 1]!, index[k + 2]!].map((vertex) => [
				vertex % 33,
				Math.floor(vertex / 33),
			]) as [number[], number[], number[]];
			const twice = (q[0]! - p[0]!) * (r[1]! - p[1]!) - (q[1]! - p[1]!) * (r[0]! - p[0]!);
			expect(twice).toBe(1);
			area += twice / 2;
		}
		expect(area).toBe(32 * 32);
		expect(new Set(index).size).toBe(33 * 33);
	});
});
