import { describe, expect, it } from "vite-plus/test";
import checks from "./fixtures/road-checks.json" with { type: "json" };
import { buildCanopy, buildWoods } from "../src/streaming/canopy.ts";
import { coverTable } from "../src/streaming/cover-rules.ts";
import { buildGroundCover, buildSurfaces, surfaceTable } from "../src/streaming/ground-cover.ts";
import {
	buildRoadField,
	type FieldInput,
	PAVEMENT,
	pavementsOf,
} from "../src/streaming/road-field.ts";
import {
	buildLines,
	LEVELS,
	markingsOf,
	packStrokes,
	type Stroke,
	STROKE_PICTURE,
} from "../src/streaming/road-lines.ts";
import {
	joinRoads,
	nearestOn,
	type Point,
	type RoadDeck,
	type RoadWay,
} from "../src/streaming/roads.ts";

const SIZE = 200;

const way = (id: string, line: Point[], more: Partial<RoadWay> = {}): RoadWay => ({
	id,
	class: "way.road.major",
	line,
	nodes: line.map((_, k) => (k === 0 || k === line.length - 1 ? `${id}:${k}` : null)),
	width: 7.5,
	good: true,
	reference: null,
	highway: "primary",
	oneWay: "no",
	lanes: null,
	laneMarkings: true,
	sidewalk: null,
	speedLimit: null,
	roundabout: false,
	...more,
});
const minor = (id: string, line: Point[], more: Partial<RoadWay> = {}) =>
	way(id, line, { class: "way.road.minor", highway: "tertiary", width: 5.5, ...more });

/** As the pipeline paints them: each sample within half the width of the line as it was mapped. */
function isPainted(ways: RoadWay[]) {
	return (a: number, b: number) =>
		ways.some(({ line, width }) =>
			line.slice(1).some(([x1, y1], k) => {
				const [x0, y0] = line[k]!;
				const [dx, dy] = [x1 - x0, y1 - y0];
				const t = Math.min(1, Math.max(0, ((a - x0) * dx + (b - y0) * dy) / (dx * dx + dy * dy)));
				return Math.hypot(x0 + t * dx - a, y0 + t * dy - b) <= width / 2;
			}),
		);
}

function field(ways: RoadWay[], more: Partial<FieldInput> = {}) {
	const input = { decks: [], size: SIZE, spacing: 1, isBuiltUp: () => false };
	return buildRoadField({ roads: joinRoads(ways), isSealed: isPainted(ways), ...input, ...more });
}

const lines = (ways: RoadWay[], decks: RoadDeck[] = [], metres = SIZE - 1) => {
	const { carriageway } = field(ways, { decks });
	const edgeAt = ([x, y]: Point) => carriageway[Math.round(y) * SIZE + Math.round(x)] ?? 9;
	return buildLines({ roads: joinRoads(ways), decks, metres, spacing: 1, edgeAt });
};
const isPaint = ({ kind }: Stroke) => kind === undefined;

/** Whether there is paint at a place. */
function paintedAt(strokes: Stroke[], [x, y]: Point): boolean {
	return strokes.filter(isPaint).some(({ from, to, half, often, phase, painted }) => {
		const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
		const [dx, dy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
		const [u, v] = [x - from[0], y - from[1]];
		const t = u * dx + v * dy;
		if (t < 0 || t > length || Math.abs(u * dy - v * dx) > half) return false;
		const mark = phase + t * often;
		return often === 0 || mark - Math.floor(mark) < painted;
	});
}
/** Paint along a line from west to east, every 10 cm. */
const along = (strokes: Stroke[], y: number, from: number, to: number) =>
	Array.from({ length: Math.round((to - from) * 10) }, (_, k) =>
		paintedAt(strokes, [from + k / 10 + 0.05, y]) ? "#" : ".",
	).join("");

describe("joinRoads", () => {
	it("joins ways that go on from each other, whichever way each was drawn", () => {
		const shared = { nodes: ["a", "b"] };
		const roads = joinRoads([
			way(
				"f_1",
				[
					[10, 50],
					[60, 50],
				],
				shared,
			),
			way(
				"f_2",
				[
					[150, 52],
					[60, 50],
				],
				{ nodes: ["c", "b"] },
			),
			minor(
				"f_3",
				[
					[60, 50],
					[60, 90],
				],
				{ nodes: ["b", "d"] },
			),
		]);
		expect(
			roads.map(({ ways }) => new Set(ways.map((each) => each.way.id)).size).sort((a, b) => a - b),
		).toEqual([1, 2]);
	});

	it("moves no corner by more than half a metre", () => {
		const bent = way("f_1", [
			[10, 10],
			[60, 20],
			[90, 90],
			[180, 95],
		]);
		const [road] = joinRoads([bent]);
		for (const corner of bent.line) expect(nearestOn(road!, corner).away).toBeLessThan(0.5);
		// It no longer turns sharply anywhere.
		const angles = road!.line
			.slice(1)
			.map(([x, y], k) => Math.atan2(y - road!.line[k]![1], x - road!.line[k]![0]));
		for (const [k, angle] of angles.slice(1).entries()) {
			expect(Math.abs(angle - angles[k]!)).toBeLessThan(0.25);
		}
	});
});

describe("buildRoadField", () => {
	it("agrees with the classes of the ground to within their resolution", () => {
		const ways = [
			way("f_1", [
				[-20, 30],
				[60, 50],
				[110, 120],
				[230, 150],
			]),
		];
		const painted = isPainted(ways);
		const { edge } = field(ways);
		let [on, off] = [0, 0];
		for (let k = 0; k < edge.length; k++) {
			if (Math.abs(edge[k]!) < 1) continue;
			const isOn = edge[k]! < 0;
			expect(painted(k % SIZE, Math.floor(k / SIZE))).toBe(isOn);
			if (isOn) on++;
			else off++;
		}
		expect(Math.min(on, off)).toBeGreaterThan(500);
	});

	it("rounds the corners of a junction, and leaves the far side straight", () => {
		const ways = [
			way(
				"f_1",
				[
					[0, 50],
					[100, 50],
					[199, 50],
				],
				{ nodes: [null, "x", null] },
			),
			minor(
				"f_2",
				[
					[100, 50],
					[100, 150],
				],
				{ nodes: ["x", null] },
			),
		];
		const { edge } = field(ways);
		const at = (x: number, y: number) => edge[y * SIZE + x]!;
		// Just outside the corner where the two edges meet.
		expect(at(103, 54)).toBeLessThan(0);
		for (let x = 80; x < 120; x++) {
			expect(at(x, 46)).toBeCloseTo(0.25, 1);
			expect(at(x, 47)).toBeCloseTo(-0.75, 1);
		}
	});

	it("leaves out what makes no mark on the ground, and what a deck carries above it", () => {
		const over = way("f_1", [
			[0, 50],
			[199, 50],
		]);
		expect(field([over], { isSealed: () => false }).edge.every((value) => value > 0)).toBe(true);
		const open = Array.from({ length: 21 * 21 }, () => 1);
		const deck = { carries: ["f_1"], x: 90, y: 40, columns: 21, open };
		const { edge } = field([over], { decks: [deck] });
		expect(edge[50 * SIZE + 100]).toBeGreaterThan(0);
		expect(edge[50 * SIZE + 60]).toBeLessThan(0);
	});

	it("has a pavement only where the map says so, or beside a street on ground that is built up", () => {
		const line: Point[] = [
			[0, 50],
			[199, 50],
		];
		const beyond = (one: RoadWay, isBuiltUp = (_: number, b: number) => b > 50) => {
			const { edge, carriageway } = field([one], { isBuiltUp });
			const has = (y: number) =>
				edge[y * SIZE + 100]! < 0 && carriageway[y * SIZE + 100]! > 0 ? "yes" : "no";
			return [has(54), has(46)];
		};
		const street = (more: Partial<RoadWay>) =>
			minor("f_1", line, { highway: "residential", ...more });
		expect(PAVEMENT).toBeGreaterThan(1.3);
		expect(beyond(street({}))).toEqual(["yes", "no"]);
		expect(beyond(street({}), () => false)).toEqual(["no", "no"]);
		expect(beyond(street({ good: false }))).toEqual(["no", "no"]);
		expect(beyond(street({ highway: "unclassified" }))).toEqual(["no", "no"]);
		expect(beyond(street({ sidewalk: "no" }))).toEqual(["no", "no"]);
		// To the right of a road that runs east is south.
		expect(beyond(minor("f_1", line, { sidewalk: "right" }), () => false)).toEqual(["no", "yes"]);
		const back = minor("f_1", line.toReversed(), { sidewalk: "right" });
		expect(beyond(back, () => false)).toEqual(["yes", "no"]);
	});
});

describe("markingsOf", () => {
	const of = (more: Partial<RoadWay>) => {
		const { centre, lanes, edges } = markingsOf(way("f_1", [], more));
		return [centre && "centre", lanes > 0 && `${lanes} lanes`, edges && "edges"]
			.filter(Boolean)
			.join(", ");
	};
	const small = { class: "way.road.minor", width: 5.5 };
	it.each([
		["a main road", {}, "centre"],
		["a trunk road", { highway: "trunk", lanes: 2 }, "centre, edges"],
		[
			"one side of a trunk road",
			{ highway: "trunk", lanes: 2, oneWay: "forward" },
			"1 lanes, edges",
		],
		["a slip road", { highway: "trunk_link", lanes: 1, oneWay: "forward" }, ""],
		["a main road in a world without types", { highway: null }, "centre"],
		[
			"a tertiary road whose lanes are mapped",
			{ ...small, highway: "tertiary", lanes: 2 },
			"centre",
		],
		["one whose lanes are not", { ...small, highway: "tertiary" }, ""],
		["one with a single lane", { ...small, highway: "tertiary", lanes: 1 }, ""],
		[
			"one that is mapped as unmarked",
			{ ...small, highway: "tertiary", lanes: 2, laneMarkings: false },
			"",
		],
		["a lane", { ...small, highway: "unclassified" }, ""],
		["a lane that is mapped as two", { ...small, highway: "unclassified", lanes: 2 }, "centre"],
		["a street", { ...small, highway: "residential" }, ""],
		["a yard", { class: "way.road.service", highway: "service", lanes: 2, width: 4 }, ""],
		["a worn road", { good: false }, ""],
		["a sealed track", { class: "way.track", highway: "track", width: 3 }, ""],
	] as [string, Partial<RoadWay>, string][])("gives %s the lines it has", (_, more, expected) => {
		expect(of(more)).toBe(expected);
	});
});

describe("roads that someone has looked at", () => {
	// Each is a photograph that faces along a road, by its identifier on Mapillary.
	const asWay = ({ way: { id, ...more } }: (typeof checks)[number]) =>
		way(id, [], more as Partial<RoadWay>);

	it("has the lines that they have, but for two that the map does not tell of", () => {
		const wrong = checks.filter((check) => {
			const { centre, lanes, edges } = markingsOf(asWay(check));
			const { seen } = check;
			return centre !== seen.centre || lanes > 0 !== seen.lanes || edges !== seen.edges;
		});
		expect(checks.length).toBeGreaterThan(30);
		// A street with a centre line, and a road that is mapped as having none.
		expect(wrong.map(({ photograph }) => photograph)).toEqual([
			"2825299271113917",
			"1192199277867421",
		]);
	});

	it("can have a pavement where they have one, but for one", () => {
		const wrong = checks.filter((check) => {
			const can = pavementsOf(asWay(check)).some((side) => side !== "no");
			return check.seen.pavement !== null && can !== check.seen.pavement;
		});
		expect(wrong.map(({ photograph }) => photograph)).toEqual(["801423794085534"]);
	});
});

describe("buildLines", () => {
	it("runs evenly through the join between two ways of one road", () => {
		const whole = lines([
			way(
				"f_1",
				[
					[0, 50],
					[199, 50],
				],
				{ nodes: ["a", "c"] },
			),
		]);
		const parts = lines([
			way(
				"f_1",
				[
					[0, 50],
					[83, 50],
				],
				{ nodes: ["a", "b"] },
			),
			way(
				"f_2",
				[
					[199, 50],
					[83, 50],
				],
				{ nodes: ["c", "b"] },
			),
		]);
		const marks = along(whole, 50, 0, 199);
		expect(along(parts, 50, 0, 199)).toBe(marks);
		const gaps = marks.match(/#+/g)!.map(({ length }) => length);
		expect(gaps.length).toBeGreaterThan(15);
		expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
	});

	it("has marks in the same places for whichever square they are wanted", () => {
		const line: Point[] = [
			[0, 50],
			[90, 60],
			[199, 50],
		];
		const nodes = ["a", null, "c"];
		const here = lines([way("f_abcdef1", line, { nodes })]);
		const moved = line.map(([x, y]): Point => [x - 32, y]);
		const there = lines([way("f_abcdef1", moved, { nodes })]);
		for (let x = 40; x < 150; x += 0.5) {
			for (const y of [58, 59, 59.6, 60]) {
				expect(paintedAt(there, [x - 32, y])).toBe(paintedAt(here, [x, y]));
			}
		}
		const patches = (strokes: Stroke[], by: number) =>
			strokes
				.filter(({ kind, from }) => kind === "patch" && from[0] + by > 45 && from[0] + by < 150)
				.map(({ from, half }) => [Math.round((from[0] + by) * 100), Math.round(half * 100)]);
		expect(patches(here, 0).length).toBeGreaterThan(0);
		expect(patches(there, 32)).toEqual(patches(here, 0));
	});

	const junction = (more: Partial<RoadWay> = {}) => [
		way(
			"f_1",
			[
				[0, 50],
				[100, 50],
				[199, 50],
			],
			{ nodes: ["a", "x", "b"], highway: "trunk" },
		),
		minor(
			"f_2",
			[
				[100, 50],
				[100, 199],
			],
			{ nodes: ["x", "c"], lanes: 2, ...more },
		),
	];

	it("stops a minor road's line short, and runs the major road's through", () => {
		const found = lines(junction());
		const own = found.filter(
			(each) => isPaint(each) && each.half < 0.1 && Math.abs(each.from[0] - each.to[0]) < 0.01,
		);
		for (let y = 50.3; y < 53.75; y += 0.05) expect(paintedAt(own, [100, y])).toBe(false);
		// Further on it has one.
		const up = Array.from({ length: 400 }, (_, k) => paintedAt(own, [100, 56 + k / 10]));
		expect(up.filter(Boolean).length).toBeGreaterThan(100);
		expect(along(found, 50, 70, 130)).toMatch(/#+\.+#+\.+#+/);
		expect(along(found, 50, 95, 105)).toContain("#");
	});

	it("has two lines for giving way, on the left of who comes up to it, and only on the minor road", () => {
		const across = lines(junction()).filter(({ half }) => half === 0.1);
		expect(across).toHaveLength(2);
		for (const { from, to } of across) {
			// Driving south to the junction, left is east.
			expect(Math.min(from[0], to[0])).toBeGreaterThan(99.9);
			expect(Math.max(from[0], to[0])).toBeGreaterThan(102);
			expect(from[1]).toBeGreaterThan(53.75);
			expect(from[1]).toBeLessThan(55);
		}
		const none = (more: Partial<RoadWay>) =>
			lines(junction(more)).filter(({ half }) => half === 0.1).length;
		expect(none({ good: false })).toBe(0);
		expect(none({ highway: "service", class: "way.road.service" })).toBe(0);
		// Nobody comes up to it from a road that only leads away.
		expect(none({ oneWay: "forward" })).toBe(0);
		expect(none({ oneWay: "backward" })).toBe(2);
	});

	it("breaks the edge line across the mouth of a road, but not for a way into a yard", () => {
		const edge = 50 + 7.5 / 2 - 0.3;
		expect(along(lines(junction()), edge, 97.5, 102.5)).toMatch(/#\.+#/);
		const yard = lines(junction({ highway: "service", class: "way.road.service", width: 4 }));
		expect(along(yard, edge, 90, 110)).not.toContain(".");
		expect(along(lines(junction()), 100 - edge, 90, 110)).not.toContain(".");
	});

	it("gives longer marks near a junction", () => {
		const marks = along(lines(junction()), 50, 0, 199);
		const share = (from: number, to: number) =>
			marks.slice(from * 10, to * 10).replaceAll(".", "").length / (to - from) / 10;
		expect(share(70, 130)).toBeGreaterThan(0.6);
		expect(share(0, 45)).toBeLessThan(0.45);
	});

	it("tells a road on a deck from one beneath", () => {
		const ways = [
			way("f_1", [
				[0, 50],
				[199, 50],
			]),
			minor(
				"f_2",
				[
					[100, 0],
					[100, 199],
				],
				{ lanes: 2 },
			),
		];
		const open = Array.from({ length: 41 * 41 }, () => 1);
		const found = lines(ways, [{ carries: ["f_1"], x: 80, y: 30, columns: 41, open }]);
		const levels = (test: (stroke: Stroke) => boolean) =>
			new Set(found.filter((each) => isPaint(each) && test(each)).map(({ level }) => level));
		const inside = ([x, y]: Point) => x > 79 && x < 121 && y > 29 && y < 71;
		const east = ({ from, to }: Stroke) => Math.abs(from[1] - to[1]) < 0.01;
		expect(levels((each) => inside(each.from) && inside(each.to) && east(each))).toEqual(
			new Set([LEVELS.deck]),
		);
		expect(levels((each) => inside(each.from) && inside(each.to) && !east(each))).toEqual(
			new Set([LEVELS.ground]),
		);
	});
});

describe("packStrokes", () => {
	it("lists every stroke in each cell that it comes near", () => {
		const strokes = lines([
			way(
				"f_1",
				[
					[3, 5],
					[180, 170],
				],
				{ highway: "trunk" },
			),
		]);
		const pixels = packStrokes(strokes, SIZE - 1);
		const { cell } = STROKE_PICTURE;
		const across = Math.ceil((SIZE - 1) / cell);
		for (const { from, to } of strokes) {
			for (const share of [0, 0.3, 0.7, 1]) {
				const [x, y] = [0, 1].map((n) => from[n]! + (to[n]! - from[n]!) * share) as [
					number,
					number,
				];
				const at = (Math.floor(y / cell) * across + Math.floor(x / cell)) * 4;
				const [first, count] = [pixels[at]!, pixels[at + 1]!];
				const here = Array.from({ length: count }, (_, n) => pixels[(first + n * 2) * 4]);
				expect(here).toContain(Math.fround(from[0]));
			}
		}
	});
});

describe("the ground beside a road", () => {
	const names = ["", "grassland", "tarmac", "arable"];
	const table = Object.fromEntries(names.map((name, code) => [code, { name, priority: 1 }]));
	const ways = [
		way("f_1", [
			[-20, 40.3],
			[220, 71.7],
		]),
	];
	const painted = isPainted(ways);
	const { edge } = field(ways);

	it("has its edge where the road's own line does, between samples", () => {
		const codes = new Uint8Array(SIZE * SIZE).map((_, k) =>
			painted(k % SIZE, Math.floor(k / SIZE)) ? 2 : 1,
		);
		const roads = field(ways);
		const pictures = buildSurfaces({ codes, size: SIZE, shares: surfaceTable(table), roads });
		const sealed = (x: number, y: number) => pictures[(y * SIZE + x) * 4 + 2]! / 255;
		const slope = 31.4 / 240;
		const half = 3.75 * Math.hypot(1, slope);
		for (let x = 20; x < 180; x += 7) {
			const north = 40.3 + (x + 20) * slope + half;
			const y = Math.floor(north);
			const [below, above] = [sealed(x, y), sealed(x, y + 1)];
			expect(below + (above - below) * (north - y)).toBeCloseTo(0.5, 1);
			const crossing = y + (below - 0.5) / (below - above);
			expect(Math.abs(crossing - north)).toBeLessThan(0.03);
		}
	});

	it("has no plants on it, and few and short ones right beside it", () => {
		const size = 25;
		const plants: { away: number; height: number }[] = [];
		for (const [i, j] of [
			[60, 40],
			[76, 44],
			[92, 46],
			[108, 48],
		] as const) {
			const pick = <T extends { [n: number]: number }>(
				into: T,
				of: (x: number, y: number) => number,
			) => {
				for (let k = 0; k < size * size; k++) {
					(into as Record<number, number>)[k] = of(i + (k % size), j + Math.floor(k / size));
				}
				return into;
			};
			const window = {
				i,
				j,
				size,
				codes: pick(new Uint8Array(size * size), (x, y) => (painted(x, y) ? 2 : 1)),
				samples: new Uint16Array(size * size).fill(100),
			};
			const data = buildGroundCover({
				window,
				layout: { scale: 1, offset: 0, noData: 65535 },
				spacing: 1,
				table: coverTable(table),
				palette: new Float32Array(256 * 8).fill(0.3),
				density: 1,
				setting: {
					edge: pick(new Float32Array(size * size), (x, y) => edge[y * SIZE + x]!),
					woods: new Float32Array(size * size),
				},
			})!;
			const [road] = joinRoads(ways);
			for (let n = 0; n < data.count; n++) {
				const [x, , z, height] = data.feet.subarray(n * 4, n * 4 + 4);
				const { away } = nearestOn(road!, [i + 4 + x!, j + 4 - z!]);
				plants.push({ away: away - 3.75, height: height! });
			}
		}
		expect(Math.min(...plants.map(({ away }) => away))).toBeGreaterThan(0);
		const between = (low: number, high: number) =>
			plants.filter(({ away }) => away >= low && away < high);
		expect(between(0, 0.3).length).toBeGreaterThan(0);
		expect(between(0, 0.3).length * 3).toBeLessThan(between(1.5, 1.8).length);
		const mean = (some: typeof plants) =>
			some.reduce((sum, { height }) => sum + height, 0) / some.length;
		expect(mean(between(0, 0.5)) * 1.7).toBeLessThan(mean(between(1.5, 2.5)));
	});
});

describe("buildWoods", () => {
	it("is a wood inside one, and not beneath an avenue", () => {
		const trees = (test: (x: number, y: number) => boolean) => {
			const crowns: number[] = [];
			for (let y = 3; y < 100; y += 6) {
				for (let x = 3; x < 100; x += 6) if (test(x, y)) crowns.push(x, y, 4.5);
			}
			return buildWoods(buildCanopy(new Float32Array(crowns), 100), 100, 1);
		};
		const wood = trees(() => true);
		expect(wood[50 * 100 + 50]).toBeGreaterThan(0.9);
		// Two rows on each side of a road.
		const avenue = trees((x) => (x > 30 && x < 42) || (x > 54 && x < 66));
		for (let x = 30; x < 70; x++) expect(avenue[50 * 100 + x]).toBeLessThan(0.3);
	});
});
