import type { BuildingRecord, Position, WayRecord } from "../data/vectors.ts";
import { polygonArea, polygonDistance, segmentDistance } from "./polygon.ts";
import { longestSide } from "./canopy-posts.ts";
import { type RoofPart, roofParts, topOf } from "./roof-shape.ts";

// What buildings are made of is invented here, except where a record says. The shares come from
// buildings that street-level photographs show in Tilshead, Shrewton, Winterbourne Stoke and
// Larkhill: see `pipeline/tests/building_checks.py`. They lean towards what is likeliest for each
// sort of building, as that is right more often than variety is. A building always comes out the
// same, whatever else is loaded.

/** What walls are made of, as a byte. The material of the houses reads it. */
export const WALL = {
	brick: 0,
	render: 1,
	banded: 2,
	weatherboard: 3,
	metal: 4,
	stone: 14,
	/** Flint with stone at the corners, and squares of flint and stone. */
	flint: 15,
	chequer: 16,
	/** Chalk daub, by hand. */
	daub: 17,
	/** The cladding of a caravan. */
	panel: 18,
	concrete: 19,
} as const;

/**
 * The colours that walls come in, as they are in sunlight. The material mixes its colours from
 * this, each as wide as the next, so a tint from `tintOf` always lands on the one that it names.
 */
export const WALL_COLOURS = {
	brick: { red: "#98634d", russet: "#8f5846", brown: "#7a4b40", buff: "#a3865f" },
	render: {
		white: "#c9c5bb",
		ivory: "#c4bdac",
		cream: "#c5b794",
		yellow: "#c8b47c",
		blue: "#a3b3bf",
		pink: "#c6a698",
		green: "#a7b49a",
	},
	panel: { cream: "#c9c3ad", sage: "#8f9c84", white: "#cbcac4", stone: "#b3a98f" },
} as const satisfies Record<string, Readonly<Record<string, string>>>;

/** The tint that gives a wall a colour, or nothing if it does not come in that. */
export function tintOf(wall: string, name: string | null): number | undefined {
	const colours = Object.hasOwn(WALL_COLOURS, wall)
		? Object.keys(WALL_COLOURS[wall as keyof typeof WALL_COLOURS])
		: [];
	const at = name === null ? -1 : colours.indexOf(name);
	return at < 0 ? undefined : (at + 0.5) / colours.length;
}
/** What roofs are covered with, following on from `WALL`. */
export const COVER = {
	red_tile: 5,
	brown_tile: 6,
	grey_tile: 7,
	slate: 8,
	thatch: 9,
	metal: 10,
	felt: 11,
} as const;
/** Gutters, bargeboards and the undersides of eaves. */
export const TRIM = 12;
/** The plain coloured edge of a canopy, and the board over a shop window. */
export const FASCIA = 13;

export type Wall = keyof typeof WALL;
export type Cover = keyof typeof COVER;

/** The sort of openings that a wall has, as a byte. */
export const OPENING = {
	none: 0,
	cottage: 1,
	modern: 2,
	shed: 3,
	garage: 4,
	hall: 5,
	shop: 6,
	plain: 7,
	church: 8,
	/** Tall, with bars, in two halves. */
	sash: 9,
	/** One small window on the top floor, as an end wall has. */
	small: 10,
	caravan: 11,
	/** With round heads. */
	round: 12,
	/** One plain steel door. */
	steel: 13,
	/** Slats at the top of a tower. */
	belfry: 14,
	/** Narrow and pointed, with a lattice, as on a lodge. */
	gothic: 15,
} as const;

export type HouseKind =
	| "house"
	| "outbuilding"
	| "barn"
	| "shed"
	| "block"
	| "hall"
	| "shop"
	| "utility"
	| "tank"
	| "canopy"
	| "garage"
	| "church"
	| "chapel"
	| "bunker"
	| "caravan"
	| "hut";

/** How old a building looks. Most of what is invented about a house goes by it. */
export type Age = "old" | "postwar" | "recent";

/** What the uses that a record can have look like. */
const USES: Readonly<Record<string, HouseKind>> = {
	house: "house",
	terrace: "house",
	bungalow: "house",
	flats: "block",
	garage: "garage",
	outbuilding: "outbuilding",
	shelter: "outbuilding",
	barn: "barn",
	farm_shed: "barn",
	ruin: "barn",
	industrial_shed: "shed",
	hangar: "shed",
	shop: "shop",
	fuel_shop: "shop",
	// An inn looks like a large house.
	pub: "house",
	church: "church",
	chapel: "chapel",
	hall: "hall",
	school: "block",
	office: "block",
	barracks: "block",
	canopy: "canopy",
	utility: "utility",
	tank: "tank",
	caravan: "caravan",
	hut: "hut",
};

/** OpenStreetMap's types of building that say which kind one is. Its shape says for the rest. */
const TYPES: Readonly<Record<string, HouseKind>> = {
	house: "house",
	detached: "house",
	semi: "house",
	semidetached_house: "house",
	terrace: "house",
	residential: "house",
	bungalow: "house",
	cottage: "house",
	farm: "house",
	garage: "garage",
	garages: "garage",
	carport: "garage",
	shed: "outbuilding",
	hut: "outbuilding",
	outbuilding: "outbuilding",
	greenhouse: "outbuilding",
	bunker: "bunker",
	static_caravan: "caravan",
	service: "outbuilding",
	barn: "barn",
	stable: "barn",
	cowshed: "barn",
	sty: "barn",
	farm_auxiliary: "barn",
	hangar: "shed",
	warehouse: "shed",
	industrial: "shed",
	clarifier: "tank",
	silo: "tank",
	storage_tank: "tank",
	church: "church",
	chapel: "chapel",
	cathedral: "church",
	place_of_worship: "church",
	apartments: "block",
	dormitory: "block",
	barracks: "block",
	school: "block",
	hospital: "block",
	office: "block",
};

/** How a building is to look. */
export interface Dress {
	kind: HouseKind;
	/** One of many alike, so its windows are modern. */
	estate: boolean;
	age: Age;
	wall: Wall;
	cover: Cover;
	/** From 0 to 1: which of the colours that the material comes in, and how light it is. */
	wallTint: number;
	coverTint: number;
	/** Whether bargeboards and the like are white, and not dark. */
	paleTrim: boolean;
	/** Nearly every old house has one, and no house of this century. */
	chimney: boolean;
	/** Homes side by side in it, where the map has one outline for all of them. */
	homes: number;
	/** What is on the front of it: what somebody saw, or else a guess. */
	porch: "none" | "hood" | "gabled" | "enclosed";
	bayWindow: boolean;
	dormers: boolean;
	storeys: number;
	/** Whether somebody has said that it has rooms in its roof, which need dormers. */
	roomsInRoof: boolean;
}

/** A building of a chunk, with what is worked out about it from the buildings around it. */
export interface House {
	building: BuildingRecord;
	parts: RoofPart[];
	dress: Dress;
	/** Other buildings that touch it, or nearly. */
	beside: BuildingRecord[];
	/** The nearest road or path, as a position in the chunk, if there is one. */
	road: Position | undefined;
	/** The roads that come close to it. */
	ways: WayRecord[];
	/** Whether it is a roof over pumps. */
	pumps: boolean;
}

/** A number from 0 to 1 that is always the same for a text, and for each `salt` another. */
export function chance(text: string, salt: number): number {
	let hash = 0x811c9dc5 ^ Math.imul(salt + 1, 0x9e3779b1);
	for (let k = 0; k < text.length; k++) hash = Math.imul(hash ^ text.charCodeAt(k), 0x01000193);
	hash = Math.imul(hash ^ (hash >>> 15), 0x85ebca6b);
	hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
	return ((hash ^ (hash >>> 16)) >>> 0) / 2 ** 32;
}

/** One of the three brighter paints of the six that the material has, for a board or a canopy. */
export const paintOf = (id: string): number => (Math.floor(chance(id, 16) * 3) + 0.5) / 6;

/** Picks from some choices by their shares, which add up to 1. */
function pick<T>(at: number, choices: readonly (readonly [T, number])[]): T {
	let left = at;
	for (const [choice, share] of choices) {
		left -= share;
		if (left < 0) return choice;
	}
	return choices.at(-1)![0];
}

/** What counts about a building's size and shape, in metres. */
interface Size {
	area: number;
	length: number;
	width: number;
	eaves: number;
	ridge: number;
	/** Rise of its roof for each metre, and whether that was measured. */
	pitch: number;
	measured: boolean;
}

function sizeOf(building: BuildingRecord, parts: readonly RoofPart[]): Size {
	const ring = building.footprint.outer;
	// Along its longest wall, and across that.
	let [longest, way] = [0, [1, 0] as Position];
	for (let k = 0; k < ring.length; k++) {
		const [from, to] = [ring[k]!, ring[(k + 1) % ring.length]!];
		const [x, y] = [to[0] - from[0], to[1] - from[1]];
		const length = Math.hypot(x, y);
		if (length > longest) [longest, way] = [length, [x / length, y / length]];
	}
	const extent = (x: number, y: number) => {
		const values = ring.map(([east, north]) => east * x + north * y);
		return (Math.max(...values) - Math.min(...values)) / 100;
	};
	const sides = [extent(way[0], way[1]), extent(-way[1], way[0])];
	const [main] = parts as [RoofPart];
	const run = main.form === "mono-pitch" ? 2 * main.reach : main.reach;
	return {
		area: polygonArea(building.footprint) / 1e4,
		length: Math.max(...sides),
		width: Math.min(...sides),
		eaves: main.eaves / 100,
		ridge: topOf(building) / 100,
		pitch: run > 0 ? (main.ridge - main.eaves) / run : 0,
		measured: building.roofs[0]?.source !== "inferred",
	};
}

/** Storeys under eaves at a height in metres, going by houses whose storeys can be seen. */
export function storeysUnder(eaves: number): number {
	if (eaves < 3.25) return 1;
	return eaves < 6.75 ? 2 : 2 + Math.ceil((eaves - 6.75) / 2.8);
}

/** A ridge that a guess at a roof has to have over two storeys, in metres. */
const TWO_STOREYS = 5.25;

/** Metres from floor to floor in a great old house, and how high its eaves are. */
const GRAND = { storey: 4.3, eaves: 7.5 } as const;

/** The storeys under some eaves of a building: no more than somebody has said that it has. */
export function storeysOf({ storeys, listing }: BuildingRecord, eaves: number): number {
	const isGrand = listing !== null && listing !== undefined && eaves > GRAND.eaves;
	const under = isGrand ? Math.max(2, Math.round(eaves / GRAND.storey)) : storeysUnder(eaves);
	return storeys === null ? under : Math.max(1, Math.min(under, Math.floor(storeys / 10)));
}

/**
 * The kind of a building. With `amongHouses`, those around it are mapped as houses and this one
 * is not, so if it is low it is taken for a barn or an outbuilding.
 */
function kindOf(building: BuildingRecord, size: Size, amongHouses: boolean): HouseKind {
	const { name, type, use, useSource, open } = building;
	const { area, width, eaves, pitch, measured } = size;
	const wideAndLow = width > 11 && pitch < 0.45;
	if (open) return "canopy";
	// The map calls these outbuildings, which says less than what they are.
	if (type === "bunker") return "bunker";
	if (use !== null && Object.hasOwn(USES, use)) {
		const kind = USES[use]!;
		if (kind === "barn" && measured && wideAndLow) return "shed";
		// Those on farms that can be seen from a road are of sheets, unless they are small.
		if (use === "farm_shed" && area > 200) return "shed";
		// A workshop is often an old building, and not a shed.
		if (use === "industrial_shed" && measured && width < 11 && pitch > 0.45) return "barn";
		// There are stores and garages in barracks too, which are wide for how high they are.
		if (useSource === "land" && kind === "block" && measured && wideAndLow && area > 220) {
			if (pitch > 0 && storeysUnder(eaves) === 1) return "shed";
		}
		// The roof over some pumps, where nothing of it is known, has to have something under it.
		return kind === "canopy" ? "shed" : kind;
	}
	if (type !== null && Object.hasOwn(TYPES, type)) {
		const kind = TYPES[type]!;
		// A modern barn is a shed.
		return kind === "barn" && measured && wideAndLow ? "shed" : kind;
	}
	// What is listed as a house, a manor or the like is one, however large.
	if (
		building.listing &&
		/\b(house|manor|lodge|cottages?|farmhouse|rectory|vicarage)\b/i.test(
			building.listing.name ?? "",
		)
	) {
		return "house";
	}
	if (name && /church|chapel|hall/i.test(name)) return "hall";
	// By a house, what is the size of a car or two is mostly for them.
	if (area < 40 && area > 12 && size.length < 8 && width < 6.5) return "garage";
	if (area < 36 || (area < 60 && eaves < 3.2)) return "outbuilding";
	// Barns, hangars and stores are wide for how steep they are. No house is.
	const wide = measured && area > 220 && wideAndLow && eaves > 2.6;
	if (wide && (pitch > 0 || area > 400)) return "shed";
	if (amongHouses && storeysUnder(eaves) === 1) return area < 90 ? "outbuilding" : "barn";
	return area > 260 ? "block" : "house";
}

/** Metres between two buildings that are one row. */
const TOUCHING = 0.35;
/** How alike footprints on an estate are, in metres, and how near each other, and how many. */
const ALIKE = { size: 0.6, reach: 150, count: 4 } as const;
/** How near houses are that may be made of the same things, in metres. */
const NEIGHBOURS = 45;
/** How many buildings mapped as houses, how near, show that one not mapped as one is not. */
const MAPPED = { reach: 200, count: 4 } as const;

function touches(a: BuildingRecord, b: BuildingRecord): boolean {
	const near = TOUCHING * 100;
	const [west, south, east, north] = a.bounds;
	if (b.bounds[0] > east + near || b.bounds[2] < west - near) return false;
	if (b.bounds[1] > north + near || b.bounds[3] < south - near) return false;
	const reaches = (from: BuildingRecord, to: BuildingRecord) =>
		from.footprint.outer.some(([x, y]) => polygonDistance(to.footprint, x, y) <= near);
	return reaches(a, b) || reaches(b, a);
}

/**
 * Chooses for a row of buildings at once, going by the largest of them. `row` is how many there
 * are, and `seed` is an ID to choose by, which houses near each other can share.
 */
function choose(
	lead: BuildingRecord,
	size: Size,
	estate: boolean,
	kind: HouseKind,
	row: number,
	seed: string,
): Dress {
	// Houses of one shape are of one build, so the shape decides, and each row picks a colour.
	const shape = `${Math.round(size.length)}/${Math.round(size.width)}`;
	const at = (salt: number) => chance(seed, salt);
	const storeys = storeysUnder(size.eaves);
	const made = (wall: Wall, cover: Cover, paleTrim = true): Dress => ({
		kind,
		estate,
		age: "old",
		homes: 1,
		porch: "none",
		bayWindow: false,
		dormers: false,
		wall,
		cover,
		wallTint: quietTint(wall, at(3)),
		coverTint: at(4),
		paleTrim,
		chimney: kind === "house",
		storeys,
		roomsInRoof: false,
	});
	const level = size.pitch < 0.09;
	if (kind === "shed") {
		const roof: Cover = level && size.area < 900 ? "felt" : "metal";
		return made(at(1) < 0.85 ? "metal" : "brick", roof, false);
	}
	// Those in a yard are of one make, and all as grey.
	if (kind === "tank") return { ...made("metal", "metal", false), wallTint: 0.5, coverTint: 0.1 };
	// Its edge is one of the brighter paints.
	if (kind === "canopy") return { ...made("metal", "metal", true), coverTint: paintOf(lead.id) };
	if (kind === "bunker") return made("concrete", level ? "felt" : "metal", false);
	if (kind === "hut") return made("daub", "thatch", false);
	if (kind === "caravan") return { ...made("panel", "metal", true), coverTint: 0.1 };
	if (kind === "utility") return made("brick", level ? "felt" : "brown_tile", false);
	if (kind === "outbuilding" || kind === "garage") {
		const wall = pick<Wall>(at(1), [
			["brick", 0.6],
			["weatherboard", 0.25],
			["render", 0.15],
		]);
		if (level) return made(wall, "felt", false);
		return made(
			wall,
			pick<Cover>(at(2), [
				["brown_tile", 0.5],
				["slate", 0.25],
				["metal", 0.25],
			]),
			// Boards are on sheds, which have no white paint.
			wall !== "weatherboard",
		);
	}
	if (kind === "barn") {
		const wall = pick<Wall>(at(1), [
			["weatherboard", 0.45],
			["brick", 0.35],
			["banded", 0.12],
			["metal", 0.08],
		]);
		const cover = pick<Cover>(at(2), [
			["brown_tile", 0.35],
			["metal", 0.3],
			["slate", 0.2],
			["red_tile", 0.15],
		]);
		return made(wall, level ? "felt" : cover, false);
	}
	if (kind === "church") {
		// Parish churches here are of flint, or flint and stone. None is striped like a cottage.
		return made(at(1) < 0.6 ? "flint" : "chequer", at(2) < 0.5 ? "brown_tile" : "slate", false);
	}
	if (kind === "hall" || kind === "chapel") {
		return made(at(1) < 0.1 ? "banded" : "brick", at(2) < 0.6 ? "brown_tile" : "slate", false);
	}
	if (kind === "shop" && !level) {
		return made(at(1) < 0.65 ? "brick" : "render", at(2) < 0.6 ? "brown_tile" : "slate");
	}
	if (level) return made(at(1) < 0.6 ? "brick" : "render", "felt");
	if (kind === "block") {
		// Barrack blocks, flats and schools, which look after themselves.
		const wall = at(1) < 0.75 ? "brick" : "render";
		return made(wall, at(2) < 0.6 ? "brown_tile" : "grey_tile");
	}
	if (estate) {
		// Married quarters. Those of this century have higher rooms than those built after the war.
		const recent = size.eaves > 5.35;
		const wall = pick<Wall>(at(1), [
			["brick", recent ? 0.78 : 0.94],
			["render", recent ? 0.2 : 0.06],
			["banded", 0.02],
		]);
		const cover: Cover = recent ? (at(2) < 0.76 ? "grey_tile" : "red_tile") : "brown_tile";
		const dress = made(wall, cover);
		// Only the new ones come in colours.
		if (wall === "render") {
			const colours = recent ? ["ivory", "cream", "white"] : ["white", "ivory"];
			const colour = colours[Math.floor(at(3) * colours.length)]!;
			dress.wallTint = tintOf(wall, colour)!;
		}
		dress.age = recent ? "recent" : "postwar";
		dress.chimney = !recent;
		if (!recent) dress.coverTint = chance(shape, 4);
		return dress;
	}
	// The villages. Houses that are listed are old, and nearly all of those here are thatched.
	const thatched = lead.listing
		? size.area < 350 && at(5) < 0.85
		: size.pitch > 1 && size.width < 7 && size.area < 130 && at(5) < 0.3;
	if (thatched) {
		const wall = pick<Wall>(at(1), [
			["render", 0.45],
			["brick", 0.3],
			["banded", 0.25],
		]);
		return { ...made(wall, "thatch", false), wallTint: tintFrom(wall, at(3)) };
	}
	// Rows are mostly rendered, and so are narrow houses. Wide ones that stand alone are of brick.
	const wall = pick<Wall>(
		at(1),
		row > 2
			? [
					["render", 0.85],
					["brick", 0.12],
					["banded", 0.03],
				]
			: row === 1 && size.width >= 8.5
				? [
						["brick", 0.78],
						["render", 0.18],
						["banded", 0.04],
					]
				: [
						["render", 0.6],
						["brick", 0.36],
						["banded", 0.04],
					],
	);
	// Slate lies less steeply than tiles do, and is on rows more than on houses by themselves.
	const slate = size.pitch > 0.8 ? 0.02 : row > 1 ? 0.16 : 0.08;
	const cover = pick<Cover>(at(2), [
		["slate", slate],
		["red_tile", row > 1 ? 0.04 : 0.1],
		["brown_tile", 1],
	]);
	// Steep roofs are old. Of the rest, those that stand alone are mostly of after the war.
	const old = lead.listing !== null || wall === "banded" || size.pitch > 0.85 || at(6) < 0.35;
	const dress = made(wall, cover, old ? at(7) < 0.2 : true);
	dress.age = old ? "old" : at(8) < 0.8 ? "postwar" : "recent";
	dress.chimney = old || (dress.age === "postwar" && at(9) < 0.75);
	return { ...dress, wallTint: tintFrom(wall, at(3)) };
}

/** A tint for a wall that nobody has seen, which is never a bright one. */
function quietTint(wall: Wall, at: number): number {
	if (wall === "brick") return tintFrom(wall, at);
	if (wall !== "render") return at;
	return tintOf(wall, at < 0.5 ? "white" : at < 0.7 ? "ivory" : "cream")!;
}

/** The shares of the colours that walls in the villages have, as `WALL_COLOURS` names them. */
const SHARES: Readonly<Record<"brick" | "render", readonly (readonly [string, number])[]>> = {
	brick: [
		["red", 0.66],
		["russet", 0.06],
		["brown", 0.1],
		["buff", 0.18],
	],
	// Blue, pink and green are only for walls that somebody saw.
	render: [
		["white", 0.57],
		["ivory", 0.07],
		["cream", 0.33],
		["yellow", 0.03],
	],
};

/** The tint of a wall in a village, by a number from 0 to 1. */
function tintFrom(wall: Wall, at: number): number {
	if (wall !== "brick" && wall !== "render") return at;
	return tintOf(wall, pick(at, SHARES[wall])) ?? at;
}

/** What covers a roof: what the record says, or else `choice`. */
function coverOf({ id, cover }: BuildingRecord, choice: Cover): Cover {
	// Tiles of no colour that is known.
	if (cover === "tile") {
		if (choice.endsWith("_tile")) return choice;
		return chance(id, 2) < 0.35 ? "red_tile" : "brown_tile";
	}
	return cover && Object.hasOwn(COVER, cover) ? (cover as Cover) : choice;
}

/** Metres of front that a home in a row takes up, and the least for two of them. */
const FRONT = { row: 5.4, pair: 11.5, least: 9.5 } as const;

/** How many homes there are side by side under one outline. */
function homesOf(building: BuildingRecord, kind: HouseKind, size: Size, dress: Dress): number {
	if (kind !== "house" || size.width > 13) return 1;
	const { use, type } = building;
	const isRow = use === "terrace" || (use !== "house" && type === "terrace");
	if (isRow)
		return size.length < FRONT.least ? 1 : Math.max(2, Math.round(size.length / FRONT.row));
	if (type === "semidetached_house" || type === "semi") return size.length < FRONT.least ? 1 : 2;
	// What was seen to be a house is one. So is a manor, and a bungalow.
	if (building.useSource === "seen" || use === "bungalow" || building.listing) return 1;
	if (dress.estate && dress.storeys > 1 && size.length >= FRONT.pair) {
		return size.length < 17 ? 2 : Math.round(size.length / FRONT.row);
	}
	return 1;
}

/**
 * What is on the front of a house. The shares are near those of 316 houses seen from the road: a
 * porch or a hood on one in nine, a bay window on one in 25 and dormers on one in 14.
 */
function adorn(building: BuildingRecord, kind: HouseKind, dress: Dress): Partial<Dress> {
	const { id, details, useSource, wallSource } = building;
	const has = (name: string) => details.includes(name);
	const at = (salt: number) => chance(id, salt);
	const some: Partial<Dress> = {};
	if (has("no_chimney")) some.chimney = false;
	else if (has("chimney")) some.chimney = true;
	if (has("porch")) some.porch = at(20) < 0.6 ? "gabled" : "enclosed";
	else if (has("hood")) some.porch = "hood";
	some.bayWindow = has("bay_window");
	some.dormers = has("dormers") || has("half_dormers");
	if (kind !== "house" || useSource === "seen" || wallSource === "seen") return some;
	// Nobody has looked, so anything that is likely may be there.
	const old = dress.age === "old";
	if (at(21) < (dress.cover === "thatch" ? 0.45 : old ? 0.24 : 0.2)) {
		some.porch = at(22) < (old ? 0.45 : 0.6) ? "hood" : at(22) < 0.8 ? "gabled" : "enclosed";
	}
	if (at(23) < (dress.age === "recent" ? 0.1 : 0.06)) some.bayWindow = true;
	if (old && at(24) < 0.1) some.dormers = true;
	return some;
}

/** How old the straw of a roof is, as the tint that the material has for it: new, grey or dark. */
function strawOf({ id, details }: BuildingRecord): number {
	const within = chance(id, 53);
	if (details.includes("new_thatch")) return 0.1 * within;
	if (details.includes("dark_thatch")) return 0.86 + 0.13 * within;
	// It is golden for a few years out of the thirty that it lasts.
	return within < 0.1 ? within : 0.2 + 0.75 * chance(id, 54);
}

/** Says how each building of a chunk is to look, in the same order. */
export function dressBuildings(
	buildings: readonly BuildingRecord[],
	ways: readonly WayRecord[] = [],
): House[] {
	const parts = buildings.map((building) => roofParts(crowned(building)));
	const sizes = buildings.map((building, k) => sizeOf(building, parts[k]!));
	const beside = buildings.map((): number[] => []);
	const row = buildings.map((_, k) => k);
	const first = (k: number): number => (row[k] === k ? k : (row[k] = first(row[k]!)));
	const order = buildings.map((_, k) => k);
	order.sort((a, b) => buildings[a]!.bounds[0] - buildings[b]!.bounds[0]);
	for (const [n, a] of order.entries()) {
		for (let m = n + 1; m < order.length; m++) {
			const b = order[m]!;
			if (buildings[b]!.bounds[0] > buildings[a]!.bounds[2] + TOUCHING * 100) break;
			if (!touches(buildings[a]!, buildings[b]!)) continue;
			beside[a]!.push(b);
			beside[b]!.push(a);
			row[first(a)] = first(b);
		}
	}
	const rows = new Map<number, number[]>();
	for (const k of order) {
		const group = rows.get(first(k));
		if (group) group.push(k);
		else rows.set(first(k), [k]);
	}
	const isNear = (a: number, b: number, reach: number) =>
		Math.hypot(
			buildings[a]!.bounds[0] - buildings[b]!.bounds[0],
			buildings[a]!.bounds[1] - buildings[b]!.bounds[1],
		) <
		reach * 100;
	const isLike = (a: number, b: number) =>
		Math.abs(sizes[a]!.length - sizes[b]!.length) < ALIKE.size &&
		Math.abs(sizes[a]!.width - sizes[b]!.width) < ALIKE.size &&
		isNear(a, b, ALIKE.reach);
	const houses = order.filter((k) => {
		const { type, use } = buildings[k]!;
		if (use !== null && Object.hasOwn(USES, use)) return USES[use] === "house" && use !== "pub";
		return type !== null && Object.hasOwn(TYPES, type) && TYPES[type] === "house";
	});
	const countAlike = (k: number) =>
		order.reduce((sum, other) => sum + (isLike(k, other) ? 1 : 0), 0);
	const kinds = buildings.map((building, k) => {
		// Those that are all alike are bungalows or huts that nobody has said more about.
		const amongHouses =
			building.type === null &&
			building.use === null &&
			countAlike(k) < ALIKE.count &&
			houses.filter((house) => isNear(k, house, MAPPED.reach)).length >= MAPPED.count;
		return kindOf(building, sizes[k]!, amongHouses);
	});
	/**
	 * The house whose ID a lone house or a row goes by: half of them go by another that is near, so
	 * that neighbours are often alike, as houses that were built together are.
	 */
	const seedOf = (k: number): number => {
		if (chance(buildings[k]!.id, 10) < 0.5) return k;
		let found = k;
		for (const other of order) {
			if (kinds[other] !== "house" || !isNear(k, other, NEIGHBOURS)) continue;
			if (chance(buildings[other]!.id, 11) < chance(buildings[found]!.id, 11)) found = other;
		}
		return found;
	};
	const dresses: Dress[] = [];
	for (const group of rows.values()) {
		// The largest, or of those the same size the first by ID, so that the order is no matter.
		const lead = group.reduce((a, b) => {
			const more = sizes[b]!.area - sizes[a]!.area;
			if (Math.abs(more) > 0.01) return more > 0 ? b : a;
			return buildings[b]!.id < buildings[a]!.id ? b : a;
		});
		const size = sizes[lead]!;
		const estate = size.area > 36 && countAlike(lead) >= ALIKE.count;
		const made = new Map<HouseKind, Dress>();
		const seed = buildings[seedOf(lead)]!.id;
		// What was seen of one house of a row goes for the others that nobody saw.
		const seen = (what: "wall" | "cover", kind: HouseKind) =>
			group.find((k) => kinds[k] === kind && buildings[k]![`${what}Source`] === "seen");
		for (const k of group) {
			const building = buildings[k]!;
			const own = sizes[k]!;
			const kind = kinds[k]!;
			let dress = made.get(kind);
			if (!dress) {
				// A garage goes with its house, as far as it can.
				const like = kind === kinds[lead] ? size : own;
				dress = choose(buildings[lead]!, like, estate, kind, group.length, seed);
				if (kind === "house") {
					const [wall, cover] = [seen("wall", kind), seen("cover", kind)].map((other) =>
						other === undefined ? undefined : buildings[other]!,
					);
					if (wall?.wall && Object.hasOwn(WALL, wall.wall)) {
						const made = wall.wall as Wall;
						const tint = tintOf(made, wall.wallColour) ?? tintFrom(made, chance(seed, 3));
						dress = { ...dress, wall: made, wallTint: tint };
					}
					if (cover) dress = { ...dress, cover: coverOf(cover, dress.cover) };
				}
				made.set(kind, dress);
			}
			const level = own.pitch < 0.09;
			const cover: Cover = level && dress.cover !== "metal" ? "felt" : dress.cover;
			const wall =
				building.wall && Object.hasOwn(WALL, building.wall) ? (building.wall as Wall) : dress.wall;
			const tint = tintOf(wall, building.wallColour);
			const under = storeysOf(building, own.eaves);
			// The eaves of a guess are only as far down as most are.
			const low = kind === "house" && !own.measured && own.ridge >= TWO_STOREYS;
			const whole: Dress = {
				...dress,
				cover: coverOf(building, cover),
				wall,
				wallTint: tint ?? (wall === dress.wall ? dress.wallTint : tintFrom(wall, chance(seed, 3))),
				storeys: low && building.storeys === null ? Math.max(2, under) : under,
				roomsInRoof: (building.storeys ?? 0) % 10 >= 5,
			};
			// Boards that somebody saw are as little painted as those of a guess.
			if (kind === "outbuilding" && wall === "weatherboard") whole.paleTrim = false;
			if (whole.cover === "thatch" && kind === "house") {
				// Under that much roof there is a second floor, if anybody could stand up in it.
				if (building.storeys !== null)
					whole.storeys = Math.max(1, Math.floor(building.storeys / 10));
				else if (own.ridge > 5.8) whole.storeys = 2;
				whole.roomsInRoof = false;
				whole.age = "old";
				whole.estate = false;
				whole.chimney = true;
			}
			Object.assign(whole, adorn(building, kind, whole));
			whole.homes = homesOf(building, kind, own, whole);
			if (whole.cover === "thatch") whole.coverTint = strawOf(building);
			dresses[k] = whole;
		}
	}
	const shops = buildings.filter(({ use }) => use === "fuel_shop");
	const isBy = (building: BuildingRecord) =>
		shops.some(({ bounds }) => {
			const [x, y] = [0, 1].map((n) => (building.bounds[n]! + building.bounds[n + 2]!) / 2);
			return Math.hypot(x! - (bounds[0] + bounds[2]) / 2, y! - (bounds[1] + bounds[3]) / 2) < 3500;
		});
	return buildings.map((building, k) => ({
		pumps: building.open && isBy(building),
		ways: ways.filter(({ class: kind, tunnel, bounds, width }) => {
			const reach = 600 + width / 2;
			if (kind === "way.path" || tunnel) return false;
			if (bounds[0] > building.bounds[2] + reach || bounds[2] < building.bounds[0] - reach)
				return false;
			return bounds[1] <= building.bounds[3] + reach && bounds[3] >= building.bounds[1] - reach;
		}),
		building,
		parts: parts[k]!,
		dress: dresses[k]!,
		beside: beside[k]!.map((other) => buildings[other]!),
		road: nearestRoad(building, ways),
	}));
}

/** A caravan with the shallow roof that they have, which is too slight for the lidar to show. */
function crowned(building: BuildingRecord): BuildingRecord {
	if (building.use !== "caravan" || building.open) return building;
	const [x, y] = longestSide(building.footprint.outer);
	const direction = Math.round(((Math.atan2(x, y) * 1800) / Math.PI + 3600) % 1800);
	const top = Math.min(330, Math.max(260, topOf(building)));
	const roof = { form: "gabled" as const, direction, hips: [false, false] as [boolean, boolean] };
	const heights = { eaves: top - 38, ridge: top, source: "inferred" as const, outline: null };
	return { ...building, roofs: [{ ...roof, ...heights }] };
}

/** Metres to the furthest road that a house is taken to face. */
const ROAD = 60;

function nearestRoad({ bounds }: BuildingRecord, ways: readonly WayRecord[]): Position | undefined {
	const [x, y] = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
	let nearest = ROAD * 100;
	let found: Position | undefined;
	for (const way of ways) {
		if (way.class === "way.path" || way.tunnel) continue;
		const [west, south, east, north] = way.bounds;
		if (x < west - nearest || x > east + nearest) continue;
		if (y < south - nearest || y > north + nearest) continue;
		for (let k = 1; k < way.line.length; k++) {
			const [x0, y0] = way.line[k - 1]!;
			const [x1, y1] = way.line[k]!;
			const away = segmentDistance(x, y, x0, y0, x1, y1);
			if (away >= nearest) continue;
			nearest = away;
			const length = (x1 - x0) ** 2 + (y1 - y0) ** 2;
			const t = length === 0 ? 0 : ((x - x0) * (x1 - x0) + (y - y0) * (y1 - y0)) / length;
			const along = Math.min(1, Math.max(0, t));
			found = [x0 + (x1 - x0) * along, y0 + (y1 - y0) * along];
		}
	}
	return found;
}
