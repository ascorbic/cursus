import type { ChunkGrid } from "../data/chunks.ts";
import { Deck } from "../data/deck.ts";
import type { TerrainGrid } from "../data/grid.ts";
import type { DeckRecord, VectorChunk } from "../data/vectors.ts";

/**
 * The decks in the loaded chunks. One that is in several chunks is one deck
 * here, for as long as any of them is loaded.
 */
export class DeckIndex {
	readonly #chunks: ChunkGrid;
	readonly #grid: TerrainGrid;
	readonly #decks = new Map<string, { deck: Deck; copies: number }>();
	#changes = 0;

	constructor(chunks: ChunkGrid, grid: TerrainGrid) {
		this.#chunks = chunks;
		this.#grid = grid;
	}

	/** Goes up whenever a deck comes or goes. */
	get changes(): number {
		return this.#changes;
	}

	*[Symbol.iterator](): Generator<Deck> {
		for (const { deck } of this.#decks.values()) yield deck;
	}

	add(x: number, y: number, { decks }: Pick<VectorChunk, "decks">): void {
		for (const record of decks) {
			const entry = this.#decks.get(keyOf(record));
			if (entry) {
				entry.copies++;
				continue;
			}
			const deck = new Deck(record, { x, y }, this.#chunks, this.#grid);
			this.#decks.set(keyOf(record), { deck, copies: 1 });
			this.#changes++;
		}
	}

	remove({ decks }: Pick<VectorChunk, "decks">): void {
		for (const record of decks) {
			const entry = this.#decks.get(keyOf(record));
			if (!entry || --entry.copies > 0) continue;
			this.#decks.delete(keyOf(record));
			this.#changes++;
		}
	}

	/** Decks with any part within some metres of a position, on the level. */
	*near(easting: number, northing: number, reach = 0): Generator<Deck> {
		for (const deck of this) if (deck.distanceTo(easting, northing) <= reach) yield deck;
	}

	/**
	 * Height of the surface to stand on at a position, given that of the ground:
	 * the highest that is no higher than `from`, out of the ground and any decks
	 * over it, and that has `room` metres above it. So by default it is the top
	 * of a deck, and `from` a height beneath the deck it is the ground.
	 */
	floorAt(easting: number, northing: number, ground: number, from = Infinity, room = 0): number {
		const above = [];
		for (const deck of this.near(easting, northing)) {
			const top = deck.heightAt(easting, northing);
			if (top !== undefined) above.push({ top, underside: top - deck.thickness });
		}
		let floor = ground;
		for (const { top, underside } of above.sort((a, b) => a.top - b.top)) {
			if (top <= from || underside - floor < room) floor = Math.max(floor, top);
		}
		return floor;
	}
}

function keyOf({ id, part }: DeckRecord): string {
	return `${id}/${part}`;
}
