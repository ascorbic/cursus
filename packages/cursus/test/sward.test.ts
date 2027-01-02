import { describe, expect, it } from "vite-plus/test";
import type { GroundClass } from "../src/data.ts";
import { DETAIL_TIERS } from "../src/rendering/detail-tiers.ts";
import { groundPalette } from "../src/rendering/palette.ts";
import { PLANTS } from "../src/streaming.ts";
import { COVER_RULES, coverTable, OPEN_RANGE, PICTURED } from "../src/streaming/cover-rules.ts";
import {
	buildGroundCover,
	CLUMP_PATCH,
	type CoverData,
	type CoverInput,
	countWithin,
	PATCH,
	PICTURED_PATCH,
	PATCH_MARGIN,
} from "../src/streaming/ground-cover.ts";
import { buildTraitPicture, traitTable } from "../src/streaming/ground-traits.ts";
import {
	cutOpenRange,
	findOpenRange,
	type OpenRange,
	openRangeAt,
} from "../src/streaming/open-range.ts";
import {
	acrossRows,
	DRIFTS,
	fromTramline,
	inDrift,
	MOWN,
	NUMBERS,
	type Pattern,
	SWARD_WRAP,
	swardAt,
	swardColour,
	swardSheet,
	swathAt,
	TRAITS,
	type Traits,
	TRAMLINES,
} from "../src/streaming/sward.ts";

const NAMES = [
	"",
	"chalk_grassland",
	"grassland",
	"rough_grassland",
	"winter_cereal",
	"oilseed_rape",
	"scrub",
	"tarmac",
	"building",
	"water",
	"chalk_track",
];
const TABLE: Record<string, GroundClass> = Object.fromEntries(
	NAMES.map((name, code) => [String(code), { name, priority: code }]).slice(1),
);
/** Everywhere that the tests look is on open range. */
const EVERYWHERE: OpenRange = {
	i: 0,
	j: 0,
	step: 65_536,
	width: 2,
	height: 2,
	values: new Uint8Array(4).fill(255),
};

const patchOf = (layer: CoverInput["layer"]) =>
	layer === "clumps" ? CLUMP_PATCH : layer === "pictured" ? PICTURED_PATCH : PATCH;

/** A level patch at 1 m a sample, whose class is as `classAt` says for a place in metres on the lattice. */
function input(
	classAt: (east: number, north: number) => string,
	options: Partial<CoverInput> & { i?: number; j?: number } = {},
): CoverInput {
	const { i = 3200, j = 1600, ...rest } = options;
	const size = patchOf(rest.layer) + 1 + 2 * PATCH_MARGIN;
	const [west, south] = [i - PATCH_MARGIN, j - PATCH_MARGIN];
	const codes = Uint8Array.from({ length: size * size }, (_, k) =>
		NAMES.indexOf(classAt(west + (k % size), south + Math.floor(k / size))),
	);
	return {
		window: {
			i: west,
			j: south,
			size,
			codes,
			samples: new Uint16Array(size * size).fill(20_000),
		},
		layout: { scale: 0.005, offset: 0, noData: 65_535 },
		spacing: 1,
		table: coverTable(TABLE),
		palette: groundPalette(TABLE),
		density: 1,
		...rest,
	};
}

/** Plants of several patches side by side, by where they are on the lattice. */
function grown(
	classAt: (east: number, north: number) => string,
	options: Partial<CoverInput> = {},
	patches = 6,
) {
	const size = patchOf(options.layer);
	return Array.from({ length: patches }, (_, n) => {
		const i = 3200 + n * size;
		const names = options.layer === "pictured" ? PICTURED : PLANTS;
		return list(buildGroundCover(input(classAt, { ...options, i })), i, 1600, names);
	}).flat();
}

function list(
	data: CoverData | undefined,
	i: number,
	j: number,
	names: readonly string[] = PLANTS,
) {
	return Array.from({ length: data?.count ?? 0 }, (_, n) => ({
		east: i + data!.feet[n * 4]!,
		north: j - data!.feet[n * 4 + 2]!,
		height: data!.feet[n * 4 + 3]!,
		plant: names[data!.kinds[n * 4 + 2]!]!,
		/** Linear light. */
		ground: [0, 1, 2].map((channel) => (data!.ground[n * 4 + channel]! / 255) ** 2),
	}));
}

/** Height of the ground at the first plant of a patch. */
const surfaceOf = (data: CoverData | undefined) => data?.feet[1];

const mean = (values: number[]) => values.reduce((sum, each) => sum + each, 0) / values.length;
const isFlower = (plant: string): plant is keyof typeof DRIFTS => plant in DRIFTS;

describe("the pattern of the ground", () => {
	it("is the same every time, and repeats where the GPU's positions wrap", () => {
		expect(swardSheet()).toBe(swardSheet());
		for (const [east, north] of [
			[12.3, 4567.8],
			[20_001.25, 1.5],
		] as const) {
			const here = swardAt(east, north);
			expect(swardAt(east, north)).toEqual(here);
			const wrapped = swardAt(east + SWARD_WRAP, north - SWARD_WRAP);
			for (const name of ["tall", "dry", "drift", "scraped"] as const) {
				expect(wrapped[name]).toBeCloseTo(here[name], 6);
			}
		}
	});

	it("has no steps, at the edges of patches, tiles and its own repeat as elsewhere", () => {
		const step = 0.1;
		for (const edge of [16, 64, 256, 2048, 4096]) {
			for (let north = 0; north < 40; north += 0.37) {
				const before = swardAt(edge - step / 2, 700 + north);
				const after = swardAt(edge + step / 2, 700 + north);
				for (const name of ["tall", "dry", "drift"] as const) {
					expect(Math.abs(after[name] - before[name])).toBeLessThan(0.08);
				}
				expect(Math.abs(after.scraped - before.scraped)).toBeLessThan(0.35);
			}
		}
	});

	it("varies over a few metres and over a hundred", () => {
		const tall = (east: number) => swardAt(east, 900).tall;
		const change = (apart: number) =>
			mean(Array.from({ length: 2000 }, (_, k) => Math.abs(tall(k * 3.7) - tall(k * 3.7 + apart))));
		expect(change(0.5)).toBeLessThan(0.08);
		expect(change(5)).toBeGreaterThan(0.1);
		expect(change(150)).toBeGreaterThan(0.2);
	});
});

describe("what grows by the pattern", () => {
	const open = { range: EVERYWHERE };

	it("is tall where the pattern says so, and gone where it is scraped", () => {
		const grass = grown(() => "chalk_grassland", open).filter(({ plant }) => !isFlower(plant));
		const at = (test: (pattern: Pattern<number>) => boolean) =>
			grass.filter(({ east, north }) => test(swardAt(east, north)));
		expect(mean(at(({ tall }) => tall > 0.8).map(({ height }) => height))).toBeGreaterThan(
			mean(at(({ tall }) => tall < 0.1).map(({ height }) => height)) * 2,
		);
		// Around the largest scrape for some way.
		let most = { east: 0, north: 0, scraped: 0 };
		for (let east = 0; east < 4000; east += 2) {
			for (let north = 0; north < 400; north += 4) {
				const { scraped } = swardAt(east, north);
				if (scraped > most.scraped) most = { east, north, scraped };
			}
		}
		expect(most.scraped).toBeGreaterThan(0.7);
		const [i, j] = [most.east, most.north].map((at) => Math.floor(at / PATCH) * PATCH);
		const around = list(
			buildGroundCover(input(() => "chalk_grassland", { ...open, i, j })),
			i!,
			j!,
		);
		const near = around.filter(
			({ east, north }) => Math.hypot(east - most.east, north - most.north) < 0.6,
		);
		expect(near.length).toBeLessThan(0.6 ** 2 * Math.PI * OPEN_RANGE.density * 0.4);
	});

	it("stands on ground of the colour that the pattern gives it", () => {
		const table = traitTable(TABLE);
		for (const [name, range] of [
			["chalk_grassland", EVERYWHERE],
			["chalk_grassland", undefined],
			["grassland", undefined],
			["winter_cereal", undefined],
		] as const) {
			const code = NAMES.indexOf(name);
			// As the ground's material has it: from the picture of traits, and not from the plants' rules.
			const picture = buildTraitPicture({
				table,
				codes: new Uint8Array(4).fill(code),
				i: 1600,
				j: 800,
				size: 2,
				step: 2,
				spacing: 1,
				range,
				monuments: [],
			});
			const traits = Object.fromEntries(
				TRAITS.map((trait, n) => [trait, picture[n]! / 255]),
			) as unknown as Traits<number>;
			const plain = [...groundPalette(TABLE).subarray(code * 8, code * 8 + 3)] as [
				number,
				number,
				number,
			];
			const found = grown(() => name, { range }, 1);
			expect(found.length).toBeGreaterThan(1000);
			for (const { east, north, ground } of found.slice(0, 500)) {
				const pattern = swardAt(east, north);
				const swath = swathAt(acrossRows(east, north), pattern.sweep);
				const varies = groundPalette(TABLE)[code * 8 + 3]!;
				const expected = swardColour(NUMBERS, plain, traits, pattern, 0, swath, varies);
				for (const [n, value] of expected.entries()) {
					expect(Math.abs(ground[n]! - value)).toBeLessThan(0.012);
				}
			}
		}
	});

	it("has each flower only in its own drifts", () => {
		const flowers = grown(() => "chalk_grassland", {}, 14).flatMap(({ plant, east, north }) =>
			isFlower(plant) ? [{ plant, pattern: swardAt(east, north) }] : [],
		);
		expect(new Set(flowers.map(({ plant }) => plant)).size).toBeGreaterThan(2);
		const astray = flowers.filter(({ plant, pattern }) => inDrift(NUMBERS, pattern, plant) === 0);
		expect(astray).toEqual([]);
	});

	it("differs from class to class as it should", () => {
		const kinds = (name: string, options: Partial<CoverInput> = {}) =>
			new Set(grown(() => name, options, 4).map(({ plant }) => plant));
		expect(kinds("chalk_grassland", open)).toContain("seeding");
		expect(kinds("chalk_grassland")).not.toContain("seeding");
		expect(kinds("grassland")).not.toContain("cowslip");
		expect([...kinds("winter_cereal")]).toEqual(["cereal"]);
		const height = (name: string, options: Partial<CoverInput> = {}) =>
			mean(
				grown(() => name, options, 3)
					.filter(({ plant }) => !isFlower(plant))
					.map((each) => each.height),
			);
		expect(height("chalk_grassland", open)).toBeGreaterThan(height("chalk_grassland") * 2.5);
		expect(height("winter_cereal")).toBeGreaterThan(0.4);
	}, 30_000);

	it("leaves tramlines bare", () => {
		const all = grown(() => "winter_cereal", {}, 6);
		const away = all.map(({ east, north }) => fromTramline(acrossRows(east, north)));
		// A plant is moved on to its row, by no more than half of the way between rows.
		expect(away.filter((each) => each < TRAMLINES.width / 2 - 0.13)).toEqual([]);
		expect(away.some((each) => each < TRAMLINES.width)).toBe(true);
	});

	it("keeps the turf short around a monument, even beside a road", () => {
		const classAt = (east: number) => (east < 3203 ? "tarmac" : "chalk_grassland");
		const monuments = [[3210, 1610]] as const;
		const tallest = (options: Partial<CoverInput>) =>
			Math.max(...grown(classAt, { ...open, ...options }, 1).map(({ height }) => height));
		expect(tallest({})).toBeGreaterThan(0.4);
		expect(tallest({ monuments })).toBeLessThan(0.3);
		expect(grown(classAt, { ...open, monuments, layer: "clumps" }, 1)).toEqual([]);
		const far = [[3210 + MOWN[1] + 30, 1610]] as const;
		expect(tallest({ monuments: far })).toBe(tallest({}));
	});
});

describe("clumps", () => {
	const clumps = { layer: "clumps", range: EVERYWHERE } as const;

	it("are the same every time, and fewer are a part of more", () => {
		const all = buildGroundCover(input(() => "chalk_grassland", clumps))!;
		expect(buildGroundCover(input(() => "chalk_grassland", clumps))).toEqual(all);
		const key = ({ east, north }: { east: number; north: number }) => `${east},${north}`;
		const many = new Set(list(all, 0, 0).map(key));
		const few = buildGroundCover(input(() => "chalk_grassland", { ...clumps, density: 0.3 }))!;
		expect(few.count).toBeLessThan(all.count * 0.45);
		expect(list(few, 0, 0).every((each) => many.has(key(each)))).toBe(true);
	});

	it("are never on a road, a track, a building or water, nor right beside a way", () => {
		for (const name of ["tarmac", "chalk_track", "building", "water"]) {
			const on = (east: number) => east % 30 >= 10 && east % 30 <= 15;
			for (const around of ["chalk_grassland", "scrub", "grassland"]) {
				for (const layer of ["grass", "clumps"] as const) {
					const found = grown((east) => (on(east) ? name : around), { ...clumps, layer }, 3);
					expect(found.length).toBeGreaterThan(10);
					expect(found.filter(({ east }) => on(Math.round(east)))).toEqual([]);
				}
			}
		}
	}, 30_000);

	it("have cow parsley beside a sealed road, whatever is grown there", () => {
		const beside = (way: string) =>
			grown((east) => (east % 64 < 6 ? way : "winter_cereal"), { layer: "pictured" }, 12);
		expect(beside("tarmac").length).toBeGreaterThan(20);
		expect(beside("chalk_track")).toEqual([]);
	});

	it("are rape, as thick as it is sown, and nothing else beneath it", () => {
		const crop = grown(() => "oilseed_rape", { layer: "pictured" }, 2);
		const ground = 2 * PICTURED_PATCH ** 2;
		expect(new Set(crop.map(({ plant }) => plant))).toEqual(new Set(["rape"]));
		expect(crop.length / ground).toBeGreaterThan(2.5);
		expect(crop.every(({ height }) => height > 1 && height < 1.7)).toBe(true);
		expect(grown(() => "oilseed_rape")).toEqual([]);
	});

	it("come up to the edge of water and into its shallows, whatever is beside it", () => {
		// Level ground at 100 m, and water at a height above or below that, over its western half.
		const wet = (level: number, name: string) => {
			const samples = Array.from({ length: 9 * 17 }, (_, k) => [k % 9, Math.floor(k / 9), level]);
			const waters = new Float32Array(samples.flat());
			return grown(() => name, { waters }, 2).filter(({ east }) => (east - 3200) % PATCH < 8);
		};
		const ground = surfaceOf(buildGroundCover(input(() => "grassland")))!;
		const reeds = (found: ReturnType<typeof wet>) =>
			found.filter(({ plant }) => plant === "reed").length;
		for (const name of ["temporary_grass", "woodland", "built_up", "water"]) {
			expect(reeds(wet(ground - 0.1, name)), `bank in ${name}`).toBeGreaterThan(20);
			expect(reeds(wet(ground + 0.15, name)), `shallows in ${name}`).toBeGreaterThan(20);
			expect(reeds(wet(ground + 0.6, name)), `deep in ${name}`).toBe(0);
			expect(reeds(wet(ground - 1.5, name)), `high above in ${name}`).toBe(0);
		}
	});
});

describe("open range", () => {
	const width = 40;
	const height = 30;

	it("is chalk grassland in a large piece, and not in a small one", () => {
		// 600 samples to the west of a line, and 100 to the east of it.
		const isDown = (k: number) => {
			const [x, y] = [k % width, Math.floor(k / width)];
			return x < 20 || (x >= 30 && y < 10);
		};
		const values = findOpenRange(isDown, width, height, 300);
		const at = (x: number, y: number) => values[y * width + x];
		expect(at(5, 5)).toBe(255);
		// Its edge is whole when it is blended with what is beyond.
		expect([at(20, 5), at(21, 5)]).toEqual([255, 0]);
		expect(at(35, 5)).toBe(0);
		expect(findOpenRange(isDown, width, height, 601).every((value) => value === 0)).toBe(true);
	});

	it("is the same from a part that is cut out of it", () => {
		const values = Uint8Array.from({ length: width * height }, (_, k) => (k * 7919) % 256);
		const range: OpenRange = { i: 128, j: 64, step: 64, width, height, values };
		const cut = cutOpenRange(range, 700, 500, 73);
		for (const [i, j] of [
			[700, 500],
			[731.5, 544.25],
			[773, 573],
		] as const) {
			expect(openRangeAt(cut, i, j)).toBeCloseTo(openRangeAt(range, i, j), 10);
		}
	});
});

describe("the cost of plants", () => {
	/** Plants submitted around a viewer on ground that is all of one sort. */
	function submitted(name: string, level: "low" | "high", range?: OpenRange): number {
		const tier = DETAIL_TIERS[level];
		let sum = 0;
		for (const [layer, size, { reach, density }] of [
			["grass", PATCH, tier],
			["clumps", CLUMP_PATCH, tier.clumps],
		] as const) {
			const patches = [0, 1, 2, 3].map((n) =>
				buildGroundCover(input(() => name, { layer, density, range, i: 3200 + n * 5 * size })),
			);
			const around = Math.ceil(reach / size) + 1;
			for (let y = -around; y <= around; y++) {
				for (let x = -around; x <= around; x++) {
					const away = Math.hypot(
						Math.max(x * size, -(x + 1) * size, 0),
						Math.max(y * size, -(y + 1) * size, 0),
					);
					const data = patches[(((x + y * 3) % 4) + 4) % 4];
					if (data) sum += countWithin(data.counts, away / reach);
				}
			}
		}
		return sum;
	}

	it("is within what there was before there were clumps", () => {
		for (const name of Object.keys(COVER_RULES)) {
			if (!NAMES.includes(name)) continue;
			for (const range of name === "chalk_grassland" ? [undefined, EVERYWHERE] : [undefined]) {
				expect(submitted(name, "high", range), name).toBeLessThan(125_000);
				expect(submitted(name, "low", range), name).toBeLessThan(28_000);
			}
		}
	}, 30_000);
});
