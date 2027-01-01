export interface MemoryPoolOptions<T> {
	/** Bytes to stay under. Items in use are never evicted, so they can exceed it. */
	budget: number;
	evict(item: T): void;
}

/** Tracks the memory held by items, and evicts the longest unused when over budget. */
export class MemoryPool<T> {
	readonly #options: MemoryPoolOptions<T>;
	readonly #items: T[] = [];
	readonly #bytes: number[] = [];
	readonly #lastUsed: number[] = [];
	readonly #index = new Map<T, number>();
	#total = 0;

	constructor(options: MemoryPoolOptions<T>) {
		this.#options = options;
	}

	get bytes(): number {
		return this.#total;
	}

	get count(): number {
		return this.#items.length;
	}

	get budget(): number {
		return this.#options.budget;
	}

	add(item: T, bytes: number, frame: number): void {
		if (this.#index.has(item)) throw new Error("The item is already in the pool");
		this.#index.set(item, this.#items.length);
		this.#items.push(item);
		this.#bytes.push(bytes);
		this.#lastUsed.push(frame);
		this.#total += bytes;
	}

	/** Records that an item is in use in a frame, which protects it during that frame. */
	touch(item: T, frame: number): void {
		const index = this.#index.get(item);
		if (index !== undefined) this.#lastUsed[index] = frame;
	}

	/**
	 * Evicts items not used in this frame, longest unused first, until the pool
	 * is within its budget or `limit` items have gone. Returns how many went.
	 */
	trim(frame: number, limit = Infinity): number {
		let evicted = 0;
		while (this.#total > this.#options.budget && evicted < limit) {
			let oldest = -1;
			for (let k = 0; k < this.#items.length; k++) {
				if (this.#lastUsed[k]! >= frame) continue;
				if (oldest < 0 || this.#lastUsed[k]! < this.#lastUsed[oldest]!) oldest = k;
			}
			if (oldest < 0) break;
			this.#evict(oldest);
			evicted++;
		}
		return evicted;
	}

	clear(): void {
		while (this.#items.length > 0) this.#evict(this.#items.length - 1);
	}

	#evict(index: number): void {
		const item = this.#items[index]!;
		const last = this.#items.length - 1;
		this.#total -= this.#bytes[index]!;
		this.#index.delete(item);
		if (index !== last) {
			this.#items[index] = this.#items[last]!;
			this.#bytes[index] = this.#bytes[last]!;
			this.#lastUsed[index] = this.#lastUsed[last]!;
			this.#index.set(this.#items[index], index);
		}
		this.#items.pop();
		this.#bytes.pop();
		this.#lastUsed.pop();
		this.#options.evict(item);
	}
}
