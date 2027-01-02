import type { World } from "@ascorbic/cursus/data";
import { describe, expect, it } from "vite-plus/test";
import { describeBarrier, describeClass } from "../src/describe.ts";
import { FrameStats } from "../src/frame-stats.ts";
import { readSettings } from "../src/settings.ts";
import { startingPlace } from "../src/starting-place.ts";
import { worldFile, worldHeaders } from "../world-server.ts";

describe("FrameStats", () => {
	it("reports the median, 95th percentile and worst", () => {
		const stats = new FrameStats(100);
		for (let k = 1; k <= 100; k++) stats.record(k);
		expect(stats.summary()).toEqual({ median: 50, p95: 95, worst: 100 });
		expect(stats.runSummary().p95).toBeCloseTo(95, 6);
		expect(stats.runFramesOver50).toBe(50);
	});

	it("forgets old frames in the window but not in the run", () => {
		const stats = new FrameStats(10);
		stats.record(900);
		for (let k = 0; k < 10; k++) stats.record(16);
		expect(stats.summary()).toEqual({ median: 16, p95: 16, worst: 16 });
		expect(stats.runSummary().worst).toBe(900);
		stats.reset();
		expect(stats.runSummary()).toEqual({ median: 0, p95: 0, worst: 0 });
		stats.record(20);
		expect(stats.summary()).toEqual({ median: 20, p95: 20, worst: 20 });
	});
});

describe("frames that miss a refresh", () => {
	it("does not count the scatter either side of the display's interval", () => {
		const stats = new FrameStats();
		// A steady 60 Hz display: frames a little under and a little over 16.7 ms.
		for (let k = 0; k < 90; k++) stats.record(k % 2 ? 16.1 : 17.3);
		expect(stats.runMissedShare).toBe(0);
		// Ten that took two intervals.
		for (let k = 0; k < 10; k++) stats.record(33.4);
		expect(stats.runMissedShare).toBeCloseTo(0.1, 6);
	});

	it("goes by the display's own interval, whatever it is", () => {
		const stats = new FrameStats();
		for (let k = 0; k < 95; k++) stats.record(8.3);
		// On a 120 Hz display, 16.7 ms is a missed refresh.
		for (let k = 0; k < 5; k++) stats.record(16.7);
		expect(stats.runMissedShare).toBeCloseTo(0.05, 6);
		stats.reset();
		expect(stats.runMissedShare).toBe(0);
	});
});

describe("world server", () => {
	it("maps paths to files inside the directory only", () => {
		expect(worldFile("/data", "/world/blobs/ab/x.u16.br")).toBe("/data/blobs/ab/x.u16.br");
		expect(worldFile("/data", "/world/%2e%2e/secret")).toBeUndefined();
		expect(worldFile("/data", "/world/..%2f..%2fetc/passwd")).toBeUndefined();
		expect(worldFile("/data", "/world/%")).toBeUndefined();
		expect(worldFile("/data", "/other")).toBeUndefined();
	});

	it("marks tiles as Brotli and only pointers as changeable", () => {
		const tile = worldHeaders("/world/blobs/ab/x.u16.br");
		expect(tile["Content-Encoding"]).toBe("br");
		expect(tile["Cache-Control"]).toMatch(/immutable/);
		const pointer = worldHeaders("/world/current/viewer/plain/present.json");
		expect(pointer["Content-Encoding"]).toBeUndefined();
		expect(pointer["Cache-Control"]).toBe("no-cache");
	});
});

describe("readSettings", () => {
	it("has defaults and reads the query", () => {
		expect(readSettings("http://localhost:5173/")).toMatchObject({
			world: "http://localhost:5173/world/current/patch/plain/present.json",
			forceWebGL: false,
			easting: undefined,
			autowalk: false,
			pixelRatio: 1.5,
		});
		expect(readSettings("http://x/?pixelratio=2.5").pixelRatio).toBe(2.5);
		expect(
			readSettings("http://x/?world=https://y/current/a/b/c.json&renderer=webgl&e=412250&n=oops"),
		).toMatchObject({
			world: "https://y/current/a/b/c.json",
			forceWebGL: true,
			easting: 412250,
			northing: undefined,
			height: undefined,
		});
	});
});

describe("settings of the sky", () => {
	const read = (query: string) => readSettings(`http://x/${query}`);

	it("has fair weather unless another cover is named", () => {
		expect(read("").clouds).toBe("fair");
		expect(read("?clouds=clear").clouds).toBe("clear");
		expect(read("?clouds=cloudy").clouds).toBe("cloudy");
		expect(read("?clouds=stormy").clouds).toBe("fair");
	});

	it("leaves haze to the sky unless a density is given", () => {
		expect(read("").fog).toBeUndefined();
		expect(read("?fog=thick").fog).toBeUndefined();
		expect(read("?fog=0").fog).toBe(0);
		expect(read("?fog=-1").fog).toBe(0);
		expect(read("?fog=0.0002").fog).toBe(0.0002);
	});
});

describe("choosing the world", () => {
	const worldOf = (query: string) => new URL(readSettings(`http://x/${query}`).world).pathname;

	it("takes the game, style and reconstruction from the address", () => {
		expect(worldOf("")).toBe("/world/current/patch/plain/present.json");
		expect(worldOf("?game=patch")).toBe("/world/current/patch/plain/present.json");
		expect(worldOf("?game=patch&style=ink&reconstruction=past")).toBe(
			"/world/current/patch/ink/past.json",
		);
	});

	it("ignores names that could lead elsewhere, and prefers a whole URL", () => {
		for (const bad of ["..", "../../x", "a/b", "", "%2e%2e", ".hidden"]) {
			expect(worldOf(`?game=${bad}`)).toBe("/world/current/patch/plain/present.json");
		}
		expect(worldOf("?game=patch&world=/elsewhere.json")).toBe("/elsewhere.json");
	});
});

describe("startingPlace", () => {
	const bounds = { minE: 385000.5, minN: 135000.5, maxE: 429999.5, maxN: 159999.5 };
	const world = (hasStonehenge: boolean, hasTiles = true) =>
		({
			grid: {
				toI: (easting: number) => easting - 385000.5,
				toJ: (northing: number) => northing - 135000.5,
				tileAt: (_: number, index: number) => Math.floor(index / 256),
			},
			tileHash: (level: number, x: number, y: number) =>
				hasStonehenge && level === 0 && x === 106 && y === 28 ? "hash" : undefined,
			bounds: () => (hasTiles ? bounds : undefined),
		}) as unknown as World;

	it("is near Stonehenge wherever that is covered, and otherwise the middle", () => {
		expect(startingPlace(world(true))).toEqual({
			easting: 412324.5,
			northing: 142271.5,
			bearing: 230,
		});
		expect(startingPlace(world(false))).toEqual({ easting: 407500, northing: 147500 });
		expect(startingPlace(world(false, false))).toBeUndefined();
	});
});

describe("describing a barrier", () => {
	const feature = (heights: number[], heightSource: string, confidence: string) =>
		({ confidence, barriers: [{ x: 0, y: 0, record: { heights, heightSource } }] }) as never;

	it("says how high it is, what says so, and whether it is on the map", () => {
		expect(describeClass("barrier.hedge")).toBe("hedge");
		expect(describeBarrier(feature([180, 236, 210], "measured", "inferred"))).toEqual([
			"1.8 to 2.4 m high (measured in lidar)",
			"Found in lidar, and not on the map",
		]);
		expect(describeBarrier(feature([120, 120], "inferred", "mapped"))).toEqual([
			"1.2 m high (a usual height)",
			"On the map",
		]);
		expect(describeBarrier({ confidence: "mapped", barriers: [] })).toEqual([]);
	});
});
