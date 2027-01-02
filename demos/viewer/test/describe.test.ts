import { describe, expect, it } from "vite-plus/test";
import type { ThingRecord } from "@ascorbic/cursus/data";
import { describeDirection, describeFeature, describeKind } from "../src/describe.ts";
import { TapDetector } from "../src/taps.ts";

describe("describing", () => {
	it("uses a name if there is one, and otherwise says what it is", () => {
		expect(describeFeature({ class: "site.barrow", name: "Big Mound", ways: [] })).toBe(
			"Big Mound",
		);
		expect(describeFeature({ class: "site.barrow", name: null, ways: [] })).toBe("A barrow");
		expect(describeFeature({ class: "new.thing", name: null, ways: [] })).toBe("A new.thing");
	});

	it("says what sort of thing it is", () => {
		const record = { class: "gate", e: 0, n: 0, attrs: { width: 120, material: "wood" } };
		const gate = {
			class: "gate",
			name: null,
			state: "intact",
			listing: null,
			ways: [],
			things: [{ x: 0, y: 0, record: record as unknown as ThingRecord }],
		};
		expect(describeFeature(gate)).toBe("A wooden hand gate");
		expect(describeKind(gate)).toBe("wooden hand gate, intact");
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
