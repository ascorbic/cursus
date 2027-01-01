/** Width of the whole-run histogram's bins, in milliseconds. */
const BIN = 0.1;
const BINS = 5000;

export interface FrameSummary {
	median: number;
	p95: number;
	worst: number;
}

/**
 * Times between frames, in milliseconds: exactly over a rolling window, and
 * to a tenth of a millisecond over the whole run. Recording allocates nothing.
 */
export class FrameStats {
	readonly #window: Float64Array;
	readonly #sorted: Float64Array;
	readonly #bins = new Uint32Array(BINS);
	readonly #summary: FrameSummary = { median: 0, p95: 0, worst: 0 };
	readonly #runSummary: FrameSummary = { median: 0, p95: 0, worst: 0 };
	#next = 0;
	#filled = 0;
	#runWorst = 0;
	#runCount = 0;
	#slow = 0;

	constructor(windowFrames = 600) {
		this.#window = new Float64Array(windowFrames);
		this.#sorted = new Float64Array(windowFrames);
	}

	record(milliseconds: number): void {
		this.#window[this.#next] = milliseconds;
		this.#next = (this.#next + 1) % this.#window.length;
		this.#filled = Math.min(this.#filled + 1, this.#window.length);
		const bin = Math.min(BINS - 1, Math.max(0, Math.round(milliseconds / BIN)));
		this.#bins[bin]!++;
		this.#runCount++;
		if (milliseconds > this.#runWorst) this.#runWorst = milliseconds;
		if (milliseconds > 50) this.#slow++;
	}

	/** Frames in the run, and those of them that took longer than 50 ms. */
	get runFrames(): number {
		return this.#runCount;
	}

	get runFramesOver50(): number {
		return this.#slow;
	}

	/**
	 * The share of the run's frames that missed a refresh of the display: those that took more
	 * than one and a half times the usual frame, which is taken to be the display's interval.
	 * Frames on a steady display scatter a little either side of that interval, so counting
	 * those over the interval itself would count about half of them.
	 */
	get runMissedShare(): number {
		if (this.#runCount === 0) return 0;
		const limit = this.#runPercentile(0.5) * 1.5;
		let missed = 0;
		for (let bin = Math.floor(limit / BIN) + 1; bin < BINS; bin++) missed += this.#bins[bin]!;
		return missed / this.#runCount;
	}

	/** Statistics over the rolling window. The same object is returned each time. */
	summary(): Readonly<FrameSummary> {
		const count = this.#filled;
		const result = this.#summary;
		if (count === 0) return result;
		// Unused places sort to the end.
		this.#sorted.fill(Infinity);
		for (let k = 0; k < count; k++) this.#sorted[k] = this.#window[k]!;
		this.#sorted.sort();
		result.median = this.#sorted[Math.ceil(count * 0.5) - 1]!;
		result.p95 = this.#sorted[Math.ceil(count * 0.95) - 1]!;
		result.worst = this.#sorted[count - 1]!;
		return result;
	}

	/** Statistics since the last reset. The same object is returned each time. */
	runSummary(): Readonly<FrameSummary> {
		const result = this.#runSummary;
		result.median = this.#runPercentile(0.5);
		result.p95 = this.#runPercentile(0.95);
		result.worst = this.#runWorst;
		return result;
	}

	reset(): void {
		this.#bins.fill(0);
		this.#next = this.#filled = this.#runCount = this.#slow = 0;
		this.#runWorst = 0;
	}

	#runPercentile(fraction: number): number {
		const target = Math.ceil(this.#runCount * fraction);
		if (target === 0) return 0;
		let seen = 0;
		for (let bin = 0; bin < BINS; bin++) {
			seen += this.#bins[bin]!;
			if (seen >= target) return bin * BIN;
		}
		return this.#runWorst;
	}
}
