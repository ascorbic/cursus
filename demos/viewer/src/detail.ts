import type { DetailLevel } from "@ascorbic/cursus/rendering";

/** The level of close-up detail to start with, for a device. */
export function startingDetail(device: {
	webGPU: boolean;
	/** Whether the main way of pointing is a finger. */
	touch: boolean;
	/** In GB, where the browser says. */
	memory: number | undefined;
}): DetailLevel {
	const small = device.touch || (device.memory !== undefined && device.memory <= 4);
	return device.webGPU && !small ? "high" : "low";
}

/** Frames to judge by, and how many of them may be slow. */
const FRAMES = 120;
const MOST_SLOW = 30;
/** Milliseconds beyond which a frame missed its turn on a 60 Hz screen. */
const SLOW = 20;

/**
 * Steps the level of detail down when frames are slow, and never up again, so
 * that it cannot go to and fro. A device that cannot keep up even without detail
 * ends with none, which is no worse than if there had never been any.
 */
export class DetailGovernor {
	#frames = 0;
	#slow = 0;

	/** Takes the time of a frame, and gives the level that there should be now. */
	record(milliseconds: number, level: DetailLevel): DetailLevel {
		this.#frames++;
		if (milliseconds > SLOW) this.#slow++;
		if (this.#frames < FRAMES) return level;
		const tooSlow = this.#slow > MOST_SLOW;
		this.#frames = this.#slow = 0;
		if (!tooSlow) return level;
		return level === "high" ? "low" : "off";
	}
}
