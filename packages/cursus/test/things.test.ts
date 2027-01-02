import { uniform } from "three/tsl";
import { Group, Vector3 } from "three/webgpu";
import { describe, expect, it } from "vite-plus/test";
import { decodeVectors, loadVectorChunk, type ThingRecord } from "../src/data.ts";
import type { TerrainRenderer } from "../src/rendering/terrain-renderer.ts";
import { ThingRenderer } from "../src/rendering/thing-renderer.ts";
import { formOf, FORMS } from "../src/rendering/things/index.ts";
import { axesOf, boxOf, castToBox } from "../src/rendering/things/placed.ts";
import { Shape, type ShapeData } from "../src/rendering/things/shape.ts";
import { describeThing, FeatureStreamer, InlineJobRunner } from "../src/streaming.ts";
import { thing } from "./thing-record.ts";
import { fixtureFetch, fixtureWorld, tick } from "./helpers.ts";
import { thing } from "./thing-record.ts";

const GATE = "f_c9a3b53c76365f6f";

/** Things of a class, here and there, so that they are not all alike. */
function* some(form: (typeof FORMS)[number]): Generator<ThingRecord> {
	for (const name of form.classes) {
		for (let k = 0; k < 24; k++) {
			const wide = [undefined, 90, 160, 360, 620][k % 5];
			yield thing({
				class: name,
				e: 1000 + k * 137,
				n: 2000 + k * 91,
				facing: k % 4 === 0 ? null : k * 97,
				attrs: {
					...(wide && { width: wide, gap: wide + 120 }),
					...(k % 2 === 0 && { through: "track" }),
				},
			});
		}
	}
}

function check({ positions, surfaces, looks, grains, index, radius }: ShapeData): void {
	const corners = positions.length / 3;
	expect(index.length).toBeGreaterThan(0);
	expect([surfaces.length, looks.length, grains.length]).toEqual([
		corners * 4,
		corners * 4,
		corners * 2,
	]);
	expect(Math.max(...index)).toBeLessThan(corners);
	expect([...positions, ...grains].every(Number.isFinite)).toBe(true);
	const at = (k: number) => new Vector3().fromArray(positions, k * 3);
	let wrong = 0;
	for (let k = 0; k < index.length; k += 3) {
		const [a, b, c] = [at(index[k]!), at(index[k + 1]!), at(index[k + 2]!)];
		expect(a.length()).toBeLessThanOrEqual(radius + 1e-4);
		const facing = b.sub(a).cross(c.sub(a));
		const normal = new Vector3(...surfaces.subarray(index[k]! * 4, index[k]! * 4 + 3));
		if (facing.dot(normal) < -1e-9) wrong++;
	}
	// Every face is seen from the side that its normal is on.
	expect(wrong).toBe(0);
}

describe("Shape", () => {
	it("has faces that look outwards", () => {
		const look = { finish: "timber", colour: [0.2, 0.2, 0.2] } as const;
		const made = [
			new Shape().bar([0, 0, 0], [1, 2, 0.5], [0.1, 0.2], look),
			new Shape().box([1, 1, 1], [1, 2, 3], look),
			new Shape().tube(
				[
					[0, 0, 0],
					[0, 1, 0],
					[1, 1.5, 0],
				],
				[0.1, 0.05],
				look,
			),
			new Shape().board(
				[0, 1, 0],
				[1, 0, 0],
				[0, 1, 0],
				[
					[0, 0],
					[1, 0],
					[1, 1],
					[0, 1],
				],
				0.1,
				look,
			),
		];
		for (const shape of made) {
			const data = shape.finish();
			check(data);
			const { positions, surfaces } = data;
			const middle = new Vector3();
			const count = positions.length / 3;
			for (let k = 0; k < count; k++)
				middle.addScaledVector(new Vector3().fromArray(positions, k * 3), 1 / count);
			if (shape === made[2]) continue;
			for (let k = 0; k < count; k++) {
				const out = new Vector3().fromArray(positions, k * 3).sub(middle);
				expect(out.dot(new Vector3(...surfaces.subarray(k * 4, k * 4 + 3)))).toBeGreaterThan(0);
			}
		}
	});
});

describe("every form", () => {
	it("is the only one of its classes", () => {
		const names = FORMS.flatMap(({ classes }) => classes);
		expect(new Set(names).size).toBe(names.length);
	});

	it.each(FORMS.map((form) => [form.classes[0]!, form] as const))(
		"%s has whole models, and fewer triangles far off",
		(_, form) => {
			const made = new Set<string>();
			for (const each of some(form)) {
				const model = form.model(each);
				expect(form.model({ ...each })).toEqual(model);
				const key = JSON.stringify(model);
				if (made.has(key)) continue;
				made.add(key);
				const [near, far] = [form.build(model, "near"), form.build(model, "far")];
				check(near);
				check(far);
				expect(far.index.length).toBeLessThanOrEqual(near.index.length);
			}
			expect(form.reach).toBeGreaterThan(form.near);
		},
	);

	it.each(FORMS.map((form) => [form.classes[0]!, form] as const))(
		"%s says what it is, and where",
		(_, form) => {
			for (const each of some(form)) {
				expect(describeThing(each)).toMatch(/^[a-z]/);
				for (const block of [form.outline(each), ...(form.blocks?.(each) ?? [])]) {
					for (const [low, high] of Object.values(block)) expect(high).toBeGreaterThan(low);
				}
			}
		},
	);
});

describe("a gate", () => {
	const gate = thing({ class: "gate", attrs: { width: 360 } });
	const form = formOf(gate)!;

	it("is along the line of its barrier", () => {
		const { middle, half, x } = boxOf(form, gate, form.outline(gate));
		expect(middle[0]).toBeCloseTo(10, 6);
		expect(middle[1]).toBeCloseTo(20, 6);
		expect(x[0]).toBeCloseTo(1, 6);
		expect(half[0]).toBeCloseTo(1.8, 6);
		// Seen from the south, and not from above or past its end.
		const from = (east: number, north: number, way: [number, number, number]) =>
			castToBox(boxOf(form, gate, form.outline(gate)), [east, north, 90.5], way);
		expect(from(11, 10, [0, 1, 0])).toBeCloseTo(9.91, 2);
		expect(from(12.5, 10, [0, 1, 0])).toBeUndefined();
		expect(from(11, 30, [0, 1, 0])).toBeUndefined();
	});

	it("stops a walker only where nothing goes through it", () => {
		expect(form.blocks!(gate)).toHaveLength(1);
		const way = { ...gate, attrs: { ...gate.attrs, through: "path" } };
		expect(form.blocks!(way)).toEqual([]);
	});

	it("is for what goes through it", () => {
		expect(describeThing(gate)).toMatch(/field gate$/);
		expect(describeThing({ ...gate, attrs: { width: 120 } })).toMatch(/hand gate$/);
		expect(describeThing({ ...gate, attrs: { width: 360, material: "wood" } })).toBe(
			"wooden field gate",
		);
	});
});

describe("what a gate is like", () => {
	const gates = (attrs: Record<string, unknown>) =>
		Array.from({ length: 200 }, (_, k) =>
			describeThing(thing({ class: "gate", e: k * 311, n: k * 173, attrs })),
		);
	const share = (of: string[], word: string) =>
		of.filter((each) => each.includes(word)).length / of.length;

	it("goes by where it is", () => {
		expect(share(gates({ width: 360 }), "steel")).toBeGreaterThan(0.75);
		expect(share(gates({ width: 360, setting: "home" }), "steel")).toBeLessThan(0.3);
		expect(share(gates({ width: 120 }), "wooden")).toBeGreaterThan(0.75);
		expect(new Set(gates({ width: 480, setting: "camp", through: "road" }))).toEqual(
			new Set(["steel gate"]),
		);
		// Out on the ranges they are as on farms.
		expect(share(gates({ width: 360, setting: "camp", through: "track" }), "field gate")).toBe(1);
	});
});

describe("a guidepost", () => {
	it("points where its fingers say, whatever it faces", () => {
		for (const facing of [null, 700]) {
			const post = thing({ class: "guidepost", facing, attrs: { fingers: [[90, "footpath"]] } });
			const { x, z } = axesOf(formOf(post)!, post);
			expect([x[1], z[0]]).toEqual([1, 1]);
			const { positions } = formOf(post)!.build(formOf(post)!.model(post), "near");
			const east = Math.max(...positions.filter((_, k) => k % 3 === 2));
			const north = Math.max(...positions.filter((_, k) => k % 3 === 0));
			expect(east).toBeGreaterThan(0.5);
			expect(north).toBeLessThan(0.1);
			expect(describeThing(post)).toBe("footpath sign");
		}
	});
});

describe("a kissing gate", () => {
	it("swings inside its enclosure", () => {
		for (let k = 0; k < 12; k++) {
			const gate = thing({ class: "kissing_gate", e: k * 517, n: k * 89, attrs: { width: 160 } });
			const form = formOf(gate)!;
			const model = form.model(gate) as { side: number };
			const { positions } = form.build(model, "near");
			const across = positions.filter((_, n) => n % 3 === 2).map((each) => each * model.side);
			expect(Math.max(...across)).toBeGreaterThan(1);
			expect(Math.min(...across)).toBeGreaterThan(-0.15);
		}
	});
});

describe("things in a chunk", () => {
	it("need say nothing of what goes without saying", async () => {
		const chunk = (await loadVectorChunk(await fixtureWorld(), 29, 7, { fetch: fixtureFetch }))!;
		expect(chunk.hasThings).toBe(true);
		for (const each of chunk.things) {
			expect(each).toMatchObject({ state: "intact", confidence: "mapped", part: 0 });
			// Only what holds wires up has a height here.
			expect(each.height !== null).toBe(each.class === "power_pole");
			expect(each.bounds).toEqual([each.e, each.n, each.e, each.n]);
		}
	});

	it("are unknown in a world from before there were any", () => {
		const text = JSON.stringify({ blocks: [], buildings: [], sites: [], ways: [] });
		const chunk = decodeVectors(new TextEncoder().encode(text).buffer as ArrayBuffer);
		expect([chunk.things, chunk.hasThings]).toEqual([[], false]);
		const bad = JSON.stringify({ blocks: [], buildings: [], sites: [], ways: [], things: [{}] });
		expect(() => decodeVectors(new TextEncoder().encode(bad).buffer as ArrayBuffer)).toThrow(
			/things/,
		);
	});
});

describe("ThingRenderer", () => {
	const terrain = {
		originEast: 0,
		originNorth: 0,
		viewer: uniform(new Vector3()),
		toScene: (_: number, __: number, ___: number, target: Vector3) => target,
	} as unknown as TerrainRenderer;

	it("draws what has a form, near enough and no further, and in one draw if it is alike", async () => {
		const features = new FeatureStreamer({
			world: await fixtureWorld(),
			jobs: new InlineJobRunner(),
			fetch: fixtureFetch,
		});
		for (let k = 0; k < 12; k++) {
			features.update(415_098, 142_160);
			await tick();
		}
		const gate = features.index.get(GATE)!;
		expect(gate.kind).toBe("thing");
		const { record } = gate.things[0]!;
		const { things } = [...features.vectors.loaded].find(({ data }) =>
			data!.records.things.includes(record),
		)!.data!.records;
		things.push({ ...record, id: "f_1", class: "never heard of" });
		// The same model, as that goes by where it is.
		things.push({ ...record, id: "f_2" });
		const renderer = new ThingRenderer({ features, terrain });
		const settle = (easting: number, northing: number) => {
			for (let k = 0; k < 6; k++) renderer.update({ easting, northing });
			return { ...renderer.stats };
		};
		renderer.setTier({ near: 1, reach: 1 });
		const near = settle(415_098, 142_158);
		expect(near.waiting).toBe(0);
		const far = settle(415_098, 142_400);
		expect(far.triangles).toBeLessThan(near.triangles);
		expect(far.draws).toBeLessThanOrEqual(near.draws);
		// Masts are seen from further off than anything else.
		expect(settle(415_098, 147_000).things).toBe(0);
		expect(renderer.object).toBeInstanceOf(Group);
		renderer.dispose();
		expect(renderer.object.children).toHaveLength(0);
		features.dispose();
	});
});
