import { describe, expect, it } from "vite-plus/test";
import { decodeVectors, type BarrierRecord, type YardRecord } from "../src/data/vectors.ts";
import {
	BARRIER_SURFACE,
	buildBarrierDetail,
	buildGardenMeshes,
	GARDEN_BLOCK,
} from "../src/streaming/barrier-mesh.ts";
import { coverTable } from "../src/streaming/cover-rules.ts";
import { gatesOf, HEDGE_STYLES, planBarriers } from "../src/streaming/hedge-styles.ts";
import { buildYardPicture, packYards, YARD_FINER } from "../src/streaming/yard-picture.ts";

function yard(
	west: number,
	south: number,
	east: number,
	north: number,
	kind = "paving",
): YardRecord {
	const outer: [number, number][] = [
		[west * 100, south * 100],
		[east * 100, south * 100],
		[east * 100, north * 100],
		[west * 100, north * 100],
	];
	return {
		id: `f_${west}`,
		part: 0,
		class: `yard.${kind}`,
		building: "f_home",
		source: "inferred",
		confidence: "inferred",
		bounds: [west * 100, south * 100, east * 100, north * 100],
		outline: { outer, holes: [] },
	};
}

function garden(name: string, more: Partial<BarrierRecord> = {}, east = 10): BarrierRecord {
	const line = [0, 1, 2, 3].map((k): [number, number, number] => [
		(east + k * 3) * 100,
		1000,
		9000,
	]);
	return {
		id: `f_${name}_${east}`,
		part: 0,
		class: `barrier.${name}`,
		name: null,
		state: "intact",
		version: "derived",
		confidence: "inferred",
		bounds: [east * 100, 1000, (east + 9) * 100, 1000],
		line,
		heights: line.map(() => 120),
		widths: line.map(() => 25),
		heightSource: "inferred",
		form: null,
		material: null,
		kind: "garden",
		...more,
	};
}

describe("the picture of yards", () => {
	const size = 32;
	const at = (pixels: Uint8Array, x: number, y: number) => {
		const k = (Math.round(y * YARD_FINER) * size * YARD_FINER + Math.round(x * YARD_FINER)) * 4;
		return [...pixels.subarray(k, k + 4)];
	};

	it("has the edge of a drive where its outline is, between samples too", () => {
		// 2.8 m wide, from a place that is on no sample.
		const packed = new Float32Array(packYards([yard(10.3, 5, 13.1, 20)], 0, 0, size));
		const { pixels, edge } = buildYardPicture(packed, size, 1)!;
		expect(at(pixels, 11.5, 12)[0]).toBe(255);
		expect(at(pixels, 8, 12)[0]).toBe(0);
		// Half way is the edge: 0.2 m out, and 0.3 m in, each out of 2 m.
		const [out, inside] = [at(pixels, 10, 12)[0]! / 255, at(pixels, 10.5, 12)[0]! / 255];
		expect(out).toBeCloseTo(0.5 - 0.3 / 2, 1);
		expect(inside).toBeCloseTo(0.5 + 0.2 / 2, 1);
		expect(edge[12 * size + 11]).toBeLessThan(0);
		expect(edge[12 * size + 10]).toBeCloseTo(0.3, 2);
	});

	it("tells what each is made of, and leaves out holes and beds", () => {
		const holed = yard(2, 2, 12, 12, "concrete");
		holed.outline.holes = [
			[
				[500, 500],
				[500, 900],
				[900, 900],
				[900, 500],
			],
		];
		const all = [holed, yard(16, 2, 26, 12, "tarmac"), yard(16, 16, 26, 26, "bed")];
		const { pixels } = buildYardPicture(new Float32Array(packYards(all, 0, 0, size)), size, 1)!;
		expect(at(pixels, 3, 3)).toEqual([255, 255, 0, 0]);
		expect(at(pixels, 7, 7)[0]).toBe(0);
		expect(at(pixels, 20, 7)).toEqual([255, 0, 0, 0]);
		expect(at(pixels, 20, 20)[0]).toBe(0);
	});

	it("is none where there is none", () => {
		expect(packYards([yard(100, 100, 110, 110)], 0, 0, size)).toEqual([]);
		expect(buildYardPicture(undefined, size, 1)).toBeUndefined();
	});
});

describe("the boundaries of gardens", () => {
	it("are apart from hedges and walls that are mapped, in squares", () => {
		const all = [
			garden("wall", { material: "flint", form: "banded" }),
			garden("fence", { form: "boards" }),
			garden("hedge", { form: "beech" }, GARDEN_BLOCK + 10),
			garden("wall", { kind: null }),
		];
		const meshes = buildGardenMeshes(all, planBarriers({ barriers: all, buildings: [] }));
		expect(meshes).toHaveLength(2);
		const kinds = meshes.map(({ surfaces }) => new Set(surfaces.filter((_, k) => k % 4 === 3)));
		expect(kinds[0]).toContain(BARRIER_SURFACE.banded);
		expect(kinds[0]).toContain(BARRIER_SURFACE.boards);
		expect([...kinds[1]!]).toEqual([BARRIER_SURFACE.hedge]);
		for (const { near, far, positions } of meshes) {
			expect(Math.max(...near)).toBeLessThan(positions.length / 3);
			expect(far.length).toBeLessThanOrEqual(near.length);
		}
	});

	it("have the hedges that they say, and beech is green in May", () => {
		const all = [garden("hedge", { form: "privet" }), garden("hedge", { form: "beech" })];
		expect(planBarriers({ barriers: all, buildings: [] }).hedges).toEqual(["privet", "beech"]);
		for (const [red, green] of HEDGE_STYLES.beech.leaves) expect(green).toBeGreaterThan(red * 1.5);
	});

	it("have gates, and no field gate in a gap", () => {
		const pieces = (barriers: BarrierRecord[]) =>
			buildBarrierDetail({ barriers, east: 0, north: 0 })?.pieces?.count ?? 0;
		const gate = garden("gate", {
			form: "garden",
			line: [
				[1000, 1000, 9000],
				[1110, 1000, 9000],
			],
			heights: [100, 100],
			widths: [6, 6],
		});
		expect(pieces([gate])).toBe(11);
		expect(pieces([{ ...gate, form: "field" }])).toBeGreaterThan(8);
		const parts = [0, 1].map((part) => ({
			...garden("fence", {}, 10 + part * 12.6),
			id: "f",
			part,
		}));
		expect(gatesOf(parts)).toEqual([]);
	});
});

describe("a world from before there were yards", () => {
	it("reads as one without any", () => {
		const text = JSON.stringify({ blocks: [], buildings: [], sites: [], ways: [] });
		const chunk = decodeVectors(new TextEncoder().encode(text).buffer as ArrayBuffer);
		expect(chunk.yards).toEqual([]);
	});
});

it("grows nothing on hard ground, and flowers in a bed", () => {
	const names = ["yard_gravel", "garden", "flower_bed", "churchyard", "not_known_yet"];
	const table = Object.fromEntries(
		names.map((variant, k) => [String(k + 1), { name: "built_up", variant, priority: 1 }]),
	);
	const { rules, sealed, way } = coverTable(table);
	expect(rules[1]).toBeUndefined();
	expect(rules[2]!.height[1]).toBeLessThan(0.08);
	expect(rules[3]!.shrubs).not.toHaveLength(0);
	expect(rules[4]!.clumps.map(({ plant }) => plant)).toContain("headstone");
	// A sort that is not known is what it is a sort of.
	expect(rules[5]!.density).toBe(22);
	expect(sealed[1] || way[1]).toBe(false);
});
