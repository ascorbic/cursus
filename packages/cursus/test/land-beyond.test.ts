import { describe, expect, it } from "vite-plus/test";
import { type Backdrop, type BackdropLayout, backdropStops } from "../src/data/backdrop.ts";
import { type BeyondData, decodeBeyondLines, LandBeyond } from "../src/data/land-beyond.ts";
import { buildBackdropMesh } from "../src/streaming/backdrop-mesh.ts";
import { buildBeyondLines } from "../src/streaming/beyond-lines.ts";

const layout: BackdropLayout = {
	encoding: "uint16-le",
	west: 1000,
	south: 400,
	width: 199,
	height: 123,
	edge: { spacing: 8, scale: 0.005, offset: 0 },
	land: { spacing: 64, scale: 0.1, offset: -50, rows: [-64, 0, 50, 100, 170, 300] },
};

/** Rough ground, so that the wrong triangle gives the wrong height. */
function roughly(k: number): number {
	return 80 + 9 * Math.sin(k * 1.7) + 4 * Math.sin(k * 0.31);
}

function backdrop(): Backdrop {
	const count = (spacing: number) =>
		2 * (backdropStops(199, spacing).length + backdropStops(123, spacing).length);
	return {
		layout,
		edge: Float32Array.from({ length: count(8) }, (_, k) => roughly(k)),
		land: Float32Array.from({ length: count(64) * 6 }, (_, k) => roughly(k + 1000)),
	};
}

const data: BeyondData = { backdrop: backdrop(), lines: [] };

/** Height of the meshes that are drawn, straight up from a place, or `undefined` if there is none. */
function drawnAt(x: number, y: number): number | undefined {
	const [u, v] = [x - layout.west - layout.width / 2, layout.south + layout.height / 2 - y];
	for (const { positions, index } of buildBackdropMesh(data.backdrop).sides) {
		for (let k = 0; k < index.length; k += 3) {
			const [a, b, c] = [0, 1, 2].map((n) => {
				const at = index[k + n]! * 3;
				return [positions[at]!, positions[at + 2]!, positions[at + 1]!] as const;
			}) as unknown as [readonly number[], readonly number[], readonly number[]];
			const cross = (p: readonly number[], q: readonly number[], x2: number, y2: number) =>
				(q[0]! - p[0]!) * (y2 - p[1]!) - (q[1]! - p[1]!) * (x2 - p[0]!);
			const whole = cross(a, b, c[0]!, c[1]!);
			if (Math.abs(whole) < 1e-6) continue;
			const [wa, wb, wc] = [
				cross(b, c, u, v) / whole,
				cross(c, a, u, v) / whole,
				cross(a, b, u, v) / whole,
			];
			if (Math.min(wa, wb, wc) < -1e-9) continue;
			return wa * a[2]! + wb * b[2]! + wc * c[2]!;
		}
	}
	return undefined;
}

describe("LandBeyond", () => {
	const land = new LandBeyond(data);

	it("has the height of the land that is drawn, on every side and at the corners", () => {
		let checked = 0;
		for (let n = 0; n < 300; n++) {
			const x = 720 + ((n * 7919) % 7600) / 10;
			const y = 120 + ((n * 6271) % 6830) / 10;
			const out = land.distance(x, y);
			if (out <= 0.5 || out >= 299) continue;
			expect(land.heightAt(x, y), `${x}, ${y}`).toBeCloseTo(drawnAt(x, y)!, 3);
			checked++;
		}
		expect(checked).toBeGreaterThan(150);
	});

	it("starts at the height of the edge all the way round", () => {
		const { edge } = data.backdrop;
		const stops = backdropStops(199, 8);
		for (const [k, stop] of stops.entries()) {
			expect(land.heightAt(1000 + stop, 400 - 1e-6)).toBeCloseTo(edge[k]!, 3);
			expect(land.heightAt(1000 + stop, 523 + 1e-6)).toBeCloseTo(edge[stops.length + k]!, 3);
		}
		for (const [k, stop] of backdropStops(123, 8).entries()) {
			const start = 2 * stops.length + k;
			expect(land.heightAt(1000 - 1e-6, 400 + stop)).toBeCloseTo(edge[start]!, 3);
		}
	});

	it("says nothing of the world itself, or of what is past the end of the land", () => {
		expect(land.heightAt(1100, 450)).toBeUndefined();
		expect(land.heightAt(1000, 400)).toBeUndefined();
		expect(land.heightAt(1100, 400 - 301)).toBeUndefined();
	});

	it("fills in only the part of a square that is beyond the edge", () => {
		const grid = { spacing: 10, start: -100, columns: 41, rows: 33 };
		const codes = new Uint8Array(41 * 33).fill(9);
		const road = { ground: 2, width: 6, points: [-1000, 500, 1010, 0], bounds: [0, 0, 0, 0] };
		const file = new TextEncoder().encode(
			JSON.stringify({ lines: [{ ground: 2, width: 600, points: road.points }] }),
		);
		const near = { ...grid, codes };
		const beyond = new LandBeyond({ ...data, near, lines: decodeBeyondLines(file.buffer) });
		const size = 33;
		const found = new Uint8Array(size * size).fill(77);
		const samples = new Uint16Array(size * size).fill(65535);
		const square = { i: 984, j: 434, size, step: 1, metres: 1 };
		beyond.fill(square, found, { samples, encode: (height) => Math.round(height / 0.005) });
		for (let b = 0; b < size; b++) {
			for (let a = 0; a < size; a++) {
				const k = b * size + a;
				// The world starts at 1000, and the road runs along 50 m north of its corner.
				if (a >= 16) expect([found[k], samples[k]]).toEqual([77, 65535]);
				else {
					expect(samples[k]).toBeLessThan(65535);
					expect(found[k]).toBe(Math.abs(434 + b - 450) <= 3 ? 2 : 9);
				}
			}
		}
	});
});

describe("buildBeyondLines", () => {
	it("lays a road just above the land, all the way from the edge", () => {
		const points = Float32Array.from([0.1, 60, -280, 75]);
		const line = { ground: 2, width: 7, points, bounds: [-280, 60, 0.1, 75] as const };
		const mesh = buildBeyondLines({ ...data, lines: [line] })!;
		const land = new LandBeyond(data);
		let nearest = Infinity;
		for (let k = 0; k < mesh.positions.length; k += 3) {
			const x = mesh.positions[k]! + layout.west + layout.width / 2;
			const y = layout.south + layout.height / 2 - mesh.positions[k + 2]!;
			const out = land.distance(x, y);
			nearest = Math.min(nearest, out);
			if (out <= 0) continue;
			const above = mesh.positions[k + 1]! - land.heightAt(x, y)!;
			expect(above).toBeGreaterThan(0);
			expect(above).toBeLessThan(0.5);
		}
		expect(nearest).toBeLessThan(0.2);
	});

	it("winds its triangles so that they face up", () => {
		const points = Float32Array.from([-20, 60, -200, 75, -220, -40]);
		const line = { ground: 2, width: 7, points, bounds: [-220, -40, -20, 75] as const };
		const { positions, index } = buildBeyondLines({ ...data, lines: [line] })!;
		const at = (k: number) => [positions[k * 3]!, positions[k * 3 + 2]!] as const;
		for (let k = 0; k < index.length; k += 3) {
			const [a, b, c] = [at(index[k]!), at(index[k + 1]!), at(index[k + 2]!)];
			// With z to the south, what is anticlockwise from above is clockwise here.
			const turn = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
			expect(turn).toBeLessThan(0);
		}
	});
});
