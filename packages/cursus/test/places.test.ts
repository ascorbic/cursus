import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import {
	type Fetch,
	LandBeyond,
	loadLandBeyond,
	loadGazetteer,
	loadPlaces,
	ManifestError,
	parseManifest,
	World,
} from "../src/data.ts";
import { InlineJobRunner, loadBackdrop } from "../src/streaming.ts";
import { fixtureFetch, fixtureWorld, memoryWorld, plane, POINTER_URL } from "./helpers.ts";
import { loadWorld } from "../src/data.ts";

const HASH = "0123456789abcdef";
const places = { blobSuffix: ".json.br", hash: HASH };

/** The fixture's world with names, and what serves them. */
async function named(content: string): Promise<[World, Fetch]> {
	const { manifest, baseUrl } = await fixtureWorld();
	const packed = brotliCompressSync(content);
	return [
		new World(parseManifest({ ...structuredClone(manifest), places }), baseUrl),
		async (url) =>
			url.endsWith(`blobs/01/${HASH}.json.br`)
				? new Response(new Uint8Array(brotliDecompressSync(packed)))
				: fixtureFetch(url),
	];
}

describe("the names of places", () => {
	it("are read as the format has them", async () => {
		const [world, fetch] = await named(
			'{"places":[{"kind":"village","name":"Inventon","point":[412300,142200]}]}',
		);
		expect(await loadPlaces(world, { fetch })).toEqual([
			{ kind: "village", name: "Inventon", easting: 412_300, northing: 142_200 },
		]);
	});

	it("are none in a world from before there were any, or with only terrain", async () => {
		const world = await fixtureWorld();
		expect(world.manifest).not.toHaveProperty("places");
		const refuse = () => Promise.reject(new Error("There is nothing to ask for"));
		expect(await loadPlaces(world, { fetch: refuse })).toEqual([]);
		const range = { i0: 25000, i1: 25010, j0: 5000, j1: 5010 };
		const { fetch } = memoryWorld({ range, height: plane });
		expect(await loadPlaces(await loadWorld(POINTER_URL, { fetch }), { fetch })).toEqual([]);
	});

	it.each(["{", "null", "{}", '{"places":[{"kind":"village","name":"Inventon"}]}'])(
		"are refused if they are not as the format says: %s",
		async (content) => {
			const [world, fetch] = await named(content);
			await expect(loadPlaces(world, { fetch })).rejects.toThrow(/places?/);
		},
	);

	it("can have the outlines of areas with them", async () => {
		const ring = [
			[401_000, 149_000],
			[401_000, 150_000],
			[402_000, 149_500],
			[401_000, 149_000],
		];
		const text = (areas: unknown) => JSON.stringify({ places: [], areas });
		const [world, fetch] = await named(text([{ kind: "danger_area", name: null, rings: [ring] }]));
		expect(await loadGazetteer(world, { fetch })).toEqual({
			places: [],
			areas: [{ kind: "danger_area", name: null, rings: [ring] }],
		});
		const [without, get] = await named('{"places":[]}');
		expect(await loadGazetteer(without, { fetch: get })).toEqual({ places: [], areas: [] });
		for (const wrong of [{}, [{ kind: "danger_area" }], [{ kind: "x", rings: [[[1, 2], [3]]] }]]) {
			const [bad, serve] = await named(text(wrong));
			await expect(loadGazetteer(bad, { fetch: serve })).rejects.toThrow(/areas?/i);
		}
	});

	it("need a hash in the manifest", async () => {
		const { manifest } = await fixtureWorld();
		const bad = { ...structuredClone(manifest), places: { ...places, hash: "../x" } };
		expect(() => parseManifest(bad)).toThrow(ManifestError);
	});
});

describe("loadLandBeyond", () => {
	it("has the same land as what is drawn", async () => {
		const world = await fixtureWorld();
		const land = (await loadLandBeyond(world, { fetch: fixtureFetch }))!;
		const drawn = await loadBackdrop(world, new InlineJobRunner(), { fetch: fixtureFetch });
		const same = new LandBeyond(drawn!.beyond);
		const { west, south, height } = land.data.backdrop.layout;
		for (const [x, y] of [
			[west - 40, south + 900],
			[west + 2000, south - 700],
			[west + 300, south + height + 2100],
		] as const) {
			expect(land.heightAt(x, y)).toBeDefined();
			expect(land.heightAt(x, y)).toBe(same.heightAt(x, y));
			expect(land.codeAt(x, y)).toBe(same.codeAt(x, y));
		}
	});
});
