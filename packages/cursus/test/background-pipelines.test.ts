import type { WebGPURenderer } from "three/webgpu";
import { describe, expect, it } from "vite-plus/test";
import { BackgroundPipelines } from "../src/rendering.ts";

describe("BackgroundPipelines", () => {
	/** A renderer that makes one pipeline each time, and says whether it was let do so in the background. */
	function setUp() {
		const asked: boolean[] = [];
		const finish: (() => void)[] = [];
		const store = {
			getForRender(_: object, promises: Promise<unknown>[] | null = null) {
				asked.push(promises !== null);
				promises?.push(new Promise<void>((done) => finish.push(done)));
				return {};
			},
		};
		const renderer = { _pipelines: store } as unknown as WebGPURenderer;
		return { pipelines: new BackgroundPipelines(renderer), store, asked, finish };
	}

	it("has them made in the background only while a scene is drawn", () => {
		const { pipelines, store, asked } = setUp();
		store.getForRender({});
		pipelines.around(() => store.getForRender({}));
		store.getForRender({});
		expect(asked).toEqual([false, true, false]);
	});

	it("counts those that are not ready", async () => {
		const { pipelines, store, finish } = setUp();
		pipelines.around(() => {
			store.getForRender({});
			store.getForRender({});
		});
		expect(pipelines.waiting).toBe(2);
		finish[0]!();
		await new Promise((done) => setTimeout(done));
		expect(pipelines.waiting).toBe(1);
	});

	it("goes back to waiting for them if drawing fails", () => {
		const { pipelines, store, asked } = setUp();
		const fail = () => {
			throw new Error("lost");
		};
		expect(() => pipelines.around(fail)).toThrow("lost");
		store.getForRender({});
		expect(asked).toEqual([false]);
	});
});
