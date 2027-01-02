import { describe, expect, it } from "vite-plus/test";
import { wearGround, wornAround } from "../src/streaming/gateways.ts";
import { thing } from "./thing-record.ts";

const grid = {
	size: 1024,
	toEasting: (x: number) => x * 1024,
	toNorthing: (y: number) => y * 1024,
};
const loaded = (...things: ReturnType<typeof thing>[]) =>
	({ loaded: new Set([{ x: 0, y: 0, data: { records: { things } } }]), grid }) as never;

const GRASS = 7;
const PATH = 4;
const TARMAC = 2;

function wear(facing: number, codes = new Uint8Array(40 * 40).fill(GRASS), from = 0) {
	const gate = thing({ class: "gate", e: 2000, n: 2000, facing, attrs: { width: 360 } });
	const places = wornAround(loaded(gate), from, from, 40);
	const bare = new Float32Array(codes.length);
	const options = { size: 40, spacing: 1, path: PATH, grows: (code: number) => code !== TARMAC };
	return { worn: wearGround(codes, places, options, bare), bare, codes };
}

describe("worn gateways", () => {
	it("are bare across the gate and on both sides of it", () => {
		const { worn, bare, codes } = wear(900);
		expect(worn[20 * 40 + 20]).toBe(PATH);
		expect([worn[21 * 40 + 20], worn[19 * 40 + 20]]).toEqual([PATH, PATH]);
		expect([worn[20 * 40 + 23], worn[24 * 40 + 20], worn[0]]).toEqual([GRASS, GRASS, GRASS]);
		for (const [k, code] of worn.entries()) expect(bare[k]).toBe(code === PATH ? 1 : 0);
		// What came in is as it was.
		expect(codes.every((code) => code === GRASS)).toBe(true);
	});

	it("are the same wherever the viewer's square starts", () => {
		const at = (from: number) => {
			const { worn } = wear(300, undefined, from);
			return [...worn.keys()]
				.filter((k) => worn[k] === PATH)
				.map((k) => [(k % 40) + from, Math.floor(k / 40) + from]);
		};
		expect(at(8)).toEqual(at(0));
		expect(at(0).length).toBeGreaterThan(5);
	});

	it("leave hard ground alone, and there are none on a road", () => {
		const { worn } = wear(900, new Uint8Array(40 * 40).fill(TARMAC));
		expect(worn.every((code) => code === TARMAC)).toBe(true);
		const road = thing({ class: "gate", attrs: { width: 360, through: "road" } });
		expect(wornAround(loaded(road), 0, 0, 40)).toBeUndefined();
	});
});
