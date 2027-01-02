import { type Fetch, loadWorld, parseTileKey } from "@ascorbic/cursus/data";
import { describe, expect, it } from "vite-plus/test";
import {
	BARROW,
	BASE,
	COTTAGE,
	fixtureFetch,
	fixtureWorld,
	memoryWorld,
	plane,
	POINTER_URL,
} from "../../../packages/cursus/test/helpers.ts";
import { type Digest, joinUp, type NamedRoad } from "../src/map/digest.ts";
import { contours, fillShaped, groundTable } from "../src/map/ground.ts";
import {
	boxesOf,
	type Candidate,
	candidates,
	isDescription,
	placeLabels,
} from "../src/map/labels.ts";
import { contains, landing } from "../src/map/landing.ts";
import { addressOf, keepMap, recallMap, type Store } from "../src/map/memory.ts";
import { around, loadGround, TILE } from "../src/map/paint.ts";
import {
	CLOSEST,
	levelToFit,
	type MapView,
	metresAt,
	reach,
	scaleBar,
	settledLevel,
	toScreen,
	toSpot,
	WIDEST,
	withSpotAt,
} from "../src/map/projection.ts";
import { edgeOf, MapSource } from "../src/map/source.ts";
import type { TextKind } from "../src/map/style.ts";
import { readSettings } from "../src/settings.ts";

const LEVELS = Array.from({ length: WIDEST - CLOSEST + 1 }, (_, k) => CLOSEST + k);

describe("the projection", () => {
	const view = (level: number, turn: number): MapView => ({
		easting: 412_250,
		northing: 142_190,
		metresPerPixel: metresAt(level),
		turn,
		width: 232,
		height: 180,
	});

	it("goes there and back, at every scale and however the map is turned", () => {
		for (const level of LEVELS) {
			for (const turn of [0, 0.7, Math.PI / 2, 3, -2.2]) {
				const map = view(level, turn);
				for (const point of [
					{ x: 0, y: 0 },
					{ x: 200, y: 17 },
					{ x: 116, y: 90 },
				]) {
					const back = toScreen(map, toSpot(map, point));
					expect(back.x).toBeCloseTo(point.x, 5);
					expect(back.y).toBeCloseTo(point.y, 5);
				}
			}
		}
	});

	it("has north at the top, or else the bearing that it is turned to", () => {
		const north = { easting: 412_250, northing: 142_290 };
		const east = { easting: 412_350, northing: 142_190 };
		expect(toScreen(view(0, 0), north)).toEqual({ x: 116, y: -10 });
		expect(toScreen(view(0, 0), east)).toEqual({ x: 216, y: 90 });
		// Facing east, what is east is ahead, and north is to the left.
		const up = toScreen(view(0, Math.PI / 2), east);
		expect([up.x, up.y].map(Math.round)).toEqual([116, -10]);
		const left = toScreen(view(0, Math.PI / 2), north);
		expect([left.x, left.y].map(Math.round)).toEqual([16, 90]);
	});

	it("keeps a place under the pointer", () => {
		const spot = { easting: 412_400, northing: 142_100 };
		for (const turn of [0, 1]) {
			const moved = withSpotAt(view(3, turn), spot, { x: 30, y: 150 });
			const at = toScreen(moved, spot);
			expect([at.x, at.y].map((each) => Number(each.toFixed(5)))).toEqual([30, 150]);
		}
	});

	it("fits an area at the first scale that is wide enough", () => {
		const level = levelToFit({ width: 15_000, height: 10_000 }, { width: 1200, height: 660 });
		expect(metresAt(level) * 660).toBeGreaterThanOrEqual(10_000);
		expect(metresAt(level - 1) * 660).toBeLessThan(10_000);
	});
});

describe("the small map's scale", () => {
	it("is about a kilometre for a walker, and more from high up or fast", () => {
		expect(reach(1.65, 1.8)).toBe(1);
		expect(reach(1.65, 5.5)).toBe(1);
		expect(reach(100, 0)).toBeCloseTo(1.45);
		expect(reach(1000, 60)).toBeCloseTo(5.95);
		expect(reach(1.65, 2000)).toBe(8);
		const across = metresAt(settledLevel(1000, 232, 0)) * 232;
		expect(across).toBeGreaterThan(840);
		expect(across).toBeLessThan(1200);
	});

	it("does not go back and forth over a small change", () => {
		const level = settledLevel(1000, 232, 0);
		expect(settledLevel(1180, 232, 0, level)).toBe(level);
		expect(settledLevel(880, 232, 0, level)).toBe(level);
		expect(settledLevel(4000, 232, 0, level)).toBe(level + 4);
		expect(settledLevel(1000, 232, 2, undefined)).toBe(level + 2);
	});

	it("has a bar of a round length", () => {
		expect(scaleBar(4, 64)).toEqual({ metres: 200, pixels: 50, text: "200 m" });
		expect(scaleBar(64, 120)).toEqual({ metres: 5000, pixels: 78.125, text: "5 km" });
		for (const level of LEVELS)
			expect(scaleBar(metresAt(level), 64).pixels).toBeLessThanOrEqual(64);
	});
});

describe("names", () => {
	const measure = (text: string, style: TextKind) => ({
		width: text.length * (style === "street" ? 5 : 6.5),
		height: 12,
	});
	/** Many more names than there is room for, some along roads and some with symbols. */
	const crowd: Candidate[] = Array.from({ length: 400 }, (_, k) => {
		const [x, y] = [(k * 7919) % 2000, (k * 6131) % 1500];
		return {
			key: `${k}`,
			text: `Name ${k % 90}`,
			style: k % 5 === 0 ? "street" : "hamlet",
			x,
			y,
			rank: k % 11,
			what: "",
			...(k % 3 === 0 && k % 5 !== 0 && { symbol: "church" as const }),
			...(k % 5 === 0 && { line: Float32Array.of(x, y, x + 300, y + (k % 7) * 60) }),
		};
	});

	it.each([0, 0.5, 2, -1.3])("are never over one another, with the map turned by %s", (turn) => {
		const placed = placeLabels(crowd, 4, turn, measure);
		expect(placed.length).toBeGreaterThan(20);
		const sin = Math.sin(turn);
		const cos = Math.cos(turn);
		const boxes = placed.map((label) =>
			boxesOf(label, (label.x * cos - label.y * sin) / 4, -(label.x * sin + label.y * cos) / 4),
		);
		for (const [k, mine] of boxes.entries()) {
			for (const other of boxes.slice(k + 1)) {
				const meets = mine.some((a) =>
					other.some((b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0),
				);
				expect(meets).toBe(false);
			}
		}
	});

	it("are never upside down, and the most important come first", () => {
		for (const turn of [0, 1.5, 3, -2.5]) {
			for (const { angle } of placeLabels(crowd, 1, turn, measure)) {
				expect(Math.abs(angle)).toBeLessThanOrEqual(Math.PI / 2 + 1e-9);
			}
		}
		const at = { style: "hamlet" as const, x: 0, y: 0, what: "" };
		const two = [
			{ ...at, key: "b", text: "Wood", rank: 9 },
			{ ...at, key: "a", text: "A village with a long name", rank: 1 },
		];
		expect(placeLabels(two, 4, 0, measure)[0]!.key).toBe("a");
	});

	it("come from places, features and roads, without what is only a description", async () => {
		expect(isDescription("Three bowl barrows 150m south of the A303")).toBe(true);
		expect(isDescription("Field system on Chitterne Down")).toBe(true);
		expect(isDescription("Robin Hood's Ball")).toBe(false);
		expect(isDescription("Yarnbury Castle")).toBe(false);
		const source = new MapSource(await fixtureWorld(), fixtureFetch);
		const chunks = await source.digests(source.edge);
		const places = [{ kind: "village", name: "Inventon", easting: 412_000, northing: 142_000 }];
		const { originE: easting, originN: northing } = source.world.grid;
		const near = candidates(places, chunks, { easting, northing }, 0.7);
		const texts = new Map(near.map((each) => [each.key, each.text]));
		expect(texts.get(BARROW)).toBe("Fictional Barrow");
		expect(texts.get(COTTAGE)).toBe("Made-up Cottage");
		expect(near.find(({ text }) => text === "Inventon")).toMatchObject({
			x: 412_000 - easting,
			y: 142_000 - northing,
		});
		const far = candidates(places, chunks, { easting, northing }, 32).map(({ text }) => text);
		expect(far).toContain("Inventon");
		expect(far).not.toContain("Made-up Cottage");
	});

	it("go along roads that are joined up again", () => {
		const road = (...points: number[]): NamedRoad => ({
			kind: "minor",
			text: "High Street",
			numbered: false,
			line: Float32Array.from(points),
		});
		const joined = joinUp([
			road(0, 0, 10, 0),
			road(30, 5, 20, 0),
			road(20, 0, 10, 0),
			road(90, 90, 99, 99),
		]);
		expect(joined.map(({ line }) => [...line])).toEqual([
			[0, 0, 10, 0, 20, 0, 30, 5],
			[90, 90, 99, 99],
		]);
	});
});

describe("going somewhere", () => {
	const ring = (x: number, y: number, half: number) =>
		Float32Array.of(x - half, y - half, x + half, y - half, x + half, y + half, x - half, y + half);
	const chunk = (more: Partial<Digest>): Digest => ({
		ways: [],
		named: [],
		buildings: [],
		sites: [],
		things: [],
		pylons: [],
		stones: [],
		hedges: [],
		waters: [],
		...more,
	});
	const building = {
		id: "b",
		name: null,
		kind: undefined,
		rings: [ring(100, 100, 8)],
		bounds: [92, 92, 108, 108] as const,
		x: 100,
		y: 100,
	};

	it("is exactly where was chosen, if that is clear ground", () => {
		expect(landing(50, 60, [chunk({ buildings: [building] })])).toEqual({ x: 50, y: 60 });
	});

	it("is beside a building that was chosen, and not in it or in the next", () => {
		const stone = ring(100, 111, 2);
		const { x, y } = landing(100, 100, [chunk({ buildings: [building], stones: [stone] })]);
		expect(contains(building.rings[0]!, x, y)).toBe(false);
		expect(contains(stone, x, y)).toBe(false);
		expect(Math.hypot(x - 100, y - 100)).toBeLessThan(16);
	});

	it("is on the bank of a river, and not in it", () => {
		const rows = Float32Array.from(
			{ length: 60 },
			(_, k) => [95, 105, 70 + Math.floor(k / 3)][k % 3]!,
		);
		const cells = new Map(
			[7, 8].flatMap((b) => [9, 10].map((a) => [b * 65536 + a, [a * 10, b * 10, 9]])),
		);
		const river = { still: false, name: null, rows, cells } as Digest["waters"][number];
		const { x, y } = landing(100, 80, [chunk({ waters: [river] })]);
		expect(x < 95 || x > 105 || y < 69 || y > 91).toBe(true);
	});

	it("is put in the page's address, in place of where it began", () => {
		const place = { easting: 406_700.4, northing: 143_900.6, bearing: -Math.PI / 2 };
		const address = addressOf("https://x.test/?game=patch&e=1&n=2&h=90&map=0", place);
		expect(address).toBe("https://x.test/?game=patch&e=406700&n=143901&map=0&bearing=270");
		expect(readSettings(address)).toMatchObject({
			easting: 406_700,
			northing: 143_901,
			bearing: 270,
			height: undefined,
		});
	});
});

describe("what the map asks for", () => {
	/** Notes every request, and fails those for what there is not. */
	const noting = (fetch: Fetch) => {
		const asked = new Set<string>();
		const noted: Fetch = async (url, init) => {
			asked.add(url);
			const response = await fetch(url, init);
			if (!response.ok) throw new Error(`There is no ${url}`);
			return response;
		};
		return { asked, fetch: noted };
	};

	it("is only what the world has, wherever it looks and at any scale", async () => {
		const world = await fixtureWorld();
		if (world.manifest.version !== 1) throw new Error("not version 1");
		const { asked, fetch } = noting(fixtureFetch);
		const source = new MapSource(world, fetch);
		const table = groundTable(world.manifest.classes.table);
		const published = new Set(
			[
				...world.tiles.map(({ hash }) => world.blobUrl(hash)),
				...Object.values(world.manifest.classes.tiles).flatMap((tiles) =>
					Object.values(tiles).map((hash) => world.blobUrl(hash, ".u8.br")),
				),
				...Object.values(world.manifest.vectors.chunks).map((hash) =>
					world.blobUrl(hash, ".json.br"),
				),
			].concat(
				[...JSON.stringify(world.manifest.backdrop ?? {}).matchAll(/"hash":"(\w+)"/g)].flatMap(
					([, hash]) =>
						[".u16.br", ".u8.br", ".json.br"].map((suffix) => world.blobUrl(hash!, suffix)),
				),
			),
		);
		const [west, south, east, north] = source.edge;
		for (const level of [-2, 4, 9, WIDEST]) {
			const metresPerPixel = metresAt(level);
			const metres = metresPerPixel * TILE;
			for (const [x, y] of [
				[west, south],
				[(west + east) / 2, (south + north) / 2],
				[east, north],
				[west - 20_000, south - 9_000],
				[east + 400_000, north],
			] as const) {
				const square = {
					west: Math.floor(x / metres) * metres,
					south: Math.floor(y / metres) * metres,
					metres,
					metresPerPixel,
					ratio: 2,
				};
				const ground = await loadGround(source, square, table);
				expect(ground.codes.length).toBe(ground.woods.size ** 2);
				await source.digests(around(square, 14));
			}
		}
		expect(asked.size).toBeGreaterThan(8);
		expect([...asked].filter((url) => !published.has(url))).toEqual([]);
	});

	it("is nothing but heights in a world of bare ground", async () => {
		const range = { i0: 25000, i1: 25600, j0: 5000, j1: 5600 };
		const { fetch, requests } = memoryWorld({ range, height: plane });
		const world = await loadWorld(POINTER_URL, { fetch });
		const source = new MapSource(world, noting(fetch).fetch);
		const [west, south] = edgeOf(world);
		expect(await source.digests([west, south, west + 999, south + 999])).toEqual([]);
		const heights = await source.heights(2, 6260, 1260, 9);
		expect(heights[0]).toBeCloseTo(plane(25_040, 5_040), 2);
		expect(requests.slice(2).every((path) => path.endsWith(".u16.br"))).toBe(true);
		expect(BASE).toBeTruthy();
	});

	it("has the heights and the classes of the world's own tiles, across their edges", async () => {
		const world = await fixtureWorld();
		const source = new MapSource(world, fixtureFetch);
		const { x, y } = parseTileKey(Object.keys(world.manifest.heights.tiles["3"]!)[0]!)!;
		const n = world.grid.intervals;
		const whole = await source.heights(3, x * n - 20, y * n + 100, 80);
		const part = await source.heights(3, x * n + 10, y * n + 110, 5);
		for (let k = 0; k < 5; k++) expect(part[k]).toBe(whole[10 * 80 + 30 + k]);
	});
});

describe("the ground", () => {
	it("goes on under roads and buildings", () => {
		// A road, 2, between grass, 9, and a field, 8.
		const codes = Uint8Array.of(9, 2, 8, 9, 2, 8, 9, 2, 2);
		fillShaped(codes, 3, [false, false, true]);
		expect([...codes].includes(2)).toBe(false);
		expect(codes[0]).toBe(9);
		expect(codes[5]).toBe(8);
	});

	it("has contours that run where the land is at their height", () => {
		const size = 6;
		const slope = Float32Array.from({ length: 36 }, (_, k) => 10 + (k % size) * 2);
		// It rises from 10 to 20, and contours are 4 apart.
		const found = contours(slope, size, 3, 4);
		expect([...found.keys()].sort((a, b) => a - b)).toEqual([11, 15, 19]);
		for (const [level, line] of found) {
			expect(line.length).toBeGreaterThan(0);
			for (let k = 0; k < line.length; k += 2) expect(line[k]).toBeCloseTo((level - 10) / 2);
		}
		expect(contours(slope.fill(NaN), size, 3, 4).size).toBe(0);
	});
});

describe("what is kept of the map", () => {
	const store = (): Store & { kept: Map<string, string> } => {
		const kept = new Map<string, string>();
		return {
			kept,
			getItem: (key) => kept.get(key) ?? null,
			setItem: (key, value) => void kept.set(key, value),
		};
	};

	it("comes back as it was", () => {
		const shelf = store();
		expect(recallMap(shelf)).toEqual({ shown: true, headingUp: false, steps: 0 });
		const memory = { shown: false, headingUp: true, steps: -2 };
		keepMap(shelf, memory);
		expect(recallMap(shelf)).toEqual(memory);
	});

	it("gives way to the page's address", () => {
		const shelf = store();
		keepMap(shelf, { shown: false, headingUp: true, steps: 1 });
		const asked = (query: string) => recallMap(shelf, readSettings(`http://x/${query}`).map);
		expect(asked("").shown).toBe(false);
		expect(asked("?map=1")).toEqual({ shown: true, headingUp: false, steps: 1 });
		expect(asked("?map=heading")).toEqual({ shown: true, headingUp: true, steps: 1 });
		expect(asked("?map=0").shown).toBe(false);
		expect(asked("?map=sideways").shown).toBe(false);
	});

	it("does without storage, or with nonsense in it", () => {
		const refuse = () => {
			throw new Error("Storage is turned off");
		};
		expect(recallMap({ getItem: refuse, setItem: refuse }).shown).toBe(true);
		expect(() => keepMap({ getItem: refuse, setItem: refuse }, recallMap(store()))).not.toThrow();
		for (const text of ["{", "null", "[]", '{"steps":"many","shown":3}', '{"steps":99}']) {
			const memory = recallMap({ getItem: () => text, setItem: refuse });
			expect(memory.shown).toBe(true);
			expect(Math.abs(memory.steps)).toBeLessThanOrEqual(6);
		}
	});
});
