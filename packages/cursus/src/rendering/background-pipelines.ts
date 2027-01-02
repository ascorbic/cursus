import type { WebGPURenderer } from "three/webgpu";

/** What is used of the renderer's own store of pipelines, which three.js does not publish. */
interface Pipelines {
	getForRender: (renderObject: object, promises?: Promise<unknown>[] | null) => object;
}

/**
 * Has pipelines made in the background while a scene is drawn, where the renderer would otherwise
 * stop until each is made. What has none yet is left out of the frame.
 */
export class BackgroundPipelines {
	#drawing = false;
	#waiting = 0;

	/** The renderer must have been initialised. */
	constructor(renderer: WebGPURenderer) {
		const pipelines = (renderer as unknown as { _pipelines: Pipelines })._pipelines;
		const make = pipelines.getForRender.bind(pipelines);
		pipelines.getForRender = (renderObject, promises = null) => {
			if (!this.#drawing || promises) return make(renderObject, promises);
			const started: Promise<unknown>[] = [];
			const pipeline = make(renderObject, started);
			for (const each of started) {
				this.#waiting++;
				void Promise.resolve(each).finally(() => this.#waiting--);
			}
			return pipeline;
		};
	}

	/** Pipelines that are being made. */
	get waiting(): number {
		return this.#waiting;
	}

	/** Runs something that draws a scene, and that can do without what is not ready. */
	around(draw: () => void): void {
		this.#drawing = true;
		try {
			draw();
		} finally {
			this.#drawing = false;
		}
	}
}
