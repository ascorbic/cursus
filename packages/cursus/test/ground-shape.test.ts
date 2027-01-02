import { describe, expect, it } from "vite-plus/test";
import type { GroundClass } from "../src/data.ts";
import { groundPalette } from "../src/rendering/palette.ts";
import { coverTable } from "../src/streaming/cover-rules.ts";
import {
	buildGroundCover,
	buildShrubs,
	type CoverInput,
	PATCH_MARGIN,
	SHRUB_PATCH,
} from "../src/streaming/ground-cover.ts";
import { buildTraitPicture, traitTable } from "../src/streaming/ground-traits.ts";
import { reliefAt, reliefBetween, type ReliefWindow } from "../src/streaming/relief.ts";
import { growShrubs, type ShrubName, SHRUBS } from "../src/streaming/shrubs.ts";
import { DRIFTS, SWATH, swathAt, TRAITS, TRAMLINES, DRILL } from "../src/streaming/sward.ts";

const NAMES = ["", "chalk_grassland", "grassland", "spring_cereal", "woodland", "tarmac"];
const TABLE: Record<string, GroundClass> = Object.fromEntries(
	NAMES.map((name, code) => [String(code), { name, priority: code }]).slice(1),
);
const LAYOUT = { scale: 0.005, offset: 0, noData: 65_535 };

/** Heights at 2 m, as `heightAt` has them for metres on the lattice. */
function heights(
	heightAt: (east: number, north: number) => number,
	from = 1580,
	size = 80,
): ReliefWindow {
	const [i, j] = [from / 2, from / 2];
	const samples = Uint16Array.from({ length: size * size }, (_, k) =>
		Math.round(heightAt((i + (k % size)) * 2, (j + Math.floor(k / size)) * 2) / LAYOUT.scale),
	);
	return { i, j, size, samples, scale: LAYOUT.scale, metres: 2, noData: LAYOUT.noData };
}

/** A round barrow at 1650, 1650, with a ditch around it, on ground that slopes evenly. */
const barrow =
	(top: number, slope = 0.06) =>
	(east: number, north: number) => {
		const away = Math.hypot(east - 1650, north - 1650);
		const mound = top * Math.max(0, 1 - (away / 11) ** 2);
		const ditch = 0.4 * top * Math.max(0, 1 - ((away - 15) / 3) ** 2);
		return 100 + east * slope + mound - ditch;
	};

describe("relief", () => {
	const at = (window: ReliefWindow, east: number, north = 1650) =>
		reliefBetween(window, east, north);

	it("is nothing on level ground or an even slope", () => {
		for (const slope of [0, 0.05, 0.12]) {
			const even = reliefAt(
				heights((east) => 100 + east * slope),
				30,
				30,
			);
			expect(even).toEqual({ mound: 0, ditch: 0, heap: 0, bank: 0 });
		}
	});

	it("tells a heap of spoil from a barrow, which is not as sharp", () => {
		const heap = heights((east, north) => {
			const away = Math.hypot(east - 1650, north - 1650);
			return 100 + 1.5 * Math.max(0, 1 - away / 5);
		});
		expect(at(heap, 1650).heap).toBe(1);
		expect(at(heights(barrow(2.5)), 1650).heap).toBe(0);
	});

	it("finds a mound and its ditch, even a low one", () => {
		for (const top of [0.8, 3]) {
			const window = heights(barrow(top));
			expect(at(window, 1650).mound, `top of ${top} m`).toBeGreaterThan(0.5);
			expect(at(window, 1650).ditch).toBe(0);
			const ring = Array.from({ length: 24 }, (_, n) => {
				const turn = (n / 24) * 2 * Math.PI;
				return at(window, 1650 + 15 * Math.cos(turn), 1650 + 15 * Math.sin(turn)).ditch;
			});
			expect(Math.max(...ring), `ditch of ${top} m`).toBeGreaterThan(0.2);
			expect(Math.min(...ring)).toBeLessThan(Math.max(...ring) / 2);
			expect(at(window, 1700)).toEqual({ mound: 0, ditch: 0, heap: 0, bank: 0 });
		}
	});

	it("only calls a steep slope a bank", () => {
		const slope = (rise: number) =>
			reliefAt(
				heights((east) => 50 + east * rise * 0.1),
				30,
				30,
			);
		expect(slope(2).bank).toBe(0);
		expect(slope(6).bank).toBe(1);
		expect(slope(6).mound).toBe(1);
	});

	it("is nothing where heights are not known", () => {
		const window = heights(barrow(3));
		window.samples.fill(LAYOUT.noData);
		expect(reliefAt(window, 30, 30)).toEqual({ mound: 0, ditch: 0, heap: 0, bank: 0 });
	});
});

describe("the traits of ground", () => {
	const picture = (classAt: (east: number) => string, relief?: ReliefWindow) => {
		const size = 80;
		const codes = Uint8Array.from({ length: size * size }, (_, k) =>
			NAMES.indexOf(classAt((k % size) * 2)),
		);
		const made = buildTraitPicture({
			table: traitTable(TABLE),
			codes,
			i: 790,
			j: 790,
			size,
			step: 2,
			spacing: 1,
			range: undefined,
			monuments: [],
			relief,
		});
		return (x: number, y: number) =>
			Object.fromEntries(
				TRAITS.map((name, n) => [name, made[(y * size + x) * TRAITS.length + n]! / 255]),
			) as Record<(typeof TRAITS)[number], number>;
	};

	it("have longer grass on a barrow than around it, and lusher in its ditch", () => {
		const of = picture(() => "chalk_grassland", heights(barrow(2)));
		const [top, around] = [of(35, 35), of(65, 35)];
		// It is a broken ring, so somewhere in it, and not all the way round.
		const ring = Array.from({ length: 24 }, (_, n) => {
			const turn = (n / 24) * 2 * Math.PI;
			return of(Math.round(35 + 7.5 * Math.cos(turn)), Math.round(35 + 7.5 * Math.sin(turn)));
		}).toSorted((a, b) => b.rough - a.rough);
		const ditch = ring[0]!;
		expect(ring.at(-1)!.rough).toBeLessThan(ditch.rough - 0.15);
		expect(top.rough).toBeGreaterThan(around.rough + 0.4);
		expect(ditch.rough).toBeGreaterThan(around.rough + 0.2);
		expect(ditch.chalky).toBeLessThan(top.chalky - 0.1);
	});

	it("have no crop on a bank that is too steep to plough", () => {
		const bank = heights((east) => 100 + Math.min(6, Math.max(0, (east - 1640) * 0.6)));
		const of = picture(() => "spring_cereal", bank);
		expect(of(32, 30).crop).toBeLessThan(0.1);
		expect(of(10, 30).crop).toBe(1);
	});

	it("go from one sort of grassland to another over some metres, but have an edge at a crop", () => {
		const chalkyAlong = (beside: string) => {
			const of = picture((east) => (east < 80 ? "chalk_grassland" : beside));
			return Array.from({ length: 12 }, (_, n) => of(34 + n, 40).chalky);
		};
		const between = (values: number[]) =>
			values.filter((value) => value > 0.01 && value < values[0]! - 0.01).length;
		expect(between(chalkyAlong("grassland"))).toBeGreaterThanOrEqual(3);
		expect(between(chalkyAlong("spring_cereal"))).toBe(0);
	});
});

describe("the pattern's numbers", () => {
	it("repeat where the GPU's distance across the rows does", () => {
		for (const length of [DRILL, SWATH]) {
			const many = TRAMLINES.apart / length;
			expect(Math.abs(many - Math.round(many))).toBeLessThan(1e-9);
		}
		expect(swathAt(1.3)).toBe(swathAt(1.3 + SWATH));
		expect(swathAt(0)).toBe(1);
		expect(swathAt(SWATH / 2)).toBe(0);
	});

	it("colour the ground only by flowers that are at an end of the noise, and not in a band of it", () => {
		for (const flower of ["cowslip", "buttercup", "daisy"] as const) {
			const [, low, high] = DRIFTS[flower];
			expect(low < 0 || high > 1, flower).toBe(true);
		}
	});
});

function wood(
	options: Partial<CoverInput> = {},
	classAt: (east: number) => string = () => "woodland",
): CoverInput {
	const size = SHRUB_PATCH + 1 + 2 * PATCH_MARGIN;
	const codes = Uint8Array.from({ length: size * size }, (_, k) =>
		NAMES.indexOf(classAt((k % size) - PATCH_MARGIN)),
	);
	return {
		window: {
			i: 3200 - PATCH_MARGIN,
			j: 1600 - PATCH_MARGIN,
			size,
			codes,
			samples: new Uint16Array(size * size).fill(20_000),
		},
		layout: LAYOUT,
		spacing: 1,
		table: coverTable(TABLE),
		palette: groundPalette(TABLE),
		density: 1,
		...options,
	};
}

describe("shrubs", () => {
	const places = (input: CoverInput) => {
		const { first } = buildShrubs(input)?.leaves?.columns ?? { first: new Float32Array() };
		return Array.from({ length: first.length / 4 }, (_, n) => ({
			x: first[n * 4]!,
			y: first[n * 4 + 1]!,
			z: first[n * 4 + 2]!,
			size: first[n * 4 + 3]!,
		}));
	};

	it("are the same every time, and fewer are a part of more", () => {
		expect(buildShrubs(wood())).toEqual(buildShrubs(wood()));
		const key = ({ x, y, z }: { x: number; y: number; z: number }) => `${x},${y},${z}`;
		const all = new Set(places(wood()).map(key));
		const few = places(wood({ density: 0.4 }));
		expect(few.length).toBeGreaterThan(0);
		expect(few.length).toBeLessThan(all.size * 0.7);
		expect(few.every((each) => all.has(key(each)))).toBe(true);
	});

	it("are thicker at the edge of a wood than inside it", () => {
		const edge = places(wood({}, (east) => (east < 6 ? "grassland" : "woodland")));
		const near = edge.filter(({ x }) => x > 6 && x < 10).length / 4;
		const inside = places(wood()).length / SHRUB_PATCH;
		expect(near).toBeGreaterThan(inside * 1.5);
	});

	it("keep off roads and the trunks of trees, and out of grazed turf", () => {
		const stems = (input: CoverInput) => {
			const { first } = buildShrubs(input)!.stems!.columns;
			return Array.from({ length: first.length / 4 }, (_, n) => first[n * 4]!);
		};
		const road = stems(wood({}, (east) => (east > 12 && east < 18 ? "tarmac" : "woodland")));
		expect(road.filter((x) => x > 12 && x < 18)).toEqual([]);
		const crowns = new Float32Array([16, 16, 4]);
		const { first } = buildShrubs(wood({ crowns }))!.stems!.columns;
		for (let n = 0; n < first.length; n += 4) {
			expect(Math.hypot(first[n]! - 16, -first[n + 2]! - 16)).toBeGreaterThan(0.5);
		}
		expect(buildShrubs(wood({}, () => "grassland"))).toBeUndefined();
	});

	it("only cast shadows where they are not in a wood", () => {
		expect(buildShrubs(wood())!.open).toBe(false);
		const one = {
			shrub: "gorse",
			x: 0,
			y: 0,
			z: 0,
			height: 1,
			slope: [0, 0],
			seed: [1, 2],
		} as const;
		expect(growShrubs([{ ...one, shaded: false }])!.open).toBe(true);
		expect(growShrubs([])).toBeUndefined();
	});

	it("are many small sprays of leaves, that stay near the bush and above the ground", () => {
		for (const shrub of Object.keys(SHRUBS) as ShrubName[]) {
			const made = growShrubs([
				{ shrub, x: 5, y: 80, z: -5, height: 1.2, shaded: false, slope: [0, 0], seed: [7, 9] },
			])!;
			const { count, columns } = made.leaves!;
			expect(count, shrub).toBeGreaterThan(10);
			for (let n = 0; n < count; n++) {
				const [x, y, z, size] = columns.first.subarray(n * 4);
				expect(Math.hypot(x! - 5, z! + 5), shrub).toBeLessThan(2.4);
				expect(y!).toBeGreaterThan(80);
				expect(y!).toBeLessThan(80 + 1.2 * 1.3);
				expect(size!, shrub).toBeLessThan(0.4);
			}
		}
	});
});

describe("plants of a wood", () => {
	it("are the low plants of its floor, and nettles and grass at its edge", () => {
		const size = 16 + 1 + 2 * PATCH_MARGIN;
		const grown = (classAt: (east: number) => string) => {
			const { window, ...rest } = wood();
			const codes = Uint8Array.from({ length: size * size }, (_, k) =>
				NAMES.indexOf(classAt((k % size) - PATCH_MARGIN)),
			);
			const samples = new Uint16Array(size * size).fill(20_000);
			const crowns = new Float32Array([0, 0, 9, 8, 8, 9, 16, 16, 9, 0, 16, 9, 16, 0, 9]);
			const input = { ...rest, crowns, window: { ...window, size, codes, samples } };
			return buildGroundCover(input)!;
		};
		const mean = ({ count, feet }: { count: number; feet: Float32Array }) =>
			Array.from({ length: count }, (_, n) => feet[n * 4 + 3]!).reduce((a, b) => a + b, 0) / count;
		const inside = grown(() => "woodland");
		const edge = grown((east) => (east < 1 ? "spring_cereal" : east < 7 ? "woodland" : "tarmac"));
		expect(inside.count).toBeGreaterThan(800);
		expect(mean(edge)).toBeGreaterThan(mean(inside) * 1.2);
	});
});
