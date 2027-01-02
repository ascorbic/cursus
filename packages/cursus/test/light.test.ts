import { readdirSync, readFileSync } from "node:fs";
import { Color, Frustum, Matrix4, PerspectiveCamera, Sphere, Vector3 } from "three/webgpu";
import { describe, expect, it } from "vite-plus/test";
import { Daylight, DAYLIGHT, DETAIL_TIERS, GROUND_COLOURS } from "../src/rendering.ts";
import { LEAF_LIGHT } from "../src/rendering/detail-surfaces.ts";
import { fitCascade, lightAxes, sliceBall } from "../src/rendering/cascades.ts";

const SUN = new Vector3(-0.7424, 0.5736, 0.3462);
const PIXELS = 2048;

/** Corners of a slice of a view, and its slope. */
function view(eye: Vector3, bearing: number, pitch: number) {
	const camera = new PerspectiveCamera(65, 16 / 9, 0.1, 100_000);
	camera.position.copy(eye);
	camera.rotation.set(pitch, -bearing, 0, "YXZ");
	camera.updateMatrixWorld();
	const tall = Math.tan((65 * Math.PI) / 360);
	const wide = (tall * 16) / 9;
	const corners = (depth: number) =>
		[-1, 1].flatMap((x) =>
			[-1, 1].map((y) =>
				camera.localToWorld(new Vector3(x * wide * depth, y * tall * depth, -depth)),
			),
		);
	const forward = new Vector3(0, 0, -1).transformDirection(camera.matrixWorld);
	return { camera, corners, shape: { eye, forward, slope: Math.hypot(wide, tall) } };
}

describe("fitCascade", () => {
	const axes = lightAxes(SUN);
	const origin = { east: 0, north: 0 };

	it("covers all of the view between its two depths, whichever way that looks", () => {
		for (const [from, to] of [
			[0, 42],
			[38, 220],
		] as const) {
			for (let bearing = 0; bearing < 6.3; bearing += 0.7) {
				const { corners, shape } = view(new Vector3(0.3, 101.7, -0.4), bearing, 0.2);
				const fit = fitCascade(shape, from, to, axes, origin, PIXELS);
				for (const corner of [...corners(from), ...corners(to)]) {
					expect(Math.abs(corner.dot(axes.right) - fit.x)).toBeLessThanOrEqual(fit.radius);
					expect(Math.abs(corner.dot(axes.up) - fit.y)).toBeLessThanOrEqual(fit.radius);
					expect(Math.abs(corner.dot(axes.towards) - fit.z)).toBeLessThanOrEqual(fit.radius);
				}
			}
		}
	});

	it("is the same size however the viewer turns", () => {
		const sizes = [0, 1, 2, 3].map(
			(bearing) =>
				fitCascade(view(new Vector3(), bearing, bearing / 9).shape, 0, 42, axes, origin, PIXELS)
					.radius,
		);
		for (const size of sizes) expect(size).toBeCloseTo(sizes[0]!, 6);
	});

	it("moves over the ground by whole pixels, also when the scene's origin moves", () => {
		const bush = new Vector3(40_012.3, 95, -7_004.8);
		const places = new Set<string>();
		for (let step = 0; step < 60; step++) {
			const walked = new Vector3(40_000 + step * 0.037, 101.65, -7_000 - step * 0.021);
			// As the terrain does, the origin jumps to the nearest whole metre.
			const at = { east: Math.round(walked.x), north: Math.round(-walked.z) };
			const toScene = (place: Vector3) =>
				new Vector3(place.x - at.east, place.y, place.z + at.north);
			const { shape } = view(toScene(walked), step * 0.01, 0);
			const fit = fitCascade(shape, 0, 42, axes, at, PIXELS);
			const pixel = (2 * fit.radius) / PIXELS;
			const seen = toScene(bush);
			// Where in a pixel of the map it is, which has to stay the same.
			const within = [
				[axes.right, fit.x],
				[axes.up, fit.y],
			].map(([axis, middle]) => {
				const offset = (seen.dot(axis as Vector3) - (middle as number)) / pixel;
				return (offset - Math.floor(offset)).toFixed(3);
			});
			places.add(within.join());
		}
		expect(places.size).toBeLessThanOrEqual(2);
	});

	it("is no larger than it has to be", () => {
		expect(sliceBall(1.3, 0, 42)).toEqual({ depth: 42, radius: 42 * 1.3 });
		const narrow = sliceBall(0.2, 10, 20);
		expect(narrow.depth).toBeCloseTo(15.6, 6);
		expect(narrow.radius).toBeCloseTo(Math.hypot(4.4, 4), 6);
	});
});

/** `acesFilmicToneMapping` in three.js, which only comes as a shader. */
function toned(light: readonly number[]): number[] {
	const times = (rows: number[][], of: number[]) =>
		rows.map((row) => row.reduce((sum, each, n) => sum + each * of[n]!, 0));
	const exposed = light.map((each) => (each * DAYLIGHT.exposure) / 0.6);
	const into = times(
		[
			[0.59719, 0.35458, 0.04823],
			[0.076, 0.90834, 0.01566],
			[0.0284, 0.13383, 0.83777],
		],
		exposed,
	).map((v) => (v * (v + 0.0245786) - 0.000090537) / (v * (v * 0.983729 + 0.432951) + 0.238081));
	return times(
		[
			[1.60475, -0.53108, -0.07367],
			[-0.10208, 1.10813, -0.00605],
			[-0.00327, -0.07276, 1.07602],
		],
		into,
	).map((v) => Math.min(1, Math.max(0, v)));
}

const brightness = ([r, g, b]: readonly number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;

describe("DAYLIGHT", () => {
	const { sun, sky, elevation } = DAYLIGHT;
	const height = Math.sin((elevation * Math.PI) / 180);
	/** What level ground of a colour looks like in the sun and in open shade. */
	const level = (css: string) => {
		const own = new Color(css).toArray();
		const shade = own.map((each, n) => (each * sky[n]!) / Math.PI);
		const lit = own.map(
			(each, n) => shade[n]! + (each * sun.colour[n]! * sun.strength * height) / Math.PI,
		);
		return { sun: toned(lit), shade: toned(shade) };
	};

	it("has open shade a sixth to an eighth as bright as sunlight on a pale road", () => {
		// The tone curve makes more of the difference on anything darker.
		const road = level("#716f6b");
		const ratio = brightness(road.sun) / brightness(road.shade);
		expect(ratio).toBeGreaterThan(6);
		expect(ratio).toBeLessThan(8);
	});

	it("has shade that is bluer than sunlight", () => {
		const road = level(GROUND_COLOURS.tarmac!.colour);
		expect(road.shade[2]! / road.shade[0]!).toBeGreaterThan(1.2);
		expect(road.sun[2]! / road.sun[0]!).toBeLessThan(1);
	});

	it("has light beneath leaves that is green, and still much less than the sun's", () => {
		const [red, green, blue] = LEAF_LIGHT.colour;
		expect(green).toBeGreaterThan(red);
		expect(red).toBeGreaterThan(blue);
		// With the half of the sky's that is left there, against a fleck of sun on the same ground.
		const within = sky.map((each, n) => each * 0.5 + LEAF_LIGHT.colour[n]!);
		const fleck = within.map((each, n) => each + sun.colour[n]! * sun.strength * height);
		const ratio = brightness(fleck) / brightness(within);
		expect(ratio).toBeGreaterThan(2);
		expect(ratio).toBeLessThan(4);
		// In an avenue hardly any of it is added to open shade.
		const row = LEAF_LIGHT.colour.map((each) => each * LEAF_LIGHT.outside);
		expect(brightness(row)).toBeLessThan(brightness(sky) * 0.4);
	});

	it("neither burns out the palest ground nor crushes the darkest", () => {
		for (const [name, { colour }] of Object.entries(GROUND_COLOURS)) {
			const seen = level(colour);
			expect(Math.max(...seen.sun), name).toBeLessThan(0.95);
			expect(brightness(seen.shade), name).toBeGreaterThan(0.004);
		}
	});
});

describe("Daylight", () => {
	const origin = { originEast: 40_000, originNorth: 7_000 };

	it("puts the sun where it is told to, and keeps it there as shadows come and go", () => {
		const light = new Daylight();
		light.setSun(90, 30);
		light.setShadows(DETAIL_TIERS.high.shadows);
		const { x, y, z } = light.towardsSun.value;
		expect(x).toBeCloseTo(Math.cos(Math.PI / 6), 6);
		expect(y).toBeCloseTo(0.5, 6);
		expect(z).toBeCloseTo(0, 6);
		const suns = light.object.children.filter((each) => each.type === "SunLight");
		expect(suns).toHaveLength(1);
		expect(suns[0]!.position.toArray()).toEqual([x, y, z]);
		expect(suns[0]!.castShadow).toBe(true);
		expect(light.reach).toBe(220);
		light.setShadows(undefined);
		expect(light.object.children.some((each) => each.castShadow)).toBe(false);
		expect([light.reach, light.leavesReach]).toEqual([0, 0]);
	});

	it("wants the leaves of what casts into the nearest map, in view or behind the viewer", () => {
		const light = new Daylight();
		const { camera } = view(new Vector3(0, 100, 0), 0, 0);
		const tree = (x: number, z: number) => new Sphere(new Vector3(x, 110, z), 10);
		light.setShadows(DETAIL_TIERS.high.shadows);
		light.update(camera, origin);
		const towards = light.towardsSun.value;
		expect(light.wantsLeaves(tree(0, -20))).toBe(true);
		// Out of view, but between the sun and what is in view.
		const between = tree(towards.x * 40, -20 + towards.z * 40);
		const seen = new Frustum().setFromProjectionMatrix(
			new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
		);
		expect(seen.intersectsSphere(between)).toBe(false);
		expect(light.wantsLeaves(between)).toBe(true);
		expect(light.wantsLeaves(tree(0, -400))).toBe(false);
		// Flat pictures do for the lower level.
		light.setShadows(DETAIL_TIERS.low.shadows);
		light.update(camera, origin);
		expect(light.wantsLeaves(tree(0, -20))).toBe(false);
	});
});

describe("materials", () => {
	it("never go by three.js's camera, which is the sun's while shadows are drawn", () => {
		const directory = new URL("../src/rendering/", import.meta.url);
		const files = readdirSync(directory).filter((name) => name.endsWith(".ts"));
		expect(files.length).toBeGreaterThan(15);
		for (const name of files) {
			const code = readFileSync(new URL(name, directory), "utf8").replace(
				/\/\*[^]*?\*\/|\/\/.*/g,
				"",
			);
			expect(code, name).not.toMatch(/\bcameraPosition\b/);
		}
	});
});
