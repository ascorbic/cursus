import type { Redirect } from "@ascorbic/cursus/data";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
	BARROW,
	COTTAGE,
	fixtureFetch,
	fixtureWorld,
	memoryWorld,
	plane,
	POINTER_URL,
	STONE,
	TRACK,
} from "../../../packages/cursus/test/helpers.ts";
import { loadWorld } from "../../../packages/cursus/src/data.ts";
import { Checklist, saveKey, type Store, successors, type Visit } from "../src/checklist.ts";
import { chooseVisits } from "../src/choose-visits.ts";
import { describeDirection, describeFeature, describeKind } from "../src/describe.ts";
import { TapDetector } from "../src/taps.ts";

const visit = (id: string): Visit => ({ id, label: `The ${id}`, easting: 1, northing: 2 });
const NONE = new Map<string, Redirect>();
const KEY = saveKey("patch", "present");

let saved: Map<string, string>;
let store: Store;
beforeEach(() => {
	saved = new Map();
	store = {
		getItem: (key) => saved.get(key) ?? null,
		setItem: (key, value) => void saved.set(key, value),
	};
});

describe("Checklist", () => {
	it("is finished once everything has been visited", () => {
		const list = Checklist.start(store, KEY, [visit("a"), visit("b")], NONE);
		expect(list.visit("a")).toBe(true);
		expect(list.visit("a")).toBe(false);
		expect(list.visit("not on the list")).toBe(false);
		expect([list.isVisited("a"), list.isVisited("b"), list.finished]).toEqual([true, false, false]);
		list.visit("b");
		expect(list.finished).toBe(true);
	});

	it("comes back with its marks, in the same game and reconstruction only", () => {
		Checklist.start(store, KEY, [visit("a"), visit("b")], NONE).visit("b");
		const again = Checklist.load(store, KEY, NONE)!;
		expect(again.visits).toEqual([visit("a"), visit("b")]);
		expect(again.remaining).toEqual([visit("a")]);
		expect(Checklist.load(store, saveKey("patch", "past"), NONE)).toBeUndefined();
		expect(Checklist.load(store, saveKey("other", "present"), NONE)).toBeUndefined();
	});

	it("reports a mark on a retired feature, and never moves it", () => {
		const list = Checklist.start(store, KEY, [visit("old"), visit("new")], NONE);
		list.visit("old");
		const redirects = new Map<string, Redirect>([["old", { fate: "merged", into: ["new"] }]]);
		const again = Checklist.load(store, KEY, redirects)!;
		expect(again.isRetired("old")).toBe(true);
		expect(again.isVisited("old")).toBe(true);
		expect(again.fate("old")).toBe("now part of new");
		expect(again.fate("old", (id) => `The ${id}`)).toBe("now part of The new");
		// What it went into has not been visited.
		expect(again.isVisited("new")).toBe(false);
		expect(again.finished).toBe(false);
		again.visit("new");
		expect(again.finished).toBe(true);
		// The save still has the mark under the old ID.
		expect(Checklist.load(store, KEY, NONE)!.isVisited("old")).toBe(true);
	});

	it("does not ask for a retired feature to be visited", () => {
		Checklist.start(store, KEY, [visit("old"), visit("b")], NONE).visit("b");
		const redirects = new Map<string, Redirect>([["old", { fate: "gone", into: [] }]]);
		const again = Checklist.load(store, KEY, redirects)!;
		expect(again.finished).toBe(true);
		expect(again.visit("old")).toBe(false);
		expect(again.fate("old")).toBe("no longer there");
		expect(again.fate("b")).toBeUndefined();
	});

	it("follows what became of a feature through several steps", () => {
		const redirects = new Map<string, Redirect>([
			["a", { fate: "split", into: ["b", "c"] }],
			["b", { fate: "continues", into: ["d"] }],
			["c", { fate: "gone", into: [] }],
			["round", { fate: "continues", into: ["about"] }],
			["about", { fate: "continues", into: ["round"] }],
		]);
		expect(successors("a", redirects)).toEqual(["d"]);
		expect(successors("round", redirects)).toEqual([]);
		const split = new Map<string, Redirect>([["a", { fate: "split", into: ["x", "y", "z"] }]]);
		const list = Checklist.start(store, KEY, [visit("a")], split);
		expect(list.fate("a")).toBe("now divided into x, y and z");
	});

	it("starts again if the save cannot be read, and works without storage", () => {
		for (const text of [
			"",
			"{",
			"null",
			'{"version":2}',
			'{"version":1,"visits":[{}],"visited":[]}',
		]) {
			saved.set(KEY, text);
			expect(Checklist.load(store, KEY, NONE)).toBeUndefined();
		}
		const refuse = () => {
			throw new Error("Storage is turned off");
		};
		const closed = { getItem: refuse, setItem: refuse };
		expect(Checklist.load(closed, KEY, NONE)).toBeUndefined();
		const list = Checklist.start(closed, KEY, [visit("a")], NONE);
		expect(list.visit("a") && list.finished).toBe(true);
	});
});

describe("chooseVisits", () => {
	const start = { easting: 414_950, northing: 142_200 };

	it("takes one of each kind of thing, the same ones each time", async () => {
		const world = await fixtureWorld();
		const visits = await chooseVisits(world, start, { fetch: fixtureFetch });
		expect(visits.map(({ id }) => id)).toEqual([STONE, BARROW, TRACK, COTTAGE]);
		expect(visits.map(({ label }) => label)).toEqual([
			"A stone",
			"Fictional Barrow",
			"Invented Track",
			"Made-up Cottage",
		]);
		expect(visits[3]!.easting).toBeCloseTo(414_876, 1);
		expect(visits[3]!.northing).toBeCloseTo(142_204, 1);
		expect(await chooseVisits(world, start, { fetch: fixtureFetch })).toEqual(visits);
	});

	it("has nothing to offer in a world with only terrain, or far from everything", async () => {
		const range = { i0: 25000, i1: 25010, j0: 5000, j1: 5010 };
		const { fetch } = memoryWorld({ range, height: plane });
		expect(await chooseVisits(await loadWorld(POINTER_URL, { fetch }), start, { fetch })).toEqual(
			[],
		);
		const far = { easting: 390_000, northing: 155_000 };
		expect(await chooseVisits(await fixtureWorld(), far, { fetch: fixtureFetch })).toEqual([]);
	});
});

describe("describing", () => {
	it("uses a name if there is one, and otherwise says what it is", () => {
		expect(describeFeature({ class: "site.barrow", name: "Big Mound", ways: [] })).toBe(
			"Big Mound",
		);
		expect(describeFeature({ class: "site.barrow", name: null, ways: [] })).toBe("A barrow");
		expect(describeFeature({ class: "new.thing", name: null, ways: [] })).toBe("A new.thing");
	});

	it("gives the grade of a listed building", () => {
		const inn = { class: "building", state: "intact" };
		const listing = { entry: "1", grade: "II*", name: "The Inn" };
		expect(describeKind({ ...inn, listing })).toBe("building, intact, listed grade II*");
		expect(describeKind({ ...inn, listing: null })).toBe("building, intact");
	});

	it("gives distances and directions", () => {
		expect(describeDirection(42.4, 0, 42.4)).toBe("42 m N");
		expect(describeDirection(1250, 900, -900)).toBe("1.3 km SE");
		expect(describeDirection(10, -10, 0)).toBe("10 m W");
		expect(describeDirection(10, -1, 10)).toBe("10 m N");
	});
});

describe("TapDetector", () => {
	it("tells a tap from a drag and from a finger that rests", () => {
		const taps = new TapDetector();
		taps.start(1, 100, 200, 0);
		taps.move(1, 104, 203);
		expect(taps.end(1, 120)).toEqual({ x: 100, y: 200 });
		expect(taps.end(1, 130)).toBeUndefined();
		taps.start(1, 100, 200, 1000);
		taps.start(2, 300, 200, 1000);
		taps.move(1, 130, 200);
		taps.move(1, 100, 200);
		expect(taps.end(1, 1100)).toBeUndefined();
		expect(taps.end(2, 1500)).toBeUndefined();
	});
});
