import type { WebGPURenderer } from "three/webgpu";
import { describe, expect, it } from "vite-plus/test";
import { GpuTime } from "../src/gpu-time.ts";

function renderer(hasTimestamp: boolean) {
	const times = [4, 9, 5];
	let begun = 0;
	const backend = {
		hasTimestamp,
		beginTimer: () => ++begun,
		endTimer: () => Promise.resolve({ delta: times.shift() }),
	};
	const fake = { _initialized: true, backend } as unknown as WebGPURenderer;
	return { fake, begun: () => begun };
}

describe("GpuTime", () => {
	it("measures nothing until it is asked to, and then gives the middle time", async () => {
		const { fake, begun } = renderer(true);
		const gpu = new GpuTime(fake);
		let drawn = 0;
		gpu.around(() => drawn++);
		expect([drawn, begun()]).toEqual([1, 0]);
		gpu.on = true;
		for (let n = 0; n < 3; n++) gpu.around(() => drawn++);
		await new Promise((done) => setTimeout(done));
		expect([drawn, begun()]).toEqual([4, 3]);
		expect(gpu.describe()).toBe("GPU 5.0 ms");
	});

	it("still draws, and says so, where there is no such clock", () => {
		const { fake, begun } = renderer(false);
		const gpu = new GpuTime(fake);
		gpu.on = true;
		let drawn = 0;
		gpu.around(() => drawn++);
		expect([drawn, begun()]).toEqual([1, 0]);
		expect(gpu.describe()).toContain("not available");
	});

	it("ends its timer when drawing fails, so that the next frame can be timed", () => {
		const gpu = new GpuTime(renderer(true).fake);
		gpu.on = true;
		const fail = () => {
			throw new Error("lost");
		};
		expect(() => gpu.around(fail)).toThrow("lost");
		expect(() => gpu.around(() => {})).not.toThrow();
	});
});
