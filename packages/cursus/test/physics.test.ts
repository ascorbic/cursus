import RAPIER from "@dimforge/rapier3d-compat";
import { describe, expect, it } from "vite-plus/test";
import { loadWorld } from "../src/data.ts";
import { CollisionTerrain, LocalFrame, Walker, type WalkerOptions } from "../src/physics.ts";
import { InlineJobRunner, TileStreamer } from "../src/streaming.ts";
import { syntheticHeight, WHOLE_AREA, wholeAreaHeight } from "../scripts/synthetic-world.ts";
import { memoryWorld, plane, POINTER_URL, tick } from "./helpers.ts";

const STILL = { east: 0, north: 0, run: false, jump: false };
const DT = 1 / 60;

async function createStreamer(
	height: (i: number, j: number) => number | undefined,
	range = { i0: 25000, i1: 25700, j0: 5000, j1: 5400 },
) {
	const memory = memoryWorld({ range, height });
	const world = await loadWorld(POINTER_URL, { fetch: memory.fetch });
	return new TileStreamer({
		world,
		jobs: new InlineJobRunner(),
		fetch: (url, init) => memory.fetch(url, init),
	});
}

async function createWalker(
	streamer: TileStreamer,
	easting: number,
	northing: number,
	options: Partial<WalkerOptions> = {},
) {
	const walker = await Walker.create({ streamer, ...options }, easting, northing);
	const frame = (input = STILL, seconds = DT) => {
		streamer.beginFrame();
		walker.update(seconds, input);
		streamer.endFrame();
	};
	for (let k = 0; k < 40 && !walker.placed; k++) {
		frame();
		await tick();
	}
	expect(walker.placed).toBe(true);
	return { walker, frame };
}

describe("LocalFrame", () => {
	it("moves its origin to whole samples, without moving anything in the world", async () => {
		const streamer = await createStreamer(plane);
		const frame = new LocalFrame(streamer.grid, 100);
		expect(frame.recentre(410200.123, 140200.456)).toBe(true);
		expect(Number.isInteger(frame.originI) && Number.isInteger(frame.originJ)).toBe(true);
		expect(Math.abs(frame.toX(410200.123))).toBeLessThanOrEqual(0.5);
		expect(frame.recentre(410290, 140200)).toBe(false);
		const before = frame.toX(410310.25) - frame.toX(410290.75);
		expect(frame.recentre(410310, 140200)).toBe(true);
		expect(frame.toX(410310.25) - frame.toX(410290.75)).toBe(before);
		// North is towards negative z.
		expect(frame.toZ(140201)).toBeLessThan(frame.toZ(140200));
	});
});

describe("CollisionTerrain", () => {
	it("has the same surface as height queries, including beside missing data", async () => {
		await RAPIER.init();
		const hole = (i: number, j: number) =>
			Math.hypot(i - 25260, j - 5130) < 6 ? undefined : syntheticHeight(i, j);
		const streamer = await createStreamer(hole);
		const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
		const frame = new LocalFrame(streamer.grid, 100);
		frame.recentre(410200, 140100);
		const terrain = new CollisionTerrain({ streamer, frame, world, chunksPerUpdate: 100 });
		for (let k = 0; k < 20; k++) {
			streamer.beginFrame();
			terrain.update(410262.3, 140131.7);
			streamer.endFrame();
			await tick();
		}
		let hits = 0;
		let holes = 0;
		const check = () => {
			for (let k = 0; k < 2000; k++) {
				const easting = 410262.3 + 50 * Math.sin(k * 12.9898);
				const northing = 140131.7 + 50 * Math.sin(k * 78.233);
				const ray = new RAPIER.Ray(
					{ x: frame.toX(easting), y: 300, z: frame.toZ(northing) },
					{ x: 0, y: -1, z: 0 },
				);
				const hit = world.castRay(ray, 1000, true);
				const expected = streamer.heightAt(easting, northing);
				if (expected === undefined) {
					expect(hit).toBeNull();
					holes++;
				} else {
					expect(300 - hit!.timeOfImpact).toBeCloseTo(expected, 2);
					hits++;
				}
			}
		};
		check();
		expect(hits).toBeGreaterThan(1500);
		expect(holes).toBeGreaterThan(5);
		// The surface stays where it is when the origin moves.
		frame.originI += 777;
		frame.originJ -= 333;
		terrain.reposition();
		check();
		world.free();
	});
});

describe("Walker at the extremes of the area", () => {
	const { i1, j1 } = WHOLE_AREA;
	it.each([
		["south-west", 0, 0, -1, -1],
		["north-east", i1 - 500, j1 - 500, 1, 1],
		["easting 400000", 14750, 9800, 1, 0],
	] as const)("stays on the ground, and in the world, at the %s", async (_, i, j, east, north) => {
		const range = { i0: i, i1: i + 500, j0: j, j1: j + 500 };
		const streamer = await createStreamer(wholeAreaHeight, range);
		const { grid } = streamer;
		const { walker, frame } = await createWalker(
			streamer,
			grid.toEasting(i + 250.25),
			grid.toNorthing(j + 250.25),
			{ runSpeed: 22, shiftDistance: 40 },
		);
		for (let k = 0; k < 60 * 20; k++) {
			frame({ ...STILL, east, north, run: true });
			if (k % 10 === 0) await tick();
			const { easting, northing, height } = walker.position;
			const ground = streamer.heightAt(easting, northing);
			expect(ground).toBeDefined();
			expect(height - ground!).toBeGreaterThanOrEqual(-1e-6);
			// Running off a raised letter leaves the player up to its 2 m in the air.
			expect(height - ground!).toBeLessThan(2.1);
		}
		expect(walker.originShifts).toBeGreaterThan(3);
		// It stops just short of the last sample in the direction it runs.
		expect(walker.blocked).toBe(true);
		const edge = grid.toEasting(east > 0 ? range.i1 : range.i0);
		expect(Math.abs(edge - walker.position.easting)).toBeLessThan(1);
		// The surface is the published heights, to the 5 mm they are stored in.
		const sample = [i + 200, j + 200] as const;
		expect(streamer.heightAt(grid.toEasting(sample[0]), grid.toNorthing(sample[1]))).toBeCloseTo(
			wholeAreaHeight(...sample)!,
			2,
		);
	});
});

describe("Walker", () => {
	it("stands perfectly still on a slope", async () => {
		const streamer = await createStreamer((i, j) => 80 + (i - 25000) * 0.25 + (j - 5000) * 0.1);
		const { walker, frame } = await createWalker(streamer, 410300.3, 140200.7);
		const before = { ...walker.position };
		for (let k = 0; k < 300; k++) frame();
		expect(walker.position).toEqual(before);
		expect(walker.grounded).toBe(true);
	});

	it("walks at the speed asked for and stays on the ground", async () => {
		const streamer = await createStreamer(syntheticHeight);
		const { walker, frame } = await createWalker(streamer, 410100, 140150);
		const start = walker.position.easting;
		for (let k = 0; k < 60 * 20; k++) {
			frame({ ...STILL, east: 1, run: true });
			if (k % 30 === 0) await tick();
			const { easting, northing, height } = walker.position;
			const ground = walker.collision.heightAt(easting, northing)!;
			// On a slope a round-ended capsule stands slightly above the point below it.
			expect(height - ground).toBeGreaterThanOrEqual(-1e-6);
			expect(height - ground).toBeLessThan(0.15);
		}
		const speed = (walker.position.easting - start) / 20;
		expect(speed).toBeGreaterThan(5);
		expect(speed).toBeLessThan(5.6);
		// Sideways slopes push it a little off line.
		expect(Math.abs(walker.position.northing - 140150)).toBeLessThan(1);
	});

	it("moves smoothly between physics steps at any frame rate", async () => {
		const streamer = await createStreamer(plane);
		const { walker, frame } = await createWalker(streamer, 410300, 140200);
		const east = { ...STILL, east: 1 };
		for (let k = 0; k < 120; k++) frame(east, 1 / 144);
		const pose = { easting: 0, northing: 0, height: 0 };
		let previous = walker.pose(pose).easting;
		for (let k = 0; k < 288; k++) {
			frame(east, 1 / 144);
			const { easting } = walker.pose(pose);
			expect(easting - previous).toBeCloseTo(1.8 / 144, 3);
			previous = easting;
		}
	});

	it("ends in the same place with and without origin shifts", async () => {
		const results = [];
		for (const shiftDistance of [1e6, 40]) {
			const streamer = await createStreamer(syntheticHeight);
			const { walker, frame } = await createWalker(streamer, 410100.37, 140100.81, {
				shiftDistance,
			});
			const heights: number[] = [];
			for (let k = 0; k < 60 * 50; k++) {
				const angle = Math.floor(k / 400) * 0.7;
				frame({ ...STILL, east: Math.cos(angle), north: Math.sin(angle), run: true });
				if (k % 20 === 0) await tick();
				heights.push(walker.position.height);
			}
			results.push({ ...walker.position, heights, shifts: walker.originShifts });
		}
		const [without, withShifts] = results as [(typeof results)[0], (typeof results)[0]];
		expect(without.shifts).toBeLessThanOrEqual(1);
		expect(withShifts.shifts).toBeGreaterThan(3);
		expect(withShifts.easting).toBeCloseTo(without.easting, 2);
		expect(withShifts.northing).toBeCloseTo(without.northing, 2);
		// No step differs visibly either.
		for (let k = 0; k < without.heights.length; k++) {
			expect(Math.abs(withShifts.heights[k]! - without.heights[k]!)).toBeLessThan(0.01);
		}
	});

	it("cannot leave the loaded ground, and slides along its edge", async () => {
		const streamer = await createStreamer(plane);
		const { walker, frame } = await createWalker(streamer, 410010, 140200);
		for (let k = 0; k < 600; k++) {
			frame({ ...STILL, east: -1, north: 0.5, run: true });
			if (k % 20 === 0) await tick();
		}
		expect(walker.blocked).toBe(true);
		// The data starts at easting 410000.5, and the player is 0.3 m in radius.
		expect(walker.position.easting).toBeGreaterThan(410000.5 + 0.3);
		expect(walker.position.easting).toBeLessThan(410001.6);
		expect(walker.position.northing).toBeGreaterThan(140215);
	});

	it("waits at the edge of tiles that have not loaded", async () => {
		const streamer = await createStreamer(plane);
		const { walker } = await createWalker(streamer, 410300, 140200);
		// From here on nothing more is fetched, because promises get no time to run.
		for (let k = 0; k < 60 * 200; k++) {
			streamer.beginFrame();
			walker.update(DT, { ...STILL, east: 1, run: true });
			streamer.endFrame();
		}
		const { easting, northing, height } = walker.position;
		expect(walker.blocked).toBe(true);
		// Tiles were fetched 192 m ahead, so the last one loaded ends at 410600.5.
		expect(easting).toBeGreaterThan(410599);
		expect(easting).toBeLessThan(410600.5);
		expect(height).toBeCloseTo(walker.collision.heightAt(easting, northing)!, 1);
	});

	it("jumps and lands", async () => {
		const streamer = await createStreamer(() => 90);
		const { walker, frame } = await createWalker(streamer, 410300, 140200);
		let highest = 0;
		frame({ ...STILL, jump: true });
		for (let k = 0; k < 90; k++) {
			frame();
			highest = Math.max(highest, walker.position.height);
		}
		expect(highest - 90).toBeGreaterThan(0.6);
		expect(highest - 90).toBeLessThan(1);
		expect(walker.grounded).toBe(true);
		expect(walker.position.height).toBeCloseTo(90, 1);
	});
});
