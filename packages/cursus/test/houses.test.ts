import { describe, expect, it } from "vite-plus/test";
import {
	type BuildingRecord,
	decodeVectors,
	type Polygon,
	type RoofRecord,
	type VectorChunk,
	type WayRecord,
} from "../src/data.ts";
import { buildSolidMesh, extrudeSolid } from "../src/streaming.ts";
import { buildHouseMesh, type HouseMeshData } from "../src/streaming/house-mesh.ts";
import {
	COVER,
	dressBuildings,
	FASCIA,
	OPENING,
	TRIM,
	WALL,
	WALL_COLOURS,
	tintOf,
} from "../src/streaming/house-rules.ts";
import { postsOf } from "../src/streaming/canopy-posts.ts";
import { castToSolid } from "../src/streaming/pick.ts";
import { polygonDistance } from "../src/streaming/polygon.ts";
import { roofHeight, roofParts, topOf } from "../src/streaming/roof-shape.ts";
import { solidDistance } from "../src/streaming/solid-shape.ts";

type Position = Polygon["outer"][number];

const box = (west: number, south: number, width: number, depth: number): Position[] => [
	[west, south],
	[west + width, south],
	[west + width, south + depth],
	[west, south + depth],
];

const roof = (shape: Partial<RoofRecord> = {}): RoofRecord => ({
	form: "gabled",
	direction: 900,
	hips: [false, false],
	eaves: 500,
	ridge: 800,
	source: "measured",
	outline: null,
	...shape,
});

function building(
	outer: Position[],
	roofs: RoofRecord[] = [],
	more: Partial<BuildingRecord> = {},
): BuildingRecord {
	const [easts, norths] = [outer.map(([east]) => east), outer.map(([, north]) => north)];
	return {
		id: "f_1",
		part: 0,
		class: "building",
		name: null,
		state: "intact",
		version: "observed",
		confidence: "mapped",
		bounds: [Math.min(...easts), Math.min(...norths), Math.max(...easts), Math.max(...norths)],
		footprint: { outer, holes: [] },
		base: 10_000,
		height: 700,
		minHeight: 0,
		heightSource: "measured",
		roofs,
		type: null,
		use: null,
		useSource: null,
		storeys: null,
		open: false,
		wall: null,
		wallSource: null,
		wallColour: null,
		details: [],
		cover: null,
		coverSource: null,
		...more,
	};
}

const chunkOf = (buildings: BuildingRecord[]): VectorChunk => ({
	barriers: [],
	blocks: [],
	buildings,
	decks: [],
	sites: [],
	things: [],
	hasThings: true,
	waters: [],
	wires: [],
	yards: [],
	ways: [],
});

/** Twelve metres from west to east by eight. */
const HOUSE = box(1000, 1000, 1200, 800);

describe("roofParts", () => {
	const at = (shape: Partial<RoofRecord>, east: number, north: number) =>
		roofHeight(roofParts(building(HOUSE, [roof(shape)]))[0]!, [east, north]);

	it("is level at the building's height if its roof is not known", () => {
		const [part, ...rest] = roofParts(building(HOUSE));
		expect(rest).toEqual([]);
		expect(part).toMatchObject({ form: "flat", eaves: 700, ridge: 700 });
		expect(roofHeight(part!, [1234, 1567])).toBe(700);
	});

	it("has the ridge of a gable along its direction, either way round", () => {
		for (const direction of [900, 2700]) {
			expect(at({ direction }, 1000, 1400)).toBeCloseTo(800);
			expect(at({ direction }, 2200, 1400)).toBeCloseTo(800);
			expect(at({ direction }, 1600, 1000)).toBeCloseTo(500);
			expect(at({ direction }, 1600, 1600)).toBeCloseTo(650);
		}
		expect(at({ direction: 0 }, 1600, 1000)).toBeCloseTo(800);
		expect(at({ direction: 0 }, 1000, 1400)).toBeCloseTo(500);
	});

	it("slopes a hip down to its own end, as steeply as the sides", () => {
		const hipped = { form: "hipped", hips: [false, true] } as const;
		// It points east, so the end of the ridge is there.
		expect(at({ ...hipped, hips: [...hipped.hips] }, 2200, 1400)).toBeCloseTo(500);
		expect(at({ ...hipped, hips: [...hipped.hips] }, 1800, 1400)).toBeCloseTo(800);
		expect(at({ ...hipped, hips: [...hipped.hips] }, 1000, 1400)).toBeCloseTo(800);
		const both = { form: "hipped", hips: [true, true] } satisfies Partial<RoofRecord>;
		expect(at(both, 1000, 1400)).toBeCloseTo(500);
		expect(at(both, 1600, 1400)).toBeCloseTo(800);
	});

	it("reaches the ridge of a hipped roof that is shorter than it is wide", () => {
		const [part] = roofParts(
			building(box(0, 0, 400, 800), [roof({ form: "hipped", hips: [true, true] })]),
		);
		expect(roofHeight(part!, [200, 400])).toBeCloseTo(800);
		expect(roofHeight(part!, [0, 400])).toBeCloseTo(500);
	});

	it("rises the way that a single slope points", () => {
		expect(at({ form: "mono-pitch", direction: 0 }, 1600, 1000)).toBeCloseTo(500);
		expect(at({ form: "mono-pitch", direction: 0 }, 1600, 1800)).toBeCloseTo(800);
		expect(at({ form: "mono-pitch", direction: 1800 }, 1600, 1800)).toBeCloseTo(500);
	});
});

describe("buildings with roofs as solids", () => {
	const house = building(HOUSE, [roof()]);

	it("draws the roof that each has, and a level top where that is not known", () => {
		const highest = (each: BuildingRecord) =>
			Math.max(...buildSolidMesh(chunkOf([each]), 1024)!.positions.filter((_, k) => k % 3 === 1));
		expect(highest(house)).toBeCloseTo(108, 3);
		expect(highest(building(HOUSE))).toBeCloseTo(107, 3);
		// A canopy has posts, and does not float.
		const open = building(HOUSE, [], { open: true, minHeight: 400 });
		const { positions, buildingIndices, index } = buildSolidMesh(chunkOf([open]), 1024)!;
		expect(Math.min(...positions.filter((_, k) => k % 3 === 1))).toBeCloseTo(99.7, 3);
		expect(buildingIndices).toBe(index.length);
	});

	it("collides with the slopes, and with a level top where there are none", () => {
		const highest = (each: BuildingRecord) =>
			Math.max(...extrudeSolid(each).positions.filter((_, k) => k % 3 === 1));
		expect(highest(house)).toBeCloseTo(108, 3);
		expect(highest(building(HOUSE))).toBeCloseTo(107, 3);
		expect(topOf(house)).toBe(800);
	});

	it("is closed but for its floor", () => {
		for (const shape of [
			roof(),
			roof({ form: "hipped", hips: [true, true] }),
			roof({ form: "mono-pitch", direction: 0 }),
			roof({ form: "flat", ridge: 500 }),
		]) {
			const { positions, index } = extrudeSolid(building(HOUSE, [shape]));
			// Each line between two corners is between two triangles that go along it opposite ways.
			const open = new Map<string, number>();
			const name = (k: number) =>
				[0, 1, 2].map((axis) => Math.round(positions[k * 3 + axis]! * 100)).join();
			for (let k = 0; k < index.length; k += 3) {
				for (let n = 0; n < 3; n++) {
					const [a, b] = [name(index[k + n]!), name(index[k + ((n + 1) % 3)]!)];
					if (a === b) continue;
					if (open.get(`${b}/${a}`)) open.set(`${b}/${a}`, open.get(`${b}/${a}`)! - 1);
					else open.set(`${a}/${b}`, (open.get(`${a}/${b}`) ?? 0) + 1);
				}
			}
			const left = [...open].filter(([, count]) => count > 0);
			expect(left).toHaveLength(4);
			for (const [edge] of left) expect(edge).toMatch(/,9970,.*,9970,/);
		}
	});

	it("is met by a line of sight on its slope, and not above it", () => {
		const down = { x: 1600, y: 1200, z: 12_000, dx: 0, dy: 0, dz: -1 };
		// Half way up, above 100 m.
		expect(castToSolid(house, down)).toBeCloseTo(12_000 - 10_650, 0);
		const over = { x: 1600, y: 0, z: 10_750, dx: 0, dy: 1, dz: 0 };
		// It meets the slope most of the way to the ridge, and not the wall below.
		expect(castToSolid(house, over)).toBeCloseTo(1000 + 400 * (250 / 300), 0);
	});

	it("narrows with height", () => {
		expect(solidDistance(house, 1600, 900, 10_100, 10_200)).toBeCloseTo(100);
		expect(solidDistance(house, 1600, 1000, 10_650, 10_900)).toBeCloseTo(200);
		expect(solidDistance(house, 1600, 1400, 10_790, 10_900)).toBe(0);
		expect(solidDistance(house, 1600, 1400, 10_800, 10_900)).toBe(Infinity);
	});
});

describe("canopies", () => {
	/** Twenty metres by seven, as one over some pumps is, with its underside 4.5 m up. */
	const PUMPS = box(1000, 1000, 2000, 700);
	const canopy = (roofs = [roof({ form: "flat", eaves: 500, ridge: 500 })], outer = PUMPS) =>
		building(outer, roofs, { use: "canopy", open: true, height: 500, minHeight: 455 });

	it("stand on a row of posts beneath, and on one at each corner if they are small", () => {
		const { places, width } = postsOf(canopy());
		expect(places).toHaveLength(4);
		for (const [east, north] of places) {
			expect(north).toBe(1350);
			expect(east).toBeGreaterThan(1100);
			expect(east).toBeLessThan(2900);
		}
		const small = postsOf(canopy(undefined, box(0, 0, 500, 300)));
		expect(small.places).toHaveLength(4);
		expect(small.width).toBeLessThan(width);
	});

	it("are drawn without walls, whichever roof they have", () => {
		for (const shape of [roof({ form: "flat", eaves: 500, ridge: 500 }), roof()]) {
			const mesh = buildHouseMesh([canopy([shape])], [], 1024)!;
			const posts = postsOf(canopy([shape]));
			for (let k = 0; k < mesh.positions.length / 3; k++) {
				const fabric = mesh.fabrics[k * 4]!;
				expect(fabric > WALL.metal).toBe(true);
				// What is lower than the underside is a post.
				if (mesh.positions[k * 3 + 1]! > 104.5) continue;
				const [x, z] = [mesh.positions[k * 3]! * 100, mesh.positions[k * 3 + 2]! * -100];
				const nearest = Math.min(...posts.places.map(([a, b]) => Math.hypot(a - x, b - z)));
				expect(nearest).toBeLessThanOrEqual(posts.width);
			}
			expect(mesh.fabrics.filter((_, k) => k % 4 === 0)).toContain(FASCIA);
			expect(new Set(mesh.openings)).toEqual(new Set([0]));
		}
	});

	it("are in nobody's way beneath, but for the posts", () => {
		const open = canopy();
		expect(solidDistance(open, 1500, 1200, 10_000, 10_180)).toBe(Infinity);
		expect(solidDistance(open, 1500, 1200, 10_400, 10_480)).toBe(0);
		const { positions } = extrudeSolid(open);
		const { places } = postsOf(open);
		for (let k = 0; k < positions.length; k += 3) {
			if (positions[k + 1]! > 104) continue;
			const at = [positions[k]! * 100, positions[k + 2]! * -100] as const;
			expect(Math.min(...places.map(([a, b]) => Math.hypot(a - at[0], b - at[1])))).toBeLessThan(
				25,
			);
		}
		// A line of sight goes under it from one side to the other.
		const across = { x: 1500, y: 0, z: 10_170, dx: 0, dy: 1, dz: 0 };
		for (const shape of [open, canopy([roof()])])
			expect(castToSolid(shape, across)).toBeUndefined();
	});
});

describe("decodeVectors", () => {
	it("reads buildings from before there were roofs as level, with nothing known of them", () => {
		const old: Partial<BuildingRecord> = building(HOUSE);
		for (const key of [
			"roofs",
			"type",
			"use",
			"useSource",
			"storeys",
			"open",
			"wall",
			"wallSource",
			"wallColour",
			"cover",
			"coverSource",
		] as const) {
			delete old[key];
		}
		const chunk = { blocks: [], buildings: [old], sites: [], ways: [] };
		const bytes = new TextEncoder().encode(JSON.stringify(chunk)).buffer;
		expect(decodeVectors(bytes).buildings).toEqual([building(HOUSE)]);
	});
});

describe("dressBuildings", () => {
	const terrace = (count: number, west = 1000, name = "t") =>
		Array.from({ length: count }, (_, k) =>
			building(box(west + k * 600, 1000, 600, 800), [roof()], { id: `f_${name}${k}` }),
		);
	const looks = (buildings: BuildingRecord[]) =>
		new Map(dressBuildings(buildings).map(({ building: { id }, dress }) => [id, dress]));

	it("is the same every time, in any order, and whatever else is far away", () => {
		const row = terrace(5);
		const other = building(box(60_000, 60_000, 1500, 900), [roof()], { id: "f_other" });
		const first = looks(row);
		expect(looks([...row].reverse())).toEqual(first);
		for (const [id, dress] of first) expect(looks([other, ...row]).get(id)).toEqual(dress);
	});

	it("gives every house of a terrace the same walls and roof", () => {
		for (let n = 0; n < 40; n++) {
			const dresses = [...looks(terrace(4, 1000, `${n}-`)).values()];
			for (const { wall, wallTint, cover, coverTint, age } of dresses) {
				expect({ wall, wallTint, cover, coverTint, age }).toEqual({
					wall: dresses[0]!.wall,
					wallTint: dresses[0]!.wallTint,
					cover: dresses[0]!.cover,
					coverTint: dresses[0]!.coverTint,
					age: dresses[0]!.age,
				});
			}
		}
	});

	/** The share of some houses, which differ only by their IDs, that come out as something. */
	const share = (
		what: "wall" | "cover",
		value: string,
		make: (id: string) => BuildingRecord[],
		count = 400,
	) => {
		let found = 0;
		for (let n = 0; n < count; n++) {
			if (dressBuildings(make(`f_${n}`))[0]!.dress[what] === value) found++;
		}
		return found / count;
	};
	const alone =
		(outer: Position[], more: Partial<BuildingRecord> = {}) =>
		(id: string) => [building(outer, [roof()], { id, ...more })];

	it("varies a village, with wide houses mostly in brick and rows mostly rendered", () => {
		const wide = box(1000, 1000, 1200, 950);
		expect(share("wall", "brick", alone(wide))).toBeGreaterThan(0.65);
		expect(share("wall", "render", alone(wide))).toBeGreaterThan(0.1);
		expect(share("wall", "banded", alone(wide))).toBeGreaterThan(0.01);
		expect(share("wall", "render", alone(HOUSE))).toBeGreaterThan(0.5);
		const row = (id: string) => terrace(3, 1000, `${id}-`);
		expect(share("wall", "render", row)).toBeGreaterThan(0.75);
		expect(share("cover", "brown_tile", row)).toBeGreaterThan(0.7);
	});

	it("thatches most houses that are listed, and hardly any others", () => {
		const listing = { entry: "1", grade: "II", name: "Invented Cottage" };
		expect(share("cover", "thatch", alone(HOUSE, { listing }))).toBeGreaterThan(0.75);
		expect(share("cover", "thatch", alone(HOUSE))).toBe(0);
		// A manor is not a cottage.
		expect(share("cover", "thatch", alone(box(0, 0, 4000, 1000), { listing }))).toBe(0);
	});

	it("takes the walls of a row from one that somebody saw", () => {
		for (let n = 0; n < 20; n++) {
			const row = terrace(3, 1000, `${n}-`);
			Object.assign(row[2]!, { wall: "brick", wallSource: "seen", wallColour: "buff" });
			const dresses = dressBuildings(row).map(({ dress }) => dress);
			for (const { wall, wallTint } of dresses) {
				expect([wall, wallTint]).toEqual(["brick", tintOf("brick", "buff")]);
			}
		}
	});

	it("has every colour of wall that the format names, each with a tint of its own", () => {
		// As `WALL_COLOURS` in `tables.py` has them.
		const render = ["white", "cream", "yellow", "pink", "blue", "green"];
		const brick = ["red", "brown", "buff"];
		const tints = render.map((name) => tintOf("render", name));
		expect(tints).not.toContain(undefined);
		expect(new Set(tints).size).toBe(render.length);
		for (const name of brick) expect(tintOf("brick", name)).toBeDefined();
		// The material mixes as many as there are, so the middle of each is that colour alone.
		for (const [wall, colours] of Object.entries(WALL_COLOURS)) {
			for (const [k, name] of Object.keys(colours).entries()) {
				expect(tintOf(wall, name)! * Object.keys(colours).length).toBeCloseTo(k + 0.5);
			}
		}
	});

	it("never guesses at a bright colour", () => {
		const quiet = ["white", "ivory", "cream", "yellow"].map((name) => tintOf("render", name));
		for (let n = 0; n < 300; n++) {
			for (const use of ["house", "barracks", "garage", "shop"]) {
				const { wall, wallTint } = dressBuildings([
					building(HOUSE, [roof()], { id: `f_${n}`, use }),
				])[0]!.dress;
				if (wall === "render") expect(quiet).toContain(wallTint);
			}
		}
	});

	it("gives a wall the colour that somebody saw, if it comes in that", () => {
		const tint = (wall: string, wallColour: string | null) =>
			dressBuildings([building(HOUSE, [roof()], { wall, wallColour })])[0]!.dress;
		expect(tint("render", "cream").wallTint).toBe(2.5 / 7);
		expect(tint("brick", "red").wallTint).toBe(0.125);
		expect(tint("brick", "tartan")).toEqual(tint("brick", null));
		expect(tint("stone", "cream")).toMatchObject({ wall: "stone" });
	});

	it("takes the eaves of a guess at a roof to be lower than they are", () => {
		const storeys = (source: "measured" | "inferred", ridge: number) =>
			dressBuildings([building(HOUSE, [roof({ source, eaves: 280, ridge })])])[0]!.dress.storeys;
		expect(storeys("measured", 560)).toBe(1);
		expect(storeys("inferred", 560)).toBe(2);
		expect(storeys("inferred", 480)).toBe(1);
	});

	it("makes a wide low building a shed without windows", () => {
		const shed = building(box(0, 0, 4000, 2000), [roof({ eaves: 500, ridge: 750 })]);
		expect(dressBuildings([shed])[0]!.dress).toMatchObject({ kind: "shed", chimney: false });
		const { openings } = buildHouseMesh([shed], [], 1024)!;
		const kinds = new Set(openings.filter((_, k) => k % 4 === 0));
		expect(kinds).toEqual(new Set([OPENING.none, OPENING.shed]));
	});

	it("does not take a guess at a roof for a sign of a shed", () => {
		const wide = roof({ eaves: 500, ridge: 750, source: "inferred" });
		const guessed = building(box(0, 0, 4000, 2000), [wide]);
		expect(dressBuildings([guessed])[0]!.dress.kind).toBe("block");
	});

	it("goes by what the map says that a building is, before its shape", () => {
		const kindOf = (type: string | null, outer = HOUSE, shape = roof()) =>
			dressBuildings([building(outer, [shape], { type })])[0]!.dress.kind;
		expect(kindOf(null)).toBe("house");
		expect(kindOf("barn")).toBe("barn");
		expect(kindOf("garage")).toBe("garage");
		expect(kindOf("church")).toBe("church");
		expect(kindOf("hangar")).toBe("shed");
		expect(kindOf("clarifier")).toBe("tank");
		expect(kindOf("bunker")).toBe("bunker");
		// It is a large house, and not a barrack block or a shed.
		expect(kindOf("house", box(0, 0, 4000, 1300), roof({ ridge: 650 }))).toBe("house");
		// A type that says nothing of its kind leaves it to the shape.
		expect(kindOf("constructor")).toBe("house");
		// A wide barn with a shallow roof is of the modern sort.
		expect(kindOf("barn", box(0, 0, 4000, 1800), roof({ ridge: 700 }))).toBe("shed");
	});

	it("goes by what a building is used for, before the source's word and its shape", () => {
		const kindOf = (use: string | null, more: Partial<BuildingRecord> = {}) =>
			dressBuildings([building(HOUSE, [roof()], { use, type: "house", ...more })])[0]!.dress.kind;
		expect(kindOf("fuel_shop")).toBe("shop");
		expect(kindOf("pub")).toBe("house");
		expect(kindOf("chapel")).toBe("chapel");
		expect(kindOf("caravan")).toBe("caravan");
		expect(kindOf("hut")).toBe("hut");
		expect(kindOf("farm_shed")).toBe("barn");
		expect(kindOf("tank")).toBe("tank");
		// One that is from a later version, or none, leaves it to the rest.
		expect(kindOf("zeppelin", { type: "garage" })).toBe("garage");
		expect(kindOf(null, { type: "garage" })).toBe("garage");
		// A roof on posts is that, whatever is beneath it.
		expect(kindOf("barn", { open: true, minHeight: 400 })).toBe("canopy");
	});

	it("has no more storeys than somebody has said", () => {
		const storeys = (said: number | null) =>
			dressBuildings([building(HOUSE, [roof({ eaves: 460 })], { storeys: said })])[0]!.dress;
		expect(storeys(null)).toMatchObject({ storeys: 2, roomsInRoof: false });
		expect(storeys(15)).toMatchObject({ storeys: 1, roomsInRoof: true });
		expect(storeys(30)).toMatchObject({ storeys: 2, roomsInRoof: false });
	});

	it("takes a low building for a barn where those around it are mapped as houses", () => {
		const houses = (type: string | null) =>
			Array.from({ length: 5 }, (_, k) =>
				building(box(k * 2000, 5000, 1000 + k * 100, 800), [roof()], { id: `f_h${k}`, type }),
			);
		const low = { eaves: 280, ridge: 520 };
		const long = building(box(1000, 1000, 3000, 700), [roof(low)], { id: "f_low" });
		const kind = (others: BuildingRecord[], each = long) =>
			dressBuildings([each, ...others])[0]!.dress;
		expect(kind(houses("house"))).toMatchObject({ kind: "barn", chimney: false });
		const mesh = buildHouseMesh([long, ...houses("house")].slice(0, 6), [], 1024)!;
		expect(mesh.count).toBe(6);
		// Nobody has said which of those are houses, so this may be one too.
		expect(kind(houses(null)).kind).toBe("house");
		expect(kind(houses("house"), { ...long, roofs: [roof()] }).kind).toBe("house");
		expect(kind(houses("house"), { ...long, type: "bungalow" }).kind).toBe("house");
		const small = { ...long, footprint: { outer: box(1000, 1000, 1000, 700), holes: [] } };
		expect(kind(houses("house"), small).kind).toBe("outbuilding");
	});

	it("gives tiles of no known colour one that tiles come in", () => {
		for (let n = 0; n < 30; n++) {
			const tiled = building(HOUSE, [roof({ ridge: 900 })], { id: `f_${n}`, cover: "tile" });
			expect(dressBuildings([tiled])[0]!.dress.cover).toMatch(/^(red|brown)_tile$/);
		}
	});

	it("uses what somebody saw in place of the rule, and ignores what it does not know", () => {
		for (let n = 0; n < 20; n++) {
			const seen = building(HOUSE, [roof()], { id: `f_${n}`, wall: "render", cover: "thatch" });
			expect(dressBuildings([seen])[0]!.dress).toMatchObject({ wall: "render", cover: "thatch" });
			const plain = { ...seen, wall: null, cover: null };
			const unknown = { ...seen, wall: "gingerbread", cover: "toString" };
			expect(dressBuildings([unknown])[0]!.dress).toEqual(dressBuildings([plain])[0]!.dress);
		}
	});
});

describe("buildHouseMesh", () => {
	/** Seen, with nothing on its front, so that none of that is guessed. */
	const BARE: Partial<BuildingRecord> = {
		wall: "brick",
		wallSource: "seen",
		useSource: "seen",
		details: ["no_chimney"],
	};
	const vertices = (mesh: HouseMeshData) =>
		Array.from({ length: mesh.positions.length / 3 }, (_, k) => ({
			at: [...mesh.positions.subarray(k * 3, k * 3 + 3)],
			normal: [...mesh.normals.subarray(k * 4, k * 4 + 3)].map((each) => each / 127),
			fabric: mesh.fabrics[k * 4]!,
			opening: [...mesh.openings.subarray(k * 4, k * 4 + 4)],
		}));
	const isCover = (fabric: number) => fabric > WALL.metal && fabric < TRIM;

	it("has walls on the footprint, and a roof that goes on past them", () => {
		const made = vertices(buildHouseMesh([building(HOUSE, [roof()], BARE)], [], 1024)!);
		const range = (of: typeof made, axis: number) => {
			const values = of.map(({ at }) => at[axis]!);
			return [Math.min(...values), Math.max(...values)];
		};
		const walls = made.filter(({ fabric, at }) => fabric <= WALL.metal && at[1]! < 107);
		expect(range(walls, 0)).toEqual([10, 22]);
		expect(range(walls, 2)).toEqual([-18, -10]);
		const [low, high] = range(
			made.filter(({ fabric }) => isCover(fabric)),
			2,
		);
		expect(low).toBeLessThan(-18.1);
		expect(high).toBeGreaterThan(-9.9);
		expect(
			range(
				made.filter(({ fabric }) => isCover(fabric)),
				1,
			)[1],
		).toBeCloseTo(108, 3);
	});

	it("has shop windows on the front of a shop only, and none on a store", () => {
		const kinds = (use: string) => {
			const { openings } = buildHouseMesh([building(HOUSE, [roof()], { use })], [], 1024)!;
			return openings.filter((_, k) => k % 4 === 0);
		};
		expect(kinds("shop").filter((kind) => kind === OPENING.shop)).toHaveLength(4);
		expect(new Set(kinds("utility"))).toEqual(new Set([OPENING.none, OPENING.plain]));
		expect(new Set(kinds("tank"))).toEqual(new Set([OPENING.none]));
	});

	it("turns every triangle the way that its normal faces", () => {
		const open = { open: true, minHeight: 460 };
		for (const [shape, more] of [
			[roof(), {}],
			[roof({ form: "hipped", hips: [true, false], direction: 450 }), {}],
			[roof({ form: "mono-pitch", direction: 0 }), {}],
			[roof(), { use: "chapel" }],
			[roof({ form: "conical", eaves: 250, ridge: 450 }), { use: "hut" }],
			[roof({ form: "flat", eaves: 300, ridge: 300 }), { use: "caravan" }],
			[roof(), { use: "pub", details: ["porch", "bay_window", "dormers"] }],
			[roof(), { use: "house", details: ["hood"], cover: "thatch" }],
			[roof({ eaves: 330, ridge: 700 }), { use: "house", details: ["porch"], storeys: 20 }],
			[roof({ eaves: 460, ridge: 820 }), { use: "shop", storeys: 15 }],
			[roof({ form: "flat", ridge: 500 }), open],
			[roof(), open],
		] satisfies [RoofRecord, Partial<BuildingRecord>][]) {
			const mesh = buildHouseMesh([building(HOUSE, [shape], more)], [], 1024)!;
			const made = vertices(mesh);
			expect(Math.max(...mesh.index)).toBeLessThan(made.length);
			for (let k = 0; k < mesh.index.length; k += 3) {
				const [a, b, c] = [0, 1, 2].map((n) => made[mesh.index[k + n]!]!) as [
					(typeof made)[0],
					(typeof made)[0],
					(typeof made)[0],
				];
				const [u, v] = [b, c].map(({ at }) => at.map((each, n) => each - a.at[n]!)) as [
					number[],
					number[],
				];
				const across = [
					u[1]! * v[2]! - u[2]! * v[1]!,
					u[2]! * v[0]! - u[0]! * v[2]!,
					u[0]! * v[1]! - u[1]! * v[0]!,
				];
				const size = Math.hypot(...across);
				if (size < 1e-4) continue;
				const facing = across.reduce((sum, each, n) => sum + each * a.normal[n]!, 0) / size;
				// The edge of thatch is round, so its light runs from one face into the next.
				expect(facing).toBeGreaterThan(a.fabric === COVER.thatch ? 0.15 : 0.95);
			}
		}
	});

	it("puts the front door on the side of the road, and nothing on a wall between houses", () => {
		const pair = [0, 1].map((k) =>
			building(box(1000 + k * 700, 1000, 700, 800), [roof()], { id: `f_${k}` }),
		);
		const road = roadAt(3000);
		const made = vertices(buildHouseMesh(pair, [road], 1024)!);
		const doors = made.filter(({ opening }) => opening[3]! > 0);
		expect(doors.length).toBeGreaterThan(0);
		// The road is to the north, which is towards negative z.
		for (const { normal } of doors) expect(normal[2]).toBe(-1);
		const between = made.filter(({ at, normal }) => at[0] === 17 && Math.abs(normal[0]!) === 1);
		for (const { opening } of between) expect(opening[0]).toBe(OPENING.none);
	});

	it("leaves no roof sticking out into the house next door", () => {
		const pair = [0, 1].map((k) =>
			building(box(1000 + k * 700, 1000, 700, 800), [roof()], { id: `f_${k}`, ...BARE }),
		);
		const made = vertices(buildHouseMesh(pair.slice(0, 1).concat(pair[1]!), [], 1024)!);
		const covers = made.filter(({ fabric }) => isCover(fabric));
		const first = covers.filter(({ at }) => at[0]! < 13.5).map(({ at }) => at[0]!);
		expect(Math.min(...first)).toBeLessThan(10);
		for (const { at } of covers) {
			expect(at[0]! <= 9.95 || at[0]! >= 23.93 || Math.abs(at[0]! - 17) < 1e-4).toBe(true);
		}
	});

	it("runs the roof of a wing into the slope of the house", () => {
		const main = box(0, 1000, 1600, 800);
		const wing = box(500, 400, 500, 600);
		const outer: Position[] = [
			[0, 1000],
			[500, 1000],
			[500, 400],
			[1000, 400],
			[1000, 1000],
			[1600, 1000],
			[1600, 1800],
			[0, 1800],
		];
		const house = building(outer, [
			roof({ outline: main }),
			roof({ outline: wing, direction: 0, eaves: 400, ridge: 650 }),
		]);
		const made = vertices(buildHouseMesh([house], [], 1024)!);
		const ridge = made.filter(
			({ at, fabric }) => isCover(fabric) && Math.abs(at[1]! - 106.5) < 1e-3 && at[0] === 7.5,
		);
		const furthest = Math.max(...ridge.map(({ at }) => -at[2]!));
		// The house is as high as the wing two metres in from its wall.
		expect(furthest).toBeGreaterThan(12);
		expect(furthest).toBeLessThan(12.5);
	});

	it("gives each home of a terrace a door, and the same number of windows across", () => {
		const row = building(box(1000, 1000, 2700, 800), [roof()], { ...BARE, use: "terrace" });
		expect(dressBuildings([row])[0]!.dress.homes).toBe(5);
		const made = vertices(buildHouseMesh([row], [], 1024)!);
		const doors = made.filter(({ opening }) => opening[3]! > 0 && opening[0] !== OPENING.plain);
		// Four corners of wall to each.
		expect(new Set(doors.map(({ at }) => at[0])).size).toBe(6);
		const house = { ...row, use: "house" };
		expect(dressBuildings([house])[0]!.dress.homes).toBe(1);
	});

	it("draws what somebody saw on the front of a house, and only that", () => {
		const count = (details: string[]) =>
			buildHouseMesh([building(HOUSE, [roof()], { ...BARE, use: "house", details })], [], 1024)!
				.index.length;
		const plain = count(["no_chimney"]);
		for (const each of ["porch", "hood", "bay_window", "dormers", "chimney"]) {
			expect(
				count(["no_chimney", each].filter((d) => each !== "chimney" || d === "chimney")),
			).toBeGreaterThan(plain);
		}
	});

	it("gives a church a tower with battlements, and no door in a flat wall of it", () => {
		const tower = box(1000, 1000, 500, 500);
		const nave = box(1500, 950, 1400, 700);
		const outer: Position[] = [
			[1000, 1000],
			[1500, 1000],
			[1500, 950],
			[2900, 950],
			[2900, 1650],
			[1500, 1650],
			[1500, 1500],
			[1000, 1500],
		];
		const church = building(
			outer,
			[
				roof({ outline: nave, eaves: 450, ridge: 850 }),
				roof({ outline: tower, form: "flat", eaves: 1400, ridge: 1400 }),
			],
			{ use: "church" },
		);
		const made = vertices(buildHouseMesh([church], [], 1024)!);
		const highest = Math.max(...made.map(({ at }) => at[1]!));
		expect(highest).toBeGreaterThan(114.9);
		const kinds = new Set(made.map(({ opening }) => opening[0]));
		expect(kinds).toContain(OPENING.church);
		expect(kinds).toContain(OPENING.belfry);
		expect(kinds).not.toContain(OPENING.modern);
	});

	const roadAt = (north: number): WayRecord => ({
		...building(HOUSE),
		class: "way.road.minor",
		bounds: [0, north, 5000, north],
		line: [
			[0, north, 100],
			[5000, north, 100],
		],
		nodes: [null, null],
		width: 500,
		reference: null,
		surface: null,
		access: null,
		oneWay: "no",
		bridge: false,
		tunnel: false,
		layer: 0,
		ground: null,
		highway: null,
		lanes: null,
		laneMarkings: true,
		sidewalk: null,
		speedLimit: null,
		roundabout: false,
		miniRoundabouts: [],
		redBands: [],
		centreLine: null,
		marks: {},
	});

	describe("under thatch", () => {
		const cottage = (more: Partial<BuildingRecord> = {}, shape: Partial<RoofRecord> = {}) =>
			building(box(1000, 1000, 1200, 700), [roof({ eaves: 460, ridge: 860, ...shape })], {
				...BARE,
				wall: "render",
				cover: "thatch",
				use: "house",
				storeys: 20,
				...more,
			});
		const made = (each: BuildingRecord) => vertices(buildHouseMesh([each], [], 1024)!);
		const straw = (each: BuildingRecord) =>
			made(each).filter(({ fabric }) => fabric === COVER.thatch);
		const walls = (each: BuildingRecord) =>
			made(each).filter(({ fabric }) => fabric === WALL.render);

		it("is deep at the eaves, and comes well out past the walls", () => {
			// Beside the middle of a long wall, which is at z = -10.
			const edge = straw(cottage()).filter(
				({ at }) => at[2]! > -9.8 && Math.abs(at[0]! - 16) < 1.5,
			);
			const heights = edge.map(({ at }) => at[1]!);
			expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThan(0.3);
			expect(Math.max(...edge.map(({ at }) => at[2]!))).toBeGreaterThan(-9.55);
		});

		it("has its walls stop beneath it, which is lower than what the lidar met", () => {
			const long = walls(cottage()).filter(({ at }) => at[2] === -10);
			const top = Math.max(...long.map(({ at }) => at[1]!)) - 100;
			expect(top).toBeLessThan(4.35);
			expect(top).toBeGreaterThan(3.9);
		});

		it("is soft: its slopes run into each other, and no crease is sharp", () => {
			const over = straw(cottage({ details: ["hipped"] })).filter(({ at }) => at[1]! > 107.5);
			// On the ridge it faces straight up, and not two ways.
			const ridge = over.filter(
				({ at }) => Math.abs(at[2]! + 13.5) < 0.05 && Math.abs(at[0]! - 16) < 1.5,
			);
			expect(ridge.length).toBeGreaterThan(0);
			for (const { normal } of ridge) expect(normal[1]).toBeGreaterThan(0.9);
		});

		it("lifts over the upper windows where there is no room for them", () => {
			const top = (eaves: number) => {
				const long = walls(cottage({}, { eaves })).filter(({ at }) => at[2] === -10);
				const heights = long.map(({ at }) => at[1]!).filter((each) => each > 101);
				return [Math.min(...heights), Math.max(...heights)] as const;
			};
			const [low, high] = top(380);
			expect(high - low).toBeGreaterThan(0.5);
			expect(high).toBeGreaterThan(103.7);
			const [even, same] = top(520);
			expect(same - even).toBeLessThan(0.4);
		});

		it("comes down its ends as somebody saw that it does", () => {
			const end = (details: string[]) => {
				const wall = walls(cottage({ details })).filter(({ at }) => Math.abs(at[0]! - 10) < 1e-3);
				return Math.max(...wall.map(({ at }) => at[1]!)) - 100;
			};
			const [hipped, half, gabled] = [["hipped"], ["half_hipped"], ["gabled"]].map(end) as [
				number,
				number,
				number,
			];
			expect(hipped).toBeLessThan(half - 0.8);
			expect(half).toBeLessThan(gabled - 0.8);
		});

		it("is steep where nobody has measured it, with room for its floors", () => {
			const guess = cottage({ height: 900 }, { eaves: 560, ridge: 700, source: "inferred" });
			const highest = Math.max(...straw(guess).map(({ at }) => at[1]!)) - 100;
			expect(highest).toBeGreaterThan(8);
			const long = walls(guess).filter(({ at }) => at[2] === -10);
			expect(Math.max(...long.map(({ at }) => at[1]!))).toBeGreaterThan(103.9);
		});

		it("has pointed windows if they were seen, and never sashes of its own accord", () => {
			const kinds = (details: string[]) =>
				new Set(made(cottage({ details })).map(({ opening }) => opening[0]));
			expect(kinds(["gothic_windows"])).toContain(OPENING.gothic);
			expect(kinds([])).toContain(OPENING.cottage);
			expect(kinds([])).not.toContain(OPENING.sash);
		});
	});

	/** How far the roof of a building, or anything on it, comes out of its footprint. */
	const furthest = (each: BuildingRecord, ways: WayRecord[] = []) => {
		const mesh = buildHouseMesh([each], ways, 1024)!;
		let far = 0;
		for (const { at, fabric } of vertices(mesh)) {
			if (fabric < COVER.red_tile) continue;
			far = Math.max(far, polygonDistance(each.footprint, at[0]! * 100, at[2]! * -100));
		}
		return far;
	};

	it("keeps its roof over its footprint, but for the eaves", () => {
		// Two walls that hardly turn, and a wing: where their eaves cross is a long way off.
		const bent: Position[] = [
			[1000, 1000],
			[1900, 1000],
			[2800, 1230],
			[2800, 1900],
			[1000, 1800],
		];
		for (let n = 0; n < 20; n++) {
			for (const cover of ["brown_tile", "slate", "metal"]) {
				const each = building(bent, [roof()], { ...BARE, id: `f_${n}`, cover, details: [] });
				expect(furthest(each)).toBeLessThan(50);
			}
		}
		// And a chimney is never beside the house.
		const ell: Position[] = [
			[1000, 1000],
			[3000, 1000],
			[3000, 1300],
			[1700, 1300],
			[1700, 2400],
			[1000, 2400],
		];
		for (let n = 0; n < 20; n++) {
			const each = building(ell, [roof()], { ...BARE, id: `f_${n}`, details: ["chimney"] });
			expect(furthest(each)).toBeLessThan(50);
		}
	});

	it("puts no porch over a road, or where the ground is well over the floor", () => {
		const chapel = building(HOUSE, [roof()], { ...BARE, use: "chapel" });
		const church = building(HOUSE, [roof()], { ...BARE, use: "church" });
		const near = (north: number, height: number) => [
			{
				...roadAt(north),
				line: [
					[0, north, height],
					[5000, north, height],
				],
			} as WayRecord,
		];
		for (const north of [650, 2150]) {
			expect(furthest(chapel, near(north, 10_000))).toBeLessThan(160);
		}
		// That of a church is to the south of it, whichever side the road is on.
		expect(furthest(church, near(650, 10_000))).toBeLessThan(160);
		expect(furthest(church)).toBeGreaterThan(200);
		const house = building(HOUSE, [roof()], { ...BARE, use: "house", details: ["porch"] });
		const count = (ways: WayRecord[]) => buildHouseMesh([house], ways, 1024)!.index.length;
		// On the level there is room between the two.
		expect(count(near(450, 10_000))).toBeGreaterThan(count(near(450, 10_200)));
	});

	it("draws a building once, whichever chunks it is in", () => {
		const over = building(box(-600, 1000, 1000, 800), [roof()]);
		const shifted = building(box(102_400 - 600, 1000, 1000, 800), [roof()]);
		const counts = [over, shifted].map((each) => buildHouseMesh([each], [], 1024)?.count ?? 0);
		expect(counts.reduce((sum, each) => sum + each)).toBe(1);
		expect(buildHouseMesh([], [], 1024)).toBeUndefined();
	});

	it("has a cover for every name in the format", () => {
		expect(new Set([...Object.values(WALL), ...Object.values(COVER), TRIM, FASCIA]).size).toBe(20);
	});
});
