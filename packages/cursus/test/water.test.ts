import { describe, expect, it } from "vite-plus/test";
import { decodeVectors, type WaterRecord } from "../src/data/vectors.ts";
import { buildWaterMesh } from "../src/streaming/water-mesh.ts";

const LATTICE = { spacing: 1, scale: 0.005, offset: 0 };

/** A stream six samples across that runs east and falls 5 mm for each metre, with a bank on each side. */
function stream(length: number): WaterRecord {
	const levels: number[] = [];
	const depths: number[] = [];
	const headings: number[] = [];
	let before = 0;
	for (let row = 0; row < 6; row++) {
		for (let column = 0; column < length; column++) {
			const level = 14_000 - column;
			levels.push(level - before);
			before = level;
			depths.push(row === 0 || row === 5 ? 0 : 30);
			headings.push(row === 0 && column === 0 ? 45 : 0);
		}
	}
	return {
		id: "osm:way/1",
		part: 0,
		class: "water.stream",
		name: null,
		flow: "steady",
		bounds: [0, 0, 100, 100],
		runs: Array.from({ length: 6 }, (_, row) => [row + 10, 20, length]),
		levels,
		depths,
		headings,
	};
}

describe("buildWaterMesh", () => {
	it("is level across the water, and falls the way that it runs", () => {
		const mesh = buildWaterMesh([stream(40)], LATTICE)!;
		const count = mesh.positions.length / 3;
		expect(count).toBe(6 * 40);
		for (let k = 0; k < count; k++) {
			const [x, y, z] = mesh.positions.subarray(k * 3);
			expect(y).toBeCloseTo(70 - (x! - 20) * 0.005, 4);
			expect(-z!).toBeGreaterThanOrEqual(10);
			const [depth, east, north, white] = mesh.looks.subarray(k * 4);
			const isBank = z === -10 || z === -15;
			expect(Math.sign(depth!)).toBe(isBank ? -1 : 1);
			expect(east).toBeCloseTo(1, 5);
			expect(north).toBeCloseTo(0, 5);
			expect(white).toBe(0);
		}
		expect(mesh.index.length / 3).toBe(5 * 39 * 2);
	});

	it("faces up", () => {
		const { positions, index } = buildWaterMesh([stream(5)], LATTICE)!;
		const at = (k: number) => [positions[k * 3]!, positions[k * 3 + 2]!] as const;
		for (let k = 0; k < index.length; k += 3) {
			const [a, b, c] = [at(index[k]!), at(index[k + 1]!), at(index[k + 2]!)];
			expect((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])).toBeLessThan(0);
		}
	});

	it("has nothing to draw where there are only banks", () => {
		const dry = { ...stream(4), depths: Array.from({ length: 24 }, () => 0) };
		expect(buildWaterMesh([dry], LATTICE)).toBeUndefined();
		expect(buildWaterMesh([], LATTICE)).toBeUndefined();
	});
});

describe("decodeVectors", () => {
	const encode = (chunk: object) => new TextEncoder().encode(JSON.stringify(chunk)).buffer;
	const none = { blocks: [], buildings: [], sites: [], ways: [] };

	it("gives a chunk from before there was any water none", () => {
		expect(decodeVectors(encode(none)).waters).toEqual([]);
	});

	it("reads water, and refuses any whose samples do not fill its rows", () => {
		const water = stream(4);
		expect(decodeVectors(encode({ ...none, waters: [water] })).waters).toEqual([water]);
		const short = { ...water, depths: water.depths.slice(1) };
		expect(() => decodeVectors(encode({ ...none, waters: [short] }))).toThrow(/do not fill/);
	});
});
