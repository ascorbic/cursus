/**
 * Limits work done in one frame. The first piece of work in a frame is always
 * allowed, so that something larger than the budget still gets done.
 */
export class FrameBudget {
	readonly limit: number;
	#used = 0;
	#taken = false;

	constructor(limit: number) {
		this.limit = limit;
	}

	get used(): number {
		return this.#used;
	}

	beginFrame(): void {
		this.#used = 0;
		this.#taken = false;
	}

	/** Claims `cost` from this frame's budget, if there is room for it. */
	take(cost: number): boolean {
		if (this.#taken && this.#used + cost > this.limit) return false;
		this.#used += cost;
		this.#taken = true;
		return true;
	}
}
