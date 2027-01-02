import type { BuildingRecord, Position, WayRecord } from "../data/vectors.ts";
import {
	chance,
	COVER,
	type Dress,
	dressBuildings,
	type House,
	FASCIA,
	OPENING,
	paintOf,
	storeysOf,
	tintOf,
	TRIM,
	WALL,
} from "./house-rules.ts";
import { postCorners, postsOf } from "./canopy-posts.ts";
import { polygonDistance, ringArea, segmentDistance } from "./polygon.ts";
import { Builder, frameAt } from "./house-builder.ts";
import {
	addThatch,
	addThatchHood,
	DEEP,
	endOf,
	makeThatch,
	thatchedParts,
	thatchOver,
	type Thatch,
	type ThatchSide,
	UPPER,
} from "./thatch.ts";
import { BLANK, type Openings } from "./house-openings.ts";
import {
	addBattlements,
	addBayWindow,
	addBench,
	addBoard,
	addButtress,
	addChimneys,
	addDormers,
	addDownpipe,
	addHangingSign,
	addPorch,
	addPriceSign,
	addPumps,
	addChurchDoor,
	TIMBER,
} from "./house-parts.ts";
import { heightOn, type RoofPart, roofHeight, topOf, underSlope } from "./roof-shape.ts";
import { fill, wallTop } from "./roof-shell.ts";
import { belongs, boundingSphere, FOOTING, type SolidMeshData, triangulate } from "./solid-mesh.ts";

/** Triangles for the buildings of a chunk, in metres, with x east, y up and z south. */
export interface HouseMeshData {
	/** x and z are from the chunk's south-west corner; y is above datum. */
	positions: Float32Array<ArrayBuffer>;
	/** Per vertex: the unit normal as signed normalised bytes, and then nothing. */
	normals: Int8Array<ArrayBuffer>;
	/**
	 * Per vertex, in metres. Of a wall: how far along it, how high above the ground, its whole
	 * length, and how far below the roof. Of a roof: along the eaves, up the slope from the ridge
	 * (so below 0), and 0 twice.
	 */
	places: Float32Array<ArrayBuffer>;
	/**
	 * Per vertex: a `WALL`, `COVER`, `TRIM` or `FASCIA`, the tint of it, the height of a storey in units of
	 * 2 cm, and how pale woodwork is. Of a wall, the last is 0 if its foot is painted black.
	 */
	fabrics: Uint8Array<ArrayBuffer>;
	/** Per vertex: an `OPENING`, how many across, how many storeys, and which has a door, from 1. */
	openings: Uint8Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
	sphere: SolidMeshData["sphere"];
	/** How many buildings are in it. */
	count: number;
}

/** What is beside one wall of a part: open ground, another part of the building, or another building. */
type Beside = "open" | "part" | "building";

interface Edge {
	from: Position;
	to: Position;
	/** In centimetres. */
	length: number;
	/** Direction of length 1 out of the building. */
	out: Position;
	beside: Beside;
	/** Whether the wall is at an end of the ridge, and not under the eaves. */
	end: boolean;
	/** Centimetres that the roof goes on past it. */
	over: number;
}

/** In centimetres: how far roofs stick out at the eaves and at the ends, and how thick they are. */
const OVERHANG = {
	thatch: { eaves: 40, end: 24, thick: 38 },
	felt: { eaves: 8, end: 8, thick: 22 },
	metal: { eaves: 14, end: 10, thick: 12 },
	tiles: { eaves: 30, end: 14, thick: 17 },
	// Bare feet of rafters, and tiles bedded on the wall at the ends, with no boards.
	old: { eaves: 20, end: 6, thick: 8 },
} as const;

/** As far as any eaves go, in centimetres. */
const MOST_OVER = 62;

/** How far a canopy goes past its posts is in its footprint, so this only gives it an edge. */
const LIP = 1;

interface Overhang {
	eaves: number;
	end: number;
	thick: number;
}

/** A roof over pumps has a deep edge, which is the sign of the place. */
const thicknessOf = ({ building, pumps }: House, part: RoofPart) =>
	pumps ? Math.max(95, part.eaves - building.minHeight) : part.eaves - building.minHeight;

/** Whether a part of a church is its tower, which is small for how high it stands. */
function isTower({ building, parts, dress }: House, part: RoofPart): boolean {
	if (dress.kind !== "church" || parts.length < 2 || building.open) return false;
	const level = part.form === "flat" || (part.form === "hipped" && part.ridge - part.eaves > 250);
	const others = parts.filter((other) => other !== part);
	const around = ringArea(part.rings[0]!) / 2e4;
	return (
		level &&
		around < 90 &&
		part.eaves > 600 &&
		others.every(({ eaves, ridge }) => part.eaves > (eaves + ridge) / 2)
	);
}

function overhang(house: House, part: RoofPart): Overhang {
	const { dress, building } = house;
	const { cover } = dress;
	if (building.open) return { eaves: LIP, end: LIP, thick: thicknessOf(house, part) };
	if (isTower(house, part)) return { eaves: 4, end: 4, thick: 12 };
	// Its thatch comes down to where people have to stoop.
	if (dress.kind === "hut") return { eaves: 62, end: 62, thick: 42 };
	if (dress.age === "old" && !dress.paleTrim && cover !== "thatch" && cover !== "felt") {
		return OVERHANG.old;
	}
	return cover === "thatch" || cover === "felt" || cover === "metal"
		? OVERHANG[cover]
		: OVERHANG.tiles;
}

const between = (from: Position, to: Position, t: number): Position => [
	from[0] + (to[0] - from[0]) * t,
	from[1] + (to[1] - from[1]) * t,
];

/** Centimetres within which a wall counts as being against something. */
const AGAINST = 35;

/** How far the roof of a wing goes on into the part that it is joined to, to meet its slope. */
function runInto(part: RoofPart, other: RoofPart, from: Position, out: Position): number {
	for (let far = 0; far <= 2 * other.reach; far += 20) {
		const at: Position = [from[0] + out[0] * far, from[1] + out[1] * far];
		if (roofHeight(other, at) >= part.ridge) return far + 10;
	}
	return 0;
}

function edgesOf(house: House, which: number, ring: readonly Position[]): Edge[] {
	const part = house.parts[which]!;
	const others = house.parts.filter((other) => other !== part);
	const sizes = overhang(house, part);
	return ring.map((from, k) => {
		const to = ring[(k + 1) % ring.length]!;
		const [x, y] = [to[0] - from[0], to[1] - from[1]];
		const length = Math.hypot(x, y) || 1;
		const out: Position = [y / length, -x / length];
		const places = [0.2, 0.5, 0.8].map((t) => between(from, to, t));
		const isAgainst = (outline: readonly Position[], near: number) =>
			places.filter(([a, b]) => polygonDistance({ outer: [...outline], holes: [] }, a, b) <= near)
				.length >= 2;
		const joined = others.find((other) => isAgainst(other.rings[0]!, 8));
		const neighbour =
			joined ?? house.beside.find(({ footprint }) => isAgainst(footprint.outer, AGAINST));
		const end =
			part.form !== "flat" &&
			part.form !== "hipped" &&
			Math.abs(out[0] * part.along[0] + out[1] * part.along[1]) > 0.7;
		let over: number = end ? sizes.end : sizes.eaves;
		if (joined) {
			if (joined.ridge > part.eaves) over = end ? runInto(part, joined, places[1]!, out) : 0;
		} else if (neighbour) {
			const building = neighbour as BuildingRecord;
			if (building.base + topOf(building) > house.building.base + part.eaves) over = 0;
		}
		const beside = joined ? "part" : neighbour ? "building" : "open";
		return { from, to, length, out, beside, end, over };
	});
}

/** The outline of a roof: each edge moved outwards by its own distance. */
function spread(edges: readonly Edge[]): Position[] {
	return edges.map((edge, k) => {
		const before = edges[(k || edges.length) - 1]!;
		const [a, b] = [before.out, edge.out];
		const turn = a[0] * b[1] - a[1] * b[0];
		const [x, y] = edge.from;
		if (Math.abs(turn) < 0.2) {
			const over = Math.min(before.over, edge.over);
			return [x + b[0] * over, y + b[1] * over];
		}
		// Where the two lines cross, once moved. Walls that hardly turn cross a long way off, so a
		// corner goes no further out than it would if they were square to each other.
		const east = (before.over * b[1] - edge.over * a[1]) / turn;
		const north = (edge.over * a[0] - before.over * b[0]) / turn;
		const far = Math.hypot(east, north);
		const most = Math.hypot(before.over, edge.over);
		const less = far > most ? most / far : 1;
		return [x + east * less, y + north * less];
	});
}

/** A stretch of wall: a whole side of a part, or as much of it as one home has. */
interface Stretch extends Edge {
	/** Which home it is of, or 0. */
	home: number;
	/** Whether it has the front door of something. */
	front: boolean;
}

/** In centimetres: how low eaves are for the floor above to need windows of its own in the roof. */
const LOW_EAVES = 425;

/** Whether the upper windows of a part are in its roof, as there is no room for them beneath. */
function hasLowEaves(house: House, part: RoofPart): boolean {
	return (
		house.dress.kind === "house" &&
		// Thatch lifts over them instead.
		house.dress.cover !== "thatch" &&
		part === house.parts[0] &&
		house.dress.storeys === 2 &&
		part.eaves < LOW_EAVES
	);
}

/** Whether a part of a building is under thatch. Low wings of a cottage mostly are not. */
function isThatched({ dress, building }: House, part: RoofPart, which: number): boolean {
	if (dress.cover !== "thatch" || building.open || part.rings.length !== 1) return false;
	return which === 0 || (part.form !== "flat" && part.ridge - part.eaves >= 0.7 * part.reach);
}

/** How a wing that is not under the thatch of its house is covered. */
const wingOf = (house: House, part: RoofPart): House =>
	house.dress.cover !== "thatch"
		? house
		: {
				...house,
				dress: { ...house.dress, cover: part.form === "flat" ? "felt" : "brown_tile" },
			};

/** Centimetres that the corners of old rendered walls are rounded by. */
const ROUND = 34;

/** The thatch over a part, and the stretches of wall beneath it with their windows. */
function thatchOf(
	house: House,
	part: RoofPart,
	which: number,
	edges: readonly Edge[],
	front?: Edge,
) {
	const { building, dress } = house;
	const isHut = dress.kind === "hut";
	const isSoft = dress.wall === "render" || dress.wall === "daub";
	const end = isHut ? "hip" : endOf(building, part, part.form === "hipped");
	const under = part.eaves - DEEP;
	const upper = which === 0 && dress.kind !== "hut" && dress.storeys > 1;
	// How far the thatch has to lift for a window beneath it, and a little even where it need not.
	const high = upper ? Math.min(175, Math.max(7, UPPER - under)) : 0;
	const lift = { high, half: 96 + high * 0.4 };
	const sides: ThatchSide[] = [];
	const walls: { stretch: Stretch; openings: Openings }[] = [];
	for (const [k, edge] of edges.entries()) {
		if (edge.length < 2) continue;
		const beside = edges[(k || edges.length) - 1]!;
		const next = edges[(k + 1) % edges.length]!;
		const isCorner = (one: Edge, other: Edge) =>
			isSoft &&
			one.beside === "open" &&
			other.beside === "open" &&
			one.length > 150 &&
			other.length > 150 &&
			one.out[0] * other.out[1] - one.out[1] * other.out[0] > 0.5;
		const [cutFrom, cutTo] = [isCorner(beside, edge) ? ROUND : 0, isCorner(edge, next) ? ROUND : 0];
		const wall: Edge = {
			...edge,
			from: between(edge.from, edge.to, cutFrom / edge.length),
			to: between(edge.from, edge.to, 1 - cutTo / edge.length),
			length: edge.length - cutFrom - cutTo,
		};
		const lifts: number[] = [];
		for (const stretch of stretchesOf(house, part, wall, edge === front)) {
			let openings = openingsOf(house, part, stretch);
			if (upper && openings.bays > 0) {
				// The floor above is as high as the top of the thatch's lift, less what the thatch takes.
				const storey = Math.min(300, (under + high) / 2);
				openings = {
					...openings,
					storeys: edge.end && end !== "hip" ? 2 : openings.storeys,
					storey,
				};
				const first = Math.hypot(stretch.from[0] - edge.from[0], stretch.from[1] - edge.from[1]);
				if (openings.storeys > 1 && (!edge.end || end === "hip")) {
					for (let n = 0; n < openings.bays; n++) {
						lifts.push(first + ((n + 0.5) * stretch.length) / openings.bays);
					}
				}
			}
			walls.push({ stretch, openings });
		}
		const isOpen = edge.beside === "open";
		// A house next door, or the rest of this one, has the roof go on level to it.
		const start =
			!edge.end || part.form === "conical" ? 0 : isOpen ? STARTS[end] * part.reach : 1e5;
		const last = sides.at(-1);
		const over = isOpen ? (isHut ? 62 : thatchOver(edge.end ? end : undefined)) : edge.over;
		const side = {
			from: edge.from,
			to: edge.to,
			out: edge.out,
			length: edge.length,
			start,
			over,
			lifts,
		};
		const isStraight =
			last &&
			last.out[0] * edge.out[0] + last.out[1] * edge.out[1] > 0.996 &&
			last.over === over &&
			last.start === start;
		if (isStraight) {
			// One wall, drawn with a vertex in the middle of it.
			last.lifts = [...last.lifts, ...lifts.map((each) => each + last.length)];
			last.to = edge.to;
			last.length = Math.hypot(edge.to[0] - last.from[0], edge.to[1] - last.from[1]);
		} else sides.push(side);
	}
	return { thatch: makeThatch(part, sides, lift, building.id), walls, isSoft };
}

/** How much of the way up the roof an end starts, as a share of what it is from wall to ridge. */
const STARTS = { hip: 0, half: 0.52, gable: 1e4 } as const;

/** Walls that go up to the underside of thatch, with their corners rounded if they are rendered. */
function addThatchedWalls(
	into: Builder,
	house: House,
	part: RoofPart,
	{ thatch, walls, isSoft }: ReturnType<typeof thatchOf>,
): void {
	const { building } = house;
	// A little way into the thatch, so that no light shows between them.
	const topOver = (at: Position) => thatch.top(at) - DEEP + 8;
	const strip = (
		points: readonly Position[],
		normals: readonly (readonly number[])[],
		long: number,
		first = 0,
	) => {
		let along = first;
		let last: [number, number] | undefined;
		for (const [k, at] of points.entries()) {
			if (k > 0) along += Math.hypot(at[0] - points[k - 1]![0], at[1] - points[k - 1]![1]) / 100;
			const top = topOver(at);
			const low = into.add(at, building.base - FOOTING, normals[k]!, [
				along,
				-FOOTING / 100,
				long,
				(top + FOOTING) / 100,
			]);
			const high = into.add(at, building.base + top, normals[k]!, [along, top / 100, long, 0]);
			if (last) into.index.push(last[0], low, high, last[0], high, last[1]);
			last = [low, high];
		}
	};
	for (const [k, { stretch, openings }] of walls.entries()) {
		const dress = dressOf(house, stretch.home);
		const plinth = hasPlinth(house) ? 0 : 1;
		into.set(WALL[dress.wall], dress.wallTint, plinth, openings);
		const normal = [stretch.out[0], 0, -stretch.out[1]];
		const count = Math.max(1, Math.round(stretch.length / 80));
		const points = Array.from({ length: count + 1 }, (_, n) =>
			between(stretch.from, stretch.to, n / count),
		);
		strip(
			points,
			points.map(() => normal),
			stretch.length / 100,
		);
		if (stretch.beside === "open") addToWall(into, house, part, stretch, openings);
		// Where this stops short of the next, the corner between them is round.
		const next = walls[(k + 1) % walls.length]!.stretch;
		const gap = Math.hypot(next.from[0] - stretch.to[0], next.from[1] - stretch.to[1]);
		if (!isSoft || gap < 5 || gap > 2 * ROUND) continue;
		into.set(WALL[dress.wall], dress.wallTint, plinth);
		const turn = stretch.out[0] * next.out[1] - stretch.out[1] * next.out[0];
		const reach = ROUND * Math.abs(turn);
		const middle: Position = [
			stretch.to[0] - stretch.out[0] * reach,
			stretch.to[1] - stretch.out[1] * reach,
		];
		const arc = [0, 1, 2, 3].map((n) => {
			const x = stretch.out[0] * (1 - n / 3) + next.out[0] * (n / 3);
			const y = stretch.out[1] * (1 - n / 3) + next.out[1] * (n / 3);
			const size = Math.hypot(x, y) || 1;
			const out: Position = [x / size, y / size];
			const at: Position =
				n === 0
					? stretch.to
					: n === 3
						? next.from
						: [middle[0] + out[0] * reach, middle[1] + out[1] * reach];
			return { at, normal: [out[0], 0, -out[1]] };
		});
		strip(
			arc.map(({ at }) => at),
			arc.map((each) => each.normal),
			9,
			3,
		);
	}
}

/** What windows and doors a wall has. */
function openingsOf(house: House, part: RoofPart, edge: Stretch): Openings {
	const { dress, building } = house;
	const { front } = edge;
	const metres = edge.length / 100;
	if (edge.beside !== "open") return BLANK;
	const at = (salt: number) =>
		chance(
			`${building.id}/${Math.round(edge.out[0] * 2)}/${Math.round(edge.out[1] * 2)}/${edge.home}`,
			salt,
		);
	const main = part === house.parts[0];
	const storeys = hasLowEaves(house, part)
		? 1
		: main
			? dress.storeys
			: storeysOf(building, part.eaves / 100);
	const storey = Math.min(part.eaves / storeys, building.listing ? 450 : 330);
	const some = (kind: number, bays: number, door = front ? 1 + Math.floor(at(1) * bays) : 0) =>
		bays > 0 ? { kind, bays: Math.min(bays, 255), storeys, door, storey } : BLANK;
	const old = dress.age === "old";
	// Each home has windows of its own, and most old ones have bars.
	const thatched = dress.cover === "thatch" && main;
	const style = building.details.includes("gothic_windows")
		? OPENING.gothic
		: thatched && !building.details.includes("sash_windows")
			? OPENING.cottage
			: old
				? building.details.includes("sash_windows") || at(6) < 0.45
					? OPENING.sash
					: OPENING.cottage
				: OPENING.modern;
	switch (dress.kind) {
		case "garage":
			if (!front || metres < 2.2) return BLANK;
			return { ...some(OPENING.garage, Math.max(1, Math.round(metres / 3.4))), storeys: 1 };
		case "outbuilding":
			if (!front || metres < 1.6) return BLANK;
			return { ...some(OPENING.plain, Math.max(1, Math.round(metres / 7))), storeys: 1 };
		case "bunker":
			if (!front || metres < 1.6) return BLANK;
			return { ...some(OPENING.steel, 1), storeys: 1 };
		case "hut":
			return front ? { ...some(OPENING.plain, 1), storeys: 1 } : BLANK;
		case "caravan":
			return {
				kind: OPENING.caravan,
				bays: Math.max(1, Math.round(metres / 2.1)),
				storeys: 1,
				door: front ? Math.max(1, Math.round(metres / 4.2)) : 0,
				storey: 260,
			};
		case "barn":
		case "shed": {
			if (!front || metres < (dress.kind === "barn" ? 3 : 6)) return BLANK;
			const bays = Math.max(1, Math.floor(metres / 9));
			return { kind: OPENING.shed, bays, storeys: 1, door: 1, storey: Math.min(part.eaves, 480) };
		}
		case "church": {
			if (metres < 2.4 || part.eaves < 220 || isTower(house, part)) return BLANK;
			// One large window in an end, and a few along the sides.
			const bays = edge.end ? 1 : Math.max(1, Math.round(metres / 4.4));
			const storey = Math.min(part.eaves + (edge.end ? 90 : 0), 560);
			return { kind: OPENING.church, bays, storeys: 1, door: 0, storey };
		}
		case "chapel": {
			if (metres < 3) return BLANK;
			const bays = edge.end ? (metres > 6 ? 3 : 1) : Math.max(1, Math.round(metres / 3.6));
			const floors = Math.min(2, Math.max(1, Math.round(part.eaves / 340)));
			const high = Math.min(part.eaves / floors, 400);
			return {
				kind: OPENING.round,
				bays,
				storeys: floors,
				door: front ? Math.ceil(bays / 2) : 0,
				storey: high,
			};
		}
		case "hall":
			if (metres < 3) return BLANK;
			return {
				...some(old ? OPENING.sash : OPENING.modern, Math.max(1, Math.round(metres / 3))),
				storeys: 1,
				storey: Math.min(part.eaves, 300),
			};
		case "utility":
			if (!front || metres < 1.4) return BLANK;
			return { ...some(OPENING.plain, 1), storeys: 1 };
		case "tank":
		case "canopy":
			return BLANK;
		case "shop":
			if (front && metres > 2.5) {
				const bays = Math.max(metres < 4 ? 1 : 2, Math.round(metres / 2.9));
				return some(OPENING.shop, bays, at(1) < 0.5 ? 1 : bays);
			}
			if (metres < 2.5 || at(2) < (edge.end ? 0.7 : 0.4)) return BLANK;
			return some(OPENING.modern, Math.max(1, Math.round(metres / 5)), 0);
		case "block":
			// A stair or a passage has a window at the end of a block, and no room has one.
			if (edge.end && !front) return some(OPENING.modern, metres > 5 && at(2) < 0.6 ? 1 : 0);
			return some(OPENING.modern, metres < 2.5 ? 0 : Math.round(metres / 3));
		case "house": {
			if (metres < 1.7) return BLANK;
			if (edge.end && !front) {
				// Most have a chimney behind them, or stairs.
				const gothic = style === OPENING.gothic;
				const likely = thatched ? 0.55 : 0.35;
				const one = some(
					gothic ? style : OPENING.small,
					gothic || (at(2) < likely && metres > 4) ? 1 : 0,
				);
				return one;
			}
			if (house.dress.homes > 1 && main) {
				const bays = Math.max(metres < 3.2 ? 1 : 2, Math.round(metres / 2.9));
				// Doors of two homes are mostly side by side.
				return some(style, bays, front ? (edge.home % 2 ? 1 : bays) : 0);
			}
			// A cottage has few windows, and small ones.
			const apart = thatched ? 3.2 : old ? 2.7 : 3.1;
			const bays = Math.max(1, Math.round(metres / (apart + 0.7 * at(4))));
			// An old house with three or five windows across has its door in the middle.
			const middle = front && old && bays % 2 === 1 && at(5) < 0.7;
			return middle ? some(style, bays, (bays + 1) / 2) : some(style, bays);
		}
	}
}

/** Where one home ends and the next starts, along the ridge from the middle of a part. */
function partiesOf({ dress, parts }: House): { at: number[]; middle: number } {
	const [main] = parts as [RoofPart];
	const values = main.rings[0]!.map(([x, y]) => x * main.along[0] + y * main.along[1]);
	const [low, high] = [Math.min(...values), Math.max(...values)];
	const middle = (low + high) / 2;
	const at = [];
	for (let k = 1; k < dress.homes; k++) at.push(((high - low) * k) / dress.homes - middle + low);
	return { at, middle };
}

/** A side of a building cut into what each home has of it. */
function stretchesOf(house: House, part: RoofPart, edge: Edge, front: boolean): Stretch[] {
	const whole = { ...edge, home: 0, front };
	if (house.dress.homes < 2 || part !== house.parts[0]) return [whole];
	const { at, middle } = partiesOf(house);
	const along = ([x, y]: Position) => x * part.along[0] + y * part.along[1] - middle;
	const [start, end] = [along(edge.from), along(edge.to)];
	const homeAt = (place: number) => at.filter((each) => each < place).length;
	if (edge.end || Math.abs(end - start) < 1) {
		return [{ ...whole, home: homeAt((start + end) / 2) }];
	}
	const cuts = at
		.map((each) => (each - start) / (end - start))
		.filter((t) => t * edge.length > 60 && (1 - t) * edge.length > 60)
		.sort((a, b) => a - b);
	const ends = [0, ...cuts, 1];
	return ends.slice(1).map((t, k) => ({
		...whole,
		from: between(edge.from, edge.to, ends[k]!),
		to: between(edge.from, edge.to, t),
		length: edge.length * (t - ends[k]!),
		home: homeAt(start + ((ends[k]! + t) / 2) * (end - start)),
	}));
}

/** What a home in a row has of its own: some paint their front, and not all of them. */
function dressOf(house: House, home: number): Dress {
	const { dress, building } = house;
	if (dress.homes < 2 || dress.wall !== "render" || building.wallColour) return dress;
	const at = chance(`${building.id}/${home}`, 14);
	if (at > 0.45) return dress;
	return {
		...dress,
		wallTint: tintOf("render", at < 0.18 ? "white" : at < 0.33 ? "cream" : "ivory")!,
	};
}

/** Whether the foot of a rendered wall is painted black. */
const hasPlinth = ({ building, dress }: House) =>
	dress.kind === "house" &&
	(building.details.includes("plinth") || (dress.age === "old" && chance(building.id, 15) < 0.22));

function addWalls(
	into: Builder,
	house: House,
	part: RoofPart,
	edges: readonly Edge[],
	front?: Edge,
) {
	const { building } = house;
	const tower = isTower(house, part);
	for (const side of edges) {
		if (side.length < 2) continue;
		for (const edge of stretchesOf(house, part, side, side === front)) {
			const dress = dressOf(house, edge.home);
			const openings = openingsOf(house, part, edge);
			into.set(WALL[dress.wall], dress.wallTint, hasPlinth(house) ? 0 : 1, openings);
			const normal = [edge.out[0], 0, -edge.out[1]];
			const long = edge.length / 100;
			// What is over a church's tower's windows is a stretch of its own, to put slats in.
			const top = tower ? part.eaves - 340 : undefined;
			const tops = top === undefined ? wallTop(part, edge.from, edge.to) : [edge.from, edge.to];
			const heights = tops.map((at) => top ?? roofHeight(part, at));
			const foot = (at: Position, along: number, top: number) =>
				into.add(at, building.base - FOOTING, normal, [
					along,
					-FOOTING / 100,
					long,
					(top + FOOTING) / 100,
				]);
			const first = foot(edge.from, 0, tower ? 900 : heights[0]!);
			const second = foot(edge.to, long, tower ? 900 : heights.at(-1)!);
			const upper = tops.map((at, k) => {
				const along = Math.hypot(at[0] - edge.from[0], at[1] - edge.from[1]) / 100;
				return into.add(at, building.base + heights[k]!, normal, [
					along,
					heights[k]! / 100,
					long,
					tower ? 9 : 0,
				]);
			});
			into.index.push(first, second, upper.at(-1)!);
			for (let n = upper.length - 1; n > 0; n--) {
				into.index.push(first, upper[n]!, upper[n - 1]!);
			}
			if (top !== undefined) addBelfry(into, house, part, edge, top);
			if (edge.beside === "open") addToWall(into, house, part, edge, openings);
		}
	}
}

/** The top of a tower, with a window full of slats on each side that is clear of the roofs. */
function addBelfry(
	into: Builder,
	{ building, dress }: House,
	part: RoofPart,
	edge: Edge,
	low: number,
) {
	const { from, to, out } = edge;
	const long = edge.length / 100;
	const openings: Openings = { kind: OPENING.belfry, bays: 1, storeys: 1, door: 0, storey: 420 };
	into.set(WALL[dress.wall], dress.wallTint, TIMBER.pale, long > 2 ? openings : BLANK);
	const normal = [out[0], 0, -out[1]];
	const corner = (at: Position, along: number, height: number) =>
		into.add(at, building.base + height, normal, [along, 1 + (height - low) / 100, long, 9]);
	const [a, b] = [corner(from, 0, low), corner(to, long, low)];
	const [c, d] = [corner(to, long, part.eaves), corner(from, 0, part.eaves)];
	into.index.push(a, b, c, a, c, d);
}

/** In centimetres: how far out a porch or a bay may reach, and how wide it may be either way. */
const CLEAR = { out: [40, 150], side: 110, rise: 90 } as const;

/**
 * Whether there is room on the ground in front of a wall for something that stands out from it. It
 * may not be over a road, or where a road beside it shows that the ground is well over the floor.
 */
function hasRoom(
	{ building, ways }: House,
	at: Position,
	out: Position,
	far: number = CLEAR.out[1],
): boolean {
	for (const way of ways) {
		for (let k = 1; k < way.line.length; k++) {
			const [[x0, y0, z0], [x1, y1, z1]] = [way.line[k - 1]!, way.line[k]!];
			for (const reach of [CLEAR.out[0], far]) {
				for (const aside of [-CLEAR.side, 0, CLEAR.side]) {
					const x = at[0] + out[0] * reach - out[1] * aside;
					const y = at[1] + out[1] * reach + out[0] * aside;
					const away = segmentDistance(x, y, x0, y0, x1, y1);
					if (away < way.width / 2 + 20) return false;
					// The ground by a road is about as high as it is.
					const isNear = away < way.width / 2 + 250;
					const high = Math.max(z0 ?? -Infinity, z1 ?? -Infinity);
					if (isNear && high - building.base > CLEAR.rise) return false;
				}
			}
		}
	}
	return true;
}

/** What stands out from a stretch of wall. */
function addToWall(
	into: Builder,
	house: House,
	part: RoofPart,
	edge: Stretch,
	{ bays, door }: Openings,
): void {
	const { building, parts } = house;
	const dress = dressOf(house, edge.home);
	const { base, id } = building;
	const main = part === parts[0];
	// What a shop or a pub paints its boards, which are the brighter paints of `fasciaOf`.
	const paint = paintOf(id);
	const frame = (t: number) => frameAt(between(edge.from, edge.to, t), edge.out, base);
	if (dress.kind === "church") {
		if (edge.end || isTower(house, part) || part.eaves < 260 || bays < 2) return;
		for (let k = 0; k <= bays; k++) {
			const t = Math.min(0.97, Math.max(0.03, k / bays));
			addButtress(into, frame(t), dress, part.eaves);
		}
		return;
	}
	if (dress.kind === "shop" && edge.front && bays > 0) {
		if (part.eaves > 285) addBoard(into, frame(0.5), paint, edge.length / 2 - 12, 252, 52);
		return;
	}
	const doorway = door ? between(edge.from, edge.to, (door - 0.5) / bays) : undefined;
	const room = doorway !== undefined && hasRoom(house, doorway, edge.out);
	if (dress.kind === "chapel" && edge.front && door) {
		if (room) addPorch(into, frame((door - 0.5) / bays), { ...dress, porch: "hood" }, id);
		return;
	}
	if (dress.kind !== "house") return;
	const thatched = dress.cover === "thatch" && main;
	if (main && !thatched && (edge.front || !edge.end) && part.eaves > 220) {
		// The roof hides the top of it.
		const inset = 14 / Math.max(edge.length, 1);
		if (edge.home % 2 === 0 && edge.length > 400)
			addDownpipe(into, frame(inset), dress, part.eaves);
	}
	if (!edge.front || !bays || !door) return;
	if (room && part.eaves > 265) {
		const at = frame((door - 0.5) / bays);
		if (thatched && dress.porch !== "none") addThatchHood(into, at, dress);
		else addPorch(into, at, dress, id);
	}
	const wide = edge.length / bays;
	if (dress.bayWindow && bays > 1 && wide > 185 && part.eaves > 285) {
		const at = door === bays ? 1 : bays;
		const t = (at - 0.5) / bays;
		if (hasRoom(house, between(edge.from, edge.to, t), edge.out)) {
			addBayWindow(into, frame(t), dress, Math.min(wide - 40, 215));
		}
	}
	if (building.use === "pub") {
		// Above the door and the windows, and below those of the floor above it.
		if (part.eaves > 300)
			addBoard(into, frame(0.5), paint, Math.min(edge.length * 0.3, 260), 236, 42);
		addHangingSign(
			into,
			frame(door > bays / 2 ? 0.06 : 0.94),
			paint,
			Math.min(part.eaves - 20, 400),
		);
		const t = door > bays / 2 ? 0.25 : 0.75;
		const seat = between(edge.from, edge.to, t);
		if (edge.length > 700 && hasRoom(house, seat, edge.out, 300))
			addBench(into, { ...frame(t), at: step(frame(t), 130) });
	}
}

const step = ({ at, out }: { at: Position; out: Position }, far: number): Position => [
	at[0] + out[0] * far,
	at[1] + out[1] * far,
];

function addRoof(into: Builder, house: House, part: RoofPart, edges: readonly Edge[]): void {
	const { building, dress } = house;
	const { thick } = overhang(house, part);
	// A roof runs on into the part that it is joined to. Where that would take a corner of it out
	// past the eaves of the building, the corner stays at the eaves.
	const short = spread(edges.map((edge) => ({ ...edge, over: Math.min(edge.over, MOST_OVER) })));
	const outline = spread(edges).map((at, k) =>
		polygonDistance(building.footprint, at[0], at[1]) > MOST_OVER * 1.5 ? short[k]! : at,
	);
	const fabric = COVER[dress.cover];
	const { base } = building;
	const thatched = dress.cover === "thatch" && !building.open;
	// The underside of a great canopy is dark, and that of one over pumps is white.
	const isGreat = building.open && ringArea(part.rings[0]!) / 2e4 > 800;
	const trim = (dress.paleTrim || building.open) && !isGreat ? TIMBER.pale : TIMBER.dark;
	for (const [k, slope] of part.slopes.entries()) {
		const face = underSlope(outline, part.slopes, k);
		if (face.length < 3) continue;
		const steep = Math.hypot(slope.a, slope.b);
		const size = Math.hypot(steep, 1);
		const normal = [-slope.a / size, 1 / size, slope.b / size];
		// Along the eaves, with the way up the slope to its left.
		const [x, y]: Position =
			steep > 0.01 ? [slope.b / steep, -slope.a / steep] : [part.along[1], -part.along[0]];
		const place = (at: Position): [number, number, number, number] => {
			const along = (at[0] * x + at[1] * y) / 100;
			const up =
				steep > 0.01 ? ((heightOn(slope, at) - part.ridge) * size) / steep : at[0] * -y + at[1] * x;
			return [along, up / 100, 0, 0];
		};
		const triangles = fill(face);
		into.set(fabric, dress.coverTint, trim);
		const top = face.map((at) => into.add(at, base + heightOn(slope, at), normal, place(at)));
		for (const corner of triangles) into.index.push(top[corner]!);
		// What shows from beneath the eaves.
		into.set(thatched ? fabric : TRIM, dress.coverTint, trim);
		const down = normal.map((value) => -value);
		const under = face.map((at) =>
			into.add(at, base + heightOn(slope, at) - thick, down, place(at)),
		);
		for (let n = triangles.length - 1; n >= 0; n--) into.index.push(under[triangles[n]!]!);
	}
	const edging = building.open ? FASCIA : dress.cover === "thatch" ? fabric : TRIM;
	// Only a petrol station paints the edge of its canopy. Any other is grey.
	into.set(edging, building.open && !house.pumps ? 3.5 / 6 : dress.coverTint, trim);
	for (const [k, edge] of edges.entries()) {
		if (edge.over === 0) continue;
		const [from, to] = [outline[k]!, outline[(k + 1) % outline.length]!];
		const line = wallTop(part, from, to);
		const normal = [edge.out[0], 0, -edge.out[1]];
		const pairs = line.map((at) => {
			const along = Math.hypot(at[0] - from[0], at[1] - from[1]) / 100;
			const height = base + roofHeight(part, at);
			return [
				into.add(at, height - thick, normal, [along, -thick / 100, 0, 0]),
				into.add(at, height, normal, [along, 0, 0, 0]),
			] as const;
		});
		for (let n = 1; n < pairs.length; n++) {
			const [[a, b], [c, d]] = [pairs[n - 1]!, pairs[n]!];
			into.index.push(a, c, d, a, d, b);
		}
	}
}

/** Pumps on islands between the posts of a canopy, and a sign with prices out by the road. */
function addForecourt(into: Builder, house: House): void {
	const { building, road, dress } = house;
	const { places, along } = postsOf(building);
	for (const at of places) {
		// Along the row, as cars stop beside them.
		addPumps(into, frameAt(at, [-along[1], along[0]], building.base), dress.coverTint);
	}
	if (!road) return;
	const { bounds } = building;
	const middle: Position = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
	const away = Math.hypot(road[0] - middle[0], road[1] - middle[1]);
	// Between the canopy and the road, and off to one side of the way in.
	const out: Position = [(road[0] - middle[0]) / away, (road[1] - middle[1]) / away];
	if (away < 700) return;
	const far = away - 420;
	const at: Position = [
		middle[0] + out[0] * far - out[1] * 900,
		middle[1] + out[1] * far + out[0] * 900,
	];
	if (house.beside.some(({ footprint }) => polygonDistance(footprint, at[0], at[1]) < 200)) return;
	addPriceSign(into, frameAt(at, [-out[1], out[0]], building.base), dress.coverTint);
}

/** Posts under a roof that has no walls. */
function addPosts(into: Builder, { building }: House): void {
	const posts = postsOf(building);
	into.set(TRIM, 0, TIMBER.pale);
	for (const at of posts.places) {
		const corners = postCorners(at, posts);
		// Those of a great roof stand at all angles, like the trunks of a wood.
		const great = posts.places.length > 40;
		const lean = [0, 1].map((n) =>
			great ? (chance(`${building.id}/${at[0]}/${at[1]}`, n) - 0.5) * 70 : 0,
		) as Position;
		for (const [k, from] of corners.entries()) {
			const to = corners[(k + 1) % 4]!;
			const normal = [(to[1] - from[1]) / posts.width, 0, (to[0] - from[0]) / posts.width];
			const corner = ([x, y]: Position, height: number) =>
				into.add(
					[x + (height > 0 ? lean[0] : 0), y + (height > 0 ? lean[1] : 0)],
					building.base + height,
					normal,
					[0, height / 100, 0, 0],
				);
			// A little way into the roof, so that none of it shows between them.
			const [low, high] = [-FOOTING, building.minHeight + 5];
			const [a, b, c, d] = [
				corner(from, low),
				corner(to, low),
				corner(to, high),
				corner(from, high),
			];
			into.index.push(a, b, c, a, c, d);
		}
	}
}

/** Windows in the slopes of a roof, where there are rooms under it. */
function addRoofWindows(
	into: Builder,
	house: House,
	part: RoofPart,
	edges: readonly Edge[],
	front?: Edge,
): void {
	const { dress } = house;
	if (part !== house.parts[0] || (dress.kind !== "house" && dress.kind !== "shop")) return;
	const half = hasLowEaves(house, part);
	const has = half || dress.roomsInRoof || dress.dormers;
	if (!has) return;
	const clear = edges.filter((each) => !each.end && each.beside === "open" && each.length > 300);
	// On the front if there is a slope over it, and behind too where they light a whole floor.
	const ahead = front && clear.includes(front) ? front : clear[0];
	for (const edge of half ? clear : ahead ? [ahead] : []) {
		for (const each of stretchesOf(house, part, edge, false))
			addDormers(into, house, part, each, half);
	}
}

/** The porch of a church, over the door in the longest clear wall that faces most nearly south. */
function addChurchPorch(into: Builder, house: House, rings: readonly (readonly Edge[][])[]): void {
	const { building, dress, parts } = house;
	let [best, found, high] = [0, undefined as Edge | undefined, 0];
	for (const [k, [outer]] of rings.entries()) {
		if (isTower(house, parts[k]!)) continue;
		for (const edge of outer!) {
			if (edge.end || edge.beside !== "open" || edge.length < 500) continue;
			const score = Math.min(edge.length, 1500) * (1.4 - edge.out[1]);
			if (score > best) [best, found, high] = [score, edge, parts[k]!.eaves];
		}
	}
	if (!found || high < 230) return;
	const at = between(found.from, found.to, 0.28);
	if (!hasRoom(house, at, found.out, 270)) return;
	const size = { half: 135, front: 250, back: 0, eaves: Math.min(215, high - 30), ridge: 0 };
	size.ridge = size.eaves + 155;
	addChurchDoor(into, frameAt(at, found.out, building.base), { ...dress }, size);
}

/** What mostly has its doors in an end. */
const ENDS: ReadonlySet<Dress["kind"]> = new Set(["garage", "barn", "shed", "chapel", "bunker"]);

/** The wall with the front door: the one that looks most towards the road, or else the longest. */
function frontOf({ road, dress }: House, edges: readonly Edge[]): Edge | undefined {
	let best = -Infinity;
	let front: Edge | undefined;
	for (const edge of edges) {
		if (edge.beside !== "open" || edge.length < 200) continue;
		const metres = Math.min(edge.length / 100, 12);
		let score = metres * 0.05;
		if (road) {
			const [x, y] = between(edge.from, edge.to, 0.5);
			const away = Math.hypot(road[0] - x, road[1] - y) || 1;
			score += ((road[0] - x) * edge.out[0] + (road[1] - y) * edge.out[1]) / away;
		}
		// Doors of sheds and garages are mostly in the ends.
		if (edge.end && ENDS.has(dress.kind)) score += dress.kind === "chapel" ? 0.9 : 0.5;
		// The door of a house is mostly under the eaves, even with its gable to the road.
		if (edge.end && dress.kind === "house") score -= 0.45;
		if (score > best) [best, front] = [score, edge];
	}
	return front;
}

/**
 * Builds the buildings of a chunk with their roofs, windows and doors, leaving out those
 * that another chunk draws. `undefined` if there are none. Meant to run in a worker.
 */
export function buildHouseMesh(
	buildings: readonly BuildingRecord[],
	ways: readonly WayRecord[],
	chunkSize: number,
): HouseMeshData | undefined {
	const into = new Builder();
	let count = 0;
	for (const dressed of dressBuildings(buildings, ways)) {
		const isOld = dressed.dress.cover === "thatch" && !dressed.building.open;
		const house = isOld
			? { ...dressed, parts: thatchedParts(dressed.building, dressed.dress.storeys) }
			: dressed;
		const { building, parts, dress } = house;
		let thatched: Thatch | undefined;
		const shape = triangulate(building.footprint);
		if (!belongs(shape, chunkSize)) continue;
		count++;
		const rings = parts.map((part, k) => part.rings.map((ring) => edgesOf(house, k, ring)));
		const front = frontOf(house, rings.map(([outer]) => outer!).flat());
		for (const [k, part] of parts.entries()) {
			if (!building.open) {
				if (isThatched(house, part, k)) {
					const made = thatchOf(house, part, k, rings[k]![0]!, front);
					addThatchedWalls(into, house, part, made);
					addThatch(into, made.thatch, building.base, dress);
					if (k === 0) thatched = made.thatch;
					continue;
				}
				for (const edges of rings[k]!) addWalls(into, house, part, edges, front);
				addRoofWindows(into, house, part, rings[k]![0]!, front);
				if (isTower(house, part) && part.form === "flat") addBattlements(into, house, part);
			}
			// A yard in the middle would be roofed over, so what has one keeps its plain top.
			if (part.rings.length === 1) addRoof(into, wingOf(house, part), part, rings[k]![0]!);
			else addTop(into, house, shape);
		}
		if (building.open) addPosts(into, house);
		if (house.pumps) addForecourt(into, house);
		if (dress.kind === "church") addChurchPorch(into, house, rings);
		addChimneys(into, house, parts[0]!, partiesOf(house).at, thatched?.top);
	}
	if (count === 0) return undefined;
	const positions = new Float32Array(into.positions);
	return {
		positions,
		normals: new Int8Array(into.normals),
		places: new Float32Array(into.places),
		fabrics: new Uint8Array(into.fabrics),
		openings: new Uint8Array(into.openings),
		index: new Uint32Array(into.index),
		sphere: boundingSphere(positions),
		count,
	};
}

function addTop(into: Builder, house: House, shape: ReturnType<typeof triangulate>): void {
	const { building, dress } = house;
	into.set(COVER[dress.cover], dress.coverTint, TIMBER.pale);
	const corners = shape.points.map((at) =>
		into.add(at, building.base + building.height, [0, 1, 0], [at[0] / 100, at[1] / 100, 0, 0]),
	);
	for (const corner of shape.triangles) into.index.push(corners[corner]!);
}
