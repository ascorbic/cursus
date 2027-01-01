import type { WebGPURenderer } from "three/webgpu";

/**
 * Runs the parts of each frame, so that an error in one part stops neither the
 * others nor the frames after it. Errors are kept, to be shown, and are written
 * to the console once each.
 */
export class FrameGuard {
	#count = 0;
	#last: unknown;
	readonly #seen = new Set<string>();
	readonly #log: (error: unknown) => void;

	constructor(
		log: (error: unknown) => void = (error) => console.error("Error in a frame:", error),
	) {
		this.#log = log;
	}

	/** Errors so far, and the latest of them. */
	get count(): number {
		return this.#count;
	}

	get last(): unknown {
		return this.#last;
	}

	/** Does `part`. If it fails, notes the error and calls `recover`. */
	run(part: () => void, recover?: () => void): void {
		try {
			part();
		} catch (error) {
			this.#note(error);
			try {
				recover?.();
			} catch (another) {
				this.#note(another);
			}
		}
	}

	#note(error: unknown): void {
		this.#count++;
		this.#last = error;
		const text = String(error);
		// A message can have numbers in it that are different every time.
		if (this.#seen.has(text) || this.#seen.size >= 20) return;
		this.#seen.add(text);
		this.#log(error);
	}
}

/** What three.js changes while it draws, and puts back only if nothing goes wrong. */
const DRAWING_STATE = [
	"_callDepth",
	"_currentRenderContext",
	"_currentRenderObjectFunction",
	"_currentRenderBundle",
	"_handleObjectFunction",
] as const;

/**
 * Gives a function that makes a renderer fit to draw again after an error. Call
 * this while it is not drawing. An error part-way through a frame leaves three.js
 * drawing to a texture of its own, and not to the canvas, for good: the picture
 * stops, with no more errors to show for it.
 */
export function rememberState(renderer: WebGPURenderer): () => void {
	const fields = renderer as unknown as Record<string, unknown>;
	const before = DRAWING_STATE.filter((name) => name in fields).map(
		(name) => [name, fields[name]] as const,
	);
	return () => {
		renderer.setRenderTarget(null);
		for (const [name, value] of before) fields[name] = value;
	};
}
