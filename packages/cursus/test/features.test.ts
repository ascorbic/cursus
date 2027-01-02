import { beforeAll, describe, expect, it } from "vite-plus/test";
import { type Fetch, loadVectorChunk, loadWorld, type World } from "../src/data.ts";
import {
	FeatureIndex,
	FeatureStreamer,
	type FeatureStreamerOptions,
	hasFeatures,
	InlineJobRunner,
	type Pick,
	pickFeature,
	TileStreamer,
} from "../src/streaming.ts";
import {
	BARROW,
	COTTAGE,
	fixtureFetch,
	fixtureWorld,
	LINTEL,
	memoryWorld,
	plane,
	POINTER_URL,
	ROAD,
	STONE,
	tick,
	TRACK,
} from "./helpers.ts";

/** In the middle of the invented place, in chunk 29,7. */
const HERE = [414_950, 142_200] as const;

let world: World;
beforeAll(async () => {
	world = await fixtureWorld();
});

function streamerOf(options: Partial<FeatureStreamerOptions> = {}): FeatureStreamer {
	return new FeatureStreamer({
		world,
		jobs: new InlineJobRunner(),
		fetch: fixtureFetch,
		...options,
	});
}

async function settle(features: FeatureStreamer, [easting, northing]: readonly [number, number]) {
	for (let k = 0; k < 12; k++) {
		features.update(easting, northing);
		await tick();
	}
}

const keys = (layer: FeatureStreamer["vectors"]) =>
	[...layer.loaded].map(({ x, y }) => `${x},${y}`).sort();

describe("FeatureStreamer", () => {
	it("is only for worlds with features", async () => {
		const range = { i0: 25000, i1: 25010, j0: 5000, j1: 5010 };
		const { fetch } = memoryWorld({ range, height: plane });
		const bare = await loadWorld(POINTER_URL, { fetch });
		expect([hasFeatures(world), hasFeatures(bare)]).toEqual([true, false]);
		expect(() => streamerOf({ world: bare })).toThrow(/only terrain/);
	});

	it("loads chunks by distance, and unloads them further off than it loads them", async () => {
		const features = streamerOf({ featureRadius: 20, treeRadius: 20 });
		await settle(features, HERE);
		// The edge of 29,6 is 31.5 m to the south.
		expect(keys(features.vectors)).toEqual(["29,7"]);
		expect(features.trees.loaded.size).toBe(1);
		await settle(features, [HERE[0], 142_180]);
		expect(keys(features.vectors)).toEqual(["29,6", "29,7"]);
		await settle(features, [HERE[0], 142_400]);
		expect(keys(features.vectors)).toEqual(["29,6", "29,7"]);
		await settle(features, [HERE[0], 142_460]);
		expect(keys(features.vectors)).toEqual(["29,7"]);
		await settle(features, [HERE[0], 150_000]);
		expect([features.vectors.loaded.size, features.index.size]).toEqual([0, 0]);
	});

	it("stays within its memory budget, keeping what is nearest", async () => {
		const requests: string[] = [];
		const fetch: Fetch = (url, init) => {
			if (url.endsWith(".json.br")) requests.push(url);
			return fixtureFetch(url, init);
		};
		let time = 0;
		const features = streamerOf({ featureBudget: 3000, fetch, now: () => (time += 1000) });
		await settle(features, HERE);
		expect(keys(features.vectors)).toEqual(["29,7"]);
		// The other chunk is tried once to find its size, and not over and over.
		expect(requests.length).toBeLessThanOrEqual(2);
	});

	it("tries again after a failure, and says when a place is known", async () => {
		let broken = true;
		let time = 0;
		const fetch: Fetch = async (url, init) =>
			broken ? new Response(null, { status: 500 }) : fixtureFetch(url, init);
		const features = streamerOf({ fetch, now: () => time });
		const { vectors } = features;
		expect(vectors.settledAt(...HERE)).toBe(false);
		// Nothing is published there, so there is nothing to wait for.
		expect(vectors.settledAt(400_000, 150_000)).toBe(true);
		await settle(features, HERE);
		expect(vectors.settledAt(...HERE)).toBe(true);
		expect(String(vectors.lastError)).toMatch(/500/);
		broken = false;
		await settle(features, HERE);
		expect(vectors.loaded.size).toBe(0);
		time = 2000;
		await settle(features, HERE);
		expect(vectors.loaded.size).toBe(2);
	});
});

describe("FeatureIndex", () => {
	const load = async () => {
		const index = new FeatureIndex(streamerOf().vectors.grid);
		const south = (await loadVectorChunk(world, 29, 6, { fetch: fixtureFetch }))!;
		const north = (await loadVectorChunk(world, 29, 7, { fetch: fixtureFetch }))!;
		return { index, south, north };
	};

	it("joins the pieces of a way, whatever order they come in", async () => {
		const { index, south, north } = await load();
		index.add(29, 7, north);
		index.add(29, 6, south);
		const track = index.get(TRACK)!;
		expect(track).toMatchObject({ kind: "way", name: "Invented Track" });
		const lines = index.wayLines(track);
		expect(lines).toHaveLength(1);
		// Four points and three, with the one where it was cut in both.
		expect(lines[0]).toHaveLength(6);
		expect(lines[0]![3]![0]).toBeCloseTo(415_033.17, 2);
		expect(lines[0]![3]![1]).toBeCloseTo(142_168.5, 2);
		const eastings = lines[0]!.map(([easting]) => easting);
		expect(eastings).toEqual([...eastings].sort((a, b) => a - b));

		index.remove(29, 6, south);
		expect(index.wayLines(index.get(TRACK)!)[0]).toHaveLength(3);
		index.remove(29, 7, north);
		expect(index.size).toBe(0);
	});

	it("does not join pieces with one missing between them", async () => {
		const { index, south, north } = await load();
		const way = north.ways.find(({ id }) => id === TRACK)!;
		index.add(29, 6, { ...south, ways: south.ways.filter(({ id }) => id === TRACK) });
		index.add(29, 7, {
			barriers: [],
			blocks: [],
			buildings: [],
			decks: [],
			sites: [],
			things: [],
			hasThings: true,
			waters: [],
			wires: [],
			yards: [],
			ways: [{ ...way, part: 2 }],
		});
		expect(index.wayLines(index.get(TRACK)!)).toHaveLength(2);
	});

	it("has a feature once, though several chunks have copies", async () => {
		const { index, north } = await load();
		const size = index.grid.size * 100;
		const cottage = north.buildings[0]!;
		const moved = {
			...cottage,
			footprint: {
				outer: cottage.footprint.outer.map(([e, n]): [number, number] => [e - size, n]),
				holes: [],
			},
		};
		const copy = {
			barriers: [],
			blocks: [],
			buildings: [moved],
			decks: [],
			sites: [],
			things: [],
			hasThings: true,
			waters: [],
			wires: [],
			yards: [],
			ways: [],
		};
		index.add(29, 7, north);
		index.add(30, 7, copy);
		expect(index.get(COTTAGE)!.solids).toHaveLength(1);
		const before = index.distanceTo(index.get(COTTAGE)!, 414_860, 142_204);
		expect(before).toBeCloseTo(10, 6);
		// The copy takes over when the first goes.
		index.remove(29, 7, north);
		expect(index.distanceTo(index.get(COTTAGE)!, 414_860, 142_204)).toBeCloseTo(before, 6);
		index.remove(30, 7, copy);
		expect(index.get(COTTAGE)).toBeUndefined();
	});

	it("takes a stone's site and block as one feature", async () => {
		const { index, north } = await load();
		index.add(29, 7, north);
		const stone = index.get(STONE)!;
		expect(stone.kind).toBe("stone");
		expect([stone.sites.length, stone.solids.length]).toEqual([1, 1]);
	});
});

describe("pickFeature", () => {
	let features: FeatureStreamer;
	let ground: TileStreamer;
	beforeAll(async () => {
		features = streamerOf();
		await settle(features, HERE);
		ground = new TileStreamer({ world, jobs: new InlineJobRunner(), fetch: fixtureFetch });
		for (let k = 0; k < 20; k++) {
			ground.beginFrame();
			for (const { level, x, y } of world.tiles) ground.want(ground.entry(level, x, y)!, level);
			ground.endFrame();
			await tick();
		}
	});

	/** Looks from one place towards another, given as easting, northing and height. */
	const look = (
		from: readonly number[],
		to: readonly number[],
		groundAt = (e: number, n: number) => ground.surfaceAt(e, n),
	): Pick | undefined => {
		const [east, north, up] = to.map((value, axis) => value - from[axis]!);
		const length = Math.hypot(east!, north!, up!);
		const ray = { easting: from[0]!, northing: from[1]!, height: from[2]! };
		return pickFeature(
			features,
			{ ...ray, east: east! / length, north: north! / length, up: up! / length },
			{ groundAt },
		);
	};
	const down = (easting: number, northing: number) =>
		look([easting, northing, 200], [easting, northing, 0]);

	it("meets a wall, and a roof, where they are", () => {
		const wall = look([414_850, 142_204, 109], [414_876, 142_204, 109])!;
		expect(wall.feature).toMatchObject({ id: COTTAGE, kind: "building", name: "Made-up Cottage" });
		expect(wall.easting).toBeCloseTo(414_870, 3);
		const roof = down(414_876, 142_204)!;
		expect(roof.feature!.id).toBe(COTTAGE);
		// Level, where the lidar has it: the base is the lowest ground under it.
		expect(roof.height).toBeCloseTo(106.32 + 6.74, 3);
		// Just over the top.
		const over = look([414_850, 142_204, 113.2], [414_876, 142_204, 113.2]);
		expect(over?.feature?.id).not.toBe(COTTAGE);
	});

	it("meets a hedge, and a wall, where they are", () => {
		// The hedge is 2 m wide along northing 142,278, and the wall is south of the cottage.
		const low = ground.surfaceAt(414_975, 142_277)! + 1;
		const hedge = look([414_975, 142_270, low], [414_975, 142_290, low])!;
		expect(hedge.feature).toMatchObject({ kind: "barrier", confidence: "inferred" });
		expect(hedge.feature!.class).toBe("barrier.hedge");
		expect(hedge.northing).toBeGreaterThan(142_276);
		expect(hedge.northing).toBeLessThan(142_278);
		const [record] = hedge.feature!.barriers;
		expect(record!.record.heightSource).toBe("measured");
		const { index } = features;
		expect(index.distanceTo(hedge.feature!, 414_975, 142_278)).toBe(0);
		expect(index.distanceTo(hedge.feature!, 414_975, 142_270)).toBeCloseTo(7, 0);
		const top = ground.surfaceAt(414_880, 142_196)! + 1;
		const wall = look([414_880, 142_190, top], [414_880, 142_200, top])!;
		expect(wall.feature).toMatchObject({ kind: "barrier", class: "barrier.wall" });
		// Over the top of it there is the cottage.
		const over = look([414_880, 142_190, top + 1], [414_880, 142_204, top + 1])!;
		expect(over.feature!.id).toBe(COTTAGE);
	});

	it("sees through a fence, unless there is nothing behind it", () => {
		// It is along easting 415,098. Behind it is plain grass, and the track.
		const eye = ground.surfaceAt(415_094, 142_149)! + 1;
		const sky = look([415_094, 142_149, eye], [415_104, 142_149, eye + 0.3])!;
		expect(sky.feature).toMatchObject({ kind: "barrier", class: "barrier.fence" });
		expect(sky.easting).toBeCloseTo(415_098, 0);
		// Aslant through the fence, to where the track is on the other side.
		const [from, to] = [[415_092, 142_178] as const, [415_106, 142_188.4] as const];
		const through = look(
			[...from, ground.surfaceAt(...from)! + 1],
			[...to, ground.surfaceAt(...to)!],
		)!;
		expect(through.feature!.id).toBe(TRACK);
	});

	it("looks through the gap under a lintel, and meets the lintel from below", () => {
		const north = [415_153, 142_230] as const;
		const south = [415_153, 142_190] as const;
		const ground_ = ground.surfaceAt(415_153, 142_210.75)!;
		const through = look([...south, ground_ + 2], [...north, ground_ + 2]);
		expect(through?.feature?.kind).not.toBe("stone");
		const face = look([...south, ground_ + 4.5], [...north, ground_ + 4.5])!;
		expect(face.feature).toMatchObject({ id: LINTEL, kind: "stone", name: "Invented Lintel" });
		const above = look([415_153, 142_210.75, ground_ + 1], [415_153, 142_210.75, ground_ + 9])!;
		expect(above.feature!.id).toBe(LINTEL);
		expect(above.height - ground_).toBeCloseTo(4, 0);
	});

	it("does not see a building through the ground", () => {
		// Uphill of the cottage, whose north wall starts below the ground there.
		const [from, to] = [
			[414_876, 142_220, 110],
			[414_876, 142_208, 106.4],
		] as const;
		expect(look(from, to, () => undefined)!.feature!.id).toBe(COTTAGE);
		const buried = look(from, to)!;
		expect(buried.height).toBeCloseTo(ground.surfaceAt(buried.easting, buried.northing)!, 1);
		expect(buried.northing).toBeGreaterThan(142_208.3);
		expect(buried.feature?.id).not.toBe(COTTAGE);
	});

	it("finds ways from the ground under the pointer", () => {
		// The road is 5.5 m wide, centred on easting 415,060.
		expect(down(415_062, 142_230)!.feature).toMatchObject({ id: ROAD, kind: "way" });
		expect(down(415_070, 142_230)!.feature).toBeUndefined();
		// On both sides of the edge between chunks.
		expect(down(415_030, 142_167)!.feature!.id).toBe(TRACK);
		expect(down(415_036, 142_169.7)!.feature!.id).toBe(TRACK);
	});

	it("finds a stone rather than its site, and a site by its outline", () => {
		expect(down(415_121.5, 142_231)!.feature).toMatchObject({ id: STONE, kind: "stone" });
		expect(down(415_120, 142_110)!.feature).toMatchObject({ id: BARROW, kind: "site" });
	});

	it("finds nothing in the sky", () => {
		expect(look([414_950, 142_200, 110], [414_950, 142_210, 130])).toBeUndefined();
	});
});
