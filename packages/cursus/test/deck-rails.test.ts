import { describe, expect, it } from "vite-plus/test";
import { ChunkGrid } from "../src/data/chunks.ts";
import { Deck } from "../src/data/deck.ts";
import type { DeckRecord } from "../src/data/vectors.ts";
import { buildDeckRails, railKind } from "../src/streaming/deck-rails.ts";
import { fixtureWorld } from "./helpers.ts";

/** A deck 20 m long and 6 wide that runs east, level at 60 m, with a drop beneath its middle. */
async function deckOf(given: Partial<DeckRecord> = {}): Promise<Deck> {
	const { grid, manifest } = await fixtureWorld();
	if (manifest.version !== 1) throw new Error("not a full world");
	const [columns, rows] = [26, 12];
	const open = Array.from({ length: columns * rows }, (_, k) =>
		k % columns >= 8 && k % columns <= 17 ? 1 : 0,
	);
	const record: DeckRecord = {
		id: "f_1",
		part: 0,
		class: "way.road.major",
		name: null,
		state: "intact",
		version: "observed",
		confidence: "mapped",
		bounds: [0, 0, 0, 0],
		outline: {
			outer: [
				[300, 300],
				[2300, 300],
				[2300, 900],
				[300, 900],
			],
			holes: [],
		},
		origin: [0, 0],
		columns,
		heights: open.map((_, k) => (k === 0 ? 12_000 : 0)),
		open,
		classes: open.map(() => 2),
		thickness: 60,
		carries: ["f_1"],
		under: [],
		heightSource: "measured",
		...given,
	};
	return new Deck(record, { x: 0, y: 0 }, new ChunkGrid(manifest.vectors), grid);
}

describe("buildDeckRails", () => {
	it("stands along both sides where there is a drop, and not across the road", async () => {
		const rails = buildDeckRails(await deckOf())!;
		expect(rails.kind).toBe("wall");
		const norths = new Set<boolean>();
		for (let k = 0; k < rails.positions.length; k += 3) {
			const [x, y, z] = rails.positions.subarray(k);
			expect(x).toBeGreaterThan(5);
			expect(x).toBeLessThan(21);
			// On the deck, within half a metre of one side or the other.
			const north = -z!;
			expect(Math.min(Math.abs(north - 3), Math.abs(9 - north))).toBeLessThan(0.5);
			expect(north).toBeGreaterThan(3);
			expect(north).toBeLessThan(9);
			norths.add(north > 6);
			expect(y).toBeGreaterThan(59.5);
			expect(y).toBeLessThan(61.1);
		}
		expect(norths.size).toBe(2);
	});

	it("has faces that look outwards", async () => {
		const { positions, normals, index } = buildDeckRails(await deckOf({ class: "way.path" }))!;
		const at = (k: number) => [0, 1, 2].map((axis) => positions[k * 3 + axis]!);
		for (let k = 0; k < index.length; k += 3) {
			const [a, b, c] = [at(index[k]!), at(index[k + 1]!), at(index[k + 2]!)];
			const [u, v] = [b, c].map((each) => each.map((value, axis) => value - a[axis]!));
			const cross = [
				u![1]! * v![2]! - u![2]! * v![1]!,
				u![2]! * v![0]! - u![0]! * v![2]!,
				u![0]! * v![1]! - u![1]! * v![0]!,
			];
			const normal = [0, 1, 2].map((axis) => normals[index[k]! * 3 + axis]!);
			expect(cross.reduce((sum, value, axis) => sum + value * normal[axis]!, 0)).toBeGreaterThan(0);
		}
	});

	it("goes by what the bridge carries and what is under it", async () => {
		expect(railKind(await deckOf(), 12)).toBe("wall");
		expect(railKind(await deckOf(), 5)).toBe("railing");
		expect(railKind(await deckOf({ under: ["f_2"] }), 12)).toBe("barrier");
		expect(railKind(await deckOf({ class: "way.path" }), 12)).toBe("timber");
		expect(railKind(await deckOf({ class: "way.road.service" }), 12)).toBe("railing");
	});

	it("has nothing where the ground is right beneath the deck", async () => {
		const deck = await deckOf();
		const closed = deck.record.open.map(() => 0);
		expect(buildDeckRails(await deckOf({ open: closed }))).toBeUndefined();
	});
});
