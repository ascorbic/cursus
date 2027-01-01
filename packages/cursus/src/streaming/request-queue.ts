export interface RequestQueueOptions<T> {
	/** Requests running at once. */
	concurrency: number;
	/** Requests waiting to start. When full, the least urgent is dropped. */
	maxPending: number;
	/** Performs a request. It should stop early when the signal aborts. */
	run(item: T, signal: AbortSignal): Promise<void>;
	/** Called when a request that was not cancelled fails. */
	onError?(item: T, error: unknown): void;
	/** Called after a request finishes, fails or stops after cancellation. */
	onSettled?(item: T): void;
}

/**
 * A bounded queue that always starts its most urgent request next. Lower
 * priority numbers are more urgent. Items are compared by identity.
 */
export class RequestQueue<T> {
	readonly #options: RequestQueueOptions<T>;
	readonly #pending: T[] = [];
	readonly #priorities: number[] = [];
	readonly #active = new Map<T, AbortController>();
	/** Cancelled requests that have not stopped yet; they still use a slot. */
	#stopping = 0;

	constructor(options: RequestQueueOptions<T>) {
		if (options.concurrency < 1 || options.maxPending < 1) {
			throw new RangeError("A request queue needs room for at least one request");
		}
		this.#options = options;
	}

	get pendingCount(): number {
		return this.#pending.length;
	}

	get activeCount(): number {
		return this.#active.size;
	}

	isPending(item: T): boolean {
		return this.#pending.includes(item);
	}

	isActive(item: T): boolean {
		return this.#active.has(item);
	}

	/**
	 * Adds a request, or changes the priority of one that is waiting. Returns
	 * whether the request is now waiting or running; it is not if the queue is
	 * full of more urgent requests. Nothing starts until `pump` is called.
	 */
	request(item: T, priority: number): boolean {
		if (this.#active.has(item)) return true;
		const existing = this.#pending.indexOf(item);
		if (existing >= 0) {
			this.#priorities[existing] = priority;
			return true;
		}
		if (this.#pending.length >= this.#options.maxPending) {
			let worst = 0;
			for (let k = 1; k < this.#pending.length; k++) {
				if (this.#priorities[k]! > this.#priorities[worst]!) worst = k;
			}
			if (this.#priorities[worst]! <= priority) return false;
			this.#remove(worst);
		}
		this.#pending.push(item);
		this.#priorities.push(priority);
		return true;
	}

	/** Forgets a waiting request, or aborts a running one. */
	cancel(item: T): void {
		const index = this.#pending.indexOf(item);
		if (index >= 0) this.#remove(index);
		const controller = this.#active.get(item);
		if (controller) {
			this.#active.delete(item);
			this.#stopping++;
			controller.abort();
		}
	}

	/** Cancels every waiting and running request that `keep` rejects. */
	cancelUnless(keep: (item: T, active: boolean) => boolean): void {
		for (let k = this.#pending.length - 1; k >= 0; k--) {
			if (!keep(this.#pending[k]!, false)) this.#remove(k);
		}
		if (this.#active.size > 0) {
			for (const item of this.#active.keys()) if (!keep(item, true)) this.cancel(item);
		}
	}

	/** Starts waiting requests while there is room. */
	pump(): void {
		while (
			this.#pending.length > 0 &&
			this.#active.size + this.#stopping < this.#options.concurrency
		) {
			let best = 0;
			for (let k = 1; k < this.#pending.length; k++) {
				if (this.#priorities[k]! < this.#priorities[best]!) best = k;
			}
			const item = this.#pending[best]!;
			this.#remove(best);
			void this.#start(item);
		}
	}

	#remove(index: number): void {
		const last = this.#pending.length - 1;
		this.#pending[index] = this.#pending[last]!;
		this.#priorities[index] = this.#priorities[last]!;
		this.#pending.pop();
		this.#priorities.pop();
	}

	async #start(item: T): Promise<void> {
		const controller = new AbortController();
		this.#active.set(item, controller);
		try {
			await this.#options.run(item, controller.signal);
		} catch (error) {
			if (!controller.signal.aborted) this.#options.onError?.(item, error);
		} finally {
			if (controller.signal.aborted) this.#stopping--;
			else this.#active.delete(item);
			this.#options.onSettled?.(item);
			this.pump();
		}
	}
}
