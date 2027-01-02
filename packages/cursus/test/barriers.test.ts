import { describe, expect, it } from "vite-plus/test";
import type { BarrierRecord } from "../src/data.ts";
import {
	levelled,
	BARRIER_PATCH,
	BARRIER_SURFACE,
	barriersWithin,
	ORDINARY,
	buildBarrierDetail,
	buildBarrierMesh,
	sectionsOf,
} from "../src/streaming/barrier-mesh.ts";
import {
	gatesOf,
	HEDGE_STYLES,
	hedgeName,
	planBarriers,
	unmeasured,
} from "../src/streaming/hedge-styles.ts";
import { keptRank } from "../src/rendering/barrier-materials.ts";

/** A barrier from west to east, 40 m long, up a slope, in the first patch or from there to the next. */
function barrier(kind: string, more: Partial<BarrierRecord> = {}, from = 1_200): BarrierRecord {
	const line = Array.from({ length: 11 }, (_, k): [number, number, number] => [
		from + k * 400,
		1_600,
		10_000 + k * 20,
	]);
	return {
		id: "f_1",
		part: 0,
		class: `barrier.${kind}`,
		name: null,
		state: "intact",
		version: "observed",
		confidence: "mapped",
		bounds: [from, 1_600, from + 4_000, 1_600],
		line,
		heights: line.map(() => 200),
		widths: line.map(() => 160),
		heightSource: "measured",
		form: null,
		material: null,
		kind: null,
		...more,
	};
}

/** Whether each triangle faces the way that its corners say it does. */
function facing(data: NonNullable<ReturnType<typeof buildBarrierMesh>>, index: Uint32Array) {
	let good = 0;
	for (let k = 0; k < index.length; k += 3) {
		const [a, b, c] = [0, 1, 2].map((n) => index[k + n]!) as [number, number, number];
		const at = (v: number, axis: number) => data.positions[v * 3 + axis]!;
		const [u, v] = [b, c].map((v) => [0, 1, 2].map((axis) => at(v, axis) - at(a, axis)));
		const cross = [0, 1, 2].map(
			(n) => u![(n + 1) % 3]! * v![(n + 2) % 3]! - u![(n + 2) % 3]! * v![(n + 1) % 3]!,
		);
		const way = [0, 1, 2].reduce((sum, n) => sum + cross[n]! * data.surfaces[a * 4 + n]!, 0);
		if (way >= 0) good++;
	}
	return good / (index.length / 3);
}

describe("the mesh of a chunk's barriers", () => {
	it("follows the ground at even steps", () => {
		const sections = sectionsOf(barrier("hedge"), 1.6);
		expect(sections).toHaveLength(26);
		for (const { x, ground, z, right } of sections) {
			expect(ground).toBeCloseTo(100 + (x - 12) * 0.05, 6);
			expect(z).toBe(-16);
			// South is to the right of going east.
			expect(right[0]).toBeCloseTo(0, 6);
			expect(right[1]).toBeCloseTo(1, 6);
		}
	});

	it("has a hedge that is as large as its record says, and is the same every time", () => {
		const data = buildBarrierMesh([barrier("hedge")])!;
		expect(data).toEqual(buildBarrierMesh([barrier("hedge")]));
		const axis = (n: number) => Array.from(data.positions).filter((_, k) => k % 3 === n);
		const wide = Math.max(...axis(2)) - Math.min(...axis(2));
		expect(wide).toBeGreaterThan(1.3);
		expect(wide).toBeLessThan(2.2);
		expect(Math.max(...axis(1))).toBeGreaterThan(101.8);
		expect(Math.max(...axis(1))).toBeLessThan(105.4);
		// Nothing shows under it.
		expect(Math.min(...axis(1))).toBeLessThan(99.7);
		expect(facing(data, data.near)).toBeGreaterThan(0.97);
		expect(facing(data, data.far)).toBeGreaterThan(0.97);
		expect(data.far.length).toBeLessThan(data.near.length / 4);
	});

	it("leaves out the trees that stand in a hedge, and changes height gently", () => {
		const line = Array.from({ length: 20 }, (_, k): [number, number, number] => [k * 400, 0, 0]);
		const low = line.map(() => 150);
		expect(levelled(line, low)).toEqual(low);
		const tower = low.map((height, k) => (k >= 8 && k < 11 ? 550 : height));
		const drawn = levelled(line, tower);
		expect(Math.max(...drawn)).toBeLessThanOrEqual(225);
		for (const [k, height] of drawn.entries()) {
			expect(height).toBeLessThanOrEqual(tower[k]!);
			if (k > 0) expect(Math.abs(height - drawn[k - 1]!)).toBeLessThanOrEqual(141);
		}
		// One that is tall all along stays so.
		expect(
			levelled(
				line,
				line.map(() => 500),
			),
		).toEqual(line.map(() => 500));
	});

	it("has walls and boards, and no fences that can be seen through", () => {
		const wall = buildBarrierMesh([barrier("wall", { material: "brick" })])!;
		expect(wall.surfaces[3]).toBe(BARRIER_SURFACE.wall);
		expect(facing(wall, wall.near)).toBe(1);
		const boards = buildBarrierMesh([barrier("fence", { form: "boards" })])!;
		expect(boards.surfaces[3]).toBe(BARRIER_SURFACE.boards);
		expect(buildBarrierMesh([barrier("fence")])).toBeUndefined();
		expect(buildBarrierMesh([])).toBeUndefined();
	});
});

describe("sorts of hedge", () => {
	const named = (k: number, village: boolean, height = 180) =>
		hedgeName(barrier("hedge", { id: `f_${k}`, heights: [height, height, height] }), village);
	const shares = (village: boolean, height?: number) => {
		const all = Array.from({ length: 2000 }, (_, k) => named(k, village, height));
		return (name: string) => all.filter((each) => each === name).length / all.length;
	};

	it("go by the place and the height, and are the same on every visit", () => {
		const [village, field, tall] = [shares(true), shares(false), shares(false, 450)];
		expect(village("beech")).toBeGreaterThan(0.08);
		expect(village("beech")).toBeLessThan(0.2);
		expect(field("beech") + field("evergreen")).toBe(0);
		expect(field("trimmed")).toBeGreaterThan(0.3);
		expect(tall("overgrown")).toBeGreaterThan(0.6);
		expect(tall("trimmed")).toBe(0);
		expect(named(5, true)).toBe(named(5, true));
	});

	it("are those of a garden only near a building", () => {
		const hedges = Array.from({ length: 200 }, (_, k) => barrier("hedge", { id: `f_${k}` }));
		const at = (north: number) => {
			const outer = [
				[2_000, north],
				[3_000, north],
				[3_000, north + 800],
				[2_000, north + 800],
			] as [number, number][];
			const bounds = [2_000, north, 3_000, north + 800];
			const building = { footprint: { outer, holes: [] }, bounds };
			return planBarriers({ barriers: hedges, buildings: [building] as never }).hedges;
		};
		expect(at(2_400)).toContain("beech");
		expect(at(5_000)).not.toContain("beech");
	});

	it("have outlines that go from foot to foot", () => {
		for (const { section } of Object.values(HEDGE_STYLES)) {
			expect(section).toHaveLength(8);
			for (const [k, [out, up]] of section.entries()) {
				const [other, same] = section.at(-1 - k)!;
				expect(out).toBe(-other);
				expect(up).toBe(same);
			}
		}
	});

	it("are drawn higher than lidar had them if they are low, and never the other way round", () => {
		expect(unmeasured(180, "measured")).toBe(70);
		expect(unmeasured(400, "measured")).toBe(0);
		expect(unmeasured(180, "mapped")).toBe(0);
		let before = 0;
		for (let height = 80; height < 600; height += 5) {
			const drawn = height + unmeasured(height, "measured");
			expect(drawn).toBeGreaterThan(before);
			before = drawn;
		}
		expect(sectionsOf(barrier("fence"), 2)[0]!.height).toBe(2);
		expect(sectionsOf(barrier("hedge"), 2)[0]!.height).toBeCloseTo(2.7, 6);
	});
});

describe("what is near the viewer", () => {
	const patch = (barriers: BarrierRecord[], n: number) =>
		buildBarrierDetail({ barriers, east: n * BARRIER_PATCH, north: 0 });

	it("has leaves on the hedge, each in one patch", () => {
		const west = BARRIER_PATCH - 20;
		const hedge = barrier("hedge", {}, west * 100);
		const patches = [0, 1].map((n) => patch([hedge], n)!.leaves!);
		const within = (rank: number) =>
			patches.reduce((sum, { counts }) => sum + barriersWithin(counts, rank), 0);
		const count = within(ORDINARY);
		// Beside the viewer there are more, which are marked by a size below 0.
		expect(within(1)).toBeGreaterThan(count * 1.5);
		for (const { columns, count, counts } of patches) {
			const more = Array.from({ length: count }, (_, k) => columns.first[k * 4 + 3]! < 0);
			expect(more.slice(0, barriersWithin(counts, ORDINARY - 1 / 64)).some(Boolean)).toBe(false);
			expect(more.filter(Boolean).length).toBeGreaterThan(count * 0.3);
		}
		// About 26 for each square metre of the outside of 40 m of hedge, which is drawn 2.7 m high.
		expect(count).toBeGreaterThan(40 * 7 * 26 * 0.8);
		expect(count).toBeLessThan(40 * 7 * 26 * 1.12);
		expect(patch([hedge], 2)).toBeUndefined();
		for (const { columns } of patches) {
			const leaves = Array.from({ length: columns.first.length / 4 }, (_, k) =>
				columns.first.subarray(k * 4, k * 4 + 3),
			);
			const above = leaves.map(([x, y]) => y! - (100 + (x! - west) * 0.05));
			expect(Math.max(...leaves.map(([, , z]) => Math.abs(z! + 16)))).toBeLessThan(1.5);
			// Some go down the side of a bank.
			expect(Math.min(...above)).toBeGreaterThan(-1.1);
			expect(Math.max(...above)).toBeLessThan(3.9);
		}
	});

	it("has stems that get thinner and never thicker", () => {
		const { first, look } = patch([barrier("hedge")], 0)!.stems!.columns;
		for (let k = 0; k < first.length; k += 4) {
			expect(first[k + 3]).toBeGreaterThan(0);
			expect(first[k + 3]).toBeLessThan(0.05);
			expect(look[k + 3]).toBeGreaterThan(0);
		}
	});

	it("has a gate in a gap of the width of a mapped one, in one patch, and in no other gap", () => {
		const half = (part: number, from: number, more: Partial<BarrierRecord> = {}) => {
			const line = [0, 400, 800].map((along): [number, number, number] => [
				from + along,
				1_600,
				10_000,
			]);
			const flat = { heights: [120, 120, 120], widths: [10, 10, 10] };
			const bounds: BarrierRecord["bounds"] = [from, 1_600, from + 800, 1_600];
			return barrier("fence", { part, line, bounds, ...flat, ...more });
		};
		const gap = (width: number, more: Partial<BarrierRecord> = {}) => [
			half(0, 2_200),
			half(1, 3_000 + width, more),
		];
		expect(gatesOf(gap(360))).toEqual([{ from: [30, 100, -16], to: [33.6, 100, -16] }]);
		// A path, a road, a stile, another fence, and parts that do not follow on.
		for (const width of [250, 560, 120]) expect(gatesOf(gap(width))).toEqual([]);
		expect(gatesOf(gap(360, { id: "f_2" }))).toEqual([]);
		expect(gatesOf(gap(360, { part: 2 }))).toEqual([]);
		// Nor one that a track goes through, but a path may have a gate.
		const way = (width: number) => ({
			width,
			line: [
				[3_180, 900, 0],
				[3_180, 2_500, 0],
			] as never,
		});
		expect(gatesOf(gap(360), [way(300)])).toEqual([]);
		expect(gatesOf(gap(360), [way(150)])).toHaveLength(1);
		// It is across the edge of two patches, and belongs to the one that has its middle.
		const pieces = [0, 1].map((n) => {
			const all = patch(gap(360), n)?.pieces?.count ?? 0;
			return all - (patch(gap(250), n)?.pieces?.count ?? 0);
		});
		expect(Math.max(...pieces)).toBeGreaterThanOrEqual(10);
		expect(Math.min(...pieces)).toBeLessThan(5);
	});

	it("has posts and wires, or rails, and keeps posts furthest", () => {
		const wires = patch([barrier("fence")], 0)!.pieces!;
		const rails = patch([barrier("fence", { form: "rails" })], 0)!.pieces!;
		expect(wires.count).toBeGreaterThan(20);
		expect(rails.count).toBeGreaterThan(wires.count * 1.1);
		const ranks = Array.from({ length: wires.count }, (_, k) => wires.columns.second[k * 4 + 3]!);
		expect(ranks).toEqual(ranks.toSorted((a, b) => a - b));
		expect(barriersWithin(wires.counts, 0.02)).toBe(ranks.filter((rank) => rank === 0).length);
		expect(barriersWithin(wires.counts, 1)).toBe(wires.count);
		expect(barriersWithin(wires.counts, 0)).toBe(0);
	});

	it("thins out with distance, to nothing at the end of its reach", () => {
		let before = 1;
		for (const distance of [0, 20, 40, 80, 120, 159]) {
			const rank = keptRank(distance, 160);
			expect(rank).toBeLessThanOrEqual(before);
			before = rank;
		}
		expect(keptRank(5, 160)).toBe(1);
		expect(keptRank(160, 160)).toBe(0);
	});
});
