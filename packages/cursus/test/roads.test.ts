import { describe, expect, it } from "vite-plus/test";
import type { WayMark } from "../src/data/vectors.ts";
import checks from "./fixtures/road-checks.json" with { type: "json" };
import pavements from "./fixtures/pavement-checks.json" with { type: "json" };
import junctions from "./fixtures/junction-checks.json" with { type: "json" };
import { buildCanopy, buildLeafLight, buildWoods } from "../src/streaming/canopy.ts";
import { coverTable } from "../src/streaming/cover-rules.ts";
import { buildGroundCover, buildSurfaces, surfaceTable } from "../src/streaming/ground-cover.ts";
import {
	buildRoadField,
	type FieldInput,
	PAVEMENT,
	pavementsOf,
	roundedCorner,
} from "../src/streaming/road-field.ts";
import {
	buildLines,
	LEVELS,
	packStrokes,
	type Stroke,
	STROKE_PICTURE,
} from "../src/streaming/road-lines.ts";
import { giveWayOf, markingsOf } from "../src/streaming/road-rules.ts";
import {
	joinRoads,
	nearestOn,
	type Point,
	rankOf,
	type RoadDeck,
	type RoadWay,
	waysOnDeck,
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
	centreLine: null,
	marks: {},
	...more,
});
/** Metres from the edge of a road to the line along it. */
const EDGE_IN = 0.45;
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

const lines = (ways: RoadWay[], decks: RoadDeck[] = [], metres = SIZE - 1) =>
	buildLines({ roads: joinRoads(ways), decks, metres, spacing: 1 });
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

	const pavementAt = ({ edge, carriageway }: ReturnType<typeof field>, x: number, y: number) =>
		edge[y * SIZE + x]! < 0 && carriageway[y * SIZE + x]! > 0;
	const street = (more: Partial<RoadWay> = {}) =>
		minor(
			"f_1",
			[
				[0, 50],
				[199, 50],
			],
			{ highway: "residential", ...more },
		);

	it("has one pavement along a street with gaps in what is built up, and no scraps", () => {
		// A gap of 12 m in a long stretch, and 10 m of yard further on with fields around it.
		const isBuiltUp = (x: number) => (x < 100 && (x < 50 || x > 62)) || (x > 150 && x < 160);
		const found = field([street()], { isBuiltUp });
		for (let x = 2; x < 90; x++) expect(pavementAt(found, x, 54), `${x}`).toBe(true);
		for (let x = 110; x < 199; x++) expect(pavementAt(found, x, 54), `${x}`).toBe(false);
	});

	it("narrows a pavement to nothing where what is built up ends, and ends it square where the map does", () => {
		const isBuiltUp = (x: number) => x < 100;
		const { edge } = field([street()], { isBuiltUp });
		const last = (row: number) =>
			Array.from({ length: 80 }, (_, k) => 60 + k).findLast((x) => edge[row * SIZE + x]! < 0)!;
		// Further from the road it ends sooner.
		expect(last(53) - last(54)).toBeGreaterThan(0);
		const mapped = [
			minor(
				"f_1",
				[
					[0, 50],
					[100, 50],
				],
				{ nodes: ["a", "b"], sidewalk: "left" },
			),
			minor(
				"f_2",
				[
					[100, 50],
					[199, 50],
				],
				{ nodes: ["b", "c"], sidewalk: "no" },
			),
		];
		const square = field(mapped);
		expect(pavementAt(square, 98, 54)).toBe(true);
		expect(pavementAt(square, 102, 53)).toBe(false);
	});

	it("keeps the width of a pavement around a corner", () => {
		const ways = [
			minor(
				"f_1",
				[
					[0, 50],
					[100, 50],
					[199, 50],
				],
				{ nodes: ["a", "x", "b"], sidewalk: "both" },
			),
			minor(
				"f_2",
				[
					[100, 50],
					[100, 199],
				],
				{ nodes: ["x", "c"], sidewalk: "both" },
			),
		];
		// Four times as fine as usual, to see it between samples.
		const shift = ({ line, ...rest }: RoadWay) => ({
			...rest,
			line: line.map(([x, y]): Point => [x - 95, y - 45]),
		});
		const size = 81;
		const { edge, carriageway } = buildRoadField({
			roads: joinRoads(ways.map(shift)),
			decks: [],
			size,
			spacing: 0.25,
			isSealed: () => true,
			isBuiltUp: () => false,
		});
		// Out from the corner, half way between the two roads.
		const along = Array.from({ length: 30 }, (_, k) => 31 + k).map((k) => k * size + k + 0);
		const offset = (102.75 - 95 - (52.75 - 45)) / 0.25;
		const width = along
			.map((k) => k + offset)
			.filter((k) => edge[k]! < 0 && carriageway[k]! > 0).length;
		const metres = width * 0.25 * Math.SQRT2;
		expect(metres).toBeGreaterThan(PAVEMENT * 0.75);
		expect(metres).toBeLessThan(PAVEMENT * 1.3);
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
		["a main road in a world without types", { highway: null, reference: "A360" }, "centre"],
		["a trunk road with a kerb", { highway: "trunk", lanes: 2, speedLimit: 30 }, "centre"],
		["a main road through a village", { lanes: 2, speedLimit: 30 }, "centre"],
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
			return (
				(centre !== undefined) !== seen.centre || lanes > 0 !== seen.lanes || edges !== seen.edges
			);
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

describe("pavements that someone has looked at, on each side of a street", () => {
	type Check = (typeof pavements)[number];
	/** How many sides are as they are, of those that the photographs show. */
	const right = (sidewalkOf: (check: Check) => string | null) => {
		let [count, all] = [0, 0];
		for (const check of pavements) {
			const sidewalk = sidewalkOf(check);
			const one = way("f_1", [], { ...(check.way as Partial<RoadWay>), sidewalk });
			for (const [k, side] of pavementsOf(one).entries()) {
				const { [k]: seen } = check.seen;
				if (seen === null) continue;
				all++;
				const has = side === "yes" || (side === "if built up" && (check.built[k] ?? 0) >= 0.6);
				if (has === seen) count++;
			}
		}
		return { count, all };
	};

	it("gets more of them right by its rule than it would with none, if not by much", () => {
		const { count, all } = right(({ way: { sidewalk } }) => sidewalk);
		expect(all).toBe(44);
		expect(right(() => "no").count).toBe(26);
		expect(count).toBe(28);
	});

	it("gets most of them right where what was seen along a street has been recorded", () => {
		expect(right(({ fact, way: { sidewalk } }) => fact ?? sidewalk).count).toBe(35);
	});
});

describe("junctions that someone has looked at", () => {
	type Check = (typeof junctions)[number];
	const asWay = ({ id, ...more }: Check["major" | "minor"]) =>
		way(id, [], more as Partial<RoadWay>);
	const drawn = ({ major, minor: side, flow }: Check) =>
		rankOf(asWay(major)) > rankOf(asWay(side))
			? giveWayOf(asWay(side), asWay(major), flow as "both" | "towards" | "away")
			: undefined;
	const names = (wrong: Check[]) => wrong.map(({ name }) => name);
	const known = junctions.filter(({ seen }) => seen.giveWay !== null);

	it("has a line for giving way where there is none at only one of them", () => {
		expect(known.length).toBeGreaterThan(40);
		const wrong = known.filter((check) => drawn(check) && check.seen.giveWay === "none");
		expect(names(wrong)).toEqual(["The Common, south end"]);
	});

	it("leaves one out only where the map does not tell, or beside a way out of a roundabout", () => {
		const wrong = known.filter((check) => !drawn(check) && check.seen.giveWay !== "none");
		const kinds = Map.groupBy(wrong, ({ kind }) => kind);
		expect([...kinds].map(([kind, all]) => [kind, all.length])).toEqual([
			["village street onto a main road", 8],
			["two minor roads", 3],
			["roundabout", 1],
		]);
	});

	it("is right at every one of them where someone has said what is there", () => {
		for (const check of known) {
			const seen = check.seen.giveWay as WayMark;
			const [side, major] = [asWay(check.minor), asWay(check.major)];
			if (major.roundabout || check.flow === "away") continue;
			expect(giveWayOf(side, major, "both", seen)?.kind, check.name).toBe(
				seen === "none" ? undefined : seen,
			);
		}
	});

	it("has solid edge lines only where they have, but for three with a line on one side", () => {
		const wrong = junctions.filter(
			({ major, seen }) => markingsOf(asWay(major)).edges !== seen.edges,
		);
		expect(names(wrong)).toEqual(["Berwick Road", "The Common, north end", "Maddington"]);
	});
});

describe("roundedCorner", () => {
	it.each([90, 60, 130])("is an arc that touches both roads, at %i degrees", (degrees) => {
		// The roads' edges go out from the origin, and the ground is between them.
		const angle = (degrees * Math.PI) / 180;
		const facing = -Math.cos(angle);
		const radius = 4;
		const distance = (x: number, y: number) =>
			roundedCorner(y, x * Math.sin(angle) - y * Math.cos(angle), radius, facing);
		const start = radius / Math.tan(angle / 2);
		for (let k = 1; k < 10; k++) {
			const turn = (k / 10) * (Math.PI - angle);
			const [x, y] = [start - radius * Math.sin(turn), radius - radius * Math.cos(turn)];
			expect(distance(x, y)).toBeCloseTo(0, 6);
		}
		expect(distance(start + 1, 0.5)).toBeCloseTo(0.5, 6);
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

	const isGiveWay = ({ half }: Stroke) => half === 0.1;
	const giveWays = (strokes: Stroke[]) =>
		strokes.filter((each) => isGiveWay(each) && each.often > 0 && isPaint(each));

	it("has two lines for giving way, on the left of who comes up to it, and only on the minor road", () => {
		const across = giveWays(lines(junction({ speedLimit: 60 })));
		expect(across).toHaveLength(2);
		for (const { from, to } of across) {
			// Driving south to the junction, left is east.
			expect(Math.min(from[0], to[0])).toBeCloseTo(100, 1);
			expect(Math.max(from[0], to[0])).toBeGreaterThan(102.75);
			expect(Math.max(from[0], to[0])).toBeLessThan(107);
			expect(from[1]).toBeCloseTo(to[1], 5);
		}
		// The nearer carries on the line along the edge of the major road.
		const ys = across.map(({ from }) => from[1]).sort((a, b) => a - b);
		expect(ys[0]).toBeCloseTo(53.75 - EDGE_IN - 0.075 + 0.1, 5);
		expect(ys[1]! - ys[0]!).toBeCloseTo(0.5, 5);
		const none = (more: Partial<RoadWay>) => giveWays(lines(junction(more))).length;
		expect(none({ highway: "service", class: "way.road.service" })).toBe(0);
		// The map does not say who gives way, or what the roads are.
		expect(none({ highway: null })).toBe(0);
		const through = (highway: string) => {
			const line: Point[] = [
				[100, 2],
				[100, 50],
				[100, 199],
			];
			const nodes = ["d", "x", "c"];
			const [major] = junction();
			return giveWays(lines([{ ...major!, highway }, way("f_2", line, { nodes, highway })]));
		};
		expect(through("trunk")).toHaveLength(0);
		const lane = { highway: "unclassified", class: "way.road.minor" };
		const [major, side] = junction(lane);
		expect(giveWays(lines([{ ...major!, ...lane }, side!]))).toHaveLength(0);
		expect(none({ laneMarkings: false })).toBe(0);
		// Nobody comes up to it from a road that only leads away.
		expect(none({ oneWay: "forward" })).toBe(0);
		// All of the width is for who comes up to it here.
		const whole = giveWays(lines(junction({ oneWay: "backward" })));
		expect(whole).toHaveLength(2);
		for (const { from, to } of whole) expect(Math.min(from[0], to[0])).toBeLessThan(97.25);
	});

	it("has what someone has seen across the end of a street, whatever the rules say", () => {
		const village = (mark?: WayMark) => {
			const [major, side] = junction({
				highway: "residential",
				lanes: null,
				marks: mark ? { x: mark } : {},
			});
			return lines([{ ...major!, highway: "primary", speedLimit: 30 }, side!]);
		};
		expect(giveWays(village())).toHaveLength(0);
		expect(giveWays(village("double"))).toHaveLength(2);
		expect(giveWays(village("single"))).toHaveLength(1);
		expect(giveWays(village("none"))).toHaveLength(0);
		// A kerb goes all the way across, with no gap, and nothing is painted.
		const kerb = village("kerb").filter(({ kind }) => kind === "kerb");
		expect(giveWays(village("kerb"))).toHaveLength(0);
		const ends = kerb.flatMap(({ from, to }) => [from[0], to[0]]);
		expect(Math.min(...ends)).toBeLessThan(97.25);
		expect(Math.max(...ends)).toBeGreaterThan(102.75);
		for (const { from, to } of kerb) {
			expect(from[1]).toBeCloseTo(53.815, 2);
			expect(to[0] - from[0]).toBeLessThan(1);
		}
		// It is at the one end that it was seen at, and not at the other.
		const [major, side] = junction({ marks: { c: "none" } });
		expect(giveWays(lines([major!, side!]))).toHaveLength(2);
	});

	it("has two solid lines down the middle where someone has seen them, and none where there are none", () => {
		const road = (centreLine: RoadWay["centreLine"]) =>
			lines([
				way(
					"f_1",
					[
						[0, 50],
						[199, 50],
					],
					{ lanes: 2, centreLine },
				),
			]).filter(isPaint);
		const solid = road("double").filter(({ often }) => often === 0);
		expect(new Set(solid.map(({ from }) => Math.round((from[1] - 50) * 1000)))).toEqual(
			new Set([163, -163].map((each) => each + 0)),
		);
		expect(along(road("double"), 50, 20, 180)).not.toContain("#");
		expect(along(road(null), 50, 20, 180)).toContain("#");
		expect(road("none")).toHaveLength(0);
	});

	/** A ring of some ways, with a road in from the west and another out to the east. */
	const roundabout = (pieces: number, turn: number, size = 20, more: Partial<RoadWay> = {}) => {
		const at = (k: number): Point => {
			const angle = turn + (k / 24) * 2 * Math.PI;
			return [100 + size * Math.cos(angle), 100 - size * Math.sin(angle)];
		};
		const ring = Array.from({ length: pieces }, (_, n) => {
			const count = 24 / pieces;
			const points = Array.from({ length: count + 1 }, (__, k) => n * count + k);
			return way(`f_r${n}`, points.map(at), {
				nodes: points.map((k) => `r${k % 24}`),
				roundabout: true,
				oneWay: "forward",
				...more,
			});
		});
		const arm = (id: string, k: number, more: Partial<RoadWay>) => {
			const [x, y] = at(k);
			const [u, v] = [(x - 100) / size, (y - 100) / size];
			return way(
				id,
				[
					[x, y],
					[x + u * 70, y + v * 70],
				],
				{ nodes: [`r${k}`, `${id}:1`], ...more },
			);
		};
		return [
			...ring,
			arm("f_both", 0, {}),
			arm("f_in", 8, { oneWay: "backward", width: 4.5 }),
			arm("f_out", 16, { oneWay: "forward", width: 4.5 }),
		];
	};

	// The ring starts at the first of its ways, which is where an arm can meet it.
	it.each([
		[1, 0],
		[3, 0],
		[3, 1.1],
		[4, 2.5],
	])(
		"has one broken line across each way in to a roundabout of %i ways, and none across the way out",
		(pieces, turn) => {
			const across = giveWays(lines(roundabout(pieces, turn)));
			const away = across.map(({ from, to }) => {
				const middle = [(from[0] + to[0]) / 2 - 100, (from[1] + to[1]) / 2 - 100];
				return { out: Math.hypot(...middle), angle: Math.atan2(-middle[1]!, middle[0]!) - turn };
			});
			const near = (k: number) =>
				away.filter(({ angle }) => Math.cos(angle - (k / 24) * 2 * Math.PI) > 0.9);
			expect(near(0).length).toBeGreaterThan(0);
			expect(near(8).length).toBeGreaterThan(0);
			expect(near(16)).toHaveLength(0);
			// Along the edge of the ring, in one line.
			for (const { out } of away) expect(Math.abs(out - 23.85)).toBeLessThan(0.25);
			// Marks as long as the gaps between them, which are about a metre.
			for (const { often } of across) expect(Math.abs(1 / often - 2)).toBeLessThan(0.8);
		},
	);

	const isMini = ({ kind }: Stroke) => kind === "mini";

	it.each([
		[6.8, 30, true],
		[7.9, 20, true],
		// As large as this, or on a road as fast as this, one has an island.
		[6.8, 40, false],
		[6.8, null, false],
		[12, 30, false],
	])(
		"knows whether a ring of %s m at %s miles an hour is no more than paint",
		(size, limit, is) => {
			const ways = roundabout(3, 0, size, { speedLimit: limit });
			const { edge, carriageway } = field(ways);
			const middle = 100 * SIZE + 100;
			expect(edge[middle]! < 0).toBe(is);
			expect(carriageway[middle]! < 0).toBe(is);
			const found = lines(ways);
			expect(found.filter(isMini)).toHaveLength(is ? 1 : 0);
			if (!is) return;
			const [{ from, to, half, round }] = found.filter(isMini) as [Stroke];
			expect((from[0] + to[0]) / 2).toBeCloseTo(100, 1);
			expect(from[1]).toBeCloseTo(100, 1);
			// As at Shrewton: 5 m across the arrows, and a disc of 2.4 m.
			expect([half, round]).toEqual([2.5, 1.2]);
			// Short marks go across each way in, at the edge of the tarmac.
			const across = giveWays(found);
			expect(across.length).toBeGreaterThan(1);
			for (const { often, from: a } of across) {
				expect(Math.abs(1 / often - 0.9)).toBeLessThan(0.25);
				expect(Math.hypot(a[0] - 100, a[1] - 100)).toBeGreaterThan(size + 3);
			}
		},
	);

	it("has a kerb round the island of a roundabout, and not round a mini-roundabout", () => {
		const isKerb = ({ kind }: Stroke) => kind === "kerb";
		const kerbs = lines(roundabout(3, 0, 20, { width: 6 })).filter(isKerb);
		const total = kerbs.reduce((sum, { from, to }) => {
			for (const [x, y] of [from, to]) {
				expect(Math.abs(Math.hypot(x - 100, y - 100) - 17.07)).toBeLessThan(0.2);
			}
			return sum + Math.hypot(to[0] - from[0], to[1] - from[1]);
		}, 0);
		expect(total).toBeGreaterThan(2 * Math.PI * 16.9 * 0.97);
		expect(lines(roundabout(3, 0, 6.8, { speedLimit: 30 })).filter(isKerb)).toHaveLength(0);
	});

	it("has a pavement round the outside of a roundabout and never round its island", () => {
		const ways = roundabout(3, 0, 20, { sidewalk: "both", width: 6 });
		const { edge, carriageway } = field(ways, { isBuiltUp: () => true });
		const at = (out: number) => {
			const k = Math.round(100 - out * Math.SQRT1_2) * (SIZE + 1);
			return edge[k]! < 0 && carriageway[k]! > 0.2;
		};
		expect(at(20 + 3 + 0.8)).toBe(true);
		expect(at(20 - 3 - 0.8)).toBe(false);
	});

	it("paints a mini-roundabout that is a node, and stops every road short of it", () => {
		const arms = [0, 1, 2].map((k) => {
			const turn = (k * Math.PI) / 2;
			return way(
				`f_${k}`,
				[
					[100, 100],
					[100 + 80 * Math.cos(turn), 100 + 80 * Math.sin(turn)],
				],
				{ nodes: ["n_mini", `f_${k}:1`], minis: ["n_mini"], width: 6, speedLimit: 30 },
			);
		});
		const found = lines(arms);
		const [mini, ...others] = found.filter(isMini);
		expect(others).toHaveLength(0);
		expect((mini!.from[0] + mini!.to[0]) / 2).toBeCloseTo(100);
		// It fits between the edges of the road that goes straight on.
		expect(mini!.half).toBeLessThan(3);
		for (const { from, to } of found.filter(isPaint)) {
			for (const [x, y] of [from, to]) expect(Math.hypot(x - 100, y - 100)).toBeGreaterThan(2.99);
		}
		// Traffic keeps left, so what comes in from the east stops on the south half, and not the north.
		const marks = (side: number) =>
			Array.from({ length: 300 }, (_, k) => paintedAt(found, [103 + k / 100, 100 + side])).some(
				Boolean,
			);
		expect([marks(1.2), marks(-1.2)]).toEqual([false, true]);
	});

	/** A road that divides into a way for each direction, which draw apart slowly. */
	const divided = (width: number) => [
		way(
			"f_1",
			[
				[0, 100],
				[80, 100],
			],
			{ nodes: ["a", "x"], highway: "trunk", lanes: 2, width },
		),
		way(
			"f_2",
			[
				[80, 100],
				[199, 112],
			],
			{
				nodes: ["x", "b"],
				highway: "trunk",
				lanes: 2,
				width: 7.3,
				oneWay: "backward",
			},
		),
		way(
			"f_3",
			[
				[199, 88],
				[80, 100],
			],
			{
				nodes: ["c", "x"],
				highway: "trunk",
				lanes: 2,
				width: 7.3,
				oneWay: "backward",
			},
		),
	];

	it("has lines for lanes where a road divides, but none of one half on the other", () => {
		// Two lanes each way, and then two that go apart, as the A303 does by Longbarrow.
		for (const width of [7.8, 14.6]) {
			const ways = divided(width);
			const halves = joinRoads(ways).filter(({ half }) => half < 3.7);
			const dashes = lines(ways).filter(({ often, kind }) => often > 0 && kind === undefined);
			for (const { from, to } of dashes) {
				const middle: Point = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
				if (middle[0] < 81) continue;
				const over = halves.filter((half) => nearestOn(half, middle).away < half.half - 0.5);
				expect(over, `${width} m at ${middle.join()}`).toHaveLength(1);
			}
			expect(dashes.some(({ from }) => from[0] > 120)).toBe(true);
			// Where there is room for all of them at once, they go on without a break.
			if (width > 14) expect(dashes.some(({ from }) => from[0] > 79.5 && from[0] < 95)).toBe(true);
		}
	});

	it("lays a band of red surfacing in the lane that it was seen in, with bars across it", () => {
		const line: Point[] = [
			[20, 50],
			[180, 50],
		];
		const found = lines([way("f_1", line, { width: 7, redBands: [[100, 51.7]] })]);
		const [band, ...others] = found.filter(({ kind }) => kind === "red");
		expect(others).toHaveLength(0);
		expect(band!.from).toEqual([97, 51.75]);
		expect(band!.to).toEqual([103, 51.75]);
		const bars = found.filter(({ kind, from, to }) => !kind && Math.abs(from[0] - to[0]) < 0.01);
		expect(bars).toHaveLength(4);
		for (const { from, to } of bars) {
			expect(Math.min(from[1], to[1])).toBeGreaterThan(50.2);
			expect(Math.max(from[1], to[1])).toBeLessThan(53.3);
		}
	});

	it("has a hatched strip between two broken lines where somebody has seen one", () => {
		const road = (length: number) =>
			lines([
				way(
					"f_1",
					[
						[20, 50],
						[20 + length, 50],
					],
					{
						centreLine: "hatched",
						highway: "trunk",
						lanes: 2,
						speedLimit: 60,
						width: 7.8,
					},
				),
			]).filter(isPaint);
		const found = road(170);
		const along = found.filter(({ often, from }) => often > 0 && Math.abs(from[1] - 50) < 1);
		expect(new Set(along.map(({ from }) => from[1].toFixed(2)))).toEqual(
			new Set(["50.55", "49.45"]),
		);
		// Marks of 6 m, with gaps of 3 m.
		for (const { often, painted } of along) {
			expect(Math.abs(1 / often - 9)).toBeLessThan(0.3);
			expect(painted).toBeCloseTo(2 / 3);
		}
		// A bar in each mark and in each gap, further on at the end that is nearer who comes along.
		const bars = found.filter(({ from, to }) => from[1] < 49.6 && to[1] > 50.4);
		expect(Math.abs(bars.length - 170 / 4.5)).toBeLessThan(2);
		for (const { from, to } of bars) expect(to[0] - from[0]).toBeCloseTo(1.1);
		// And no other line down the middle.
		expect(
			found.filter(({ from, to }) => Math.abs(from[1] - 50) < 0.3 && Math.abs(to[1] - 50) < 0.3),
		).toHaveLength(0);
	});

	it("puts the halves of a wide road side by side as soon as it divides, with no step at its sides", () => {
		const roads = joinRoads(divided(14.6));
		const { edge } = field(divided(14.6));
		// The sides of the road are where they were until the halves are further apart than that.
		for (let x = 40; x < 110; x++) {
			for (const y of [94, 106]) expect(edge[y * SIZE + x], `${x}, ${y}`).toBeLessThan(-0.9);
			for (const y of [91, 109]) expect(edge[y * SIZE + x], `${x}, ${y}`).toBeGreaterThan(0);
		}
		// The line between the lanes of each is down its own middle from the start, and not across.
		const lanes = lines(divided(14.6))
			.filter((each) => isPaint(each) && each.often > 0)
			.flatMap(({ from, to }) => [from, to])
			.filter(([x]) => x > 79 && x < 112 && x !== 80);
		expect(lanes).toHaveLength(2);
		for (const [, y] of lanes) expect(Math.abs(Math.abs(y - 100) - 3.65)).toBeLessThan(0.1);
		// The lines along its sides go on too.
		const sides = lines(divided(14.6)).filter((each) => isPaint(each) && each.often === 0);
		for (let x = 40; x < 110; x += 0.5) {
			for (const sign of [1, -1]) {
				const near = sides.some(
					({ from, to }) =>
						Math.min(from[0], to[0]) <= x &&
						Math.max(from[0], to[0]) >= x &&
						Math.abs(from[1] - 100 - sign * (7.3 - EDGE_IN)) < 0.5,
				);
				expect(near, `${x}, ${sign}`).toBe(true);
			}
		}
		// They still meet what they met.
		const ends = roads.flatMap(({ nodes, length }) =>
			nodes.filter(({ at }) => at > 0.01 && at < length - 0.01),
		);
		expect(ends).toEqual([]);
	});

	it("never paints a stroke that has no length, which would fill the cells it is in", () => {
		for (const ways of [divided(14.6), divided(7.8), junction(), roundabout(3, 0)]) {
			for (const { from, to, often } of lines(ways)) {
				expect(Math.hypot(to[0] - from[0], to[1] - from[1])).toBeGreaterThan(0.01);
				expect(Number.isFinite(often)).toBe(true);
			}
		}
		const spot = { from: [9, 9], to: [9, 9], half: 0.1, often: Infinity, phase: 0 } as const;
		const packed = packStrokes([{ ...spot, painted: 0.5, level: 2 } as Stroke], 32);
		for (let cell = 0; cell < 64; cell++) expect(packed[cell * 4 + 1]).toBe(0);
	});

	describe.each([90, 60, 35, 120, 150])("where a road comes in at %i degrees", (degrees) => {
		const angle = (degrees * Math.PI) / 180;
		const far: Point = [100 + 90 * Math.cos(angle), 50 + 90 * Math.sin(angle)];
		const major = (reversed: boolean) => {
			const line: Point[] = [
				[0, 50],
				[100, 50],
				[199, 50],
			];
			const nodes = ["a", "x", "b"];
			return way("f_1", reversed ? line.reverse() : line, {
				nodes: reversed ? nodes.reverse() : nodes,
			});
		};
		const side = (reversed: boolean, more: Partial<RoadWay> = {}) =>
			minor("f_2", reversed ? [far, [100, 50]] : [[100, 50], far], {
				nodes: reversed ? ["c", "x"] : ["x", "c"],
				...more,
			});
		const cases = [0, 1, 2, 3].map((n) => [major(n % 2 === 1), side(n > 1)]);

		it("lies along the edge of the major road, from the middle of the minor one to its left", () => {
			// Where the middle of the minor road crosses the edge.
			const middle = 100 + 3.75 / Math.tan(angle);
			for (const ways of cases) {
				const found = lines(ways);
				const rows = giveWays(found);
				expect(rows).toHaveLength(2);
				for (const { from, to } of rows) {
					expect(from[1]).toBeCloseTo(to[1], 5);
					expect(from[1]).toBeGreaterThan(53.75);
					expect(from[1]).toBeLessThan(54.5);
					expect(Math.min(from[0], to[0])).toBeCloseTo(middle, 1);
					expect(Math.abs(to[0] - from[0])).toBeGreaterThan(2.4);
				}
				// The other half has one thin line in the same marks.
				const row = along(found, 53.8, middle - 3, middle - 0.3);
				expect(row).toMatch(/#+\.+#+/);
				expect(along(found, 54.45, middle - 3, middle - 0.1)).not.toContain("#");
			}
		});

		it("stays on tarmac", () => {
			for (const ways of cases) {
				const { carriageway } = field(ways);
				for (const { from, to } of giveWays(lines(ways))) {
					for (const [x, y] of [from, to]) {
						expect(carriageway[Math.round(y) * SIZE + Math.round(x)]!).toBeLessThan(0.8);
					}
				}
			}
		});

		it("is the same whichever square it is wanted for, and across the edge of one", () => {
			const shift = (one: RoadWay, by: number) => ({
				...one,
				line: one.line.map(([x, y]): Point => [x - by, y]),
			});
			for (const by of [60, 102]) {
				const there = lines(cases[0]!.map((one) => shift(one, by)));
				const here = lines(cases[0]!);
				for (let x = by + 0.05; x < 120; x += 0.1) {
					for (const y of [53.8, 53.85, 54.35]) {
						expect(paintedAt(there, [x - by, y])).toBe(paintedAt(here, [x, y]));
					}
				}
			}
		});
	});

	it("has a triangle on the lane that comes up to it, with its point towards the driver", () => {
		const found = lines(junction({ highway: "unclassified", lanes: null }));
		const sides = found.filter(
			(each) => isPaint(each) && each.often === 0 && each.half === 0.1 && each.from[1] > 54,
		);
		expect(sides).toHaveLength(2);
		for (const { from, to } of sides) {
			expect(to[0]).toBeCloseTo(100 + 5.5 / 4, 1);
			expect(to[1] - from[1]).toBeGreaterThan(3);
			expect(from[0]).toBeGreaterThan(100);
			expect(from[1]).toBeGreaterThan(54 + 2);
		}
	});

	it("gives a line to each of two roads that meet another at one place, and none past the end of one", () => {
		const cross = [
			junction()[0]!,
			minor(
				"f_2",
				[
					[100, 50],
					[100, 140],
				],
				{ nodes: ["x", "c"] },
			),
			minor(
				"f_3",
				[
					[100, 50],
					[100, 2],
				],
				{ nodes: ["x", "d"] },
			),
		];
		const rows = giveWays(lines(cross));
		expect(rows).toHaveLength(4);
		// Left is east for who drives south, and west for who drives north.
		for (const { from, to } of rows) {
			const middle = (from[0] + to[0]) / 2;
			expect(middle > 100).toBe(from[1] > 50);
		}
		// The main road ends here, and goes on as a smaller one.
		const goesOn = [
			way(
				"f_1",
				[
					[0, 50],
					[100, 50],
				],
				{ nodes: ["a", "x"] },
			),
			minor(
				"f_2",
				[
					[100, 50],
					[199, 50],
				],
				{ nodes: ["x", "c"] },
			),
		];
		expect(giveWays(lines(goesOn))).toHaveLength(0);
	});

	it("leaves out a street in a village, and has one on a faster road", () => {
		const street = (limit: number | null) => {
			const [major, side] = junction({ highway: "residential", lanes: null });
			return lines([{ ...major!, highway: "primary", speedLimit: limit }, side!]);
		};
		expect(giveWays(street(30))).toHaveLength(0);
		expect(giveWays(street(null))).toHaveLength(0);
		expect(giveWays(street(40))).toHaveLength(2);
		// Nor is there a line along the edge, or a break in the marks down the middle.
		for (const y of [53.45, 46.55]) expect(along(street(30), y, 80, 120)).not.toContain("#");
	});

	it("is on the deck where the junction is", () => {
		const open = Array.from({ length: 41 * 41 }, () => 1);
		const deck = { carries: ["f_1", "f_2"], x: 80, y: 30, columns: 41, open };
		const levels = (strokes: Stroke[]) => new Set(giveWays(strokes).map(({ level }) => level));
		expect(levels(lines(junction(), [deck]))).toEqual(new Set([LEVELS.deck]));
		expect(levels(lines(junction()))).toEqual(new Set([LEVELS.both]));
	});

	it("breaks the edge line across the mouth of a road, with its corners, and of a way into a yard", () => {
		const edge = 50 + 7.5 / 2 - EDGE_IN;
		const road = along(lines(junction()), edge, 80, 120);
		expect(road).toMatch(/^#{130,}[#.]+#{130,}$/);
		// It is not solid anywhere between the edges of the side road.
		expect(along(lines(junction()), edge, 97.25, 102.75)).not.toMatch(/#{8}/);
		const yard = lines(junction({ highway: "service", class: "way.road.service", width: 4 }));
		const marks = along(yard, edge, 90, 110).match(/\.+/g)!;
		expect(marks.length).toBeGreaterThan(1);
		for (const { length } of marks) expect(length).toBeGreaterThan(6);
		expect(along(lines(junction()), 100 - edge, 80, 120)).not.toContain(".");
	});

	it("gives longer marks near a junction", () => {
		const marks = along(lines(junction()), 50, 0, 199);
		const share = (from: number, to: number) =>
			marks.slice(from * 10, to * 10).replaceAll(".", "").length / (to - from) / 10;
		expect(share(70, 130)).toBeGreaterThan(0.6);
		expect(share(0, 45)).toBeLessThan(0.45);
	});

	it("has tarmac all along a deck that laps on to the road beyond the bridge, and not that beneath", () => {
		const bridge = way(
			"f_2",
			[
				[90, 50],
				[105, 50],
			],
			{ nodes: ["p", "q"] },
		);
		const ways = [
			way(
				"f_1",
				[
					[0, 50],
					[90, 50],
				],
				{ nodes: ["a", "p"] },
			),
			bridge,
			way(
				"f_3",
				[
					[105, 50],
					[107, 50],
				],
				{ nodes: ["q", "r"], width: 7 },
			),
			way(
				"f_4",
				[
					[107, 50],
					[199, 50],
				],
				{ nodes: ["r", "b"] },
			),
			way(
				"f_5",
				[
					[97, 0],
					[97, 199],
				],
				{ nodes: ["c", "d"] },
			),
		];
		const on = waysOnDeck(ways, { carries: ["f_2"], under: ["f_5"] });
		expect(on.map(({ id }) => id).sort()).toEqual(["f_1", "f_2", "f_3", "f_4"]);
		const all = field(on, { onDeck: true, isSealed: () => true });
		for (let x = 78; x < 120; x++) expect(all.edge[50 * SIZE + x], `${x}`).toBeLessThan(-3);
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
	it("leaves out patches, and not paint, where there are too many", () => {
		const stroke = { to: [3, 1], half: 0.1, often: 0, phase: 0, painted: 1, level: 0 } as const;
		const patches = Array.from({ length: 14 }, (_, k): Stroke => ({
			...stroke,
			from: [k / 10, 1],
			kind: "patch",
			tone: 0.1,
		}));
		const pixels = packStrokes([...patches, { ...stroke, from: [2.5, 2] }], 8);
		const [first, count] = [pixels[0]!, pixels[1]!];
		expect(count).toBe(12);
		const here = Array.from({ length: count }, (_, n) => pixels[(first + n * 2) * 4]);
		expect(here).toContain(2.5);
	});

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

	it("has no plants on it, and fewer and shorter ones right beside it", () => {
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
		expect(between(0, 0.3).length * 2).toBeLessThan(between(1.5, 1.8).length);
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

	it("lights a gap in a wood by the leaves around it, but not an avenue or open ground", () => {
		const lit = (test: (x: number, y: number) => boolean) => {
			const crowns: number[] = [];
			for (let y = 3; y < 100; y += 6) {
				for (let x = 3; x < 100; x += 6) if (test(x, y)) crowns.push(x, y, 4.5);
			}
			const canopy = buildCanopy(new Float32Array(crowns), 100);
			return { canopy, light: buildLeafLight(canopy, buildWoods(canopy, 100, 1), 100, 1) };
		};
		const middle = 51 * 100 + 51;
		const gap = lit((x, y) => x !== 51 || y !== 51);
		expect(gap.canopy[middle]).toBeLessThan(0.2);
		expect(gap.light[middle]).toBeGreaterThan(0.4);
		const avenue = lit((x) => (x > 30 && x < 42) || (x > 54 && x < 66));
		for (let x = 0; x < 100; x++) expect(avenue.light[50 * 100 + x]).toBeLessThan(0.3);
		// Well away from the edge of a wood there is none.
		const beside = lit((x) => x < 50);
		for (let x = 66; x < 100; x++) expect(beside.light[50 * 100 + x]).toBe(0);
	});
});
