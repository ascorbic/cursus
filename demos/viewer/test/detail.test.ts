import { describe, expect, it } from "vite-plus/test";
import { DetailGovernor, refreshInterval, startingDetail } from "../src/detail.ts";
import { FrameGuard } from "../src/frame-guard.ts";
import { detailLine } from "../src/panels.ts";
import { readSettings } from "../src/settings.ts";

describe("startingDetail", () => {
	it("gives a phone, a small machine and WebGL 2 the thinner version", () => {
		expect(startingDetail({ webGPU: true, touch: false, memory: 8 })).toBe("high");
		expect(startingDetail({ webGPU: true, touch: false, memory: undefined })).toBe("high");
		expect(startingDetail({ webGPU: true, touch: true, memory: 8 })).toBe("low");
		expect(startingDetail({ webGPU: true, touch: false, memory: 4 })).toBe("low");
		expect(startingDetail({ webGPU: false, touch: false, memory: 8 })).toBe("low");
	});
});

describe("DetailGovernor", () => {
	type Level = ReturnType<typeof startingDetail>;

	/** A governor, and a way to give it some seconds of frames. Lists the levels that there have been. */
	function start(level: Level, interval = 1000 / 60) {
		const governor = new DetailGovernor();
		governor.interval = interval;
		const levels = [level];
		const run = (seconds: number, frame: number | ((n: number) => number), busy = false) => {
			for (let time = 0, n = 0; time < seconds * 1000; n++) {
				const milliseconds = typeof frame === "number" ? frame : frame(n);
				time += milliseconds;
				const next = governor.record(milliseconds, levels.at(-1)!, busy);
				if (next !== levels.at(-1)) levels.push(next);
			}
			return levels.at(-1);
		};
		return { run, levels };
	}

	it("steps down while frames go on being slow, as far as none", () => {
		const { run, levels } = start("high");
		expect(run(20, 16.7)).toBe("high");
		expect(run(5, 33.4)).toBe("high");
		expect(run(5, 33.4)).toBe("low");
		run(60, 33.4);
		expect(levels).toEqual(["high", "low", "off"]);
	});

	it("puts up with a few slow frames, and with a slow spell that ends", () => {
		const { run } = start("high");
		expect(run(60, (n) => (n % 10 === 0 ? 60 : 16.7))).toBe("high");
		for (let n = 0; n < 10; n++) {
			run(3, 33.4);
			expect(run(5, 16.7)).toBe("high");
		}
	});

	it("does not judge frames while anything is loading, or has just arrived", () => {
		const { run } = start("high");
		expect(run(120, 100, true)).toBe("high");
		for (let n = 0; n < 60; n++) {
			run(1, 16.7, true);
			// What was loading arrives, and holds things up.
			run(0.3, 100);
			expect(run(1, 16.7)).toBe("high");
		}
	});

	it("still finds a slow device that is loading things now and then", () => {
		const { run } = start("high");
		for (let n = 0; n < 12; n++) {
			run(0.3, 40, true);
			run(3, 40);
		}
		expect(run(0, 40)).not.toBe("high");
	});

	it("steps up after a good spell, but never above where it started", () => {
		const { run, levels } = start("low");
		run(15, 33.4);
		run(300, 16.7);
		expect(levels).toEqual(["low", "off", "low"]);
	});

	it("cannot go to and fro", () => {
		const { run, levels } = start("high");
		// Slow at every level but none, whatever it does.
		for (let n = 0; n < 3600; n++) run(1, levels.at(-1) === "off" ? 16.7 : 40);
		expect(levels.length).toBeLessThanOrEqual(9);
		const settled = levels.length;
		for (let n = 0; n < 3600; n++) run(1, levels.at(-1) === "off" ? 16.7 : 40);
		expect(levels).toHaveLength(settled);
		expect(levels.at(-1)).toBe("off");
	});

	it("goes by the display's own interval", () => {
		// 30 frames a second are all that this one shows, but half that is slow.
		expect(start("high", 33.4).run(60, 33.4)).toBe("high");
		expect(start("high", 33.4).run(12, 66.8)).toBe("low");
		// On a fast one, half its rate is still smooth.
		expect(start("high", 8.3).run(60, 16.7)).toBe("high");
		expect(start("high", 8.3).run(12, 25)).toBe("low");
	});
});

describe("refreshInterval", () => {
	it("is the display's, though some frames are late", () => {
		const late = Array.from({ length: 30 }, (_, n) => (n % 2 ? 16.7 : 33.4 * (1 + (n % 3))));
		expect(refreshInterval(late)).toBeCloseTo(16.7);
		expect(refreshInterval(Array<number>(30).fill(8.3))).toBeCloseTo(8.3);
		expect(refreshInterval([])).toBeCloseTo(16.7, 1);
	});
});

describe("the readout's line about detail", () => {
	it("leaves out what there is none of, and never says undefined", () => {
		const cover = { submitted: 3392, shown: 9, waiting: 0 };
		expect(detailLine("off", undefined)).toBe("detail off");
		expect(detailLine("low", cover)).toBe("detail low, 3392 plants in 9 patches, 0 pending");
		expect(detailLine("low", { ...cover, stoneTriangles: 0 })).not.toContain("stones");
		expect(detailLine("high", { ...cover, stoneTriangles: 12 })).toContain(
			"12 triangles of stones",
		);
		expect(detailLine("low", {})).toBe("detail low");
	});
});

describe("FrameGuard", () => {
	it("goes on after an error, recovers, and says what it was once", () => {
		const logged: unknown[] = [];
		const guard = new FrameGuard((error) => logged.push(error));
		let [drawn, recovered] = [0, 0];
		const error = new Error("No vertex format");
		for (let n = 0; n < 5; n++) {
			guard.run(
				() => {
					throw error;
				},
				() => recovered++,
			);
			guard.run(() => drawn++);
		}
		expect([drawn, recovered, guard.count]).toEqual([5, 5, 5]);
		expect(guard.last).toBe(error);
		expect(logged).toEqual([error]);
	});
});

describe("the detail setting", () => {
	it("is left to the device unless it names a level", () => {
		const read = (query: string) => readSettings(`https://cursus.test/${query}`).detail;
		expect(read("")).toBeUndefined();
		expect(read("?detail=lots")).toBeUndefined();
		expect(["off", "low", "high"].map((level) => read(`?detail=${level}`))).toEqual([
			"off",
			"low",
			"high",
		]);
	});
});
