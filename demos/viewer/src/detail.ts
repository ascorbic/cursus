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

const LEVELS = ["off", "low", "high"] as const satisfies readonly DetailLevel[];

/** Milliseconds of frames in each window that is judged, and the share of them that may be slow. */
const WINDOW = 2000;
const MOST_SLOW = 0.25;
/** Windows in a row that must be slow to step down, and that must be good to step up. */
const SLOW_WINDOWS = 3;
const GOOD_WINDOWS = 15;
/** How many times longer the good spell has to be for each time that a level has been too slow already. */
const PATIENCE = 4;
/** Windows in a row that a level must be good for all such times to be forgotten. */
const FORGOTTEN = 150;
/** Milliseconds for which frames are not judged after something has arrived, or the level has changed. */
const SETTLE = 500;
const CHANGED = 3000;
/** How much longer than the display's interval a slow frame takes, as the readout counts them. */
const MISSED = 1.5;
/** 50 frames a second are enough, on however fast a display. */
const ENOUGH = 20;

/**
 * Steps the level of detail down when frames go on being slow, and up again after
 * a good spell. Frames are judged only while nothing is loading, since what holds
 * them up then is not how much is drawn.
 *
 * It never goes above the level that it started with. Each time that a level has been
 * too slow, it waits four times longer before it goes back: half a minute, two minutes, eight and
 * so on. So a device that cannot keep up hardly ever tries, but one that was only busy with
 * something else for a while gets its detail back. A device that cannot keep up even without detail
 * ends with none.
 */
export class DetailGovernor {
	/** Milliseconds between refreshes of the display; see `measureRefresh`. */
	interval = 1000 / 60;
	readonly #tooSlow = new Map<DetailLevel, number>();
	#highest: DetailLevel | undefined;
	#level: DetailLevel | undefined;
	#wait = CHANGED;
	#time = 0;
	#frames = 0;
	#slow = 0;
	#slowWindows = 0;
	#goodWindows = 0;

	/**
	 * Takes the time of a frame, and whether anything was being loaded or made
	 * during it, and gives the level that there should be now.
	 */
	record(milliseconds: number, level: DetailLevel, busy: boolean): DetailLevel {
		this.#highest ??= level;
		if (level !== this.#level) {
			this.#level = level;
			this.#slowWindows = this.#goodWindows = 0;
			this.#wait = CHANGED;
			this.#startWindow();
		}
		if (busy) this.#wait = Math.max(this.#wait, SETTLE);
		if (busy || this.#wait > 0) {
			// A long stall is not time in which things have settled.
			if (!busy) this.#wait -= Math.min(milliseconds, 2 * this.interval);
			return level;
		}
		this.#time += milliseconds;
		this.#frames++;
		if (milliseconds > Math.max(this.interval * MISSED, ENOUGH)) this.#slow++;
		// Enough frames that one stall is not most of them.
		if (this.#time < WINDOW || this.#frames < 8) return level;
		const slow = this.#slow > this.#frames * MOST_SLOW;
		this.#startWindow();
		this.#slowWindows = slow ? this.#slowWindows + 1 : 0;
		this.#goodWindows = slow ? 0 : this.#goodWindows + 1;
		const at = LEVELS.indexOf(level);
		if (this.#slowWindows >= SLOW_WINDOWS && at > 0) {
			this.#tooSlow.set(level, (this.#tooSlow.get(level) ?? 0) + 1);
			return LEVELS[at - 1]!;
		}
		if (this.#goodWindows >= FORGOTTEN) this.#tooSlow.delete(level);
		const above = LEVELS[at + 1];
		if (above === undefined || at >= LEVELS.indexOf(this.#highest)) return level;
		const failures = this.#tooSlow.get(above) ?? 0;
		const enough = GOOD_WINDOWS * PATIENCE ** Math.max(0, failures - 1);
		return this.#goodWindows >= enough ? above : level;
	}

	#startWindow(): void {
		this.#time = this.#frames = this.#slow = 0;
	}
}

/** The display's interval, from the times between some frames in which little was done. */
export function refreshInterval(times: readonly number[]): number {
	// Some frames are late even so, and take a few intervals.
	const sorted = times.toSorted((a, b) => a - b);
	const usual = sorted[Math.floor(sorted.length / 3)] ?? 1000 / 60;
	return Math.min(50, Math.max(4, usual));
}

/** Measures the display's interval. Call it before there is anything to draw. */
export function measureRefresh(done: (interval: number) => void, frames = 30): void {
	const times: number[] = [];
	let last: number | undefined;
	const next = (time: number) => {
		if (last !== undefined) times.push(time - last);
		last = time;
		if (times.length < frames) requestAnimationFrame(next);
		else done(refreshInterval(times));
	};
	requestAnimationFrame(next);
}
