import { describe, expect, it } from "vite-plus/test";
import { decodeTrees, TreeChunk, type TreeKinds } from "../src/data.ts";
import { DETAIL_TIERS } from "../src/rendering/detail-tiers.ts";
import { InlineJobRunner } from "../src/streaming.ts";
import { buildCanopy, LITTER, underCanopy } from "../src/streaming/canopy.ts";
import {
	blossomOf,
	buildTreeLayout,
	clumpOf,
	MODEL_COUNT,
	TREE_FORMS,
	TREE_MODELS,
	treeForm,
	type TreeLayout,
} from "../src/streaming/tree-forms.ts";
import { buildTreeInstances } from "../src/streaming/tree-instances.ts";
import {
	CARD_FADE,
	FOLIAGE,
	foliageOf,
	kept,
	LARGEST_SPRAY,
	MESH_SHARES,
	meshFor,
	meshReach,
	sprayGrowth,
	SPRAYS,
	spraySize,
} from "../src/streaming/tree-levels.ts";
import { CONIFERS, GENUS_LOOKS } from "../src/streaming/tree-kinds.ts";
import { BARK_NAMES, BARKS, barkOf, ivyOf } from "../src/streaming/tree-barks.ts";
import {
	BARK_LAYER,
	buildTreeModel,
	growTree,
	IVY_LAYER,
	IVY_SPRAY_LAYER,
	tipsOf,
} from "../src/streaming/tree-models.ts";
import { buildLeafTextures, LEAF_LAYERS } from "../src/streaming/tree-textures.ts";
import { TreeSelection } from "../src/streaming/tree-selection.ts";
import { cutBack, type RoadPiece, roadPieces, standClear } from "../src/streaming/roadside.ts";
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

/**
 * How many of the 49,790 trees of six tiles that are not conifers have each height, down,
 * and crown radius, across. Both are the middles of ranges, in metres.
 */
const MEASURED = {
	heights: [3.5, 4.5, 5.5, 6.75, 8.25, 10.5, 14.0, 18.0, 23.0],
	crowns: [1.75, 2.25, 2.75, 3.5, 4.5, 5.5, 6.75, 7.8],
	counts: [
		[1954, 524, 791, 633, 355, 202, 194, 118],
		[1159, 471, 931, 784, 536, 286, 289, 247],
		[641, 332, 749, 821, 555, 351, 314, 241],
		[500, 335, 869, 1197, 889, 465, 439, 315],
		[182, 192, 718, 1122, 886, 423, 296, 167],
		[151, 161, 741, 2148, 2131, 1104, 665, 219],
		[87, 116, 535, 1830, 2779, 1889, 1571, 655],
		[36, 40, 222, 1037, 1887, 1570, 1740, 1137],
		[12, 12, 37, 195, 478, 452, 696, 789],
	],
} as const;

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
			expect(treeForm(6.5, 4, type, 0.5)).toBe("open");
			expect(treeForm(11, 7, type, 0.5)).toBe("open");
			expect(treeForm(6.5, 1.5, type, 0.5)).toBe("tall");
			expect(treeForm(18, 7, type, 0.5)).toBe("broad");
			expect(treeForm(18, 3, type, 0.5)).toBe("tall");
			// A crown that was not measured.
			expect(treeForm(18, 0, type, 0.5)).toBe("broad");
		}
	});

	it("keeps thorns to the size of one, and calls nothing wide narrow or the reverse", () => {
		for (let height = 3; height < 30; height += 0.25) {
			for (let crown = 1.5; crown <= 8; crown += 0.25) {
				for (const chance of [0, 0.5, 1]) {
					const form = treeForm(height, crown, UNKNOWN, chance);
					if (form === "thorn") {
						expect(height).toBeLessThan(5);
						expect(height < 4 || crown <= 4).toBe(true);
					}
					if (form === "tall") expect(crown / height).toBeLessThan(0.33);
				}
			}
		}
	});

	it("fits real trees without pulling many far from the proportions of a model", () => {
		let [all, near, far, thorns] = [0, 0, 0, 0];
		for (const [row, counts] of MEASURED.counts.entries()) {
			for (const [column, count] of counts.entries()) {
				const [height, crown] = [MEASURED.heights[row]!, MEASURED.crowns[column]!];
				const form = treeForm(height, crown, UNKNOWN, 0.5);
				const stretch = height / crown / FOLIAGE[form].proportion;
				all += count;
				if (stretch > 0.5 && stretch < 2) near += count;
				if (stretch < 0.3 || stretch > 3) far += count;
				if (form === "thorn") thorns += count;
			}
		}
		expect(near / all).toBeGreaterThan(0.93);
		expect(far / all).toBeLessThan(0.01);
		expect(thorns / all).toBeGreaterThan(0.1);
		expect(thorns / all).toBeLessThan(0.25);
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
		expect(TREE_MODELS[Math.floor(shapes[3 * 4 + 3]!)]).toBe("thorn");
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
		const amounts = thorns.map((_, k) => looks[k * 4 + 3]! / 255);
		const share = (from: number, to: number) =>
			amounts.filter((amount) => amount >= from && amount < to).length / amounts.length;
		expect(share(0, 0.05)).toBeGreaterThan(0.15);
		expect(share(0.05, 0.4)).toBeGreaterThan(0.35);
		expect(share(0.4, 1)).toBeGreaterThan(0.05);
		expect(share(0.4, 1)).toBeLessThan(0.35);
		expect(Math.max(...amounts)).toBeLessThan(0.85);
		expect(blossomOf(7, 1, 1)).toBeLessThan(blossomOf(2, 1, 1) / 2);
		const others = wood(100);
		for (let k = 0; k < others.count; k++) expect(others.looks[k * 4 + 3]).toBe(0);
	});

	it("draws a low crown that is too wide for one tree as several bushes inside its outline", () => {
		const random = (salt: number) => scatter(7, 9, salt);
		for (const [height, crown] of [
			[3, 8],
			[5, 7.5],
			[6.5, 7.9],
		] as const) {
			const bushes = clumpOf(height, crown, random)!;
			expect(bushes.length).toBeGreaterThanOrEqual(3);
			expect(Math.max(...bushes.map((bush) => bush.height))).toBe(height);
			const reaches = bushes.map(({ east, north, crown: own }) => Math.hypot(east, north) + own);
			expect(Math.max(...reaches)).toBeCloseTo(crown, 5);
			// Most of the circle that was measured is under one or another.
			let [under, all] = [0, 0];
			for (let x = -crown; x <= crown; x += 0.25) {
				for (let y = -crown; y <= crown; y += 0.25) {
					if (Math.hypot(x, y) > crown) continue;
					all++;
					if (bushes.some((each) => Math.hypot(x - each.east, y - each.north) < each.crown)) {
						under++;
					}
				}
			}
			expect(under / all).toBeGreaterThan(0.7);
		}
		expect(clumpOf(18, 7, random)).toBeUndefined();
		expect(clumpOf(4, 3, random)).toBeUndefined();
		expect(clumpOf(9, 12, random)).toBeUndefined();
		const wide = chunkOf([
			[50, 50, 4, 8, UNKNOWN],
			[80, 50, 4, 8, CONIFER],
			[20, 50, 15, 5, UNKNOWN],
		]);
		const { count, shapes, feet } = buildTreeLayout({ trees: wide, east: 0, north: 0 })!;
		const forms = Array.from(
			{ length: count },
			(_, k) => TREE_MODELS[Math.floor(shapes[k * 4 + 3]!)],
		);
		expect(["conifer", "pine"]).toContain(forms.at(-2));
		expect(forms.at(-1)).toBe("broad");
		expect(new Set(forms.slice(0, -2))).toEqual(new Set(["thorn"]));
		expect(new Set(forms.slice(0, -2).map((_, k) => feet[k * 4])).size).toBe(count - 2);
	});

	it("has stands of pine and of spruce among conifers of no known genus, and leaves of several sorts", () => {
		const rows = (type: number) =>
			Array.from({ length: 900 }, (_, k) => [(k % 30) * 30, Math.floor(k / 30) * 30, 16, 5, type]);
		const layout = (type: number) =>
			buildTreeLayout({ trees: chunkOf(rows(type)), east: 0, north: 0 })!;
		const { shapes } = layout(CONIFER);
		const pine = Array.from({ length: 900 }, (_, k) =>
			TREE_MODELS[Math.floor(shapes[k * 4 + 3]!)] === "pine" ? 1 : 0,
		);
		const share = pine.reduce<number>((sum, each) => sum + each, 0) / 900;
		expect(share).toBeGreaterThan(0.3);
		expect(share).toBeLessThan(0.85);
		// The next one along is nearly always the same.
		const same = pine.filter((each, k) => k % 30 > 0 && each === pine[k - 1]).length;
		expect(same / 870).toBeGreaterThan(0.85);
		// Red against green, which tells oak from sycamore.
		const { looks } = layout(BROADLEAVED);
		const hues = Array.from({ length: 900 }, (_, k) => looks[k * 4]! / looks[k * 4 + 1]!);
		expect(Math.max(...hues) - Math.min(...hues)).toBeGreaterThan(0.2);
	});

	it("gives nothing for an empty chunk", () => {
		expect(buildTreeLayout({ trees: new TreeChunk(0), east: 0, north: 0 })).toBeUndefined();
	});
});

describe("trees beside a road", () => {
	/** From west to east along 50 m north, 7 m wide. */
	const way = (more: object = {}) =>
		({
			class: "way.road.major",
			line: [
				[0, 5_000, 0],
				[10_000, 5_000, 0],
			],
			width: 700,
			sidewalk: "left",
			ground: "tarmac",
			speedLimit: null,
			highway: "primary",
			tunnel: false,
			...more,
		}) as never;
	const roads = roadPieces([way()]);

	it("stand clear of it, and of a pavement where there is one", () => {
		// The pavement is to the north, 1.7 m wide.
		expect(standClear(roads, 40, 54)).toEqual([40, expect.closeTo(50 + 3.5 + 1.7 + 0.5, 6)]);
		expect(standClear(roads, 40, 46)).toEqual([40, expect.closeTo(50 - 3.5 - 0.5, 6)]);
		for (const north of [57, 43]) expect(standClear(roads, 40, north)).toEqual([40, north]);
		// In the middle of it is too far to move.
		expect(standClear(roads, 40, 50.5)).toEqual([40, 50.5]);
		// Only roads do this, and not those in a tunnel.
		expect(roadPieces([way({ tunnel: true })])).toEqual([]);
		// Somebody on a path has room to go by, and no more.
		const path = roadPieces([way({ class: "way.path", width: 150 })]);
		expect(standClear(path, 40, 50.3)).toEqual([40, expect.closeTo(50 + 0.6 + 0.5, 6)]);
	});

	it("are cut back to let lorries by, high up if they are tall and at the edge if not", () => {
		const over = (height: number, crown: number, pieces: RoadPiece[] = roads) =>
			cutBack(pieces, 40, 55.5, height, crown);
		expect(over(16, 6)).toEqual({ crown: 6, lowest: 5.2 });
		expect(over(8, 6).lowest).toBeCloseTo(4.64, 6);
		expect(over(5, 4)).toEqual({ crown: expect.closeTo(2.2, 6), lowest: 0 });
		expect(over(16, 1.5)).toEqual({ crown: 1.5, lowest: 0 });
		expect(over(16, 6, roadPieces([way({ class: "way.road.service" })])).lowest).toBe(0);
	});

	it("reach the layout, and nothing else about a tree changes", () => {
		const rows = [
			[40, 54, 16, 6, UNKNOWN],
			[40, 80, 16, 6, UNKNOWN],
		];
		const input = { trees: chunkOf(rows), east: 0, north: 0 };
		const [before, after] = [buildTreeLayout(input)!, buildTreeLayout({ ...input, roads })!];
		expect(after.feet[2]).toBeCloseTo(-55.7, 4);
		expect(after.shapes[2]).toBeCloseTo(5.2, 4);
		expect(after.shapes[3]).toBe(before.shapes[3]);
		expect([...after.looks]).toEqual([...before.looks]);
		expect([...after.feet.subarray(4)]).toEqual([...before.feet.subarray(4)]);
		expect([...after.shapes.subarray(4)]).toEqual([...before.shapes.subarray(4)]);
	});
});

describe("foliageOf", () => {
	it("gives a larger tree more leaves and not larger ones", () => {
		for (const form of TREE_FORMS) {
			const { spray } = FOLIAGE[form];
			let before = 0;
			for (let size = 1; size <= 8; size += 0.25) {
				const tree = foliageOf(form, size * FOLIAGE[form].proportion, size);
				expect(tree.share).toBeGreaterThanOrEqual(before);
				expect(tree.share).toBeLessThanOrEqual(1);
				expect(tree.spray).toBeLessThanOrEqual(LARGEST_SPRAY);
				if (tree.share < 1) expect(tree.spray).toBeCloseTo(spray, 5);
				before = tree.share;
			}
		}
		expect(foliageOf("thorn", 3.6, 1.9).spray).toBeLessThan(0.3);
	});

	it("never has so many that a tree costs much more than another", () => {
		for (const form of new Set(TREE_MODELS)) {
			const model = buildTreeModel(form, 0, SPRAYS);
			expect(model.centres.length / 3).toBeLessThan(2 ** 16);
			const triangles = (share: (typeof MESH_SHARES)[number]) =>
				model.meshes[MESH_SHARES.indexOf(share)]!.count / 3;
			expect(triangles(1)).toBeLessThan(5500);
			expect(triangles(0.4)).toBeLessThan(2400);
			expect(triangles(0.1)).toBeLessThan(900);
		}
	});
});

describe("kinds of tree", () => {
	const sure = { habitConfidence: "inferred", genusConfidence: "conjectural" };
	const named = Object.keys(GENUS_LOOKS);
	const EVERGREEN = 1;
	const DECIDUOUS = 2;
	const UNHEARD_OF = 3;
	const kinds: TreeKinds = {
		[EVERGREEN]: { habit: "evergreen", habitConfidence: "inferred" },
		[DECIDUOUS]: { habit: "deciduous", habitConfidence: "inferred" },
		[UNHEARD_OF]: { ...sure, habit: "evergreen", genus: "monkey_puzzle" },
		...Object.fromEntries(
			named.map((genus, k) => [10 + k, { ...sure, habit: "deciduous" as const, genus }]),
		),
	};
	const code = (genus: string) => 10 + named.indexOf(genus);

	/** The form and looks of one tree of 18 m with a wide crown, unless it is given another size. */
	function draw(kind: number, type: number, table: TreeKinds | null = kinds, size = [18, 7]) {
		const trees = chunkOf([[10, 20, ...size, type]]);
		trees.kind[0] = kind;
		const { shapes, looks } = buildTreeLayout({
			trees,
			kinds: table ?? undefined,
			east: 0,
			north: 0,
		})!;
		const form = TREE_MODELS[Math.floor(shapes[3]!)];
		return { form, base: shapes[2]!, looks: [...looks], shapes: [...shapes] };
	}

	it("gives a tree the form of its genus, whatever the inventory calls its wood", () => {
		for (const type of [UNKNOWN, BROADLEAVED, CONIFER, MIXED]) {
			for (const [genus, form] of [
				["beech", "broad"],
				["oak", "broad"],
				["ash", "tall"],
				["maple", "tall"],
				["larch", "larch"],
				["pine", "pine"],
				["spruce", "conifer"],
				["hawthorn", "thorn"],
				["blackthorn", "thorn"],
			] as const) {
				expect(draw(code(genus), type).form).toBe(form);
			}
		}
	});

	it("tells genera of one form apart", () => {
		const light = (genus: string) => {
			const [red, green, blue] = draw(code(genus), CONIFER).looks;
			return red! + green! + blue!;
		};
		expect(light("larch")).toBeGreaterThan(light("pine") * 1.4);
		expect(light("beech")).toBeGreaterThan(light("oak"));
		expect(draw(code("pine"), CONIFER).base).toBeGreaterThan(
			draw(code("spruce"), CONIFER).base * 3,
		);
	});

	it("goes by the habit where there is no genus that it knows", () => {
		for (const kind of [EVERGREEN, UNHEARD_OF]) {
			expect(draw(kind, BROADLEAVED)).toEqual(draw(0, CONIFER));
		}
		expect(draw(DECIDUOUS, CONIFER)).toEqual(draw(0, BROADLEAVED));
	});

	it("draws a tree as before if nothing more is said of it", () => {
		for (const type of [UNKNOWN, BROADLEAVED, CONIFER, MIXED]) {
			const before = draw(0, type, null);
			expect(draw(0, type)).toEqual(before);
			// Neither a world without a table, nor one without this code, says anything.
			expect(draw(code("pine"), type, null)).toEqual(before);
			expect(draw(200, type)).toEqual(before);
		}
	});

	it("gives blossom to hawthorn and blackthorn, and to no other genus", () => {
		const places = Array.from({ length: 200 }, (_, k) => [(k % 20) * 20, k * 2, 4, 2, UNKNOWN]);
		const white = (genus: string) => {
			const trees = chunkOf(places);
			trees.kind.fill(code(genus));
			const { looks } = buildTreeLayout({ trees, kinds, east: 0, north: 0 })!;
			return places.filter((_, k) => looks[k * 4 + 3]! > 0).length;
		};
		for (const genus of named) {
			if (genus === "hawthorn" || genus === "blackthorn") {
				expect(white(genus)).toBeGreaterThan(0);
			} else {
				expect(white(genus)).toBe(0);
			}
		}
	});

	it("draws the plain trees of low detail in the same way", () => {
		const trees = chunkOf([
			[0, 0, 15, 4, CONIFER],
			[9, 9, 15, 4, BROADLEAVED],
			[18, 9, 15, 4, CONIFER],
		]);
		trees.kind.set([code("beech"), code("larch"), 0]);
		const conifers = ({ shapes }: { shapes: Float32Array }) =>
			[0, 1, 2].map((k) => shapes[k * 4 + 3]! >= 1);
		expect(conifers(buildTreeInstances(trees, kinds)!)).toEqual([false, true, true]);
		expect(conifers(buildTreeInstances(trees)!)).toEqual([true, false, true]);
	});

	it("reads the last byte of a record, and only as a kind", () => {
		const record = new Uint8Array(32);
		record[14] = BROADLEAVED;
		record[15] = 250;
		const trees = decodeTrees(record.buffer);
		expect([...trees.kind]).toEqual([250, 0]);
		expect([...trees.type]).toEqual([BROADLEAVED, UNKNOWN]);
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
			const mesh = meshFor(kept(distance, full));
			if (mesh === 0) continue;
			for (let rank = MESH_SHARES[mesh]! + 1e-6; rank <= 1; rank += 0.01) {
				expect(spraySize(rank, kept(distance, full))).toBe(0);
			}
		}
		expect(meshFor(kept(0, full))).toBe(0);
		// No tree of full size has less than this, but small ones have.
		expect(MESH_SHARES[meshFor(kept(150, full))]).toBe(0.1);
		expect(MESH_SHARES[meshFor(kept(150, full) * 0.3)]).toBe(0.05);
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
	const options = { full, reach, share: 1, most: count, seconds: Infinity };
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
				{ full: tier.full, reach: tier.reach, share: tier.most, most: tier.count, seconds: 0 },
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

	it("leave out of the meshes for further away only what does not show there", () => {
		for (const form of TREE_FORMS) {
			const { meshes, index, corners, uvs } = buildTreeModel(form, 0, SPRAYS);
			expect(meshes).toHaveLength(MESH_SHARES.length);
			for (const [n, { start, count }] of meshes.entries()) {
				const sprays = new Set<number>();
				let furthest = 0;
				for (const corner of index.subarray(start, start + count)) {
					furthest = Math.max(furthest, corners[corner * 4 + 3]!);
					if (uvs[corner * 4 + 2]! < IVY_SPRAY_LAYER) sprays.add(corner >> 2);
				}
				expect(furthest).toBeLessThanOrEqual(MESH_SHARES[n]! + 1e-6);
				expect(sprays.size).toBeGreaterThanOrEqual(Math.floor(MESH_SHARES[n]! * SPRAYS));
			}
			for (const [n, { count }] of meshes.slice(1).entries()) {
				expect(count).toBeLessThan(meshes[n]!.count * 0.9);
			}
		}
	});

	it("have round trunks that spread at the foot, and boughs that narrow all the way", () => {
		for (const form of TREE_FORMS) {
			const { boughs } = growTree(form, 0, SPRAYS);
			const trunk = boughs[0]!;
			expect(trunk.sides).toBeGreaterThanOrEqual(12);
			expect(trunk.radii[0]).toBeGreaterThan(trunk.radii[3]! * 1.3);
			for (const { path, radii, light, sides, coarse, parent } of boughs) {
				expect(radii).toHaveLength(path.length);
				expect(light).toHaveLength(path.length);
				expect(sides % coarse).toBe(0);
				expect(sides).toBeGreaterThanOrEqual(radii[0]! > 0.3 ? 8 : 3);
				for (let n = 1; n < radii.length; n++) {
					expect(radii[n]).toBeLessThanOrEqual(radii[n - 1]!);
				}
				if (parent !== undefined) expect(radii[0]).toBeLessThanOrEqual(boughs[parent]!.radii[0]!);
			}
		}
	});

	it("have leaves at the end of every bough, branch and twig", () => {
		for (const form of TREE_FORMS) {
			for (const variant of [0, 1]) {
				const { boughs, sprays } = growTree(form, variant, SPRAYS);
				// Each main bough of a broadleaved tree divides.
				if (form !== "conifer") {
					const parents = new Set(boughs.map(({ parent }) => parent));
					for (const [k, { sides }] of boughs.entries())
						if (sides > 3) expect(parents).toContain(k);
				}
				// A conifer's sprays are longer than the gaps between its whorls.
				const near = form === "conifer" ? 0.36 : 0.12;
				for (const tip of tipsOf(boughs).filter(([, y]) => y > 0)) {
					const nearest = Math.min(
						...sprays.map(({ at }) => Math.hypot(at[0] - tip[0], at[1] - tip[1], at[2] - tip[2])),
					);
					expect(nearest).toBeLessThan(near);
				}
			}
		}
	});

	it("have boughs without a sharp bend, which swell where they leave the trunk", () => {
		for (const form of TREE_FORMS) {
			for (const variant of [0, 1]) {
				for (const { path, radii, parent, sides } of growTree(form, variant, 400).boughs) {
					for (let n = 2; n < path.length; n++) {
						const [a, b] = [path[n - 2]!, path[n - 1]!];
						const [u, v] = [a, b].map((from, k) =>
							path[n - 1 + k]!.map((value, axis) => value - from[axis]!),
						);
						const cosine =
							u!.reduce((sum, value, axis) => sum + value * v![axis]!, 0) /
							(Math.hypot(...u!) * Math.hypot(...v!));
						expect(cosine).toBeGreaterThan(Math.cos((50 * Math.PI) / 180));
					}
					if (parent === 0 && sides > 3) expect(radii[0]! / radii[3]!).toBeGreaterThan(1.05);
				}
			}
		}
	});

	it("give a thorn many stems out of the ground and leaves down to it, and a pine a bare trunk", () => {
		const lowest = (form: "thorn" | "pine") => {
			const { sprays, boughs } = growTree(form, 0, SPRAYS);
			const heights = sprays.map(({ at }) => at[1] / FOLIAGE[form].proportion);
			const stems = boughs.filter(({ parent, path }) => parent === undefined && path[0]![1] < 0);
			return { leaf: heights.toSorted((a, b) => a - b)[SPRAYS * 0.03]!, stems: stems.length };
		};
		expect(lowest("thorn").stems).toBeGreaterThanOrEqual(5);
		expect(lowest("thorn").leaf).toBeLessThan(0.12);
		expect(lowest("pine").stems).toBe(1);
		expect(lowest("pine").leaf).toBeGreaterThan(0.25);
	});

	it("keep a conifer whole when few of its sprays are left", () => {
		/** Share of the bands up its crown that have something on both sides of the trunk. */
		const { sprays } = growTree("conifer", 0, SPRAYS);
		const left = sprays.slice(0, SPRAYS * 0.1);
		const bands = Array.from({ length: 16 }, () => [0, 0]);
		for (const { at } of left) {
			const up = at[1] / FOLIAGE.conifer.proportion;
			bands[Math.min(15, Math.max(0, Math.floor(up * 16)))]![at[0] < 0 ? 0 : 1]!++;
		}
		expect(bands.slice(3, 14).every(([a, b]) => a! > 0 && b! > 0)).toBe(true);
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

describe("bark", () => {
	const sure = { habit: "deciduous", habitConfidence: "inferred", genusConfidence: "conjectural" };

	it("is that of the genus, and otherwise of the form", () => {
		expect(barkOf("broad", { ...sure, genus: "beech" })).toBe("beech");
		expect(barkOf("broad", { ...sure, genus: "oak" })).toBe("oak");
		expect(barkOf("conifer", { ...sure, genus: "pine" })).toBe("pine");
		expect(barkOf("open", { ...sure, genus: "hawthorn" })).toBe("thorn");
		expect(barkOf("tall", { ...sure, genus: "monkey_puzzle" })).toBe(barkOf("tall"));
		expect(barkOf("tall", { ...sure, genus: "constructor" })).toBe(barkOf("tall"));
		for (const form of TREE_FORMS) expect(BARK_NAMES).toContain(barkOf(form));
		// Every genus that has leaves of its own has a bark that suits its form.
		for (const [genus, { form }] of Object.entries(GENUS_LOOKS)) {
			const own = barkOf("broad", { ...sure, genus });
			if (form && CONIFERS.includes(form)) expect(["pine", "spruce", "larch"]).toContain(own);
			if (form === "thorn") expect(own).toBe("thorn");
		}
	});

	it("reaches the renderer with each tree's layout, the same on every visit", () => {
		const trees = chunkOf([[10, 20, 18, 7, UNKNOWN]]);
		trees.kind[0] = 1;
		const layout = (genus: string) =>
			buildTreeLayout({ trees, kinds: { 1: { ...sure, genus } }, east: 0, north: 0 })!;
		expect(BARK_NAMES[layout("beech").woods[0]!]).toBe("beech");
		expect(BARK_NAMES[layout("pine").woods[0]!]).toBe("pine");
		expect(layout("oak").woods).toEqual(layout("oak").woods);
	});

	it("has ivy on some trees and not others, seldom on beeches, and never on thorns or small trees", () => {
		const share = (name: (typeof BARK_NAMES)[number], height = 14, inWood = false) => {
			let count = 0;
			for (let k = 0; k < 2000; k++) {
				const top = ivyOf(name, height, (k % 50) * 900, Math.floor(k / 50) * 900, inWood);
				expect(top).toBeLessThan(0.56);
				if (top > 0) count++;
			}
			return count / 2000;
		};
		expect(share("sycamore")).toBeGreaterThan(0.5);
		expect(share("sycamore")).toBeLessThan(0.8);
		expect(share("sycamore", 14, true)).toBeLessThan(share("sycamore"));
		expect(share("beech")).toBeLessThan(share("sycamore") * 0.6);
		expect(share("thorn")).toBe(0);
		expect(share("sycamore", 5)).toBe(0);
	});

	it("is drawn as light as any other on average, and meets itself at its edges", () => {
		const size = 64;
		const pixels = buildLeafTextures(size);
		expect(pixels).toHaveLength(size * size * 4 * LEAF_LAYERS);
		for (let layer = BARK_LAYER; layer < IVY_LAYER; layer++) {
			const red = (x: number, y: number) => pixels[((layer * size + y) * size + x) * 4]!;
			let [sum, step, seam] = [0, 0, 0];
			for (let y = 0; y < size; y++) {
				for (let x = 0; x < size; x++) sum += red(x, y);
				for (let x = 1; x < size; x++) step += Math.abs(red(x, y) - red(x - 1, y)) / (size - 1);
				seam += Math.abs(red(0, y) - red(size - 1, y));
			}
			expect(sum / size ** 2 / 255).toBeCloseTo(0.5, 1);
			expect(seam).toBeLessThan(step * 2);
		}
		for (const { size: metres, low, high } of Object.values(BARKS)) {
			expect(metres).toBeGreaterThan(0.2);
			for (const value of [...low, ...high]) expect(value).toBeLessThan(0.5);
		}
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

	it("turns the ground to dead leaves only where it is closed, and leaves the shade to the light", () => {
		const grass = [0.2, 0.3, 0.1];
		const open = [...grass];
		underCanopy(open, 0, 1);
		expect(open).toEqual(grass);
		const wood = [...grass];
		underCanopy(wood, 1, 1);
		expect(wood[1]).toBeLessThan(grass[1]!);
		expect(wood[0]! / wood[1]!).toBeGreaterThan(1);
		for (const [n, value] of wood.entries()) {
			const [least, most] = [Math.min(grass[n]!, LITTER[n]!), Math.max(grass[n]!, LITTER[n]!)];
			expect(value).toBeGreaterThanOrEqual(least);
			expect(value).toBeLessThanOrEqual(most);
		}
	});
});
