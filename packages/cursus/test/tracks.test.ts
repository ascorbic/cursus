import { describe, expect, it } from "vite-plus/test";
import { SORTS_PICTURE, buildSurfaces, surfaceTable } from "../src/streaming/ground-cover.ts";
import { buildRoadField } from "../src/streaming/road-field.ts";
import { buildLines, packStrokes, STROKE_KINDS } from "../src/streaming/road-lines.ts";
import {
	buildPavements,
	buildPlainRoads,
	groundAt,
	KERB_RISE,
	ROAD_PART,
	type RoadMeshData,
} from "../src/streaming/road-mesh.ts";
import { joinRoads, type Point, type RoadWay } from "../src/streaming/roads.ts";
import {
	buildTrackField,
	inSplay,
	nearTrack,
	TRACK_REACH,
	trackLook,
	trackMouths,
	trackPieces,
	WHEELS,
} from "../src/streaming/tracks.ts";

const SIZE = 64;

function way(id: string, line: Point[], more: Partial<RoadWay> = {}): RoadWay {
	return {
		id,
		class: "way.road.minor",
		line,
		nodes: line.map(() => null),
		width: 6,
		good: true,
		reference: null,
		highway: "residential",
		oneWay: "no",
		lanes: null,
		laneMarkings: true,
		sidewalk: null,
		speedLimit: 30,
		roundabout: false,
		centreLine: null,
		marks: {},
		...more,
	};
}

const street = (more: Partial<RoadWay> = {}) =>
	way(
		"f_00000001",
		[
			[-50, 32.2],
			[32, 32.2],
			[120, 32.2],
		],
		{ nodes: ["a", "n", "b"], ...more },
	);
const track = (more: Partial<RoadWay> = {}) =>
	way(
		"f_00000002",
		[
			[32, 32.2],
			[32, 110],
		],
		{
			class: "way.track",
			highway: "track",
			ground: "chalk_track",
			width: 3,
			good: false,
			nodes: ["n", "far"],
			...more,
		},
	);

describe("trackLook", () => {
	const ids = Array.from({ length: 40 }, (_, k) => `f_${(k * 7919).toString(16).padStart(8, "0")}`);
	const looks = (more: Partial<RoadWay>, onRange = false) =>
		ids.map((id) => trackLook(track({ id, ...more }), onRange));

	it("has hardly any grass where tanks go, and stone where it has been laid", () => {
		for (const { grassy, earthy } of looks({}, true)) {
			expect(grassy).toBeLessThan(0.2);
			expect(earthy).toBeLessThan(0.35);
		}
		for (const { earthy } of looks({ surface: "gravel" })) expect(earthy).toBeGreaterThan(0.4);
	});

	it("differs from one farm track to the next, and not from one time to the next", () => {
		const grass = looks({}).map(({ grassy }) => grassy);
		expect(Math.max(...grass) - Math.min(...grass)).toBeGreaterThan(0.6);
		expect(looks({})).toEqual(looks({}));
	});
});

describe("buildTrackField", () => {
	const field = (ways: RoadWay[]) =>
		buildTrackField({ tracks: joinRoads(ways), size: SIZE, spacing: 1, corner: [0, 0] });

	it("has how far each place is from the middle of a track, by the track's own line", () => {
		const { middle } = field([track()]);
		for (const [x, away] of [
			[32, 0],
			[33, 1],
			[30, 2],
			[40, TRACK_REACH],
		] as const) {
			expect(middle[50 * SIZE + x]).toBeCloseTo(away, 5);
		}
	});

	it("puts the one line of a path where a track has those of its wheels", () => {
		const { middle } = field([track({ class: "way.path", highway: "bridleway", width: 1.5 })]);
		expect(middle[50 * SIZE + 32]).toBeCloseTo(WHEELS, 5);
	});

	it("has the line of a path through grass where it is, between samples as well as on them", () => {
		for (const x of [32, 32.5]) {
			const line: Point[] = [
				[x, 20],
				[x, 110],
			];
			const { middle, grassy } = field([
				track({ class: "way.path", highway: "footway", ground: "path", width: 1.5, line }),
			]);
			const at = (of: Float32Array, place: number) => {
				const [a, t] = [Math.floor(place), place - Math.floor(place)];
				return of[50 * SIZE + a]! * (1 - t) + of[50 * SIZE + a + 1]! * t;
			};
			expect(at(middle, x)).toBeCloseTo(WHEELS, 5);
			// Nowhere else near it does a line show.
			for (let place = x - 8; place < x + 8; place += 0.1) {
				if (Math.abs(place - x) < 0.45) continue;
				const shown = Math.abs(at(middle, place) - WHEELS) < 0.4 ? at(grassy, place) : 0;
				expect(shown, `${(place - x).toFixed(1)} m`).toBeLessThan(0.02);
			}
		}
	});

	it("is the same wherever the square is", () => {
		const moved = track({
			line: track().line.map(([x, y]) => [x - 16, y - 16]),
		});
		const other = buildTrackField({
			tracks: joinRoads([moved]),
			size: SIZE,
			spacing: 1,
			corner: [16, 16],
		});
		const { grassy, earthy } = field([track()]);
		const [here, there] = [50 * SIZE + 33, 34 * SIZE + 17];
		expect(other.grassy[there]).toBeCloseTo(grassy[here]!, 5);
		expect(other.earthy[there]).toBeCloseTo(earthy[here]!, 5);
	});
});

describe("nearTrack", () => {
	it("tells where wheels go on a way through grass, and the grass between them", () => {
		const pieces = trackPieces(joinRoads([track({ ground: "grassland" })]), SIZE);
		expect(nearTrack(pieces, 32 + WHEELS, 50)).toMatchObject({ wheel: true, isGrass: true });
		expect(nearTrack(pieces, 32, 50)).toMatchObject({ wheel: false, isGrass: true });
		expect(nearTrack(pieces, 45, 50)).toBeUndefined();
	});
});

describe("where a track comes out on to a road", () => {
	const roads = joinRoads([street()]);
	const [mouth, ...others] = trackMouths(roads, joinRoads([track()]));

	it("is at the edge of the road, on the track's side of it", () => {
		expect(others).toEqual([]);
		expect(mouth).toMatchObject({ side: 1 });
		expect(mouth!.edge[1]).toBeGreaterThan(35);
		expect(mouth!.edge[1]).toBeLessThan(35.6);
		expect(mouth!.direction[1]).toBeCloseTo(1, 5);
	});

	it("is wider right beside the road", () => {
		const [x, y] = mouth!.edge;
		expect(inSplay(mouth!, [x + 3, y + 0.2])).toBe(true);
		expect(inSplay(mouth!, [x + 3, y + 3.5])).toBe(false);
		expect(inSplay(mouth!, [x + 1, y + 3.5])).toBe(true);
		expect(inSplay(mouth!, [x, y + 6])).toBe(false);
	});

	it("has mud carried out on to the road, along its side for what turns left and the far side for what turns right", () => {
		const lines = { roads, decks: [], metres: SIZE, spacing: 1 };
		const mud = buildLines({ ...lines, mouths: [mouth!] }).filter(({ kind }) => kind === "mud");
		expect(mud.some(({ to }) => to[0] > 38)).toBe(true);
		expect(mud.some(({ to }) => to[0] < 26)).toBe(true);
		for (const { from, to, half } of mud) {
			// The track comes in from the north of a road that goes east, so left is east.
			const isFar = Math.min(from[1], to[1]) < 32;
			if (isFar) expect(to[0]).toBeLessThan(32);
			for (const [, y] of [from, to]) expect(y - half).toBeGreaterThan(29.2);
		}
		expect(buildLines(lines).some(({ kind }) => kind === "mud")).toBe(false);
	});
});

describe("how a road is mended", () => {
	const roads = joinRoads([street({ good: false, class: "way.road.service", highway: "service" })]);
	const mends = buildLines({ roads, decks: [], metres: SIZE, spacing: 1 }).filter(
		({ kind }) => kind === "patch",
	);

	it("has mends of more than one shape, all of them on the road", () => {
		expect(mends.length).toBeGreaterThan(3);
		expect(
			new Set(mends.map(({ round, half }) => Math.round((round! / half) * 10))).size,
		).toBeGreaterThan(1);
		for (const { from, to } of mends) {
			for (const [, y] of [from, to]) expect(Math.abs(y - 32.2)).toBeLessThan(3);
		}
	});

	it("packs the radius of a mend's corners, its tone, and what it is", () => {
		const patch = mends[0]!;
		const pixels = packStrokes([patch], SIZE);
		const first = [...Array(256).keys()].find((k) => pixels[k * 4 + 1]! > 0)!;
		const at = (pixels[first * 4]! + 1) * 4;
		expect(pixels[at]).toBeCloseTo(patch.tone!, 5);
		expect(pixels[at + 1]).toBeCloseTo(patch.round!, 5);
		expect(Math.floor(pixels[at + 3]! / 4) % 8).toBe(STROKE_KINDS.patch);
	});
});

const NAMES = ["", "grassland", "tarmac", "chalk_track", "built_up"];
const table = Object.fromEntries(NAMES.map((name, code) => [code, { name, priority: 1 }]));
/** Classes as they are drawn on the ground: the track, and the road over it. */
const codes = new Uint8Array(SIZE * SIZE).map((_, k) => {
	const [x, y] = [k % SIZE, Math.floor(k / SIZE)];
	if (Math.abs(y - 32.2) <= 3) return 2;
	return Math.abs(x - 32) <= 1.5 && y > 32 ? 3 : 4;
});
const isSealed = (a: number, b: number) => codes[b * SIZE + a] === 2;
const fieldOf = (roads: ReturnType<typeof joinRoads>) =>
	buildRoadField({ roads, decks: [], size: SIZE, spacing: 1, isSealed, isBuiltUp: () => true });

describe("a road beside a track", () => {
	it("has how far across it each place is, and not how far that is from the track", () => {
		const roads = fieldOf(joinRoads([street()]));
		const tracks = buildTrackField({
			tracks: joinRoads([track()]),
			size: SIZE,
			spacing: 1,
			corner: [0, 0],
		});
		const pictures = buildSurfaces({
			codes,
			size: SIZE,
			shares: surfaceTable(table),
			roads,
			tracks,
		});
		for (let x = 24; x <= 40; x++) {
			for (let y = 30; y <= 34; y++) {
				const across = pictures[(SIZE * SIZE + y * SIZE + x) * 4]! / 255;
				expect(across).toBeCloseTo(Math.abs(y - 32.2) / 3, 1);
			}
		}
		const middle = (x: number) => pictures[(SIZE * SIZE * SORTS_PICTURE + 50 * SIZE + x) * 4 + 1]!;
		expect(middle(32)).toBe(0);
		expect((middle(34) / 255) * TRACK_REACH).toBeCloseTo(2, 1);
	});
});

/** A hill that rises to the north, so that it is a bank on one side of the street. */
const ground = {
	samples: new Uint16Array(SIZE * SIZE).map((_, k) => 1000 + Math.floor(k / SIZE) * 10),
	layout: { scale: 0.01, offset: 50, noData: 65535 },
	size: SIZE,
	spacing: 1,
};

/** Corners of the triangles of one part, as x, height and northing. */
function corners({ positions, looks, index }: RoadMeshData, part: number) {
	return [...new Set(index)]
		.filter((k) => looks[k * 4 + 1] === part)
		.map((k) => ({
			x: positions[k * 3]!,
			height: positions[k * 3 + 1]!,
			y: -positions[k * 3 + 2]!,
			away: looks[k * 4]!,
		}));
}

describe("buildPavements", () => {
	const roads = joinRoads([street({ sidewalk: "both" })]);
	const mesh = buildPavements(roads, [], fieldOf(roads), ground)!;
	const top = corners(mesh, ROAD_PART.pavement);

	it("stands a kerb's height above the edge of the road, and is level across where the ground falls", () => {
		const south = top.filter(({ y }) => y < 32);
		expect(south.length).toBeGreaterThan(20);
		const road = groundAt(ground, 20, 29.2);
		for (const { height, y } of south) {
			expect(y).toBeGreaterThan(27.3);
			expect(y).toBeLessThan(29.3);
			expect(height).toBeCloseTo(road + KERB_RISE.whole, 2);
		}
	});

	it("is never beneath the ground, where that is a bank", () => {
		for (const { x, y, height } of top.filter(({ y }) => y > 32)) {
			expect(height).toBeGreaterThan(groundAt(ground, x, y) + 0.02);
		}
	});

	it("has a face towards the road that goes down into it", () => {
		const face = corners(mesh, ROAD_PART.kerb).filter(({ y }) => y < 32);
		const heights = face.map(({ height }) => height);
		expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThan(KERB_RISE.whole);
		for (const { y } of face) expect(y).toBeCloseTo(29.2, 1);
	});

	it("is dropped where a track crosses it", () => {
		const crossed = buildPavements(roads, joinRoads([track()]), fieldOf(roads), ground)!;
		const lowest = (data: RoadMeshData) =>
			Math.min(
				...corners(data, ROAD_PART.pavement)
					.filter(({ x, y, away }) => Math.abs(x - 32) < 1.5 && y > 35 && away < 0.05)
					.map(({ x, y, height }) => height - groundAt(ground, x, y)),
			);
		expect(lowest(crossed)).toBeLessThan(0.05);
		expect(lowest(mesh)).toBeGreaterThan(0.09);
	});

	it("is nothing where no street has one", () => {
		const bare = joinRoads([street({ sidewalk: "no" })]);
		expect(buildPavements(bare, [], fieldOf(bare), ground)).toBeUndefined();
	});
});

describe("buildPlainRoads", () => {
	const grades = new Uint8Array(256);
	grades[2] = ROAD_PART.dark;
	const main = street({
		class: "way.road.major",
		highway: "trunk",
		speedLimit: 60,
		sidewalk: "no",
		width: 7,
	});
	const mesh = buildPlainRoads({
		...ground,
		ways: { ways: [main], decks: [] },
		codes,
		grades,
		builtUp: new Uint8Array(256),
	})!;

	it("covers the road from edge to edge, in its own grade", () => {
		const road = corners(mesh, ROAD_PART.dark).map(({ y }) => y);
		expect(Math.min(...road)).toBeCloseTo(28.7, 1);
		expect(Math.max(...road)).toBeCloseTo(35.7, 1);
		expect(corners(mesh, ROAD_PART.good)).toEqual([]);
	});

	it("has a broken line down the middle and a whole one along each edge, above the road", () => {
		const paint = corners(mesh, ROAD_PART.paint);
		const along = (from: number, to: number) => paint.filter(({ y }) => y > from && y < to);
		const covered = (some: typeof paint) => new Set(some.map(({ x }) => Math.floor(x))).size;
		expect(covered(along(32, 32.4))).toBeGreaterThan(8);
		expect(covered(along(32, 32.4))).toBeLessThan(40);
		for (const edge of [along(29, 29.5), along(34.9, 35.4)])
			expect(edge.length).toBeGreaterThan(40);
		for (const { x, y, height } of paint)
			expect(height).toBeGreaterThan(groundAt(ground, x, y) + 0.02);
	});

	it("has triangles that face up", () => {
		const { positions, index } = mesh;
		for (let k = 0; k < index.length; k += 3) {
			const [a, b, c] = [index[k]! * 3, index[k + 1]! * 3, index[k + 2]! * 3];
			const [u, v] = [positions[b]! - positions[a]!, positions[b + 2]! - positions[a + 2]!];
			const [s, t] = [positions[c]! - positions[a]!, positions[c + 2]! - positions[a + 2]!];
			expect(v * s - u * t).toBeGreaterThanOrEqual(-1e-4);
		}
	});
});
