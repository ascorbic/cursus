import { describe, expect, it } from "vite-plus/test";
import { CARDS, PICTURED_MODELS } from "../src/rendering/pictured-plants.ts";
import { PICTURED } from "../src/streaming/cover-rules.ts";
import { buildPlantPictures, PLANT_PICTURES } from "../src/streaming/plant-pictures.ts";
import { spreadLevels } from "../src/streaming/water-levels.ts";

const SIZE = 128;

describe("plants with pictures", () => {
	const pixels = buildPlantPictures(SIZE);
	const picture = (name: (typeof PLANT_PICTURES)[number]) => {
		const bytes = SIZE * SIZE * 4;
		const from = PLANT_PICTURES.indexOf(name) * bytes;
		return pixels.subarray(from, from + bytes);
	};
	/** Mean red, green and blue of what is there between two rows, as shares of the height, and how much is. */
	const between = (name: (typeof PLANT_PICTURES)[number], low: number, high: number) => {
		const [of, sum] = [picture(name), [0, 0, 0]];
		let count = 0;
		const [from, to] = [Math.floor(low * SIZE), Math.floor(high * SIZE)];
		for (let k = from * SIZE * 4; k < to * SIZE * 4; k += 4) {
			if (of[k + 3] === 0) continue;
			count++;
			for (let n = 0; n < 3; n++) sum[n]! += of[k + n]!;
		}
		return { colour: sum.map((each) => each / count), there: count / ((to - from) * SIZE) };
	};

	it("have rape yellow at the top and green below", () => {
		const [top, foot] = [between("rapeSide", 0.8, 0.95), between("rapeSide", 0.2, 0.45)];
		expect(top.colour[0]! / top.colour[2]!).toBeGreaterThan(3);
		expect(foot.colour[1]!).toBeGreaterThan(foot.colour[0]!);
		expect(top.there).toBeGreaterThan(0.35);
	});

	it("have cow parsley with white heads and much of the picture open", () => {
		const { colour } = between("umbel", 0, 1);
		expect(Math.min(...colour)).toBeGreaterThan(130);
		expect(between("parsleySide", 0, 1).there).toBeLessThan(0.5);
	});

	it("keep the edges of each picture clear, so that none has a straight side", () => {
		for (const name of PLANT_PICTURES) {
			const of = picture(name);
			for (let k = 0; k < SIZE; k++) {
				expect(of[(k * SIZE + SIZE - 1) * 4 + 3], name).toBe(0);
				expect(of[((SIZE - 1) * SIZE + k) * 4 + 3], name).toBe(0);
			}
		}
	});

	it("each have as many cards as there are, and one that stands up in the half that goes far", () => {
		for (const plant of PICTURED) {
			const cards = PICTURED_MODELS[plant]();
			expect(cards, plant).toHaveLength(CARDS);
			expect(cards.slice(0, CARDS / 2).some(({ up }) => up[1] > 0.4)).toBe(true);
		}
	});
});

describe("levels of water", () => {
	it("reach as far as a bank does, from the nearest", () => {
		const levels = spreadLevels(new Float32Array([2, 2, 90, 9, 2, 91]), 16, 2, 1);
		const at = (x: number, y: number) => levels[(y + 2) * 16 + x + 2]!;
		expect(at(2, 2)).toBe(90);
		expect(at(4, 2)).toBe(90);
		expect(at(7, 2)).toBe(91);
		expect(at(2, 6)).toBeNaN();
	});
});
