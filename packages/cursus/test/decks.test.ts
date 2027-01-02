import RAPIER from "@dimforge/rapier3d-compat";
import { describe, expect, it } from "vite-plus/test";
import { type Deck, decodeVectors, loadVectorChunk } from "../src/data.ts";
import { CollisionDecks, CollisionTerrain, LocalFrame, Walker } from "../src/physics.ts";
import {
	buildDeckMesh,
	DeckIndex,
	FeatureStreamer,
	InlineJobRunner,
	pickFeature,
	type Ray,
	TileStreamer,
} from "../src/streaming.ts";
import { fixtureFetch, fixtureWorld, tick } from "./helpers.ts";

// In the invented world a road runs east over the cutting of a lane, which runs north.
const MIDDLE = { easting: 414_998, northing: 142_105.5 };
const DT = 1 / 60;
const STILL = { east: 0, north: 0, run: false, jump: false };

/** Everything loaded around the deck, and the deck. */
async function atDeck(fetch = fixtureFetch) {
	const world = await fixtureWorld();
	const shared = { world, jobs: new InlineJobRunner(), fetch };
	const streamer = new TileStreamer(shared);
	const features = new FeatureStreamer(shared);
	for (let k = 0; k < 60; k++) {
		features.update(MIDDLE.easting, MIDDLE.northing);
		streamer.beginFrame();
		for (const { level, x, y } of world.tiles) {
			if (level === 0) streamer.want(streamer.entry(level, x, y)!, 0);
		}
		streamer.endFrame();
		await tick();
	}
	return { world, streamer, features, deck: [...features.decks][0]! };
}

/** Positions spread over the deck and a little around it. */
function* places(deck: Deck, count = 3000): Generator<[easting: number, northing: number]> {
	const west = deck.grid.toEasting(deck.i);
	const south = deck.grid.toNorthing(deck.j);
	for (let k = 0; k < count; k++) {
		const [u, v] = [0.5 + 0.5 * Math.sin(k * 12.9898), 0.5 + 0.5 * Math.sin(k * 78.233)];
		yield [west + u * (deck.columns - 1), south + v * (deck.rows - 1)];
	}
}

describe("the record", () => {
	it("is missing from chunks without decks, which then have none", async () => {
		const past = await fixtureWorld("past");
		expect((await loadVectorChunk(past, 29, 6, { fetch: fixtureFetch }))!.decks).toEqual([]);
		const present = await fixtureWorld();
		const chunk = (await loadVectorChunk(present, 29, 6, { fetch: fixtureFetch }))!;
		expect(chunk.decks).toHaveLength(1);
	});

	it("is refused if its samples do not make whole rows", async () => {
		const world = await fixtureWorld();
		const chunk = (await loadVectorChunk(world, 29, 6, { fetch: fixtureFetch }))!;
		const decode = (change: object) =>
			decodeVectors(
				new TextEncoder().encode(
					JSON.stringify({ ...chunk, decks: [{ ...chunk.decks[0]!, ...change }] }),
				).buffer as ArrayBuffer,
			);
		expect(decode({}).decks).toEqual(chunk.decks);
		const { heights, open } = chunk.decks[0]!;
		expect(() => decode({ heights: heights.slice(1) })).toThrow(/whole rows/);
		expect(() => decode({ open: open.slice(1) })).toThrow(/whole rows/);
		expect(() => decode({ thickness: undefined })).toThrow(/thickness/);
	});

	it("is one deck however many chunks have it", async () => {
		const { world, features, deck } = await atDeck();
		const index = new DeckIndex(features.vectors.grid, world.grid);
		const size = features.vectors.grid.size * 100;
		const { record } = deck;
		const outer = record.outline.outer.map(([e, n]): [number, number] => [e - size, n]);
		const copy = { ...record, outline: { outer, holes: [] } };
		index.add(29, 6, { decks: [record] });
		index.add(30, 6, { decks: [copy] });
		const [first, ...others] = index;
		expect(others).toHaveLength(0);
		expect(first!.outline).toEqual(deck.outline);
		index.remove({ decks: [record] });
		expect([...index]).toEqual([first]);
		index.remove({ decks: [copy] });
		expect([...index]).toHaveLength(0);
	});
});

describe("the surface", () => {
	it("is the ground's own where the two meet, and above it between", async () => {
		const { streamer, deck } = await atDeck();
		let [same, apart] = [0, 0];
		for (const [easting, northing] of places(deck)) {
			if (deck.distanceTo(easting, northing) > 0) continue;
			const ground = streamer.heightAt(easting, northing)!;
			const x = deck.grid.toI(easting) - deck.i;
			const y = deck.grid.toJ(northing) - deck.j;
			const surface = deck.surface(x, y)!;
			if (deck.heightAt(easting, northing) === undefined) {
				expect(Math.abs(surface - ground)).toBeLessThan(0.001);
				same++;
			} else {
				expect(surface - ground).toBeGreaterThan(-0.001);
				apart++;
			}
		}
		expect(same).toBeGreaterThan(300);
		expect(apart).toBeGreaterThan(300);
	});

	it("is what stands at a position, unless the height asked for is beneath it", async () => {
		const { streamer, features, deck } = await atDeck();
		const { easting, northing } = MIDDLE;
		const ground = streamer.heightAt(easting, northing)!;
		const top = deck.heightAt(easting, northing)!;
		expect(top - ground).toBeGreaterThan(3);
		const floor = (from?: number, room?: number) =>
			features.decks.floorAt(easting, northing, ground, from, room);
		expect(floor()).toBe(top);
		expect(floor(top)).toBe(top);
		expect(floor(top - 1)).toBe(ground);
		// Somebody too tall to be beneath it is on it.
		expect(floor(ground, top - ground)).toBe(top);
		expect(features.decks.floorAt(easting, northing + 30, 50)).toBe(50);
	});

	it("is drawn as a slab cut to the outline, with its faces outwards", async () => {
		const { deck } = await atDeck();
		const { top, body } = buildDeckMesh(deck);
		/** Each triangle's area in metres by the way that its winding faces, and its middle. */
		const faces = ({ positions, index }: { positions: Float32Array; index: Uint32Array }) =>
			Array.from({ length: index.length / 3 }, (_, k) => {
				const corner = (n: 0 | 1 | 2): [number, number, number] => {
					const at = index[k * 3 + n]! * 3;
					return [positions[at]!, positions[at + 1]!, positions[at + 2]!];
				};
				const [a, b, c] = [corner(0), corner(1), corner(2)];
				const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const;
				const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const;
				return {
					east: (u[1]! * v[2]! - u[2]! * v[1]!) / 2,
					up: (u[2]! * v[0]! - u[0]! * v[2]!) / 2,
					south: (u[0]! * v[1]! - u[1]! * v[0]!) / 2,
					x: (a[0]! + b[0]! + c[0]!) / 3,
					z: (a[2]! + b[2]! + c[2]!) / 3,
				};
			});
		let outline = 0;
		let around = 0;
		for (const [k, [x1, y1]] of deck.outline.entries()) {
			const [x0, y0] = deck.outline.at(k - 1)!;
			outline += (x0 * y1 - x1 * y0) / 2;
			around += Math.hypot(x1 - x0, y1 - y0);
		}
		const surface = faces(top);
		expect(surface.every(({ up }) => up > 0)).toBe(true);
		expect(surface.reduce((sum, { up }) => sum + up, 0)).toBeCloseTo(outline, 2);
		const rest = faces(body);
		const under = rest.filter(({ up }) => up < 0);
		expect(under.reduce((sum, { up }) => sum + up, 0)).toBeCloseTo(-outline, 2);
		const sides = rest.filter(({ up }) => up >= 0);
		let area = 0;
		for (const { east, south, x, z } of sides) {
			const size = Math.hypot(east, south);
			area += size;
			const step = (length: number) =>
				deck.distanceTo(
					deck.grid.toEasting(deck.i + x + (east / size) * length),
					deck.grid.toNorthing(deck.j - z - (south / size) * length),
				);
			expect(step(0.05)).toBeGreaterThan(0);
			expect(step(-0.05)).toBe(0);
		}
		// They are a little lower where they are in the ground.
		expect(area).toBeLessThan(around * deck.thickness);
		expect(area).toBeGreaterThan(around * (deck.thickness - 0.05));
	});
});

describe("the collider", () => {
	it("agrees with height queries, above and beneath", async () => {
		await RAPIER.init();
		const { streamer, features, deck } = await atDeck();
		const world = new RAPIER.World({ x: 0, y: 0, z: 0 });
		const frame = new LocalFrame(streamer.grid, 100);
		frame.recentre(MIDDLE.easting, MIDDLE.northing);
		const terrain = new CollisionTerrain({ streamer, frame, world, chunksPerUpdate: 100 });
		const decks = new CollisionDecks({ features, frame, world });
		terrain.update(MIDDLE.easting, MIDDLE.northing);
		expect(decks.covers(MIDDLE.easting, MIDDLE.northing, 0.4)).toBe(false);
		expect(decks.update(MIDDLE.easting, MIDDLE.northing)).toEqual([deck]);
		expect(decks.covers(MIDDLE.easting, MIDDLE.northing, 0.4)).toBe(true);
		const check = () => {
			let under = 0;
			let rails = 0;
			for (const [easting, northing] of places(deck, 2000)) {
				const at = { x: frame.toX(easting), z: frame.toZ(northing) };
				const cast = (y: number, direction: number) => {
					const hit = world.castRay(
						new RAPIER.Ray({ ...at, y }, { x: 0, y: direction, z: 0 }),
						300,
						false,
					);
					return hit && y + direction * hit.timeOfImpact;
				};
				const ground = streamer.heightAt(easting, northing)!;
				const floor = features.decks.floorAt(easting, northing, ground);
				const above = cast(200, -1)! - floor;
				if (above > 0.3) {
					// On top of what stands along the sides, or the bar of it lower down.
					expect(above).toBeLessThan(1.1);
					rails++;
					continue;
				}
				expect(Math.abs(above)).toBeLessThan(0.002);
				if (floor - ground < deck.thickness + 0.1) continue;
				expect(Math.abs(cast(ground + 0.01, 1)! - (floor - deck.thickness))).toBeLessThan(0.002);
				under++;
			}
			expect(under).toBeGreaterThan(100);
			expect(rails).toBeGreaterThan(0);
			expect(rails).toBeLessThan(60);
		};
		check();
		frame.originI += 77;
		frame.originJ -= 33;
		terrain.reposition();
		decks.reposition();
		check();
		world.free();
	});
});

describe("Walker", () => {
	async function walker(easting: number, northing: number, height?: number, fetch = fixtureFetch) {
		const shared = { world: await fixtureWorld(), jobs: new InlineJobRunner(), fetch };
		const streamer = new TileStreamer(shared);
		const features = new FeatureStreamer(shared);
		const made = await Walker.create(
			{ streamer, features, runSpeed: 6 },
			easting,
			northing,
			height,
		);
		const frame = (input = STILL) => {
			features.update(made.position.easting, made.position.northing);
			streamer.beginFrame();
			made.update(DT, input);
			streamer.endFrame();
		};
		for (let k = 0; k < 40; k++) {
			frame();
			await tick();
		}
		return { made, features, streamer, frame };
	}
	const { easting, northing } = MIDDLE;

	it("crosses the deck as if the road had no gap", async () => {
		const { made, frame, features, streamer } = await walker(easting - 20, northing - 0.5);
		const deck = [...features.decks][0]!;
		let crossed = 0;
		for (let k = 0; k < 60 * 7; k++) {
			const before = made.position.height;
			frame({ ...STILL, east: 1, north: 0.03, run: true });
			const at = made.position;
			const top = deck.heightAt(at.easting, at.northing);
			if (top !== undefined) crossed++;
			const floor = top ?? streamer.heightAt(at.easting, at.northing)!;
			expect(Math.abs(at.height - floor)).toBeLessThan(0.06);
			expect(Math.abs(at.height - before)).toBeLessThan(0.05);
		}
		expect(crossed).toBeGreaterThan(60);
		expect(made.position.easting).toBeGreaterThan(easting + 18);
	});

	it("passes beneath, both ways", async () => {
		for (const sign of [1, -1]) {
			const { made, frame, features, streamer } = await walker(
				easting - sign * 2.5,
				northing - sign * 11,
			);
			const deck = [...features.decks][0]!;
			let beneath = 0;
			for (let k = 0; k < 60 * 5; k++) {
				frame({ ...STILL, east: 0.22 * sign, north: sign, run: true });
				const { position } = made;
				const top = deck.heightAt(position.easting, position.northing);
				if (top === undefined) continue;
				beneath++;
				expect(position.height).toBeLessThan(top - deck.thickness - made.height + 0.01);
				const ground = streamer.heightAt(position.easting, position.northing)!;
				expect(position.height - ground).toBeLessThan(0.5);
			}
			expect(beneath).toBeGreaterThan(40);
			expect((made.position.northing - northing) * sign).toBeGreaterThan(11);
		}
	});

	it("starts on the deck, or under it if asked to", async () => {
		const { made, features, streamer, frame } = await walker(easting, northing);
		const top = [...features.decks][0]!.heightAt(easting, northing)!;
		const ground = streamer.heightAt(easting, northing)!;
		expect(made.position.height).toBeCloseTo(top, 1);
		made.teleport(easting, northing, ground + 1);
		for (let k = 0; k < 5; k++) frame();
		expect(made.position.height).toBeCloseTo(ground, 1);
		made.teleport(easting, northing);
		for (let k = 0; k < 5; k++) frame();
		expect(made.position.height).toBeCloseTo(top, 1);
	});

	it("is held back until it is known what decks there are", async () => {
		// The chunk with the deck does not come until it is let through.
		const waiting: (() => void)[] = [];
		const world = await fixtureWorld();
		const hash = world.manifest.version === 1 && world.manifest.vectors.chunks["29,6"]!;
		const slow: typeof fixtureFetch = async (url, init) => {
			if (url.includes(String(hash))) await new Promise<void>((go) => waiting.push(go));
			return fixtureFetch(url, init);
		};
		const { made, frame } = await walker(easting - 12, northing, undefined, slow);
		expect(made.placed).toBe(false);
		for (const go of waiting) go();
		for (let k = 0; k < 10; k++) {
			frame();
			await tick();
		}
		expect(made.placed).toBe(true);
		for (let k = 0; k < 60 * 4; k++) frame({ ...STILL, east: 1, run: true });
		expect(made.position.easting).toBeGreaterThan(easting + 8);
		expect(made.position.height).toBeGreaterThan(100);
	});

	it("does not run on to a deck that is not solid yet", async () => {
		const { made, frame, features } = await walker(easting - 12, northing);
		// As if its chunk had been let go of, and were slow to come back.
		features.update(easting + 50_000, northing);
		const go = { ...STILL, east: 1, run: true };
		for (let k = 0; k < 60; k++) made.update(DT, go);
		expect(made.blocked).toBe(true);
		expect(made.position.easting).toBeLessThan(easting - 11.9);
		for (let k = 0; k < 40; k++) {
			frame();
			await tick();
		}
		for (let k = 0; k < 60 * 4; k++) frame(go);
		expect(made.position.easting).toBeGreaterThan(easting + 8);
	});

	it("lifts out a player whom a deck became solid around", async () => {
		const { made, frame, features } = await walker(easting - 12, northing);
		const deck = [...features.decks][0]!;
		const top = deck.heightAt(easting, northing)!;
		made.decks!.clear();
		Object.assign(made.position, { easting, northing, height: top - 1 });
		frame();
		expect(made.position.height).toBeCloseTo(top, 1);
	});
});

describe("pickFeature", () => {
	it("finds the road on a deck, and the lane beneath it", async () => {
		const { streamer, features, deck } = await atDeck();
		const groundAt = (easting: number, northing: number) => streamer.heightAt(easting, northing);
		const top = deck.heightAt(MIDDLE.easting, MIDDLE.northing)!;
		const down: Ray = { ...MIDDLE, height: top + 2, east: 0, north: 0, up: -1 };
		const road = pickFeature(features, down, { groundAt })!;
		expect(road.feature!.id).toBe(deck.record.carries[0]);
		expect(road.height).toBeGreaterThan(top - 0.25);
		const ground = groundAt(MIDDLE.easting, MIDDLE.northing)!;
		const lane = pickFeature(features, { ...down, height: ground + 1.6 }, { groundAt })!;
		expect(lane.feature!.id).toBe(deck.record.under[0]);
		expect(lane.height).toBeCloseTo(ground, 1);
		const up = pickFeature(features, { ...down, height: ground + 1.6, up: 1 }, { groundAt })!;
		expect(up.feature!.id).toBe(deck.record.carries[0]);
	});
});
