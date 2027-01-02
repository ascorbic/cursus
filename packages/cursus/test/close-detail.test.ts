import {
	type BufferAttribute,
	EqualDepth,
	type Material,
	type Mesh,
	type Object3D,
	PerspectiveCamera,
} from "three/webgpu";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
	CloseDetail,
	Daylight,
	type DetailLevel,
	FeatureRenderer,
	TerrainRenderer,
} from "../src/rendering.ts";
import { FeatureStreamer, InlineJobRunner, TileStreamer } from "../src/streaming.ts";
import { DETAIL_TIERS } from "../src/rendering/detail-tiers.ts";
import { drawExamples, isExample } from "../src/rendering/examples.ts";
import type { JobRunner } from "../src/streaming/job-runner.ts";
import { fixtureFetch, fixtureWorld, tick } from "./helpers.ts";

/** Types of the arrays of every attribute that is drawn, by the mesh and the attribute's name. */
function types(...objects: Object3D[]): Map<string, unknown> {
	const found = new Map<string, unknown>();
	for (const object of objects) {
		object.traverse((each) => {
			const { geometry } = each as Mesh;
			if (!geometry) return;
			for (const [name, attribute] of Object.entries(geometry.attributes)) {
				found.set(`${each.uuid} ${name}`, (attribute as BufferAttribute).array.constructor);
			}
		});
	}
	return found;
}

/** What a mesh is drawn with, as far as the GPU has to have been made ready for it. */
function needs(mesh: Mesh, castShadow = mesh.castShadow): string {
	const buffers = Object.entries(mesh.geometry.attributes).map(([name, attribute]) => {
		const { array, itemSize, normalized } = attribute as BufferAttribute;
		const each = "isInstancedBufferAttribute" in attribute ? "instance" : "vertex";
		return [name, array.constructor.name, itemSize, normalized, each].join(" ");
	});
	const { material, receiveShadow } = mesh;
	return [(material as Material).id, receiveShadow, castShadow, ...buffers.sort()].join("; ");
}

function meshesOf(...objects: Object3D[]): Mesh[] {
	const found: Mesh[] = [];
	for (const object of objects) {
		object.traverse((each) => (each as Mesh).isMesh && found.push(each as Mesh));
	}
	return found;
}

describe("CloseDetail", () => {
	const camera = new PerspectiveCamera(65, 1.6, 0.1, 100_000);
	const made = new Map<string, Promise<unknown>>();
	let eye: { easting: number; northing: number; height: number };
	let step: () => Promise<void>;
	let detail: CloseDetail;
	let standing: FeatureRenderer;
	let terrain: TerrainRenderer;
	let light: Daylight;

	beforeAll(async () => {
		const world = await fixtureWorld();
		const inline = new InlineJobRunner();
		// The models and textures take seconds to make, and are the same every time.
		const jobs: JobRunner = {
			run: ((name, input) => {
				const slow = ["tree-kit", "detail-textures", "plant-pictures"];
				if (!slow.includes(name)) return inline.run(name, input);
				const key = name + JSON.stringify(input);
				if (!made.has(key)) made.set(key, inline.run(name, input));
				return made.get(key)!;
			}) as JobRunner["run"],
			dispose() {},
		};
		const options = { world, jobs, fetch: fixtureFetch };
		const streamer = new TileStreamer(options);
		const features = new FeatureStreamer(options);
		light = new Daylight();
		terrain = new TerrainRenderer({ streamer, jobs, light });
		standing = new FeatureRenderer({ features, terrain });
		detail = new CloseDetail({ streamer, jobs, terrain, features: standing, light, level: "high" });
		// Beside the trilithon.
		eye = { easting: 415_153, northing: 142_205, height: 120 };
		step = async () => {
			streamer.beginFrame();
			features.update(eye.easting, eye.northing);
			terrain.update(camera, { ...eye, viewportHeight: 800, seconds: 0.1, immediate: true });
			light.update(camera, terrain);
			standing.update(eye);
			detail.update(eye, 0.1, camera);
			streamer.endFrame();
			await tick();
		};
		await run(50);
		eye.height = streamer.heightAt(eye.easting, eye.northing)! + 1.65;
		await run(100);
	}, 60_000);

	const run = async (frames: number) => {
		for (let n = 0; n < frames; n++) await step();
	};

	const changes: DetailLevel[] = ["low", "off", "high", "off", "low", "high", "low"];

	it("has whole statistics on every level and after every change of level", async () => {
		for (const level of changes) {
			detail.setLevel(level);
			for (const frames of [0, 1, 20]) {
				await run(frames);
				expect(detail.level).toBe(level);
				const { stats } = detail;
				if (level === "off") {
					expect(stats).toBeUndefined();
					continue;
				}
				const { trees, barriers, shrubs, ...numbers } = stats!;
				const every = { ...barriers, ...shrubs, ...numbers, ...trees };
				for (const [name, value] of Object.entries(every)) {
					expect(Number.isFinite(value), `${name} on ${level}`).toBe(true);
				}
				expect(numbers).toHaveProperty("stoneTriangles");
			}
		}
	}, 30_000);

	it("has leaves on hedges and posts in fences near the viewer, and lets go of them", async () => {
		const close = { ...eye };
		Object.assign(eye, { easting: 415_060, northing: 142_250, height: 110 });
		detail.setLevel("high");
		await run(60);
		const { sprays, pieces, hullTriangles, gpuBytes } = detail.stats!.barriers!;
		expect(sprays).toBeGreaterThan(1000);
		expect(pieces).toBeGreaterThan(20);
		expect(hullTriangles).toBeGreaterThan(100);
		detail.setLevel("off");
		await run(2);
		expect(standing.barriers.stats).toMatchObject({ patches: 0, sprays: 0, pieces: 0, waiting: 0 });
		expect(standing.barriers.stats.gpuBytes).toBeLessThan(gpuBytes / 2);
		expect(standing.barriers.stats.chunks).toBeGreaterThan(0);
		Object.assign(eye, close);
		detail.setLevel("low");
		await run(20);
	}, 30_000);

	it("has everything in the sun's light, with casters that are never seen themselves", async () => {
		detail.setLevel("high");
		await run(60);
		let casters = 0;
		for (const object of [terrain.object, standing.object, detail.object]) {
			object.traverse((each) => {
				if (!(each as Mesh).isMesh) return;
				if (each.layers.test(camera.layers)) expect(each.receiveShadow).toBe(true);
				else if (each.castShadow) casters++;
			});
		}
		expect(casters).toBeGreaterThan(0);
		const suns = light.object.children.filter((each) => each.castShadow);
		expect(suns).toHaveLength(1);
	}, 30_000);

	it("draws leaves twice from the same buffers, first their depths, and before the ground", () => {
		const depths: Mesh[] = [];
		const ground: Mesh[] = [];
		for (const object of [detail.object, standing.object]) {
			object.traverse((each) => {
				const { material } = each as Mesh;
				if (!material || !each.layers.test(camera.layers)) return;
				if (!(material as Material).colorWrite) depths.push(each as Mesh);
			});
		}
		terrain.object.traverse((each) => {
			if ((each as Mesh).isMesh) ground.push(each as Mesh);
		});
		const names = new Set(depths.map((each) => each.name || each.parent!.name));
		expect(names).toContain("near trees");
		expect(names).toContain("barriers");
		for (const each of depths) {
			const [lit, ...others] = each.children as Mesh[];
			expect(others).toEqual([]);
			expect(lit!.geometry).toBe(each.geometry);
			expect(lit!.material).toMatchObject({ depthFunc: EqualDepth, depthWrite: false });
			expect(lit!.castShadow).toBe(false);
			expect(lit!.renderOrder).toBeGreaterThan(each.renderOrder);
			for (const { renderOrder } of ground) expect(lit!.renderOrder).toBeLessThan(renderOrder);
		}
		// All depths are there before any of the light.
		const first = Math.min(...depths.map(({ children }) => children[0]!.renderOrder));
		expect(Math.max(...depths.map(({ renderOrder }) => renderOrder))).toBeLessThan(first);
	});

	it("has an example of everything it draws, on each level, before it is needed", async () => {
		const kinds = new Set<string>();
		for (const level of ["high", "low"] as const) {
			detail.setLevel(level);
			for (const place of [eye, { ...eye, easting: 415_060, northing: 142_250, height: 110 }]) {
				const before = { ...eye };
				Object.assign(eye, place);
				await run(60);
				const all = meshesOf(standing.object, detail.object);
				const examples = new Set(all.filter(isExample).map((mesh) => needs(mesh)));
				const drawn: Mesh[] = [];
				for (const object of [standing.object, detail.object]) {
					object.traverseVisible((each) => (each as Mesh).isMesh && drawn.push(each as Mesh));
				}
				for (const mesh of drawn) {
					if (isExample(mesh)) continue;
					kinds.add(needs(mesh));
					// What casts no shadow needs nothing that what casts one does not.
					const either = [needs(mesh), needs(mesh, true)];
					expect(
						either.some((each) => examples.has(each)),
						needs(mesh),
					).toBe(true);
				}
				Object.assign(eye, before);
			}
		}
		expect(kinds.size).toBeGreaterThan(15);
	}, 60_000);

	it("draws its examples a few at a time, and again after a change of level", async () => {
		detail.setLevel("high");
		await run(20);
		const shown = () => meshesOf(detail.object).filter((each) => isExample(each) && each.visible);
		for (const each of shown()) each.visible = false;
		detail.setLevel("low");
		await run(20);
		expect(shown().filter(({ parent }) => !isExample(parent!))).toEqual([]);
		const { total } = drawExamples(detail.object, 0);
		expect(total).toBeGreaterThan(5);
		expect(drawExamples(detail.object, 3)).toEqual({ drawn: 3, total });
		expect(shown().filter(({ parent }) => !isExample(parent!))).toHaveLength(3);
		expect(drawExamples(detail.object, total)).toEqual({ drawn: total, total });
		expect(drawExamples(detail.object, 3)).toEqual({ drawn: total, total });
		detail.setLevel("high");
		await run(20);
		expect(drawExamples(detail.object, 0).drawn).toBe(0);
	}, 30_000);

	it("keeps the types of what it has sent to the GPU, which a new material needs", async () => {
		const before = types(terrain.object, standing.object, detail.object);
		expect(before.size).toBeGreaterThan(10);
		const solid = [...types(standing.object)].filter(([name]) => name.endsWith("solidSurface"));
		expect(solid.length).toBeGreaterThan(0);
		for (const [, type] of solid) expect(type).toBe(Int8Array);
		const expected: Record<string, unknown> = {
			coverFoot: Float32Array,
			coverGround: Uint8Array,
			coverKind: Uint8Array,
			coverSlope: Int8Array,
		};
		const seen = new Set<string>();
		for (const [key, type] of before) {
			const name = key.split(" ")[1]!;
			if (!(name in expected)) continue;
			seen.add(name);
			expect(type, name).toBe(expected[name]);
		}
		expect([...seen].sort()).toEqual(Object.keys(expected).sort());
	});

	it("holds no more, and has nothing left waiting, however high the viewer is", async () => {
		detail.setLevel("high");
		await run(100);
		const ground = eye.height;
		const most = standing.features.trees.loaded.size;
		for (const above of [300, 1000, 3000]) {
			eye.height = ground + above;
			await run(60);
			const { trees, waiting, patches, submitted } = detail.stats!;
			expect(standing.features.trees.loaded.size).toBeLessThanOrEqual(most);
			expect(trees!.meshes).toBeLessThanOrEqual(DETAIL_TIERS.high.trees.count);
			expect(patches).toBeLessThan(150);
			expect([waiting, submitted]).toEqual([0, 0]);
			expect(detail.busy).toBe(false);
			expect(terrain.stats.meshes).toBeLessThan(200);
		}
		eye.height = ground;
	}, 30_000);

	it("asks for no plants far below a viewer with only coarse ground in memory", async () => {
		const world = await fixtureWorld();
		const jobs = new InlineJobRunner();
		const streamer = new TileStreamer({ world, jobs, fetch: fixtureFetch });
		const ground = new TerrainRenderer({ streamer, jobs });
		const high = new CloseDetail({ streamer, jobs, terrain: ground, level: "high" });
		const { grid } = world;
		const coarse = Array.from({ length: grid.levels - 1 }, (_, n) =>
			streamer.entry(
				n + 1,
				grid.tileAt(n + 1, grid.toI(eye.easting)),
				grid.tileAt(n + 1, grid.toJ(eye.northing)),
			),
		).filter((entry) => entry !== undefined);
		for (let n = 0; n < 50; n++) {
			streamer.beginFrame();
			for (const entry of coarse) streamer.want(entry, 0);
			streamer.endFrame();
			await tick();
		}
		expect(streamer.heightAt(eye.easting, eye.northing)).toBeUndefined();
		expect(streamer.surfaceAt(eye.easting, eye.northing)).toBeDefined();
		streamer.beginFrame();
		high.update({ ...eye, height: 3000 }, 0.1);
		expect(high.stats!.waiting).toBe(0);
		// It draws the textures for the highest level, which takes seconds on a busy machine.
	}, 30_000);
});
