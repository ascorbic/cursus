import { describe, expect, it } from "vite-plus/test";
import type { BarrierRecord } from "../src/data.ts";
import {
	BARRIER_PATCH,
	BARRIER_SURFACE,
	barriersWithin,
	buildBarrierDetail,
	buildBarrierMesh,
	sectionsOf,
} from "../src/streaming/barrier-mesh.ts";
import { keptRank } from "../src/rendering/barrier-materials.ts";

/** A barrier from west to east, 40 m long, up a slope, in the middle of two patches. */
function barrier(kind: string, more: Partial<BarrierRecord> = {}): BarrierRecord {
	const line = Array.from({ length: 11 }, (_, k): [number, number, number] => [
		1_200 + k * 400,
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
		bounds: [1_200, 1_600, 5_200, 1_600],
		line,
		heights: line.map(() => 200),
		widths: line.map(() => 160),
		heightSource: "measured",
		form: null,
		material: null,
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
		expect(Math.max(...axis(1))).toBeLessThan(104.5);
		// Nothing shows under it.
		expect(Math.min(...axis(1))).toBeLessThan(99.7);
		expect(facing(data, data.near)).toBeGreaterThan(0.97);
		expect(facing(data, data.far)).toBeGreaterThan(0.97);
		expect(data.far.length).toBeLessThan(data.near.length / 4);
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

describe("what is near the viewer", () => {
	const patch = (barriers: BarrierRecord[], n: number) =>
		buildBarrierDetail({ barriers, east: n * BARRIER_PATCH, north: 0 });

	it("has leaves on the hedge, each in one patch", () => {
		const hedge = barrier("hedge");
		const patches = [0, 1].map((n) => patch([hedge], n)!.leaves!);
		const count = patches[0]!.count + patches[1]!.count;
		// About 30 for each square metre of the outside of 40 m of hedge.
		expect(count).toBeGreaterThan(40 * 5.6 * 30 * 0.9);
		expect(count).toBeLessThan(40 * 5.6 * 30 * 1.12);
		expect(patch([hedge], 2)).toBeUndefined();
		for (const { columns } of patches) {
			for (let k = 0; k < columns.first.length; k += 4) {
				const [x, y, z] = columns.first.subarray(k, k + 3) as unknown as [number, number, number];
				expect(Math.abs(z + 16)).toBeLessThan(1.5);
				expect(y - (100 + (x - 12) * 0.05)).toBeGreaterThan(-0.5);
				expect(y - (100 + (x - 12) * 0.05)).toBeLessThan(2.9);
			}
		}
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
