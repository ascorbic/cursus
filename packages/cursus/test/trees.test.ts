import { describe, expect, it } from "vite-plus/test";
import { TreeChunk } from "../src/data.ts";
import { DETAIL_TIERS } from "../src/rendering/detail-tiers.ts";
import { InlineJobRunner } from "../src/streaming.ts";
import { buildCanopy, CANOPY, LITTER, underCanopy } from "../src/streaming/canopy.ts";
import {
	buildTreeLayout,
	MODEL_COUNT,
	TREE_FORMS,
	treeForm,
	type TreeLayout,
	VARIANTS,
} from "../src/streaming/tree-forms.ts";
import {
	CARD_FADE,
	kept,
	MESH_SHARES,
	meshFor,
	meshReach,
	sprayGrowth,
	spraySize,
} from "../src/streaming/tree-levels.ts";
import { buildTreeModel, trianglesWithin } from "../src/streaming/tree-models.ts";
import { TreeSelection } from "../src/streaming/tree-selection.ts";
import { scatter } from "../src/streaming/scatter.ts";

const [UNKNOWN, BROADLEAVED, CONIFER, MIXED] = [0, 1, 2, 3];

/** A chunk of trees from east, north, height and crown radius in metres, and type. */
function chunkOf(rows: readonly (readonly number[])[]): TreeChunk {
	const trees = new TreeChunk(rows.length);
	for (const [k, [east, north, height, crown, type]] of rows.entries()) {
		trees.east[k] = east! * 100;
		trees.north[k] = north! * 100;
		trees.ground[k] = 10_000;
		trees.height[k] = height! * 100;
		trees.crown[k] = crown! * 100;
		trees.type[k] = type!;
	}
	return trees;
}

/** A wood of 1 ha with a tree in each cell of a layout, somewhere at random. */
function wood(count: number): TreeLayout {
	const side = Math.ceil(Math.sqrt(count));
	const rows = Array.from({ length: count }, (_, k) => [
		((k % side) + scatter(k, 1, 1)) * (100 / side),
		(Math.floor(k / side) + scatter(k, 2, 1)) * (100 / side),
		12 + 8 * scatter(k, 3, 1),
		3 + 3 * scatter(k, 4, 1),
		UNKNOWN,
	]);
	return buildTreeLayout({ trees: chunkOf(rows), east: 0, north: 0 })!;
}

const everything = () => true;

describe("treeForm", () => {
	it("follows a conifer's type, whatever its shape", () => {
		for (const [height, crown] of [
			[4, 2],
			[15, 7],
			[22, 3],
		] as const) {
			expect(treeForm(height, crown, CONIFER, 0.9)).toBe("conifer");
		}
	});

	it("goes by height and proportions otherwise", () => {
		for (const type of [UNKNOWN, BROADLEAVED]) {
			expect(treeForm(4, 2, type, 0.5)).toBe("thorn");
			expect(treeForm(6.5, 4, type, 0.5)).toBe("thorn");
			expect(treeForm(6.5, 1.5, type, 0.5)).toBe("tall");
			expect(treeForm(18, 7, type, 0.5)).toBe("broad");
			expect(treeForm(18, 3, type, 0.5)).toBe("tall");
			// A crown that was not measured.
			expect(treeForm(18, 0, type, 0.5)).toBe("broad");
		}
	});

	it("has both conifers and broadleaves in a mixed wood", () => {
		expect(treeForm(18, 7, MIXED, 0.1)).toBe("conifer");
		expect(treeForm(18, 7, MIXED, 0.9)).toBe("broad");
	});
});

describe("buildTreeLayout", () => {
	const rows = [
		[10, 20, 18, 7, UNKNOWN],
		[14, 22, 18, 7, UNKNOWN],
		[20, 30, 18, 7, UNKNOWN],
		[24, 31, 4, 3, UNKNOWN],
	];

	it("keeps each tree's place and measurements", () => {
		const { feet, shapes, count } = buildTreeLayout({ trees: chunkOf(rows), east: 0, north: 0 })!;
		expect(count).toBe(4);
		expect([...feet.subarray(0, 4)]).toEqual([10, 100, -20, 18]);
		expect(shapes[0]).toBe(7);
		for (let k = 0; k < count; k++) {
			expect(shapes[k * 4 + 2]).toBeGreaterThan(0);
			expect(shapes[k * 4 + 2]).toBeLessThan(feet[k * 4 + 3]! / 2);
			expect(shapes[k * 4 + 3]).toBeLessThan(MODEL_COUNT);
		}
		expect(Math.floor(shapes[3 * 4 + 3]! / VARIANTS)).toBe(TREE_FORMS.indexOf("thorn"));
	});

	it("varies with the place alone, whatever else is in the chunk and wherever its corner is", () => {
		const whole = buildTreeLayout({ trees: chunkOf(rows), east: 0, north: 0 })!;
		const alone = buildTreeLayout({ trees: chunkOf([rows[2]!]), east: 0, north: 0 })!;
		const shifted = buildTreeLayout({
			trees: chunkOf([[15, 20, 18, 7, UNKNOWN]]),
			east: 500,
			north: 1000,
		})!;
		for (const other of [alone, shifted]) {
			expect([...other.shapes]).toEqual([...whole.shapes.subarray(8, 12)]);
			expect([...other.looks]).toEqual([...whole.looks.subarray(8, 12)]);
		}
	});

	it("makes no two neighbours alike", () => {
		const { shapes, count } = wood(150);
		const own = new Set(Array.from({ length: count }, (_, k) => shapes[k * 4 + 3]));
		expect(own.size).toBe(count);
	});

	it("gives only thorns blossom, and only some of them", () => {
		const thorns = Array.from({ length: 400 }, (_, k) => [
			(k % 20) * 20,
			Math.floor(k / 20) * 20,
			4,
			2,
			0,
		]);
		const { looks } = buildTreeLayout({ trees: chunkOf(thorns), east: 0, north: 0 })!;
		const white = thorns.filter((_, k) => looks[k * 4 + 3]! > 128).length;
		expect(white).toBeGreaterThan(80);
		expect(white).toBeLessThan(360);
		const others = wood(100);
		for (let k = 0; k < others.count; k++) expect(others.looks[k * 4 + 3]).toBe(0);
	});

	it("gives nothing for an empty chunk", () => {
		expect(buildTreeLayout({ trees: new TreeChunk(0), east: 0, north: 0 })).toBeUndefined();
	});
});

describe("levels of detail", () => {
	const full = DETAIL_TIERS.high.trees.full;

	it("has everything close to, and steadily less further away", () => {
		expect(kept(0, full)).toBe(1);
		expect(kept(full, full)).toBe(1);
		for (let distance = full; distance < 300; distance++) {
			expect(kept(distance + 1, full)).toBeLessThanOrEqual(kept(distance, full));
			expect(sprayGrowth(kept(distance + 1, full))).toBeGreaterThanOrEqual(
				sprayGrowth(kept(distance, full)),
			);
		}
	});

	it("never changes the size of a spray suddenly", () => {
		for (const rank of [0.01, 0.1, 0.3, 0.7, 0.999]) {
			for (let distance = 1; distance < 300; distance += 0.1) {
				const [before, after] = [distance, distance + 0.1].map((d) =>
					spraySize(rank, kept(d, full)),
				);
				expect(Math.abs(after! - before!)).toBeLessThan(0.1);
			}
		}
	});

	it("leaves no spray that shows out of the mesh that is chosen", () => {
		for (let distance = 1; distance < 300; distance++) {
			const mesh = meshFor(distance, full);
			if (mesh === 0) continue;
			for (let rank = MESH_SHARES[mesh]! + 1e-6; rank <= 1; rank += 0.01) {
				expect(spraySize(rank, kept(distance, full))).toBe(0);
			}
		}
		expect(meshFor(0, full)).toBe(0);
		expect(meshFor(150, full)).toBe(MESH_SHARES.length - 1);
	});

	it("brings cards nearer when there are too many trees", () => {
		const distances = Array.from({ length: 1000 }, (_, k) => k / 5);
		expect(meshReach(distances, 200, 1000)).toBe(200);
		const reach = meshReach(distances, 200, 300);
		expect(reach).toBeLessThan(200);
		expect(reach).toBeGreaterThan(40);
		expect(distances.filter((distance) => distance < reach).length).toBeLessThanOrEqual(300);
		expect(meshReach(distances.toReversed(), 200, 300)).toBe(reach);
	});
});

describe("TreeSelection", () => {
	const { full, reach, count } = DETAIL_TIERS.high.trees;
	const options = { full, reach, most: count, seconds: Infinity };
	const chosen = (selection: TreeSelection) =>
		selection.batches.reduce((sum, batch) => sum + batch.count, 0);

	it("draws each tree in reach once", () => {
		const layout = wood(200);
		const selection = new TreeSelection();
		selection.update([{ layout, x: -50, z: 50 }], 101, options, everything);
		expect(chosen(selection)).toBe(200);
		expect(selection.reach).toBe(reach);
		// Seen from further away, by as many as are within the distance.
		selection.update([{ layout, x: 150, z: 50 }], 101, options, everything);
		const within = Array.from({ length: 200 }, (_, k) => k).filter(
			(k) => Math.hypot(layout.feet[k * 4]! + 150, 1, layout.feet[k * 4 + 2]! + 50) < reach,
		);
		expect(chosen(selection)).toBe(within.length);
		selection.update([{ layout, x: 1500, z: 50 }], 101, options, everything);
		expect(chosen(selection)).toBe(0);
	});

	it("draws no more than it may, however thick the wood, in a fixed number of draws", () => {
		const selection = new TreeSelection();
		const layout = wood(6000);
		for (const tier of [DETAIL_TIERS.low.trees, DETAIL_TIERS.high.trees]) {
			selection.update(
				[{ layout, x: -50, z: 50 }],
				101,
				{ full: tier.full, reach: tier.reach, most: tier.count, seconds: 0 },
				everything,
			);
			expect(chosen(selection)).toBeGreaterThan(0);
			expect(chosen(selection)).toBeLessThanOrEqual(tier.count);
		}
		expect(selection.batches).toHaveLength(MODEL_COUNT * MESH_SHARES.length);
	});

	it("gives the same whichever chunk loaded first", () => {
		const chunks = [
			{ layout: wood(4000), x: -100, z: 50 },
			{ layout: wood(3000), x: 0, z: 50 },
		];
		const [first, second] = [new TreeSelection(), new TreeSelection()];
		first.update(chunks, 101, options, everything);
		second.update(chunks.toReversed(), 101, options, everything);
		expect(second.reach).toBe(first.reach);
		expect(second.batches.map((batch) => batch.count)).toEqual(
			first.batches.map((batch) => batch.count),
		);
	});

	it("leaves out trees that are not in view", () => {
		const selection = new TreeSelection();
		const placed = { layout: wood(200), x: -50, z: 50 };
		selection.update([placed], 101, options, (x) => x > 0);
		expect(chosen(selection)).toBeLessThan(150);
		for (const { feet, count } of selection.batches) {
			for (let k = 0; k < count; k++) expect(feet[k * 4]).toBeGreaterThan(0);
		}
	});

	it("moves cards back out slowly", () => {
		const selection = new TreeSelection();
		selection.update([{ layout: wood(6000), x: -50, z: 50 }], 101, options, everything);
		const near = selection.reach;
		expect(near).toBeLessThan(reach);
		selection.update([], 101, { ...options, seconds: 0.1 }, everything);
		expect(selection.reach).toBeGreaterThan(near);
		expect(selection.reach).toBeLessThan(near + 10);
	});
});

describe("models", () => {
	it("fit the measurements that they are stretched to, and are the same every time", () => {
		for (const form of TREE_FORMS) {
			const model = buildTreeModel(form, 0, 300);
			expect(buildTreeModel(form, 0, 300)).toEqual(model);
			expect(buildTreeModel(form, 1, 300).centres).not.toEqual(model.centres);
			let [widest, highest] = [0, 0];
			for (let k = 0; k < model.centres.length; k += 3) {
				const [x, y, z] = [0, 1, 2].map((n) => model.centres[k + n]!);
				widest = Math.max(widest, Math.hypot(x!, z!));
				highest = Math.max(highest, y!);
			}
			expect(widest).toBeGreaterThan(0.8);
			expect(widest).toBeLessThan(1.35);
			expect(highest).toBeGreaterThan(0.75);
			expect(highest).toBeLessThanOrEqual(1);
		}
	});

	it("are in order of rank, so that a part of one is a simpler tree", () => {
		const model = buildTreeModel("broad", 0, 300);
		expect(model.ranks.toSorted()).toEqual(model.ranks);
		const counts = MESH_SHARES.map((share) => trianglesWithin(model, share));
		expect(counts[0]).toBe(model.index.length / 3);
		expect(counts[1]).toBeLessThan(counts[0]! * 0.65);
		expect(counts[2]).toBeLessThan(counts[1]!);
	});

	it("come with cards that have something in every picture and nothing at the sides", async () => {
		const kit = { sprays: 300, leafSize: 64, cell: 32 };
		const { cards, models } = await new InlineJobRunner().run("tree-kit", kit);
		const width = cards.cell * MODEL_COUNT;
		expect(models).toHaveLength(MODEL_COUNT);
		for (let row = 0; row < cards.looks.length / 4 / width / cards.cell; row++) {
			for (let column = 0; column < MODEL_COUNT; column++) {
				const alpha = (x: number, y: number) =>
					cards.looks[((row * cards.cell + y) * width + column * cards.cell + x) * 4 + 3]!;
				let filled = 0;
				for (let y = 0; y < cards.cell; y++) {
					for (let x = 0; x < cards.cell; x++) if (alpha(x, y) > 128) filled++;
					expect(alpha(0, y)).toBeLessThan(128);
				}
				expect(filled).toBeGreaterThan(cards.cell ** 2 * 0.15);
			}
		}
		expect(CARD_FADE).toBeLessThan(1);
	});
});

describe("canopy", () => {
	it("is closed under crowns and open away from them, in whatever order they come", () => {
		const crowns = new Float32Array([10, 10, 4, 14, 10, 4]);
		const closed = buildCanopy(crowns, 32);
		const at = (x: number, y: number) => closed[y * 32 + x]!;
		expect(at(10, 10)).toBeGreaterThan(0.6);
		expect(at(12, 10)).toBeGreaterThan(at(8, 10));
		expect(at(25, 25)).toBe(0);
		expect(Math.max(...closed)).toBeLessThan(1);
		const other = buildCanopy(new Float32Array([14, 10, 4, 10, 10, 4]), 32);
		for (const [k, value] of other.entries()) expect(value).toBeCloseTo(closed[k]!, 5);
	});

	it("darkens the ground, and turns it to dead leaves only where it is closed", () => {
		const grass = [0.2, 0.3, 0.1];
		const open = [...grass];
		underCanopy(open, 0);
		expect(open).toEqual(grass);
		const wood = [...grass];
		underCanopy(wood, 1);
		expect(wood[1]).toBeLessThan(grass[1]!);
		expect(wood[0]! / wood[1]!).toBeGreaterThan(1);
		expect(wood[0]).toBeGreaterThan(LITTER[0] * (1 - CANOPY.dark) * 0.9);
	});
});
