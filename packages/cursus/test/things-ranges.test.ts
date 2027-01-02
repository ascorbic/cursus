import { describe, expect, it } from "vite-plus/test";
import type { ThingRecord } from "../src/data.ts";
import { WIND } from "../src/rendering/wind.ts";
import { facingOf, type ThingForm } from "../src/rendering/things/form.ts";
import { formOf } from "../src/rendering/things/index.ts";
import { addLiftBarrier } from "../src/rendering/things/lift-barrier.ts";
import { FINISH, Shape, type ShapeData } from "../src/rendering/things/shape.ts";
import { describeThing } from "../src/streaming.ts";
import { thing } from "./thing-record.ts";

const form = (of: ThingRecord): ThingForm => formOf(of)!;
const whole = (of: ThingRecord, level: "near" | "far" = "near"): ShapeData =>
	form(of).build(form(of).model(of), level);

/** The furthest that a shape goes along x, y and z, each way. */
function extent({ positions }: ShapeData) {
	const along = (axis: number) => {
		const all = Array.from({ length: positions.length / 3 }, (_, k) => positions[k * 3 + axis]!);
		return [Math.min(...all), Math.max(...all)] as const;
	};
	return { x: along(0), y: along(1), z: along(2) };
}
const finishes = ({ surfaces }: ShapeData) =>
	new Set(Array.from({ length: surfaces.length / 4 }, (_, k) => surfaces[k * 4 + 3]!));

const large = (height: number | null = 260, e = 1000) =>
	thing({ class: "hulk", facing: 450, height, e, attrs: { variant: "large" } });
const small = (height = 200) =>
	thing({ class: "hulk", facing: 450, height, attrs: { variant: "small" } });

describe("a hulk", () => {
	it("is as big as what the lidar measured", () => {
		const { z, y } = extent(whole(large()));
		expect(z[1] - z[0]).toBeCloseTo(3.5, 0);
		expect(y[1]).toBeLessThan(4.5);
		const less = extent(whole(small()));
		expect(less.z[1] - less.z[0]).toBeLessThan(3.2);
		expect(less.y[1]).toBeLessThan(2.4);
	});

	it("has no turret if it is too low for one", () => {
		const roofOf = (height: number) => form(large()).outline(large(height)).y[1];
		expect(roofOf(260)).toBeGreaterThan(2.5);
		expect(roofOf(180)).toBeLessThan(1.7);
		expect(form(large()).blocks!(large(260))).toHaveLength(2);
		expect(form(large()).blocks!(large(180))).toHaveLength(1);
		expect(extent(whole(large(180))).y[1]).toBeLessThan(2);
	});

	it("has sunk by no more than makes sense, and never floats", () => {
		const up = (of: ThingRecord) => form(of).stance!(of).up!;
		expect(up(large(262))).toBeCloseTo(0, 6);
		expect(up(large(240))).toBeCloseTo(-0.22, 6);
		expect(up(large(206))).toBeCloseTo(-0.42, 6);
		expect(up(large(400))).toBe(0);
		expect(up(large(null))).toBe(0);
	});

	it("lies along the line that was measured, and some face each way", () => {
		const facings = Array.from({ length: 20 }, (_, k) => {
			const each = large(260, 1000 + k * 313);
			return facingOf(form(each), each) % 360;
		});
		expect(new Set(facings)).toEqual(new Set([45, 225]));
	});

	it("is one of few models, so that a field of them is few draws", () => {
		const models = new Set(
			Array.from({ length: 200 }, (_, k) => {
				const each = large(260, k * 137);
				return JSON.stringify(form(each).model(each));
			}),
		);
		expect(models.size).toBeGreaterThan(3);
		expect(models.size).toBeLessThanOrEqual(6);
	});

	it("is for what it was", () => {
		expect(describeThing(large())).toBe("large tracked hulk");
		expect(describeThing(small())).toBe("small tracked hulk");
	});
});

describe("a pillbox", () => {
	const pillbox = (width: number, height: number) =>
		thing({ class: "bunker", facing: null, height, attrs: { variant: "pillbox", width } });

	it("is as wide and as high as was measured", () => {
		const { x, y } = extent(whole(pillbox(517, 207)));
		expect(x[1] - x[0]).toBeGreaterThan(4.9);
		expect(x[1] - x[0]).toBeLessThan(6);
		expect(y[1]).toBeCloseTo(2.1, 1);
		expect(extent(whole(pillbox(407, 260))).y[1]).toBeCloseTo(2.6, 1);
	});
});

describe("a bunker beneath the ground", () => {
	const bunker = thing({ class: "bunker", facing: null, attrs: { variant: "underground" } });

	it("shows only the way in, and what stands beside that", () => {
		for (const level of ["near", "far"] as const) {
			const { x, y, z } = extent(whole(bunker, level));
			expect(y[1]).toBeCloseTo(2.4, 1);
			expect(x[1] - x[0]).toBeLessThan(2);
			expect(z[1]).toBeCloseTo(3, 0);
		}
		expect(form(bunker).blocks!(bunker)).toHaveLength(2);
	});

	it("is called no more than the map calls it", () => {
		expect(describeThing(bunker)).toBe("bunker, underground");
	});
});

describe("a flagpole", () => {
	const pole = (attrs = {}) => thing({ class: "flagpole", facing: null, attrs });

	it("has a flag only if it warns of firing", () => {
		expect(finishes(whole(pole({ variant: "warning" })))).toContain(FINISH.cloth);
		expect(finishes(whole(pole({ variant: "warning" }), "far"))).toContain(FINISH.cloth);
		expect(finishes(whole(pole()))).not.toContain(FINISH.cloth);
	});

	it("has its flag downwind, wherever it is", () => {
		const downwind = (Math.atan2(WIND.east, WIND.north) * 180) / Math.PI;
		for (const e of [0, 777, 4242]) {
			const each = { ...pole({ variant: "warning" }), e };
			expect(facingOf(form(each), each)).toBeCloseTo(downwind, 6);
		}
	});
});

describe("a post of a timber circle", () => {
	const post = (ring?: number) =>
		thing({ class: "marker_post", height: 40, attrs: { material: "concrete", ring } });

	it("is as high as the map says, and its ring says how wide it is", () => {
		const wide = (ring: number) => {
			const { x, y } = extent(whole(post(ring)));
			expect(y[1]).toBeCloseTo(0.4, 2);
			return x[1] - x[0];
		};
		const widths = [1, 2, 3, 4, 5, 6].map(wide);
		expect(Math.max(...widths)).toBe(widths[2]);
		expect(widths[1]).toBeGreaterThan(widths[0]!);
		expect(describeThing(post(3))).toContain("timber circle");
		expect(describeThing(post())).not.toContain("timber circle");
	});
});

describe("a barrier that lifts", () => {
	it("spans its gap", () => {
		for (const width of [3.5, 6]) {
			const near = new Shape();
			addLiftBarrier(near, width, "near");
			const far = new Shape();
			addLiftBarrier(far, width, "far");
			const [a, b] = [near.finish(), far.finish()];
			expect(extent(a).x[0]).toBeLessThan(-width / 2);
			expect(extent(a).x[1]).toBeGreaterThan(width / 2);
			expect(b.index.length).toBeLessThan(a.index.length);
		}
	});
});
