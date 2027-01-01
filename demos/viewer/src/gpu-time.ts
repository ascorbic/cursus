import { GPUTimer, type WebGPURenderer } from "three/webgpu";

/** Frames that the time is the middle one of. */
const FRAMES = 60;

/**
 * How long the GPU works on each frame, which the time between frames does not
 * show while it is less than the display's. WebGPU has it where the device lets
 * passes be timed, and WebGL 2 where the browser lets a page see the GPU's clock. It costs
 * a little, so nothing is measured until `on` is set.
 */
export class GpuTime {
	on = false;
	readonly #timer: GPUTimer;
	readonly #supported: boolean;
	readonly #times: number[] = [];

	constructor(renderer: WebGPURenderer) {
		this.#timer = new GPUTimer(renderer);
		this.#supported = (renderer.backend as { hasTimestamp?: boolean }).hasTimestamp === true;
	}

	/** Runs something that draws, and times it if that has been asked for. */
	around(draw: () => void): void {
		if (!this.on || !this.#supported) return draw();
		this.#timer.begin();
		try {
			draw();
		} finally {
			void this.#timer.end().then((time) => {
				if (time === null) return;
				this.#times.push(time.delta);
				if (this.#times.length > FRAMES) this.#times.shift();
			});
		}
	}

	/** For the readout. */
	describe(): string {
		if (!this.#supported) return "GPU time is not available here";
		if (!this.on) return "GPU time is off (T)";
		const sorted = this.#times.toSorted((a, b) => a - b);
		const middle = sorted[sorted.length >> 1];
		return middle === undefined ? "GPU time: waiting" : `GPU ${middle.toFixed(1)} ms`;
	}
}
