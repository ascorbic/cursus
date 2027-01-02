import { Vector3 } from "three/webgpu";
import { describe, expect, it } from "vite-plus/test";
import {
	BILLOWS,
	buildBillows,
	buildCloudField,
	buildCloudShade,
	CLOUD_LAYER,
	coverOf,
	sampleField,
	slantOf,
} from "../src/rendering/cloud-field.ts";
import { movedSince } from "../src/rendering/cloud-picture.ts";
import { CloudShade, driftAfter } from "../src/rendering/cloud-shade.ts";
import { HAZE, hazeBetween } from "../src/rendering/haze.ts";
import { buildSkyTable, SKY_TABLE, skyPlace } from "../src/rendering/sky-colours.ts";
import { WIND } from "../src/rendering/wind.ts";

const towards = (bearing: number, elevation: number) => {
	const [around, up] = [(bearing * Math.PI) / 180, (elevation * Math.PI) / 180];
	return new Vector3(
		Math.sin(around) * Math.cos(up),
		Math.sin(up),
		-Math.cos(around) * Math.cos(up),
	);
};

describe("buildCloudField", () => {
	const fair = buildCloudField("fair");

	it("is the same every time", () => {
		expect(buildCloudField("fair")).toEqual(fair);
		expect(buildBillows()).toEqual(buildBillows());
	});

	it("has more cloud for each cover, and none when clear", () => {
		expect(coverOf(buildCloudField("clear"))).toBe(0);
		expect(coverOf(fair)).toBeGreaterThan(0.2);
		expect(coverOf(fair)).toBeLessThan(0.45);
		expect(coverOf(buildCloudField("cloudy"))).toBeGreaterThan(0.6);
	});

	it("has clouds no thicker than their layer", () => {
		for (const thick of fair) expect(thick >= 0 && thick < 1).toBe(true);
	});

	it("repeats without a seam, and so do the billows in it", () => {
		const { across } = CLOUD_LAYER;
		for (let n = 0; n < 50; n++) {
			const north = n * 397;
			expect(sampleField(fair, across + 12, north)).toBeCloseTo(sampleField(fair, 12, north), 6);
			expect(sampleField(fair, -0.01, north)).toBeCloseTo(sampleField(fair, 0.01, north), 2);
		}
		expect(Number.isInteger(Math.round((across / BILLOWS.across) * 1e6) / 1e6)).toBe(true);
	});
});

describe("the clouds' drift", () => {
	it("goes the way that the wind blows, evenly", () => {
		const [east, north] = driftAfter(30);
		expect(Math.hypot(east, north)).toBeCloseTo(30 * WIND.speed, 6);
		expect(Math.atan2(north, east)).toBeCloseTo(Math.atan2(WIND.north, WIND.east), 6);
	});

	it("is continuous in time, and does not depend on where the scene's origin is", () => {
		const clouds = new CloudShade();
		const { across } = CLOUD_LAYER;
		const apart = (a: number, b: number) => Math.abs(((a - b + 1.5) % 1) - 0.5) * across;
		for (let seconds = 0; seconds < 20_000; seconds += 617) {
			const now = clouds.shiftAt(seconds, 20_000, 9000);
			const next = clouds.shiftAt(seconds + 1 / 60, 20_000, 9000);
			expect(apart(now.x, next.x)).toBeLessThan(WIND.speed / 50);
			expect(apart(now.y, next.y)).toBeLessThan(WIND.speed / 50);
			const elsewhere = clouds.shiftAt(seconds, 20_700, 9000);
			expect(apart(elsewhere.x, now.x + 700 / across)).toBeLessThan(0.01);
		}
	});

	it("moves a picture against the viewer and with the wind", () => {
		const from = { easting: 1000, northing: 2000, height: 100, seconds: 10 };
		const [east, north] = driftAfter(2);
		// A cloud that was ahead of the viewer, and the same one seen again later from elsewhere.
		const cloud = new Vector3(3000, 1300, -5000);
		const now = { easting: 1040, northing: 2010, height: 130, seconds: 12 };
		const then = cloud.clone().sub(new Vector3(from.easting, from.height, -from.northing));
		const seen = new Vector3(cloud.x + east, cloud.y, cloud.z - north).sub(
			new Vector3(now.easting, now.height, -now.northing),
		);
		expect(seen.add(movedSince(from, now)).distanceTo(then)).toBeCloseTo(0, 6);
	});
});

describe("a cloud and its shadow", () => {
	const field = buildCloudField("fair");

	/** Whether a ray from a place on the ground to the sun meets cloud, and how much of it, in metres. */
	function metresOfCloud(east: number, north: number, ground: number, sun: Vector3): number {
		let through = 0;
		const step = 10;
		for (
			let height = CLOUD_LAYER.base;
			height < CLOUD_LAYER.base + CLOUD_LAYER.depth;
			height += step
		) {
			const along = (height - ground) / sun.y;
			const thick = sampleField(field, east + sun.x * along, north - sun.z * along);
			if (thick * CLOUD_LAYER.depth > height - CLOUD_LAYER.base) through += step / sun.y;
		}
		return through;
	}

	it.each([
		[245, 35],
		[180, 60],
		[95, 20],
		[300, 12],
		[10, 80],
	])("line up with the sun at bearing %i and elevation %i", (bearing, elevation) => {
		const sun = towards(bearing, elevation);
		const slant = slantOf(sun);
		const shade = buildCloudShade(field, slant);
		const ground = 120;
		let [dark, light] = [0, 0];
		for (let n = 0; n < 1500; n++) {
			const east = (n * 1237.3) % CLOUD_LAYER.across;
			const north = (n * 7411.9) % CLOUD_LAYER.across;
			const rise = CLOUD_LAYER.base - ground;
			// As `CloudShade.sunlight` looks it up.
			const lost = sampleField(shade, east + slant[0] * rise, north + slant[1] * rise);
			const through = metresOfCloud(east, north, ground, sun);
			// Well inside a cloud and well clear of it; edges are soft.
			if (through > 500 && lost > 0.6) dark++;
			if (through > 500 && lost <= 0.6) light -= 1e6;
			if (lost < 0.01) {
				expect(through).toBeLessThan(150);
				light++;
			}
		}
		expect(dark).toBeGreaterThan(10);
		expect(light).toBeGreaterThan(100);
	});
});

describe("hazeBetween", () => {
	const density = HAZE.density;

	it("only grows with distance, and there is none near the viewer", () => {
		for (const to of [20, 102, 400]) {
			let before = 0;
			for (let distance = 0; distance < 40_000; distance += 250) {
				const now = hazeBetween(density, 102, to, distance);
				expect(now).toBeGreaterThanOrEqual(before);
				before = now;
			}
		}
		expect(hazeBetween(density, 102, 101, HAZE.from)).toBe(0);
		// Hardly any in the middle distance.
		expect(1 - Math.exp(-hazeBetween(density, 102, 101, 700))).toBeLessThan(0.07);
	});

	it("leaves land clearer from above than along the ground", () => {
		const along = hazeBetween(density, 102, 100, 5000);
		const down = hazeBetween(density, 1100, 100, 5000);
		expect(down).toBeLessThan(along * 0.65);
		expect(hazeBetween(density, 10_000, 100, 10_000)).toBeLessThan(0.12);
	});

	it("is the same both ways, and even where the ray is level", () => {
		expect(hazeBetween(density, 100, 600, 3000)).toBeCloseTo(
			hazeBetween(density, 600, 100, 3000),
			9,
		);
		const level = hazeBetween(density, 300, 300, 3000);
		expect(hazeBetween(density, 300, 300.8, 3000)).toBeCloseTo(level, 3);
	});
});

describe("buildSkyTable", () => {
	const sun = Math.sin((35 * Math.PI) / 180);
	const table = buildSkyTable(sun);
	const at = (elevation: number, around: number): [number, number, number] => {
		const [u, v] = skyPlace(
			Math.sin((elevation * Math.PI) / 180),
			Math.cos((around * Math.PI) / 180),
		);
		const column = Math.round(u * (SKY_TABLE.around - 1));
		const n = (Math.round(v * (SKY_TABLE.up - 1)) * SKY_TABLE.around + column) * 4;
		return [table[n]!, table[n + 1]!, table[n + 2]!];
	};
	const sum = (colour: readonly number[]) => colour.reduce((a, b) => a + b);

	it("is a deep blue overhead, and paler and brighter at the horizon", () => {
		const [red, , blue] = at(85, 120);
		expect(blue / red).toBeGreaterThan(3);
		const [r, , b] = at(1, 120);
		expect(b / r).toBeLessThan(1.6);
		expect(sum(at(1, 120))).toBeGreaterThan(2 * sum(at(85, 120)));
	});

	it("gets brighter and whiter all the way to the sun", () => {
		const towardsIt = [90, 60, 40, 25, 10, 0].map((around) => at(35, around));
		for (const [n, colour] of towardsIt.entries()) {
			if (n === 0) continue;
			const before = towardsIt[n - 1]!;
			expect(sum(colour)).toBeGreaterThan(sum(before));
			expect(colour[2] / colour[0]).toBeLessThan(before[2] / before[0]);
		}
	});

	it("is warmer at the horizon when the sun is low", () => {
		const low = buildSkyTable(Math.sin((3 * Math.PI) / 180));
		expect(low[2]! / low[0]!).toBeLessThan(table[2]! / table[0]!);
		for (const each of low) expect(Number.isFinite(each) && each >= 0).toBe(true);
	});
});
