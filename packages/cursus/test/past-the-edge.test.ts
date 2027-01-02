import { beforeAll, describe, expect, it } from "vite-plus/test";
import { LandBeyond } from "../src/data.ts";
import { Walker } from "../src/physics.ts";
import { InlineJobRunner, loadBackdrop, TileStreamer } from "../src/streaming.ts";
import { fixtureFetch, fixtureWorld } from "./helpers.ts";

const WEST = { east: -1, north: 0, run: true, jump: false };

describe("a walker past the edge of the world", () => {
	let streamer: TileStreamer;
	let beyond: LandBeyond;
	beforeAll(async () => {
		const world = await fixtureWorld();
		const jobs = new InlineJobRunner();
		streamer = new TileStreamer({ world, jobs, fetch: fixtureFetch });
		beyond = new LandBeyond((await loadBackdrop(world, jobs, { fetch: fixtureFetch }))!.beyond);
	});

	/** Walks west for some seconds from a place. */
	async function walk(easting: number, seconds: number) {
		const collision = { beyond: 100 };
		const walker = await Walker.create({ streamer, collision }, easting, 142_500);
		for (let k = 0; k < seconds * 60; k++) {
			streamer.beginFrame();
			walker.update(1 / 60, WEST);
			streamer.endFrame();
		}
		return walker;
	}

	it("has nowhere to stand until it is known what land there is", async () => {
		streamer.beyond = undefined;
		expect((await walk(409_980, 1)).placed).toBe(false);
	});

	it("goes on over the land, on its surface", async () => {
		streamer.beyond = beyond;
		const walker = await walk(409_980, 5);
		const { easting, northing, height } = walker.position;
		expect(easting).toBeLessThan(409_960);
		expect(walker.grounded).toBe(true);
		const { originE, originN } = streamer.grid;
		const land = beyond.heightAt(easting - originE, northing - originN)!;
		expect(Math.abs(height - land)).toBeLessThan(0.1);
	});

	it("stops where it is no longer solid, and does not fall", async () => {
		streamer.beyond = beyond;
		// The world starts at 410,000.5, and here the land is solid for 100 m.
		const walker = await walk(409_915, 8);
		expect(walker.blocked).toBe(true);
		expect(walker.grounded).toBe(true);
		expect(walker.position.easting).toBeGreaterThan(409_900.5);
		expect(walker.position.easting).toBeLessThan(409_902.5);
	});
});
