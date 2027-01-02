import { describe, expect, it } from "vite-plus/test";
import type { GroundClass } from "../src/data.ts";
import { groundPalette } from "../src/rendering/palette.ts";
import { CoverStreamer, InlineJobRunner, PLANTS, TileStreamer } from "../src/streaming.ts";
import { COVER_RULES, coverTable } from "../src/streaming/cover-rules.ts";
import {
	buildDetailTextures,
	DETAIL_LAYERS,
	DETAIL_SIZE,
} from "../src/streaming/detail-textures.ts";
import {
	buildGroundCover,
	buildSurfaces,
	type CoverData,
	type CoverInput,
	COUNT_STEPS,
	countWithin,
	DARK_PICTURE,
	fade,
	FADE_START,
	PATCH,
	PATCH_MARGIN,
	SORTS_PICTURE,
	SURFACES,
	surfaceTable,
	TRACK_REACH,
} from "../src/streaming/ground-cover.ts";
import { readGroundWindow } from "../src/streaming/ground-window.ts";
import { fixtureFetch, fixtureWorld, tick } from "./helpers.ts";

const NAMES = [
	"",
	"building",
	"tarmac",
	"chalk_track",
	"path",
	"water",
	"chalk_grassland",
	"grassland",
	"winter_cereal",
	"spring_cereal",
	"bare_ground",
	"something_new",
	"worn_tarmac",
	"grassy_track",
	"dark_tarmac",
];
const SORT_OF: Record<string, string> = {
	worn_tarmac: "tarmac",
	grassy_track: "chalk_track",
	dark_tarmac: "tarmac",
};
const TABLE: Record<string, GroundClass> = Object.fromEntries(
	NAMES.map((name, code) => [
		String(code),
		SORT_OF[name] === undefined
			? { name, priority: code }
			: { name: SORT_OF[name], variant: name, priority: code },
	]).slice(1),
);
const code = (name: string) => NAMES.indexOf(name);
const SIZE = PATCH + 1 + 2 * PATCH_MARGIN;

/** A patch on a gentle slope, whose class at each sample from its corner is as `classAt` says. */
function input(
	classAt: (a: number, b: number) => string,
	options: Partial<{ i: number; j: number; density: number }> = {},
): CoverInput {
	const { i = 3200, j = 1600, density = 1 } = options;
	const codes = new Uint8Array(SIZE * SIZE);
	const samples = new Uint16Array(SIZE * SIZE);
	for (let b = 0; b < SIZE; b++) {
		for (let a = 0; a < SIZE; a++) {
			codes[b * SIZE + a] = code(classAt(a - PATCH_MARGIN, b - PATCH_MARGIN));
			samples[b * SIZE + a] = 20_000 + 10 * a + 4 * b;
		}
	}
	return {
		window: { i: i - PATCH_MARGIN, j: j - PATCH_MARGIN, size: SIZE, codes, samples },
		layout: { scale: 0.005, offset: 0, noData: 65535 },
		spacing: 1,
		table: coverTable(TABLE),
		palette: groundPalette(TABLE),
		density,
	};
}

interface Found {
	x: number;
	north: number;
	y: number;
	height: number;
	reach: number;
	plant: string;
}

function plants(data: CoverData | undefined): Found[] {
	return Array.from({ length: data?.count ?? 0 }, (_, n) => ({
		x: data!.feet[n * 4]!,
		y: data!.feet[n * 4 + 1]!,
		north: -data!.feet[n * 4 + 2]!,
		height: data!.feet[n * 4 + 3]!,
		reach: data!.kinds[n * 4 + 1]! / 255,
		plant: PLANTS[data!.kinds[n * 4 + 2]!]!,
	}));
}

const grass = (found: Found[]) => found.filter(({ plant }) => /^(turf|tuft|cereal)/.test(plant));
const mean = (values: number[]) => values.reduce((sum, each) => sum + each, 0) / values.length;

describe("buildGroundCover", () => {
	it("gives the same plants every time, and others elsewhere", () => {
		const first = buildGroundCover(input(() => "chalk_grassland"))!;
		expect(buildGroundCover(input(() => "chalk_grassland"))).toEqual(first);
		const other = buildGroundCover(input(() => "chalk_grassland", { i: 3216 }))!;
		expect(other.feet).not.toEqual(first.feet);
	});

	it("puts plants on the ground that is drawn", () => {
		for (const { x, north, y } of plants(buildGroundCover(input(() => "grassland")))) {
			expect(y).toBeCloseTo(
				(20_000 + 10 * (x + PATCH_MARGIN) + 4 * (north + PATCH_MARGIN)) * 0.005,
				3,
			);
		}
	});

	it("has as many as each class's rule says", () => {
		for (const name of ["chalk_grassland", "grassland", "winter_cereal", "spring_cereal"]) {
			const count = grass(plants(buildGroundCover(input(() => name)))).length;
			const expected = COVER_RULES[name]!.density * PATCH * PATCH;
			expect(Math.abs(count / expected - 1)).toBeLessThan(0.05);
		}
	});

	it("leaves bare what should be, and what it does not know", () => {
		for (const name of [
			"",
			"building",
			"tarmac",
			"worn_tarmac",
			"chalk_track",
			"path",
			"water",
			"bare_ground",
		]) {
			expect(buildGroundCover(input(() => name))).toBeUndefined();
		}
		expect(buildGroundCover(input(() => "something_new"))).toBeUndefined();
	});

	it("puts nothing on a way, and thins out towards it", () => {
		const isWay = (a: number) => a >= 6 && a <= 8;
		const found = plants(
			buildGroundCover(input((a) => (isWay(a) ? "chalk_track" : "chalk_grassland"))),
		);
		for (const { x } of found) expect(isWay(Math.round(x))).toBe(false);
		const within = (from: number, to: number) =>
			found.filter(({ x }) => x >= from && x < to).length / (to - from);
		expect(within(8.5, 9)).toBeLessThan(within(9.5, 10) * 0.6);
		expect(within(9.5, 10)).toBeLessThan(within(12, 16));
	});

	it("puts nothing beneath a stone, and leaves the shade beside it to the light", () => {
		const open = input(() => "chalk_grassland");
		const outline: [number, number][] = [
			[5, 5],
			[8, 5],
			[8, 8],
			[5, 8],
		];
		const data = buildGroundCover({ ...open, stones: [{ outline, height: 4 }] })!;
		const before = buildGroundCover(open)!;
		const found = plants(data);
		const away = ({ x, north }: Found) => Math.max(5 - x, x - 8, 5 - north, north - 8);
		expect(plants(before).some((each) => away(each) < -0.01)).toBe(true);
		expect(found.every((each) => away(each) > -0.01)).toBe(true);
		// The ground's texture says how much of the sky is hidden there, for the plants as well.
		const colours = (from: CoverData) =>
			new Map(plants(from).map(({ x, north }, n) => [`${x},${north}`, from.ground[n * 4 + 1]!]));
		const [bare, beside] = [colours(before), colours(data)];
		expect(beside.size).toBeGreaterThan(100);
		for (const [place, green] of beside) expect(green).toBe(bare.get(place));
	});

	it("keeps crops to their rows", () => {
		// Rows run along (5, 12) / 13 and are 0.25 m apart.
		const offsets = plants(buildGroundCover(input(() => "winter_cereal")))
			.filter(({ x, north }) => x > 0.2 && x < 15.8 && north > 0.2 && north < 15.8)
			.map(({ x, north }) => {
				const across = ((3200 + x) * 12 - (1600 + north) * 5) / 13 / 0.25;
				return Math.abs(across - Math.round(across));
			});
		expect(offsets.length).toBeGreaterThan(5000);
		expect(Math.max(...offsets)).toBeLessThan(0.1);
	});

	it("gives chalk grassland shorter grass and more flowers than pasture or a verge", () => {
		const area = (classAt: (a: number, b: number) => string) =>
			[0, 1, 2, 3, 4, 5].flatMap((n) => plants(buildGroundCover(input(classAt, { i: n * PATCH }))));
		const chalk = area(() => "chalk_grassland");
		const pasture = area(() => "grassland");
		const verge = area((a) => (a < 0 ? "tarmac" : "grassland")).filter(({ x }) => x > 2 && x < 3);
		const height = (found: Found[]) => mean(grass(found).map((each) => each.height));
		const flowers = (found: Found[]) => found.length - grass(found).length;
		expect(height(chalk)).toBeLessThan(height(pasture) * 0.7);
		expect(height(pasture)).toBeLessThan(height(verge) * 0.7);
		expect(flowers(chalk)).toBeGreaterThan(flowers(pasture) * 2);
	});

	it("has a part of the same plants at a lower density", () => {
		const places = (density: number) =>
			new Set(
				plants(buildGroundCover(input(() => "chalk_grassland", { density }))).map(
					({ x, north }) => `${x},${north}`,
				),
			);
		const few = places(0.4);
		const many = places(1);
		expect(few.size / many.size).toBeCloseTo(0.4, 1);
		expect([...few].every((place) => many.has(place))).toBe(true);
	});

	it("counts every plant that can still be seen", () => {
		const data = buildGroundCover(input(() => "chalk_grassland"))!;
		const reaches = plants(data).map(({ reach }) => reach);
		expect(data.counts).toHaveLength(COUNT_STEPS + 1);
		expect(countWithin(data.counts, 0)).toBe(data.count);
		expect(countWithin(data.counts, 1.01)).toBe(0);
		for (const distance of [0.05, 0.3, 0.5, 0.77]) {
			const count = countWithin(data.counts, distance);
			for (const reach of reaches.slice(count)) expect(fade(distance, reach)).toBe(0);
		}
		// Most are only there close to the viewer.
		expect(countWithin(data.counts, 0.5)).toBeLessThan(data.count * 0.3);
	});
});

describe("fade", () => {
	it("goes smoothly from full size to nothing at the end of a plant's reach", () => {
		expect(fade(0, 0.5)).toBe(1);
		expect(fade(0.5 * FADE_START, 0.5)).toBeCloseTo(1, 10);
		expect(fade(0.5, 0.5)).toBe(0);
		expect(fade(0.9, 0.5)).toBe(0);
		let last = 1;
		for (let distance = 0; distance <= 0.5; distance += 0.005) {
			const size = fade(distance, 0.5);
			expect(size).toBeLessThanOrEqual(last);
			expect(last - size).toBeLessThan(0.06);
			last = size;
		}
	});
});

describe("buildSurfaces", () => {
	const shares = surfaceTable(TABLE);
	const size = 32;
	const build = (classAt: (a: number, b: number) => string) => {
		const codes = Uint8Array.from({ length: size * size }, (_, k) =>
			code(classAt(k % size, Math.floor(k / size))),
		);
		return buildSurfaces({ codes, size, shares });
	};
	const share = (pictures: Uint8Array, a: number, b: number, surface: (typeof SURFACES)[number]) =>
		pictures[(b * size + a) * 4 + SURFACES.indexOf(surface)]! / 255;

	it("blends over an edge by the weights that the colours have", () => {
		const pictures = build((a) => (a < 16 ? "chalk_grassland" : "tarmac"));
		expect([14, 15, 16, 17].map((a) => share(pictures, a, 9, "tarmac"))).toEqual(
			[0, 0.25, 0.75, 1].map((value) => Math.round(value * 255) / 255),
		);
		expect(share(pictures, 15, 9, "turf")).toBeCloseTo(0.75, 2);
		expect(share(pictures, 15, 9, "chalk")).toBe(0);
	});

	it("finds the middle of a track, whichever way it runs", () => {
		const middle = (pictures: Uint8Array, a: number, b: number) =>
			(pictures[(size * size + b * size + a) * 4]! / 255) * TRACK_REACH;
		const straight = build((a) => (a >= 14 && a <= 16 ? "chalk_track" : "grassland"));
		expect(middle(straight, 15, 16)).toBe(0);
		for (const a of [14, 16]) expect(Math.abs(middle(straight, a, 16) - 1)).toBeLessThan(0.15);
		const slanting = build((a, b) => (Math.abs(a - b) <= 2 ? "chalk_track" : "grassland"));
		expect(middle(slanting, 16, 16)).toBeLessThan(0.05);
		expect(Math.abs(middle(slanting, 17, 15) - Math.SQRT2)).toBeLessThan(0.15);
		expect(middle(slanting, 28, 4)).toBe(TRACK_REACH);
	});

	/** What the third picture has for a place: the share in good repair, and the road's angle. */
	const road = (pictures: Uint8Array, a: number, b: number) => {
		const [good, x, y] = pictures.subarray((size * size * SORTS_PICTURE + b * size + a) * 4);
		return {
			good: good! / 255,
			angle: x === 128 && y === 128 ? undefined : Math.atan2(y! - 128, x! - 128) / 2,
		};
	};

	it("tells good tarmac from worn, with no gap in the tarmac where they meet", () => {
		const pictures = build((a) => (a < 16 ? "tarmac" : "worn_tarmac"));
		expect([14, 15, 16, 17].map((a) => road(pictures, a, 9).good)).toEqual(
			[1, 0.75, 0.25, 0].map((value) => Math.round(value * 255) / 255),
		);
		for (let a = 0; a < size; a++) expect(share(pictures, a, 9, "tarmac")).toBe(1);
	});

	it("tells dark tarmac from other good tarmac, where a way's own edge is known too", () => {
		const classAt = (a: number) => (a < 16 ? "dark_tarmac" : "tarmac");
		const dark = (pictures: Uint8Array, a: number) =>
			pictures[(size * size * DARK_PICTURE + 9 * size + a) * 4 + 2]! / 255;
		const pictures = build(classAt);
		expect([12, 15, 16, 19].map((a) => dark(pictures, a))).toEqual(
			[1, 0.75, 0.25, 0].map((value) => Math.round(value * 255) / 255),
		);
		expect(road(pictures, 12, 9).good).toBe(1);
	});

	it("has the chalk showing in worn ground, and not in ploughed soil", () => {
		const pictures = build((a) => (a < 16 ? "bare_ground" : "winter_cereal"));
		const chalky = (a: number) => pictures[(size * size * 2 + 9 * size + a) * 4 + 3]! / 255;
		expect([14, 15, 16, 17].map(chalky)).toEqual(
			[1, 0.75, 0.25, 0].map((value) => Math.round(value * 255) / 255),
		);
		for (let a = 0; a < size; a++) expect(share(pictures, a, 9, "soil")).toBe(1);
	});

	it("says which tracks have grass down the middle, and that they are tracks all the way across", () => {
		const pictures = build((a) =>
			a < 13 ? "winter_cereal" : a < 16 ? "grassy_track" : "chalk_track",
		);
		const grassy = (a: number) => pictures[(size * size * 3 + 9 * size + a) * 4 + 1]! / 255;
		expect([11, 14, 15, 16, 17].map(grassy)).toEqual(
			[0, 1, 0.75, 0.25, 0].map((value) => Math.round(value * 255) / 255),
		);
		for (const a of [14, 15, 16]) expect(share(pictures, a, 9, "chalk")).toBe(1);
	});

	it("finds which way a road runs, whatever its grade", () => {
		const east = build((_, b) => (b >= 12 && b <= 17 ? "tarmac" : "grassland"));
		expect(road(east, 16, 13).angle).toBeCloseTo(0, 1);
		expect(road(east, 16, 24).angle).toBeUndefined();
		const slanting = build((a, b) => (Math.abs(a - b) <= 3 ? "worn_tarmac" : "grassland"));
		expect(road(slanting, 16, 16).angle).toBeCloseTo(Math.PI / 4, 1);
	});

	it("smooths the steps of a slanting road's edge, but leaves its end where it is", () => {
		/** Where the edge is, as the row at which half of a column is tarmac. */
		const edge = (pictures: Uint8Array, a: number) => {
			for (let b = 2; b < size; b++) {
				const [low, high] = [share(pictures, a, b - 1, "tarmac"), share(pictures, a, b, "tarmac")];
				if (low < 0.5 && high >= 0.5) return b - 1 + (0.5 - low) / (high - low);
			}
			return NaN;
		};
		const slope = 0.15;
		const pictures = build((a, b) =>
			Math.abs(b - 16 - (a - 16) * slope) <= 3.2 ? "tarmac" : "grassland",
		);
		const off = Array.from({ length: 16 }, (_, n) => edge(pictures, n + 8) - n * slope);
		expect(Math.max(...off) - Math.min(...off)).toBeLessThan(0.45);
		const ending = build((a, b) => (a < 16 && b >= 13 && b <= 18 ? "tarmac" : "grassland"));
		expect(share(ending, 17, 15, "tarmac")).toBe(0);
		expect(share(ending, 14, 15, "tarmac")).toBe(1);
	});

	it("has a surface for every class that the pipeline publishes, but water and buildings", async () => {
		const { manifest } = await fixtureWorld();
		if (manifest.version !== 1) throw new Error("not version 1");
		const { table } = manifest.classes;
		const made = surfaceTable(table);
		const bare = Object.keys(table).filter(
			(code) =>
				made.subarray(Number(code) * 8, Number(code) * 8 + 4).reduce((a, b) => a + b) < 0.99,
		);
		expect(bare.map((code) => table[code]!.name).sort()).toEqual(["building", "water"]);
	});
});

describe("buildDetailTextures", () => {
	const size = 64;
	const pixels = buildDetailTextures(size);
	const at = (layer: number, x: number, y: number, channel: number) =>
		pixels[((layer * size + y) * size + x) * 4 + channel]!;

	it("comes to nothing when it is averaged, so that it can fade out with distance", () => {
		for (const layer of DETAIL_LAYERS.keys()) {
			for (const channel of [0, 1, 2]) {
				let sum = 0;
				for (let y = 0; y < size; y++)
					for (let x = 0; x < size; x++) sum += at(layer, x, y, channel);
				expect(Math.abs(sum / size ** 2 - 128)).toBeLessThan(1);
			}
		}
	});

	it("cracks worn tarmac finely, and good tarmac not at all", () => {
		const cracked = (name: (typeof DETAIL_LAYERS)[number]) => {
			const layer = DETAIL_LAYERS.indexOf(name);
			return mean(
				Array.from({ length: size ** 2 }, (_, k) => at(layer, k % size, Math.floor(k / size), 3)),
			);
		};
		expect(cracked("tarmac")).toBe(0);
		expect(cracked("wornTarmac")).toBeGreaterThan(0);
		expect(cracked("wornTarmac") / 255).toBeLessThan(0.04);
	});

	it("has flints of a few centimetres in chalk, and not many", () => {
		const fine = 128;
		const start = DETAIL_LAYERS.indexOf("chalk") * fine * fine * 4;
		const sheet = buildDetailTextures(fine).subarray(start, start + fine * fine * 4);
		let [longest, run, flints] = [0, 0, 0];
		for (let k = 0; k < fine * fine; k++) {
			if (k % fine === 0) run = 0;
			const isFlint = sheet[k * 4 + 3]! > 128;
			run = isFlint ? run + 1 : 0;
			flints += Number(isFlint);
			longest = Math.max(longest, run);
		}
		expect((longest * DETAIL_SIZE) / fine).toBeLessThan(0.065);
		expect(flints / fine ** 2).toBeGreaterThan(0.005);
		expect(flints / fine ** 2).toBeLessThan(0.08);
	});

	it("repeats without a seam", () => {
		for (const [layer, name] of DETAIL_LAYERS.entries()) {
			const step = (x: number) =>
				mean(
					Array.from({ length: size }, (_, y) =>
						Math.abs(at(layer, x, y, 0) - at(layer, (x + 1) % size, y, 0)),
					),
				);
			const inside = mean(Array.from({ length: size - 1 }, (_, x) => step(x)));
			expect(step(size - 1), name).toBeLessThan(inside * 1.6 + 1);
		}
	});
});

describe("with a streamer", () => {
	/** Where four tiles of the fixture meet, or as near as it has. */
	async function corner() {
		const world = await fixtureWorld();
		const { grid } = world;
		const tiles = world.tiles.filter(({ level }) => level === 0);
		const has = (x: number, y: number) => tiles.some((tile) => tile.x === x && tile.y === y);
		const tile =
			tiles.find(({ x, y }) => has(x - 1, y) && has(x, y - 1) && has(x - 1, y - 1)) ??
			tiles.find(({ x, y }) => has(x - 1, y) || has(x, y - 1))!;
		return { world, grid, i: tile.x * grid.intervals, j: tile.y * grid.intervals };
	}

	async function settle(streamer: TileStreamer, each: () => void, done: () => boolean) {
		for (let n = 0; n < 400 && !done(); n++) {
			streamer.beginFrame();
			each();
			streamer.endFrame();
			await tick();
		}
	}

	it("reads the same ground whichever tile loads first, and nothing until all have", async () => {
		const { world, grid, i, j } = await corner();
		const read = async (first: readonly [number, number]) => {
			const streamer = new TileStreamer({
				world,
				jobs: new InlineJobRunner(),
				fetch: fixtureFetch,
				concurrency: 1,
			});
			const early = streamer.entry(0, grid.tileAt(0, i) + first[0], grid.tileAt(0, j) + first[1]);
			if (early)
				await settle(
					streamer,
					() => streamer.want(early, 0),
					() => !!early.tile,
				);
			streamer.beginFrame();
			expect(readGroundWindow(streamer, i - 12, j - 12, 25, 1)).toBeUndefined();
			streamer.endFrame();
			let window: ReturnType<typeof readGroundWindow>;
			await settle(
				streamer,
				() => (window = readGroundWindow(streamer, i - 12, j - 12, 25, 1)),
				() => window !== undefined,
			);
			return window!;
		};
		const window = await read([0, 0]);
		expect(window.codes.some((value) => value > 0)).toBe(true);
		expect(await read([-1, 0])).toEqual(window);
		expect(await read([0, -1])).toEqual(window);
	});

	it("keeps patches around the viewer, and as many wherever that is", async () => {
		const { world, grid, i, j } = await corner();
		const jobs = new InlineJobRunner();
		const streamer = new TileStreamer({ world, jobs, fetch: fixtureFetch });
		const classes = world.manifest.version === 1 ? world.manifest.classes.table : {};
		const cover = new CoverStreamer({
			streamer,
			jobs,
			palette: groundPalette(classes),
			reach: 30,
			density: 0.2,
		});
		const [easting, northing] = [grid.toEasting(i), grid.toNorthing(j)];
		const keys = () => [...cover.patches].map(({ key }) => key).sort();
		const stand = async (east: number) => {
			cover.update(easting + east, northing, 0);
			await settle(
				streamer,
				() => cover.update(easting + east, northing, 0),
				() => cover.waiting === 0,
			);
		};
		await stand(0);
		const first = keys();
		const built = new Map([...cover.patches].map(({ key, data }) => [key, data]));
		expect([...built.values()].some((data) => data !== undefined)).toBe(true);
		for (const { distance } of cover.patches) expect(distance).toBeLessThan(44);
		for (let east = 10; east <= 200; east += 10) await stand(east);
		expect(keys().length).toBeLessThan(first.length * 2);
		expect(keys().some((key) => first.includes(key))).toBe(false);
		for (let east = 190; east >= 0; east -= 10) await stand(east);
		for (const patch of cover.patches) {
			if (built.has(patch.key)) expect(patch.data).toEqual(built.get(patch.key));
		}
		// Nothing more is built for someone high above.
		const far = new CoverStreamer({
			streamer,
			jobs,
			palette: groundPalette(classes),
			reach: 30,
			density: 1,
		});
		far.update(easting, northing, 60);
		expect([...far.patches]).toHaveLength(0);
	});
});
