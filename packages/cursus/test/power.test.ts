import { describe, expect, it } from "vite-plus/test";
import type { ThingRecord, WireRecord } from "../src/data.ts";
import { leanOfPole } from "../src/rendering/things/pole-lean.ts";
import { POWER_LAYOUTS, type PowerLayoutName } from "../src/rendering/things/power-layouts.ts";
import { formOf } from "../src/rendering/things/index.ts";
import type { Level } from "../src/rendering/things/form.ts";
import { axesOf } from "../src/rendering/things/placed.ts";
import { buildWireMesh, WIRE_KINDS } from "../src/streaming/wire-mesh.ts";

function thing(name: string, more: Partial<ThingRecord> = {}): ThingRecord {
	return {
		id: "f_1",
		part: 0,
		class: name,
		name: null,
		state: "intact",
		version: "observed",
		confidence: "mapped",
		bounds: [5_000, 6_000, 5_000, 6_000],
		e: 5_000,
		n: 6_000,
		ground: 10_000,
		facing: 900,
		height: null,
		heightSource: null,
		attrs: {},
		...more,
	};
}

/** A line going east, as the pipeline writes it, with supports `apart` metres from each other. */
function wires(layout: PowerLayoutName, apart: number, count: number, strain = [0, 0]): WireRecord {
	const { tips, string, height } = POWER_LAYOUTS[layout];
	const sag = Math.round((apart ** 2 / 8000) * 100);
	return {
		id: "f_w",
		part: 0,
		class: layout === "low" ? "wire.cable" : "wire.bare",
		name: null,
		state: "intact",
		version: "observed",
		confidence: "mapped",
		bounds: [0, 0, 0, 0],
		layout,
		strands: tips.map(([across, below]) => [Math.round(across * 100), Math.round(below * 100)]),
		string: Math.round(string * 100),
		bundle: layout === "400" ? 2 : 1,
		radius: 10,
		ends: Array.from({ length: count }, (_, k) => [
			5_000 + k * apart * 100,
			6_000,
			10_000 + height * 100,
			900,
			strain[k === 0 ? 0 : k === count - 1 ? 1 : 0] ?? 0,
			height * 100,
		]),
		sags: Array.from({ length: count - 1 }, () => sag),
	};
}

const build = (of: ThingRecord, level: Level = "near") => {
	const form = formOf(of)!;
	return form.build(form.model(of), level);
};
const places = (positions: Float32Array) =>
	Array.from({ length: positions.length / 3 }, (_, k) => positions.subarray(k * 3, k * 3 + 3));

describe("pylons, poles and masts", () => {
	const kinds: [string, ThingRecord, number][] = [
		[
			"a pylon of the supergrid",
			thing("pylon", { height: 4_160, attrs: { carries: "400" } }),
			41.6,
		],
		["a smaller one", thing("pylon", { height: 2_560, attrs: { carries: "132" } }), 25.6],
		["a pole", thing("power_pole", { height: 920, attrs: { carries: "11" } }), 9.4],
		["a telephone pole", thing("telephone_pole", { height: 740 }), 7.4],
		["a radio mast", thing("mast", { height: 3_950 }), 40.4],
		["a small mast", thing("mast", { height: 1_500 }), 15],
	];

	it.each(kinds)("%s is as high as its record says", (_, of, high) => {
		for (const level of ["near", "far"] as const) {
			const top = Math.max(...places(build(of, level).positions).map((each) => each[1]!));
			expect(top).toBeGreaterThan(high - 0.45);
			expect(top).toBeLessThan(high + 0.25);
		}
	});

	it.each(kinds)("%s goes down into the ground", (_, of) => {
		const shape = build(of);
		expect(Math.min(...places(shape.positions).map((each) => each[1]!))).toBeLessThan(-0.9);
	});

	it("has much less of a pylon far off", () => {
		const [, of] = kinds[0]!;
		const [near, far] = [build(of), build(of, "far")];
		expect(near.index.length / 3).toBeLessThan(6_000);
		expect(far.index.length * 4).toBeLessThan(near.index.length);
	});

	it("has the arms of a pylon reach to where its wires are", () => {
		for (const carries of ["400", "132"] as const) {
			const of = thing("pylon", {
				height: POWER_LAYOUTS[carries].height * 100,
				attrs: { carries },
			});
			const corners = places(build(of).positions);
			for (const [across, below] of POWER_LAYOUTS[carries].tips) {
				const y = POWER_LAYOUTS[carries].height - below;
				const nearest = Math.min(
					...corners.map(([x, at, z]) => Math.hypot(x!, at! - y, z! - across)),
				);
				expect(nearest).toBeLessThan(0.2);
			}
		}
	});

	it("stands a pylon on four legs that a walker can go between", () => {
		const of = thing("pylon", { height: 4_160, attrs: { carries: "400" } });
		const blocks = formOf(of)!.blocks!(of);
		expect(blocks).toHaveLength(4);
		for (const { x, z } of blocks) {
			expect(Math.min(...x.map(Math.abs))).toBeGreaterThan(2.5);
			expect(Math.min(...z.map(Math.abs))).toBeGreaterThan(2.5);
		}
	});

	it("says what each is", () => {
		const say = (of: ThingRecord) => formOf(of)!.describe(of);
		expect(say(kinds[0]![1])).toBe("pylon for 400,000 volts");
		expect(say(thing("power_pole", { attrs: { carries: "11", transformer: true } }))).toBe(
			"electricity pole for 11,000 volts, with a transformer",
		);
		expect(say(thing("power_pole"))).toBe("electricity pole");
		expect(say(thing("tower", { attrs: { variant: "water" } }))).toBe("water tower");
	});

	it("draws what is mapped as a pylon on a line of poles as a pole", () => {
		const of = thing("pylon", { height: 920, attrs: { carries: "11" } });
		expect(formOf(of)!.describe(of)).toBe("electricity pole for 11,000 volts");
		expect(formOf(of)!.blocks!(of)).toHaveLength(1);
		expect(build(of).index.length).toBeGreaterThan(0);
	});

	it("knows nothing of a layout from a later world", () => {
		const of = thing("power_pole", { attrs: { carries: "66" } });
		expect(build(of).index.length).toBeGreaterThan(0);
	});
});

describe("wires", () => {
	it("hangs every wire of a line from its insulators", () => {
		const data = buildWireMesh([wires("132", 250, 2)])!;
		const { min, max } = data.bounds;
		// An earth wire along the top, and the lowest wire below its insulator and as far again as it sags.
		expect(max[1]).toBeCloseTo(125.6, 1);
		expect(min[1]).toBeCloseTo(125.6 - 11.7 - 1.6 - 250 ** 2 / 8000, 1);
		expect([min[0], max[0]]).toEqual([50, 300]);
		// To the right of a line that goes east is south, which is up in these.
		expect(max[2]).toBeCloseTo(-60 + 5.2, 2);
	});

	it("has no wire where there are none", () => {
		expect(buildWireMesh([])).toBeUndefined();
	});

	it("has two wires for each conductor of the supergrid, and one along the top", () => {
		const count = (layout: PowerLayoutName) => {
			const { index, sizes } = buildWireMesh([wires(layout, 90, 2)])!;
			expect(sizes.length / 4).toBe(index.length / 6 + index.length / 6 + 2 * strips(layout));
			return strips(layout);
		};
		const strips = (layout: PowerLayoutName) =>
			layout === "400" ? 13 : POWER_LAYOUTS[layout].tips.length;
		expect(count("400")).toBe(13);
		expect(count("132")).toBe(7);
		expect(count("11")).toBe(3);
	});

	it("lays the insulators along the wires where a line pulls, and loops under the arm", () => {
		const straight = wires("132", 250, 3);
		const pulling: WireRecord = {
			...straight,
			ends: straight.ends.map((end) => [end[0], end[1], end[2], end[3], 1, end[5]] as const),
		};
		const kindsIn = (record: WireRecord) => {
			const { sizes } = buildWireMesh([record])!;
			return new Set(Array.from({ length: sizes.length / 4 }, (_, k) => sizes[k * 4 + 1]));
		};
		expect(kindsIn(straight)).toEqual(new Set([WIRE_KINDS.metal]));
		expect(kindsIn(pulling)).toEqual(new Set([WIRE_KINDS.metal, WIRE_KINDS.insulator]));
	});

	it("meets a pole that leans where the pole has its insulators", () => {
		const of = thing("power_pole", { height: 920, attrs: { carries: "11" } });
		const form = formOf(of)!;
		const { lean = [0, 0] } = form.stance!(of);
		const { x, z } = axesOf(form, of);
		// The middle wire stands on the top of the pole.
		const top = 9.2 * 1;
		const east = 50 + x[0] * lean[0] * top + z[0] * lean[1] * top;
		const north = 60 + x[1] * lean[0] * top + z[1] * lean[1] * top;
		const data = buildWireMesh([wires("11", 90, 2)])!;
		const starts = places(data.positions).filter((each) => each[0]! < 52);
		const nearest = Math.min(...starts.map(([a, , c]) => Math.hypot(a! - east, c! + north)));
		expect(nearest).toBeLessThan(0.005);
	});

	it("leans a pole the same way from whichever chunk it is seen", () => {
		expect(leanOfPole(-2_400, 102_900)).toEqual(leanOfPole(100_000, 500));
	});
});
