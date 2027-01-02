import RAPIER from "@dimforge/rapier3d-compat";
import { describe, expect, it } from "vite-plus/test";
import {
	type BlockRecord,
	ChunkGrid,
	loadTreeChunk,
	loadWorld,
	type WorldManifestV1,
} from "../src/data.ts";
import { CollisionTerrain, LocalFrame, Walker, type WalkerOptions } from "../src/physics.ts";
import {
	FeatureStreamer,
	InlineJobRunner,
	type JobRunner,
	type TerrainJobName,
	type TerrainJobs,
	TileStreamer,
	treeShape,
} from "../src/streaming.ts";
import { syntheticHeight, WHOLE_AREA, wholeAreaHeight } from "../scripts/synthetic-world.ts";
import {
	fixtureFetch,
	fixtureWorld,
	memoryWorld,
	plane,
	POINTER_URL,
	tick,
	UPRIGHTS,
} from "./helpers.ts";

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

describe("buildings and trees", () => {
	/** A walker in the invented world, with its features loaded first if asked. */
	async function walkIn(
		reconstruction: string,
		easting: number,
		northing: number,
		{
			first = true,
			jobs = new InlineJobRunner(),
			...options
		}: Partial<WalkerOptions> & { first?: boolean; jobs?: JobRunner } = {},
	) {
		const world = await fixtureWorld(reconstruction);
		const shared = { world, jobs, fetch: fixtureFetch };
		const streamer = new TileStreamer(shared);
		const features = new FeatureStreamer(shared);
		const walker = await Walker.create({ streamer, features, ...options }, easting, northing);
		const frame = (input = STILL) => {
			if (first) features.update(walker.position.easting, walker.position.northing);
			streamer.beginFrame();
			walker.update(DT, input);
			streamer.endFrame();
		};
		for (let k = 0; k < 40; k++) {
			frame();
			await tick();
		}
		const walk = (east: number, north: number, seconds: number) => {
			const length = Math.hypot(east, north);
			const input = { ...STILL, east: east / length, north: north / length, run: true };
			for (let k = 0; k < seconds * 60; k++) frame(input);
		};
		return { walker, features, frame, walk };
	}

	// The cottage is from easting 414,870 to 414,882 and northing 142,200 to 142,208.

	it("stops the player at a wall, and lets them slide along it", async () => {
		const { walker, walk } = await walkIn("present", 414_862, 142_204);
		expect(walker.placed).toBe(true);
		walk(1, 0, 4);
		expect(walker.position.easting).toBeGreaterThan(414_869.5);
		expect(walker.position.easting).toBeLessThan(414_869.72);
		walk(1, 1, 4);
		expect(walker.position.northing).toBeGreaterThan(142_208);
		expect(walker.position.easting).toBeGreaterThan(414_871);
	});

	it("still stops them after the local frame has moved", async () => {
		const { walker, walk } = await walkIn("present", 414_850, 142_204, { shiftDistance: 5 });
		const [origin, shifts] = [walker.frame.originI, walker.originShifts];
		expect(walker.obstacles!.count).toBeGreaterThan(0);
		walk(1, 0, 6);
		expect(walker.originShifts).toBeGreaterThan(shifts);
		expect(walker.frame.originI).toBeGreaterThan(origin + 10);
		expect(walker.position.easting).toBeGreaterThan(414_869.5);
		expect(walker.position.easting).toBeLessThan(414_869.72);
	});

	it("puts a player who lands on a building on its roof, and lets them off", async () => {
		const { walker, walk } = await walkIn("present", 414_876, 142_204);
		// Its roof is level, and its base is the lowest ground under it.
		expect(walker.position.height).toBeCloseTo(106.32 + 6.75, 1);
		walk(0, -1, 3);
		expect(walker.position.northing).toBeLessThan(142_199.5);
		const ground = walker.collision.heightAt(walker.position.easting, walker.position.northing)!;
		expect(walker.position.height - ground).toBeLessThan(0.1);
	});

	/** The fixture with a steep roof on the cottage, whose ridge runs from west to east. */
	class Gabled extends InlineJobRunner {
		override async run<Name extends TerrainJobName>(
			name: Name,
			input: TerrainJobs[Name]["input"],
		): Promise<TerrainJobs[Name]["output"]> {
			const output = await super.run(name, input);
			if (name !== "vectors") return output;
			for (const building of (output as TerrainJobs["vectors"]["output"]).records.buildings) {
				const roof = { form: "gabled", direction: 900, hips: [false, false] } as const;
				const made = { ...roof, hips: [false, false] as [boolean, boolean], outline: null };
				building.roofs = [{ ...made, eaves: 300, ridge: 700, source: "measured" }];
			}
			return output;
		}
	}

	/** The fixture with the cottage made into a canopy on two posts. */
	class Opened extends InlineJobRunner {
		override async run<Name extends TerrainJobName>(
			name: Name,
			input: TerrainJobs[Name]["input"],
		): Promise<TerrainJobs[Name]["output"]> {
			const output = await super.run(name, input);
			if (name !== "vectors") return output;
			for (const building of (output as TerrainJobs["vectors"]["output"]).records.buildings) {
				Object.assign(building, { open: true, height: 400, minHeight: 355, roofs: [] });
			}
			return output;
		}
	}

	it("lets a player walk under a canopy, but not through its posts", async () => {
		const { walker, walk } = await walkIn("present", 414_876, 142_197, { jobs: new Opened() });
		walk(0, 1, 4);
		expect(walker.obstacles!.count).toBeGreaterThan(0);
		expect(walker.position.northing).toBeGreaterThan(142_209);
		// It has a post a quarter of the way along, in the middle.
		const other = await walkIn("present", 414_873, 142_197, { jobs: new Opened() });
		other.walk(0, 1, 4);
		expect(other.walker.position.northing).toBeGreaterThan(142_202);
		expect(other.walker.position.northing).toBeLessThan(142_203.9);
	});

	it("never lets a player through a pitched roof, wherever they land on it", async () => {
		const jobs = new Gabled();
		for (const northing of [142_201, 142_203.5, 142_206.5]) {
			const { walker, walk, frame } = await walkIn("present", 414_876, northing, { jobs });
			const roofAt = (north: number) => 106.32 + 3 + 4 * (1 - Math.abs(north - 142_204) / 4);
			const check = () => {
				const { position } = walker;
				const over = position.northing > 142_200 && position.northing < 142_208;
				if (!over || position.easting < 414_870 || position.easting > 414_882) return;
				expect(position.height).toBeGreaterThan(roofAt(position.northing) - 0.1);
			};
			// On the slope, and not up at the height of the ridge.
			for (let k = 0; k < 90; k++) frame();
			check();
			expect(walker.position.height).toBeLessThan(roofAt(walker.position.northing) + 0.4);
			for (const [east, north] of [
				[1, 0],
				[0, 1],
				[-1, -1],
				[0, 1],
				[-1, 0],
			] as const) {
				for (let k = 0; k < 8; k++) {
					walk(east, north, 0.1);
					frame({ ...STILL, jump: true });
					check();
				}
			}
		}
	});

	it("stops a player at the wall beneath a pitched roof", async () => {
		const { walker, walk } = await walkIn("present", 414_862, 142_204, { jobs: new Gabled() });
		walk(1, 0, 4);
		expect(walker.position.easting).toBeGreaterThan(414_869.5);
		expect(walker.position.easting).toBeLessThan(414_869.72);
	});

	// The gap between the uprights is from easting 415,151.5 to 415,154.5, and the lintel over
	// it is from northing 142,210 to 142,211.5, 4 m up.

	const above = ({ collision, position: { easting, northing, height } }: Walker) =>
		height - collision.heightAt(easting, northing)!;

	it("lets the player walk under a lintel, but not through its uprights", async () => {
		const { walker, walk } = await walkIn("present", 415_153, 142_206);
		walk(0, 1, 2);
		expect(walker.obstacles!.count).toBeGreaterThan(2);
		expect(walker.position.northing).toBeGreaterThan(142_213);
		expect(above(walker)).toBeLessThan(0.3);

		const other = await walkIn("present", 415_150.75, 142_206);
		other.walk(0, 1, 2);
		expect(other.walker.position.northing).toBeLessThan(142_209.72);
	});

	it("puts a player who lands under a lintel on the ground, and on an upright on the top", async () => {
		const { walker, walk } = await walkIn("present", 415_153, 142_210.75);
		expect(above(walker)).toBeLessThan(0.1);
		// The lintel became solid around them, and they can walk out.
		walk(0, -1, 1);
		expect(walker.position.northing).toBeLessThan(142_208);
		const { walker: higher } = await walkIn("present", 415_150.75, 142_210.75);
		expect(above(higher)).toBeGreaterThan(4.5);
	});

	/** The fixture with the west upright made into another stone: 2 m square at the foot, and 4 m high. */
	class Reshaped extends InlineJobRunner {
		readonly #shape: Partial<BlockRecord>;

		constructor(shape: Partial<BlockRecord>) {
			super();
			this.#shape = shape;
		}

		override async run<Name extends TerrainJobName>(
			name: Name,
			input: TerrainJobs[Name]["input"],
		): Promise<TerrainJobs[Name]["output"]> {
			const output = await super.run(name, input);
			if (name !== "vectors") return output;
			const { blocks } = (output as TerrainJobs["vectors"]["output"]).records;
			const stone = blocks.find(({ id }) => id === UPRIGHTS[0]);
			if (!stone) return output;
			// Its foot is from 20 m to 18 m west of where the upright stood, out in the open.
			const [west, south] = [stone.bounds[0] - 2000, stone.bounds[1]];
			const [east, north] = [west + 200, south + 200];
			const outer: BlockRecord["footprint"]["outer"] = [
				[west, south],
				[east, south],
				[east, north],
				[west, north],
			];
			const bounds: BlockRecord["bounds"] = [west - 300, south, east, north];
			Object.assign(stone, { footprint: { outer, holes: [] }, bounds, height: 400 }, this.#shape);
			return output;
		}
	}
	const WEST = 415_130;
	const MIDDLE = 142_211;

	it("stops the player where a leaning stone hangs over, and lets them up to its back", async () => {
		const into = async (shape: Partial<BlockRecord>, from: number, way: number) => {
			const walked = await walkIn("present", from, MIDDLE, { jobs: new Reshaped(shape) });
			walked.walk(way, 0, 3);
			return walked.walker.position.easting;
		};
		const lean = { lean: [-300, 0] } satisfies Partial<BlockRecord>;
		expect(await into({}, WEST - 6, 1)).toBeCloseTo(WEST - 0.3, 1);
		// It is 1.1 m out at 1.5 m up, which is where the player's round top meets it.
		const under = await into(lean, WEST - 6, 1);
		expect(under).toBeLessThan(WEST - 1);
		expect(under).toBeGreaterThan(WEST - 1.9);
		// The other side leans away, and there is nothing but air above its foot.
		const behind = await into(lean, WEST + 8, -1);
		expect(behind).toBeLessThan(WEST + 2.35);
	});

	it("leaves no wall in the air beside a stone that narrows", async () => {
		// Jumping at it, high enough that an upright wall would be met.
		const highest = async (shape: Partial<BlockRecord>) => {
			const jobs = new Reshaped(shape);
			const { walker, frame } = await walkIn("present", WEST - 1, MIDDLE, { jobs, jumpSpeed: 7 });
			let nearest = -Infinity;
			frame({ ...STILL, jump: true });
			for (let k = 0; k < 90; k++) {
				frame({ ...STILL, east: 1 });
				nearest = Math.max(nearest, walker.position.easting);
			}
			return nearest;
		};
		expect(await highest({})).toBeCloseTo(WEST - 0.3, 1);
		expect(await highest({ taper: 900 })).toBeGreaterThan(WEST + 0.1);
	});

	it("puts a player who lands beneath an overhang on the ground", async () => {
		const jobs = () => new Reshaped({ lean: [-300, 0] });
		// The stone is from 2.7 m up to its top here.
		const { walker } = await walkIn("present", WEST - 2.5, MIDDLE, { jobs: jobs() });
		expect(above(walker)).toBeLessThan(0.1);
		// Here it comes down to knee height, so there is no room but on the top.
		const { walker: higher } = await walkIn("present", WEST - 0.4, MIDDLE, { jobs: jobs() });
		expect(above(higher)).toBeGreaterThan(1.5);
	});

	it("stops a player who jumps up against a lintel", async () => {
		const world = await fixtureWorld();
		const shared = { world, jobs: new InlineJobRunner(), fetch: fixtureFetch };
		const streamer = new TileStreamer(shared);
		const features = new FeatureStreamer(shared);
		// High enough to come out of the top if nothing were in the way.
		const options = { streamer, features, jumpSpeed: 12 };
		const walker = await Walker.create(options, 415_153, 142_210.75);
		const frame = (jump: boolean) => {
			features.update(walker.position.easting, walker.position.northing);
			streamer.beginFrame();
			walker.update(DT, { ...STILL, jump });
			streamer.endFrame();
		};
		for (let k = 0; k < 40; k++) {
			frame(false);
			await tick();
		}
		const ground = walker.position.height;
		let highest = 0;
		for (let k = 0; k < 180; k++) {
			frame(k === 0);
			highest = Math.max(highest, walker.position.height - ground);
		}
		// Its underside is 4 m up, and the player is 1.8 m high.
		expect(highest).toBeGreaterThan(1.8);
		expect(highest).toBeLessThan(2.4);
		expect(walker.grounded).toBe(true);
	});

	it("waits to know what is there before putting the player down", async () => {
		const { walker } = await walkIn("present", 414_876, 142_204, { first: false });
		expect(walker.placed).toBe(false);
	});

	it("stops the player at a tree trunk", async () => {
		const world = await fixtureWorld("past");
		const trees = (await loadTreeChunk(world, 29, 7, { fetch: fixtureFetch }))!;
		const grid = new ChunkGrid((world.manifest as WorldManifestV1).trees);
		const near = (k: number, easting: number, northing: number) =>
			Math.hypot(
				grid.toEasting(29, trees.east[k]!) - easting,
				grid.toNorthing(7, trees.north[k]!) - northing,
			);
		// One with no other just to the west of it, where the player comes from.
		const all = [...trees.east.keys()];
		const place = (k: number) =>
			[grid.toEasting(29, trees.east[k]!), grid.toNorthing(7, trees.north[k]!)] as const;
		const tree = all.find((k) => {
			const [easting, northing] = place(k);
			return all.every((other) => other === k || near(other, easting - 2, northing) > 2.5);
		})!;
		const [easting, northing] = place(tree);
		const { walker, walk } = await walkIn("past", easting - 3, northing);
		const { trunkRadius } = treeShape(
			trees.height[tree]! / 100,
			trees.crown[tree]! / 100,
			trees.type[tree]!,
		);
		// Far enough to go right through it, and come out on the other side.
		let gap = Infinity;
		for (let k = 0; k < 54; k++) {
			walk(1, 0, DT);
			const { position } = walker;
			gap = Math.min(gap, Math.hypot(position.easting - easting, position.northing - northing));
		}
		expect(gap).toBeGreaterThan(trunkRadius + walker.radius - 0.01);
		expect(gap).toBeLessThan(trunkRadius + walker.radius + 0.1);
		expect(walker.obstacles!.count).toBeGreaterThan(10);
	});

	// The hedge is along northing 142,278, from easting 414,950 to 415,072, with a gateway from
	// 415,015 to 415,021. The fence is along easting 415,098.

	it("stops the player at a hedge, and lets them through its gateway", async () => {
		const { walker, walk } = await walkIn("present", 414_975, 142_272);
		walk(0, 1, 4);
		// It is 2 m wide, give or take what lidar makes of it.
		expect(walker.position.northing).toBeGreaterThan(142_275);
		expect(walker.position.northing).toBeLessThan(142_277.2);
		const gateway = await walkIn("present", 415_018, 142_272);
		gateway.walk(0, 1, 4);
		expect(gateway.walker.position.northing).toBeGreaterThan(142_282);
	});

	it("lets the player over a fence", async () => {
		const { walker, walk } = await walkIn("present", 415_094, 142_150);
		walk(1, 0, 4);
		expect(walker.position.easting).toBeGreaterThan(415_102);
	});

	it("stops the player at a shut gate that no way goes through", async () => {
		// The gate is at northing 142,160, in the same fence.
		const { walker, walk } = await walkIn("present", 415_094, 142_160);
		walk(1, 0, 4);
		expect(walker.position.easting).toBeLessThan(415_098);
		expect(walker.position.easting).toBeGreaterThan(415_097);
	});

	it("has no hedge in a past that does not admit modern lidar", async () => {
		const { walker, walk } = await walkIn("past", 414_975, 142_272);
		walk(0, 1, 4);
		expect(walker.position.northing).toBeGreaterThan(142_282);
	});

	it("never shuts the player in something that loads around them", async () => {
		const { walker, features, frame, walk } = await walkIn("present", 414_862, 142_204);
		// Walk in while there is nothing there, and then let it load.
		features.update(414_862, 150_000);
		expect(features.vectors.loaded.size).toBe(0);
		Object.assign(walker.position, { easting: 414_876, northing: 142_204 });
		for (let k = 0; k < 40; k++) {
			frame();
			await tick();
		}
		expect(features.vectors.loaded.size).toBeGreaterThan(0);
		walk(-1, 0, 3);
		expect(walker.position.easting).toBeLessThan(414_869);
		walk(1, 0, 3);
		expect(walker.position.easting).toBeLessThan(414_869.72);
	});
});
