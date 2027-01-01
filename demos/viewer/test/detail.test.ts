import { describe, expect, it } from "vite-plus/test";
import { DetailGovernor, startingDetail } from "../src/detail.ts";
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
	it("steps down while frames are slow, as far as none, and never up", () => {
		const governor = new DetailGovernor();
		let level = "high" as ReturnType<typeof startingDetail>;
		const run = (milliseconds: number, frames = 120) => {
			for (let n = 0; n < frames; n++) level = governor.record(milliseconds, level);
			return level;
		};
		expect(run(16.7)).toBe("high");
		expect(run(33)).toBe("low");
		expect(run(8)).toBe("low");
		expect(run(33)).toBe("off");
		expect(run(8)).toBe("off");
	});

	it("puts up with a few slow frames", () => {
		const governor = new DetailGovernor();
		for (let n = 0; n < 1200; n++) {
			expect(governor.record(n % 10 === 0 ? 60 : 16, "high")).toBe("high");
		}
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
