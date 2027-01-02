import { forClass } from "../data/classes.ts";
import type { GroundClass } from "../data/manifest.ts";
import type { TileLayout } from "../data/tile.ts";
import { buildCanopy, buildWoods, type Crowns, underCanopy } from "./canopy.ts";
import {
	type CoverRule,
	type CoverTable,
	MOST_CLUMPS,
	MOST_PICTURED,
	MOST_PLANTS,
	PICTURED,
	type Pictured,
	type Plant,
	PLANTS,
} from "./cover-rules.ts";
import { buildGroundColours, type GroundPalette } from "./ground-colours.ts";
import { meeting, SHAPED, traitsAt } from "./ground-traits.ts";
import type { GroundWindow } from "./ground-window.ts";
import { type OpenRange, openRangeAt } from "./open-range.ts";
import { FAR, type RoadField } from "./road-field.ts";
import { type Relief, reliefBetween, type ReliefWindow } from "./relief.ts";
import { growShrubs, MOST_SHRUBS, type PlacedShrub, type ShrubDetail } from "./shrubs.ts";
import { contactShade, type StoneFoot } from "./stone-contact.ts";
import { spreadLevels, type WaterLevels } from "./water-levels.ts";
import { lookAt, nearTrack, TRACK_REACH, type TrackField } from "./tracks.ts";
import { scatter, smoothScatter } from "./scatter.ts";
import {
	acrossRows,
	DRILLED,
	fromTramline,
	inDrift,
	lushness,
	NUMBERS,
	type Monuments,
	mownAt,
	pastured,
	type Pattern,
	scrapedShare,
	swardAt,
	swardColour,
	swathAt,
	type Traits,
	TRAMLINES,
	VERGE_REACH,
	VERGE_TRAITS,
} from "./sward.ts";

/** Lattice samples along the side of a patch of plants. Tiles hold a whole number of them. */
export const PATCH = 16;
/** The same for a patch of clumps, which are fewer and seen from further off. */
export const CLUMP_PATCH = 64;
/** And for one of bushes, each of which is many leaves. */
export const SHRUB_PATCH = 32;
/** And for one of plants with pictures. */
export const PICTURED_PATCH = 32;
/**
 * What a patch has: the grass and the flowers among it, or what stands out of
 * that, such as tussocks, seed heads and anthills, or plants that are cards with a picture, or bushes
 * and saplings.
 */
export type CoverLayer = "grass" | "clumps" | "pictured" | "shrubs";
/** Samples that are read around a patch: how far a road makes the grass beside it a verge. */
export const PATCH_MARGIN = 4;
/** Entries in `CoverData.counts`. */
export const COUNT_STEPS = 64;

export interface CoverInput {
	/** The patch's samples, with `PATCH_MARGIN` more on each side. */
	window: GroundWindow;
	/** Default "grass". */
	layer?: CoverLayer;
	/** Where chalk grassland is open range, around the patch at least. Without it, none is. */
	range?: OpenRange | undefined;
	/** Stones within `MOWN` of the patch. */
	monuments?: Monuments;
	layout: Pick<TileLayout, "scale" | "offset" | "noData">;
	/** Metres between samples. */
	spacing: number;
	table: CoverTable;
	palette: GroundPalette;
	/** Share of the plants to have, 0 to 1. Fewer are always a part of more. */
	density: number;
	/** What stands on the patch, from its corner in metres. Nothing grows there, and it is darker beside it. */
	stones?: StoneFoot[];
	/** Crowns over the patch and its margin, from the patch's corner. */
	crowns?: Crowns | undefined;
	/** Heights around the patch, at `RELIEF_LEVEL`. Without them the ground is taken to be level. */
	relief?: ReliefWindow | undefined;
	/** What is known of the ground from further around it than the window is, for each of its samples. */
	setting?: Setting | undefined;
	/** Unsealed ways on and around the patch, from its corner, as `trackPieces` has them. */
	tracks?: Float32Array<ArrayBuffer> | undefined;
	/** The surface of water on and around the patch, from its corner. */
	waters?: WaterLevels | undefined;
}

/** What the ground beside roads and beneath trees is like, for a square of samples. */
export interface Setting {
	/** Metres to the edge of a sealed road, below 0 on it, as `RoadField` has it. */
	edge: Float32Array<ArrayBuffer>;
	/** How far inside a wood it is, 0 to 1, as `buildWoods` has it. */
	woods: Float32Array<ArrayBuffer>;
	/** 1 where a track opens out to meet a road, beyond what its class says. */
	splay?: Float32Array<ArrayBuffer>;
}

/** Metres from the edge of a road by its own line within which the classes of the ground can be off. */
const EDGE_OFF = 2.6;
/** Metres from the edge of a road to where grass grows as thickly, and as high, as it does further off. */
const VERGE_FILLS = 0.45;
/** How far the grass beside a road stays back from it in places, and comes up to it in others, in metres. */
const VERGE_BITES = 0.55;
const VERGE_RISES = 2.2;
/** Half the width of the strip of grass down the middle of a track, and what colour the ground there is. */
const MIDDLE_GRASS = 0.5;
const MIDDLE_COLOUR = [0.105, 0.125, 0.045] as const;
/**
 * Metres that the ground beside water is above it, or below 0 under it, between which what grows is that
 * of a bank, and how much that varies. It goes by heights, so it follows the edge of the water as it is
 * seen, whatever shape the banks are given and whatever the map has beside them.
 */
const BANK = { shallows: -0.24, edge: -0.03, top: 0.34, varies: 0.3 } as const;
/** Colour of the ground there, which is grass and not the bed. */
const BANK_COLOUR = [0.08, 0.112, 0.036] as const;
/** Metres from a way, by its class, within which there are no clumps, as they go by the classes alone. */
const CLUMPS_OFF = 2.5;

/** Share of the sky's light that is lost where a stone meets the ground, by the ground and what grows there. */
export const CONTACT_SHADE = 0.8;

/** Plants of a patch, in the order that they go out of sight, last first. */
export interface CoverData {
	count: number;
	/** Per plant: x, y and z of its foot, from the patch's south-west corner and datum, and its height. */
	feet: Float32Array<ArrayBuffer>;
	/** Per plant: square roots of the red, green and blue of its ground, and how much that varies. */
	ground: Uint8Array<ArrayBuffer>;
	/** Per plant: which way it faces, its reach, its number in `PLANTS` or `PICTURED`, and how dry it is. */
	kinds: Uint8Array<ArrayBuffer>;
	/** Per plant: x and z of the ground's normal, signed, and two random numbers. */
	slopes: Int8Array<ArrayBuffer>;
	/** How many plants have a reach of at least `k / COUNT_STEPS`. */
	counts: Uint32Array<ArrayBuffer>;
	/** Lowest foot and highest top, in metres above datum. */
	low: number;
	high: number;
}

/** Candidates along a metre. */
const PER_METRE = Math.sqrt(MOST_PLANTS);

/**
 * How far away a plant can be seen, as a share of how far any can, for a random
 * number that puts the plants in order. Most are only there close to the viewer.
 */
export function reachOf(rank: number): number {
	return 1 - rank ** (1 / 2.7);
}

/** The same for clumps, of which more are there far off, and nearly all of the largest. */
function clumpReach(rank: number, plant: Plant): number {
	return plant === "anthill" || plant === "headstone" ? 1 - 0.5 * rank : 1 - rank ** (1 / 1.3);
}

/** Share of its reach at which a plant starts to shrink. */
export const FADE_START = 0.7;

/**
 * Size of a plant at a distance, from 1 down to nothing at the end of its reach,
 * so that none appears or goes at once. The plants' material does the same.
 */
export function fade(distance: number, reach: number): number {
	const t = Math.min(1, Math.max(0, (reach - distance) / (reach * (1 - FADE_START))));
	return t * t * (3 - 2 * t);
}

/** Plants in `counts` that could be seen from `distance`, a share of how far any can. */
export function countWithin(counts: Uint32Array, distance: number): number {
	return counts[Math.min(COUNT_STEPS, Math.max(0, Math.floor(distance * COUNT_STEPS)))]!;
}

interface Sown {
	x: number;
	y: number;
	z: number;
	height: number;
	plant: Plant | Pictured;
	reach: number;
	sample: number;
	dry: number;
	turn: number;
	first: number;
	second: number;
	colour: [number, number, number, number];
}

/**
 * Chooses the plants of a patch. Each comes from a cell of a fixed layout of the
 * whole lattice, by rules that look only at the ground around it, so it is the
 * same plant whenever and wherever the patch is built. Meant to run in a worker.
 */
export function buildGroundCover(input: CoverInput): CoverData | undefined {
	const found = layOut(input);
	return found && found.sown.length > 0 ? pack(found.sown, input) : undefined;
}

/** The same for the bushes and saplings of a patch, as leaves and stems. Meant to run in a worker. */
export function buildShrubs(input: Omit<CoverInput, "layer">): ShrubDetail | undefined {
	const found = layOut({ ...input, layer: "shrubs" });
	return found && growShrubs(found.shrubs);
}

function layOut(input: CoverInput): { sown: Sown[]; shrubs: PlacedShrub[] } | undefined {
	const { window, layout, spacing, table, palette, density, stones = [], setting } = input;
	const { samples, size } = window;
	const { layer = "grass", range, monuments = [] } = input;
	/** Samples along the side of this patch. */
	const patch = size - 1 - 2 * PATCH_MARGIN;
	const at = (a: number, b: number) => (b + PATCH_MARGIN) * size + a + PATCH_MARGIN;
	/** What there would be without roads, where their own lines say where their edges are. */
	const codes = setting
		? besideRoads(window.codes, size, setting.edge, (code) => table.sealed[code]!)
		: window.codes;
	const ruleAt = (k: number): CoverRule | undefined => table.rules[codes[k]!];
	const levels = input.waters?.length
		? spreadLevels(input.waters, size, PATCH_MARGIN, spacing)
		: undefined;
	let any = levels !== undefined;
	for (let b = 0; b <= patch && !any; b++) {
		for (let a = 0; a <= patch && !any; a++) any = ruleAt(at(a, b)) !== undefined;
	}
	if (!any) return undefined;

	// The same colours as the terrain's, blended between classes in the same way.
	const picture = buildGroundColours(
		{ codes, palette, i: window.i + PATCH_MARGIN, j: window.j + PATCH_MARGIN, step: 1 },
		{ intervals: patch, apron: PATCH_MARGIN },
	);

	/** Share of the ground around a sample that is bare, by the weights that colours blend with. */
	const bare = new Float32Array(size * size);
	/** Distance in samples to the nearest way, and to the nearest that is sealed, up to beyond the margin. */
	const wayDistance = new Float32Array(size * size).fill(PATCH_MARGIN + 1);
	const sealedDistance = new Float32Array(size * size).fill(PATCH_MARGIN + 1);
	let ways = false;
	for (const code of window.codes) ways ||= table.way[code]! || table.water[code]!;
	// A bush can lean a little way out of the patch.
	for (let b = -2; b <= patch + 2; b++) {
		for (let a = -2; a <= patch + 2; a++) {
			const k = at(a, b);
			for (let db = -1; db <= 1; db++) {
				for (let da = -1; da <= 1; da++) {
					if (ruleAt(at(a + da, b + db))) continue;
					bare[k]! += ((2 - Math.abs(da)) * (2 - Math.abs(db))) / 16;
				}
			}
			if (!ways) continue;
			for (let db = -PATCH_MARGIN; db <= PATCH_MARGIN; db++) {
				for (let da = -PATCH_MARGIN; da <= PATCH_MARGIN; da++) {
					const [x, y] = [a + da, b + db];
					const out = patch + PATCH_MARGIN;
					if (Math.min(x, y) < -PATCH_MARGIN || Math.max(x, y) > out) continue;
					const code = window.codes[at(x, y)]!;
					const distance = Math.hypot(da, db);
					// What grows on a bank is what grows on a verge: nobody mows or ploughs it.
					if (table.water[code]) sealedDistance[k] = Math.min(sealedDistance[k]!, distance);
					if (!table.way[code]) continue;
					wayDistance[k] = Math.min(wayDistance[k]!, distance);
					if (table.sealed[code]) sealedDistance[k] = Math.min(sealedDistance[k]!, distance);
				}
			}
		}
	}
	const canopy = input.crowns?.length ? buildCanopy(input.crowns, size, PATCH_MARGIN) : undefined;
	const between = (values: ArrayLike<number>, x: number, y: number, step = 1, offset = 0) => {
		const a = Math.floor(x);
		const b = Math.floor(y);
		const value = (da: number, db: number) => values[at(a + da, b + db) * step + offset]!;
		const south = value(0, 0) + (value(1, 0) - value(0, 0)) * (x - a);
		const north = value(0, 1) + (value(1, 1) - value(0, 1)) * (x - a);
		return south + (north - south) * (y - b);
	};
	/** Height of the surface that is drawn and walked on, as `HeightTile.surfaceInCell` has it. */
	const surface = (x: number, y: number): number | undefined => {
		const a = Math.floor(x);
		const b = Math.floor(y);
		const [u, v] = [x - a, y - b];
		const sw = samples[at(a, b)]!;
		const se = samples[at(a + 1, b)]!;
		const nw = samples[at(a, b + 1)]!;
		const ne = samples[at(a + 1, b + 1)]!;
		const { noData, offset, scale } = layout;
		if (sw === noData || se === noData || nw === noData || ne === noData) return undefined;
		const value = u >= v ? sw + u * (se - sw) + v * (ne - se) : sw + v * (nw - sw) + u * (ne - nw);
		return offset + value * scale;
	};

	const steepness = (k: number) => {
		const [x, y] = [slopeAt(input, k, 1), slopeAt(input, k, size)];
		return Math.min(1, Math.max(0, (1 - 1 / Math.hypot(x, y, 1)) * 5));
	};
	const known: (Traits<number> | undefined)[] = [];
	const plainly: (Traits<number> | undefined)[] = [];
	const mown = (k: number) =>
		monuments.length === 0
			? 0
			: mownAt(
					monuments,
					(window.i + (k % size)) * spacing,
					(window.j + Math.floor(k / size)) * spacing,
				);
	/** What a sample's ground is like, as the picture that the ground is coloured by has it. */
	const plainTraits = (k: number): Traits<number> => {
		const [x, y] = [window.i + (k % size), window.j + Math.floor(k / size)];
		return (plainly[k] ??= traitsAt(
			table.traits,
			codes[k]!,
			openRangeAt(range, x, y),
			sealedDistance[k]! * spacing <= VERGE_REACH,
			mown(k),
			shapeOf(k),
		));
	};
	/** Whether two sorts of grassland meet on the patch, and so are blended there. */
	const grasses = new Set(codes.filter((code) => table.traits.shaped[code] === SHAPED.grass));
	const traitsOf = (k: number): Traits<number> => {
		const found = known[k];
		if (found) return found;
		if (grasses.size < 2) return (known[k] = plainTraits(k));
		const [x, y] = [k % size, Math.floor(k / size)];
		const codeAt = (a: number, b: number) =>
			x + a < 0 || y + b < 0 || x + a >= size || y + b >= size ? 0 : codes[k + b * size + a]!;
		const blended = meeting(table.traits, spacing, codeAt, (a, b) => plainTraits(k + b * size + a));
		return (known[k] = blended ?? plainTraits(k));
	};
	/** A sample of grassland some metres from one, by chance, or the same one. */
	const grassNear = (k: number, cellX: number, cellY: number): number => {
		if (grasses.size < 2 || table.traits.shaped[codes[k]!] !== SHAPED.grass) return k;
		const reach = PATCH_MARGIN / spacing;
		const a = Math.round((scatter(cellX, cellY, 96) + scatter(cellX, cellY, 97) - 1) * reach);
		const b = Math.round((scatter(cellX, cellY, 98) + scatter(cellX, cellY, 99) - 1) * reach);
		const [x, y] = [(k % size) + a, Math.floor(k / size) + b];
		if (x < 0 || y < 0 || x >= size || y >= size) return k;
		const other = y * size + x;
		return table.traits.shaped[codes[other]!] === SHAPED.grass ? other : k;
	};
	const shapes: (Relief | undefined)[] = [];
	const shapeOf = (k: number): Relief | undefined => {
		if (!input.relief || !table.traits.shaped[codes[k]!]) return undefined;
		const [x, y] = [window.i + (k % size), window.j + Math.floor(k / size)];
		return (shapes[k] ??= reliefBetween(input.relief, x * spacing, y * spacing));
	};
	/** Share of the ground some metres around a sample that is not of its own class. */
	const edgeOf = (k: number) => {
		const [x, y] = [k % size, Math.floor(k / size)];
		let others = 0;
		for (const [a, b] of BESIDE) {
			const [u, v] = [x + a, y + b];
			if (u < 0 || v < 0 || u >= size || v >= size) continue;
			if (codes[v * size + u] !== codes[k]) others++;
		}
		return Math.min(1, (others / BESIDE.length) * 2.2);
	};

	const sown: Sown[] = [];
	const shrubs: PlacedShrub[] = [];
	/** Lattice position of the patch's corner. */
	const west = window.i + PATCH_MARGIN;
	const south = window.j + PATCH_MARGIN;
	const add = (
		x: number,
		y: number,
		height: readonly [low: number, high: number],
		plant: Plant | Pictured,
		look: {
			traits: Traits<number>;
			pattern: Pattern<number>;
			steep: number;
			woody: boolean;
			/** What colour the ground there would be, if its class does not say. */
			plain?: readonly [number, number, number];
		},
		dry: number,
		reach: number,
		cellX: number,
		cellY: number,
		salt: number,
		size: number,
		/** Metres above the ground that it stands, on something else. */
		rise = 0,
	) => {
		const ground = surface(x, y);
		if (ground === undefined) return;
		const shade = contactShade(stones, x * spacing, y * spacing);
		// A stone is on top of it.
		if (shade === 1) return;
		const [low, high] = height;
		const plain =
			look.plain ?? [0, 1, 2].map((channel) => linear(between(picture, x, y, 4, channel) / 255));
		const varies = look.plain ? 1 : between(picture, x, y, 4, 3) / 255;
		const colour: number[] = swardColour(
			NUMBERS,
			plain as [number, number, number],
			look.traits,
			look.pattern,
			look.steep,
			swathAt(acrossRows((west + x) * spacing, (south + y) * spacing), look.pattern.sweep),
			varies,
		);
		colour.push(varies);
		const inside = setting ? between(setting.woods, x, y) : 1;
		// What grows on the floor of a wood is green, whatever that is covered with.
		if (canopy && !look.woody) underCanopy(colour, between(canopy, x, y), inside);
		sown.push({
			x: x * spacing,
			y: ground + rise,
			z: -y * spacing,
			height: (low + (high - low) * scatter(cellX, cellY, salt + 1)) * size,
			plant,
			reach,
			sample: at(Math.round(x), Math.round(y)),
			dry,
			// The dead face east.
			turn:
				plant === "headstone"
					? 0.235 + 0.03 * scatter(cellX, cellY, salt + 2)
					: scatter(cellX, cellY, salt + 2),
			first: scatter(cellX, cellY, salt + 3),
			second: scatter(cellX, cellY, salt + 4),
			colour: colour as Sown["colour"],
		});
	};

	// Most patches have no track that meets a road.
	const splay = setting?.splay?.some((value) => value > 0) ? setting.splay : undefined;
	/** What grows at a place, its sample chosen a little at random so that edges between crops are ragged. */
	const growing = (x: number, y: number, cellX: number, cellY: number) => {
		const k = at(
			Math.round(x + (scatter(cellX, cellY, 90) - 0.5) * 0.7),
			Math.round(y + (scatter(cellX, cellY, 91) - 0.5) * 0.7),
		);
		const track = input.tracks?.length
			? nearTrack(input.tracks, x * spacing, y * spacing)
			: undefined;
		const bank =
			levels && atWater(track?.isGrass === true ? undefined : levels, x, y, cellX, cellY);
		if (bank) return bank;
		// Nothing grows on a sample that is itself bare, however the edge beside it is blurred.
		if (!ruleAt(at(Math.round(x), Math.round(y)))) return track && alongMiddle(track, x, y);
		if (splay && between(splay, x, y) > 0.5) return undefined;
		const rule = ruleAt(grassNear(k, cellX, cellY));
		if (!rule) return undefined;
		// Little grows in deep shade.
		const shade = canopy ? between(canopy, x, y) : 0;
		const inside = setting ? between(setting.woods, x, y) : 1;
		const woody = table.woodland[codes[k]!]!;
		const open = (1 - between(bare, x, y)) * (1 - (woody ? 0.3 : 0.75) * shade * shade * inside);
		const edge = setting ? between(setting.edge, x, y) : FAR;
		if (edge < 0.04) return undefined;
		// Grass comes up to the tarmac in some places, and is worn back from it in others.
		const filled =
			edge > VERGE_FILLS + VERGE_BITES
				? edge
				: edge +
					VERGE_BITES *
						(smoothScatter(((west + x) * spacing) / 0.7, ((south + y) * spacing) / 0.7, 97) - 0.45);
		const onTrack = track?.isGrass === true && track.away < track.half + 0.25;
		/** Of its height, and of how many plants there are, what is left where it is driven on. */
		const trodden = !onTrack ? 1 : track.wheel ? 0.3 : 0.55;
		// What is sown stops short of a tree, and the grass beneath is never cut or grazed.
		const wild = table.sown[codes[k]!]! && shade * (1 - inside) > 0.25;
		const traits = traitsOf(k);
		const kept = scatter(cellX, cellY, 93) < mown(k);
		const verge =
			wild ||
			(!kept && table.hasVerge[codes[k]!]! && wayDistance[k]! <= PATCH_MARGIN) ||
			(!kept && table.traits.verged[codes[k]!]! > 0 && sealedDistance[k]! * spacing <= VERGE_REACH);
		const shape = shapeOf(k);
		const isSown = table.traits.shaped[codes[k]!] === SHAPED.sown;
		const ditch = isSown ? 0 : (shape?.ditch ?? 0);
		const mound = (isSown ? shape?.bank : shape?.mound) ?? 0;
		const isHeap = !isSown && !verge && scatter(cellX, cellY, 100) < (shape?.heap ?? 0);
		const isDitch = !kept && !verge && scatter(cellX, cellY, 94) < ditch;
		const isMound = !kept && !verge && scatter(cellX, cellY, 95) < mound;
		const isOpen =
			!kept &&
			table.traits.down[codes[k]!]! > 0 &&
			scatter(cellX, cellY, 92) <
				openRangeAt(range, window.i + (k % size), window.j + Math.floor(k / size));
		const rough = isHeap
			? table.heap
			: isDitch
				? table.ditch
				: verge
					? table.verge
					: isOpen
						? table.openRange
						: isMound
							? isSown
								? table.openRange
								: table.mound
							: rule;
		const pattern = swardAt((west + x) * spacing, (south + y) * spacing);
		const steep = steepness(k);
		const scraped = scrapedShare(NUMBERS, traits, pattern.scraped, steep);
		return {
			mound,
			rule: onTrack ? rule : rough,
			onTrack,
			code: codes[k]!,
			sample: k,
			shade,
			open:
				open *
				Math.sqrt(0.06 + 0.94 * smooth(filled / VERGE_FILLS)) *
				(1 - scraped) *
				(onTrack && track.wheel ? 0.6 : 1),
			low: (0.3 + 0.7 * smooth(edge / VERGE_RISES)) * trodden,
			kept,
			fromWay: wayDistance[k]! * spacing,
			/** How far what is tall grows here, and not what is short. */
			tall: onTrack
				? 0
				: woody
					? // Where there is light, which is at the edge and where crowns part.
						NUMBERS.ramp(0.25, 0.8, edgeOf(k) * 0.7 + (1 - shade) * 0.5 + pattern.tall * 0.2)
					: Math.max(
							pattern.tufts * pastured(NUMBERS, traits),
							NUMBERS.ramp(
								0.1,
								0.72,
								pattern.tall * (verge ? 1 : traits.rough) +
									(verge ? 0.3 : 0.3 * lushness(NUMBERS, traits)) +
									0.3 * Math.max(ditch, mound),
							),
						),
			look: { traits, pattern, steep, woody },
		};
	};
	/** What grows at the edge of water, and in its shallows. */
	function atWater(
		levels: Float32Array | undefined,
		x: number,
		y: number,
		cellX: number,
		cellY: number,
	) {
		if (!levels) return undefined;
		const k = at(Math.round(x), Math.round(y));
		// A road goes over it, or runs beside it with an edge of its own.
		if (table.way[window.codes[k]!]! || (setting && between(setting.edge, x, y) < VERGE_FILLS)) {
			return undefined;
		}
		const level = between(levels, x, y);
		const surfaceOf = Number.isNaN(level) ? levels[k]! : level;
		const ground = surface(x, y);
		if (ground === undefined || Number.isNaN(surfaceOf)) return undefined;
		const above = ground - surfaceOf;
		const [i, j] = [(west + x) * spacing, (south + y) * spacing];
		const top = BANK.top + BANK.varies * (smoothScatter(i / 2.3, j / 2.3, 120) - 0.5);
		if (above < BANK.shallows || above > top) return undefined;
		const isShallow = above < BANK.edge;
		// Reeds are in beds, with open water between them, and the edge has gaps where cattle drink.
		const bed = smoothScatter(i / 3.4, j / 3.4, 121);
		const much = isShallow
			? NUMBERS.ramp(0.52, 0.72, bed)
			: 0.55 + 0.45 * NUMBERS.ramp(0.2, 0.45, bed);
		if (much < 0.05) return undefined;
		const shade = canopy ? between(canopy, x, y) : 0;
		return {
			mound: 0,
			rule: isShallow ? table.shallows : table.bankside,
			onTrack: false,
			code: codes[k]!,
			sample: k,
			shade,
			open: Math.sqrt(much) * (1 - 0.4 * shade),
			low: 1,
			kept: false,
			fromWay: CLUMPS_OFF,
			tall: NUMBERS.ramp(0.35, 0.75, scatter(cellX, cellY, 101) * 0.4 + bed * 0.7),
			look: {
				traits: VERGE_TRAITS,
				pattern: swardAt(i, j),
				steep: 0,
				woody: false,
				plain: BANK_COLOUR,
			},
		};
	}
	/** What grows down the middle of a track with a surface of its own, where no wheel goes. */
	function alongMiddle(
		{ away, grassy: [off, on] }: NonNullable<ReturnType<typeof nearTrack>>,
		x: number,
		y: number,
	) {
		if (off < 0 || away > MIDDLE_GRASS) return undefined;
		const [i, j] = [west + x, south + y];
		const look = { earthy: 0 };
		const { grassy } = lookAt(
			[
				{ ...look, grassy: off },
				{ ...look, grassy: on },
			],
			openRangeAt(range, i, j),
			i * spacing,
			j * spacing,
		);
		const much = NUMBERS.ramp(0.15, 0.55, grassy) * (1 - smooth(away / MIDDLE_GRASS) ** 2);
		if (much < 0.1) return undefined;
		const k = at(Math.round(x), Math.round(y));
		const traits = { rough: 0.5, chalky: 0.5, flowers: 0, crop: 0 };
		return {
			mound: 0,
			rule: table.verge,
			onTrack: true,
			code: codes[k]!,
			sample: k,
			shade: 0,
			open: Math.sqrt(much),
			low: 0.35 + 0.3 * smoothScatter(i * spacing, j * spacing, 98),
			kept: false,
			fromWay: 0,
			tall: 0,
			look: {
				traits,
				pattern: swardAt(i * spacing, j * spacing),
				steep: 0,
				woody: false,
				plain: MIDDLE_COLOUR,
			},
		};
	}
	const inTramline = (x: number, y: number, more = 0) =>
		fromTramline(acrossRows((west + x) * spacing, (south + y) * spacing)) <
		TRAMLINES.width / 2 + more;
	if (layer === "clumps") {
		sowClumps();
		return { sown, shrubs };
	}
	if (layer === "pictured") {
		sowPictured();
		return { sown, shrubs };
	}
	if (layer === "shrubs") {
		plantShrubs();
		return { sown, shrubs };
	}

	const cells = Math.round(patch * spacing * PER_METRE);
	const cell = patch / cells;
	const cellWest = Math.round(west / cell);
	const cellSouth = Math.round(south / cell);
	for (let b = 0; b < cells; b++) {
		for (let a = 0; a < cells; a++) {
			const [cellX, cellY] = [cellWest + a, cellSouth + b];
			const rank = scatter(cellX, cellY, 1);
			if (rank >= density) continue;
			let x = (a + scatter(cellX, cellY, 2)) * cell;
			let y = (b + scatter(cellX, cellY, 3)) * cell;
			const found = growing(x, y, cellX, cellY);
			if (!found) continue;
			const { rule, open, low, look } = found;
			if (rule.tramlines && inTramline(x, y)) continue;
			const growth = rule.tall && scatter(cellX, cellY, 8) < found.tall ? rule.tall : rule;
			// Thinner towards a worn edge, and then shorter.
			if (scatter(cellX, cellY, 4) * MOST_PLANTS >= growth.density * open * open) continue;
			if (rule.rows !== undefined) {
				const row = rule.rows / spacing;
				const across = (west + x) * DRILLED.north - (south + y) * DRILLED.east;
				const shift = (Math.round(across / row) + (scatter(cellX, cellY, 5) - 0.5) * 0.16) * row;
				x = Math.min(patch, Math.max(0, x + (shift - across) * DRILLED.north));
				y = Math.min(patch, Math.max(0, y - (shift - across) * DRILLED.east));
				if (!ruleAt(at(Math.round(x), Math.round(y)))) continue;
			}
			const plant = growth.plants[Math.floor(scatter(cellX, cellY, 6) * growth.plants.length)]!;
			// Longest where the pattern has the tallest grass, and shorter towards its edge.
			const tall = 0.78 + 0.34 * look.pattern.tall;
			const dry = rule.dry * (0.4 + 0.9 * look.pattern.dry);
			// The reach is by rank among the plants that there would be at full density.
			const reach = reachOf(rank);
			const size = tall * low * (0.45 + 0.55 * open);
			add(x, y, growth.height, plant, look, dry, reach, cellX, cellY, 10, size);
		}
	}

	// Flowers, on a coarser layout of their own for each sort.
	const flowers = Math.round(patch * spacing * FLOWERS_PER_METRE);
	const bed = patch / flowers;
	const bedWest = Math.round(west / bed);
	const bedSouth = Math.round(south / bed);
	for (let b = 0; b < flowers; b++) {
		for (let a = 0; a < flowers; a++) {
			const [cellX, cellY] = [bedWest + a, bedSouth + b];
			const rank = scatter(cellX, cellY, 30);
			if (rank >= density) continue;
			const x = (a + scatter(cellX, cellY, 31)) * bed;
			const y = (b + scatter(cellX, cellY, 32)) * bed;
			const found = growing(x, y, cellX, cellY);
			if (!found) continue;
			if (found.onTrack) continue;
			const { rule, open, low, look } = found;
			let chance = scatter(cellX, cellY, 33) * FLOWERS_PER_METRE ** 2;
			for (const flower of rule.flowers) {
				const here =
					flower.density *
					inDrift(NUMBERS, look.pattern, flower.plant) *
					// Plants seed themselves around each other, so there are knots of them in a drift.
					2 *
					NUMBERS.ramp(0.35, 0.75, smoothScatter((west + x) / 2.1, (south + y) / 2.1, 34)) *
					open *
					open;
				chance -= here;
				if (chance >= 0) continue;
				const reach = 0.25 + 0.75 * reachOf(rank);
				add(x, y, flower.height, flower.plant, look, 0.2, reach, cellX, cellY, 50, low);
				break;
			}
		}
	}
	return { sown, shrubs };

	/** Bushes, in thickets with gaps between them, and away from ways and the trunks of trees. */
	function plantShrubs(): void {
		const cells = Math.round(patch * spacing * Math.sqrt(MOST_SHRUBS));
		const cell = patch / cells;
		const [cellWest, cellSouth] = [Math.round(west / cell), Math.round(south / cell)];
		for (let b = 0; b < cells; b++) {
			for (let a = 0; a < cells; a++) {
				const [cellX, cellY] = [cellWest + a, cellSouth + b];
				const rank = scatter(cellX, cellY, 70);
				if (rank >= density) continue;
				const x = (a + scatter(cellX, cellY, 71)) * cell;
				const y = (b + scatter(cellX, cellY, 72)) * cell;
				const found = growing(x, y, cellX, cellY);
				if (!found?.rule.shrubs || found.kept || found.onTrack) continue;
				if (found.fromWay < CLUMPS_OFF) continue;
				const { rule, look } = found;
				const edge = table.woodland[found.code] ? edgeOf(found.sample) : 0;
				const thicket = NUMBERS.ramp(
					0.3,
					0.7,
					smoothScatter(((west + x) * spacing) / 9, ((south + y) * spacing) / 9, 73),
				);
				let chance = scatter(cellX, cellY, 74) * MOST_SHRUBS;
				for (const [kind, rule_] of rule.shrubs!.entries()) {
					const { shrub, density: most, edge: atEdge = most, height } = rule_;
					// Nothing is thick beneath a closed canopy, and nowhere is there quite nothing.
					const own = smoothScatter(
						((west + x) * spacing) / 14,
						((south + y) * spacing) / 14,
						110 + kind,
					);
					// Each sort has places of its own, as most of them spread from one that was there.
					const inside =
						most *
						(0.12 + 1.9 * thicket) *
						(0.25 + 1.5 * NUMBERS.ramp(0.3, 0.7, own)) *
						(1.25 - 0.5 * found.shade);
					chance -= inside + (atEdge - inside) * edge;
					if (chance >= 0) continue;
					const ground = surface(x, y);
					if (ground === undefined || nearTrunk(x, y)) break;
					if (contactShade(stones, x * spacing, y * spacing) > 0) break;
					const sample = at(Math.round(x), Math.round(y));
					const size = 0.8 + 0.2 * look.pattern.tall + 0.15 * edge;
					shrubs.push({
						shrub,
						x: x * spacing,
						y: ground,
						z: -y * spacing,
						height: (height[0] + (height[1] - height[0]) * scatter(cellX, cellY, 75)) * size,
						shaded: table.woodland[found.code]!,
						slope: [slopeAt(input, sample, 1), -slopeAt(input, sample, window.size)],
						seed: [cellX, cellY],
					});
					break;
				}
			}
		}
	}

	function nearTrunk(x: number, y: number): boolean {
		const { crowns } = input;
		if (!crowns) return false;
		for (let k = 0; k < crowns.length; k += 3) {
			if (Math.hypot(crowns[k]! - x, crowns[k + 1]! - y) * spacing < TRUNK) return true;
		}
		return false;
	}

	/** They go by the classes alone too. */
	function sowPictured(): void {
		const cells = Math.round(patch * spacing * Math.sqrt(MOST_PICTURED));
		const cell = patch / cells;
		const [cellWest, cellSouth] = [Math.round(west / cell), Math.round(south / cell)];
		for (let b = 0; b < cells; b++) {
			for (let a = 0; a < cells; a++) {
				const [cellX, cellY] = [cellWest + a, cellSouth + b];
				const rank = scatter(cellX, cellY, 80);
				if (rank >= density) continue;
				const x = (a + scatter(cellX, cellY, 81)) * cell;
				const y = (b + scatter(cellX, cellY, 82)) * cell;
				const found = growing(x, y, cellX, cellY);
				if (!found?.rule.pictured || found.kept || found.onTrack) continue;
				const { rule, open, look, fromWay } = found;
				if (rule.tramlines ? inTramline(x, y, 0.32) : fromWay < CLUMPS_OFF) continue;
				let chance = scatter(cellX, cellY, 83) * MOST_PICTURED;
				for (const { plant, density: most, height, drifts } of rule.pictured!) {
					const [u, v] = [(west + x) * spacing, (south + y) * spacing];
					const here = drifts
						? 1.8 * NUMBERS.ramp(0.42, 0.72, smoothScatter(u / drifts, v / drifts, 84))
						: 1;
					chance -= most * here * open * open;
					if (chance >= 0) continue;
					add(x, y, height, plant, look, 0, 1 - rank ** (1 / 1.3), cellX, cellY, 85, 1);
					break;
				}
			}
		}
	}

	/** They go by the classes alone, as roads' own lines are only known close to the viewer. */
	function sowClumps(): void {
		const cells = Math.round(patch * spacing * Math.sqrt(MOST_CLUMPS));
		const cell = patch / cells;
		const [cellWest, cellSouth] = [Math.round(west / cell), Math.round(south / cell)];
		for (let b = 0; b < cells; b++) {
			for (let a = 0; a < cells; a++) {
				const [cellX, cellY] = [cellWest + a, cellSouth + b];
				const rank = scatter(cellX, cellY, 60);
				if (rank >= density) continue;
				const x = (a + scatter(cellX, cellY, 61)) * cell;
				const y = (b + scatter(cellX, cellY, 62)) * cell;
				const found = growing(x, y, cellX, cellY);
				if (!found || found.kept || found.onTrack || found.fromWay < CLUMPS_OFF) continue;
				const { rule, open, tall, look, mound } = found;
				if (rule.tramlines && inTramline(x, y)) continue;
				let chance = scatter(cellX, cellY, 63) * MOST_CLUMPS;
				for (const { plant, density: most, height, where } of rule.clumps) {
					let share = where === "tall" ? tall : where === "short" ? (1 - tall) ** 2 : 1;
					if (plant === "anthill") {
						// Ants spread from one hill to the next, so there are towns of them and none between.
						const [u, v] = [((west + x) * spacing) / 22, ((south + y) * spacing) / 22];
						share *= 4 * NUMBERS.ramp(0.52, 0.8, smoothScatter(u, v, 64));
					}
					// The cover of a mound is what it is known by from further off than grass is drawn.
					share *= 1 + 1.3 * mound;
					chance -= most * share * open * open;
					if (chance >= 0) continue;
					const reach = clumpReach(rank, plant);
					if (plant === "anthill") {
						const tall = (height[0] + (height[1] - height[0]) * scatter(cellX, cellY, 501)) * 0.92;
						for (let n = 0; n < ANTHILL_TURF; n++) {
							// Evenly over the mound, as seeds are in the head of a sunflower.
							const out = Math.sqrt((n + 0.5) / ANTHILL_TURF);
							const [dx, dy] = around(scatter(cellX, cellY, 120 + n) * 8);
							const far = (out * tall * ANTHILL_WIDE) / spacing / Math.sqrt(dx * dx + dy * dy);
							// The sides of a mound are flat between its ridges, which stand out from a dome.
							const up = tall * (1.06 * (1 - out ** 2.4) + 0.2 * out);
							const [atX, atY] = [x + dx * far, y + dy * far];
							const grass = (["turf", "turfOpen"] as const)[n % 2]!;
							const near = reach * 0.16;
							add(
								atX,
								atY,
								[0.07, 0.11],
								grass,
								look,
								rule.dry,
								near,
								cellX,
								cellY,
								140 + n * 5,
								1,
								up,
							);
						}
					}
					// Graves are in rows, more or less.
					const row = GRAVES / spacing;
					const across =
						plant === "headstone" ? Math.round((west + x) / row) * row - west + (x % 0.3) : x;
					add(across, y, height, plant, look, rule.dry, reach, cellX, cellY, 500, 1);
					break;
				}
			}
		}
	}
}

/** A way out from a middle, for a number from 0 to 8 that goes once around a square. */
function around(turn: number): readonly [x: number, y: number] {
	const along = (turn % 2) - 1;
	return (
		[
			[along, -1],
			[1, along],
			[-along, 1],
			[-1, -along],
		] as const
	)[Math.floor(turn / 2) % 4]!;
}

/** Slope of the ground at a sample of the window along one of its axes, as a rise over a run. */
function slopeAt({ window, layout, spacing }: CoverInput, k: number, delta: number): number {
	const [before, after] = [window.samples[k - delta]!, window.samples[k + delta]!];
	if (before === layout.noData || after === layout.noData) return 0;
	return ((after - before) * layout.scale) / (2 * spacing);
}

function smooth(value: number): number {
	const t = Math.min(1, Math.max(0, value));
	return t * t * (3 - 2 * t);
}

/**
 * Classes of ground with the nearest other one in place of a sealed way, near
 * enough to the edge of a road that what the road's own line says counts instead.
 */
function besideRoads(
	codes: Uint8Array,
	size: number,
	edge: Float32Array,
	isSealed: (code: number) => boolean,
): Uint8Array<ArrayBuffer> {
	const found = new Uint8Array(codes);
	for (let k = 0; k < codes.length; k++) {
		if (edge[k]! > EDGE_OFF || !isSealed(codes[k]!)) continue;
		const [x, y] = [k % size, Math.floor(k / size)];
		let nearest = Infinity;
		// On the road itself, only the samples beside it matter.
		const look = edge[k]! > -EDGE_OFF - 1 ? 4 : 0;
		for (let b = Math.max(0, y - look); b <= Math.min(size - 1, y + look); b++) {
			for (let a = Math.max(0, x - look); a <= Math.min(size - 1, x + look); a++) {
				const code = codes[b * size + a]!;
				const distance = (a - x) ** 2 + (b - y) ** 2;
				if (distance >= nearest || code === 0 || isSealed(code)) continue;
				[nearest, found[k]] = [distance, code];
			}
		}
	}
	return found;
}

/** Plants of turf on an anthill, which are only there close to the viewer, and how wide one is for its height. */
const ANTHILL_TURF = 72;
export const ANTHILL_WIDE = 1.8;
/** Metres between rows of graves. */
const GRAVES = 2.6;
/** Metres from the middle of a tree within which there are no bushes. */
const TRUNK = 1;
/** Samples around one that tell whether it is near the edge of its class. */
const BESIDE = [
	[4, 0],
	[3, 3],
	[0, 4],
	[-3, 3],
	[-4, 0],
	[-3, -3],
	[0, -4],
	[3, -3],
] as const;
/** Candidates along a metre for flowers. */
const FLOWERS_PER_METRE = 4;

function pack(sown: Sown[], input: CoverInput): CoverData {
	const { size } = input.window;
	// Sorting keeps the order of those that are the same, so the result does not vary.
	sown.sort((a, b) => b.reach - a.reach);
	const count = sown.length;
	const feet = new Float32Array(count * 4);
	const ground = new Uint8Array(count * 4);
	const kinds = new Uint8Array(count * 4);
	const slopes = new Int8Array(count * 4);
	const counts = new Uint32Array(COUNT_STEPS + 1);
	let low = Infinity;
	let high = -Infinity;
	const plants: readonly (Plant | Pictured)[] = input.layer === "pictured" ? PICTURED : PLANTS;
	const numbers = new Map(plants.map((plant, number) => [plant, number]));
	// Value by value, as there are thousands of them and a list for each would be slow.
	for (let n = 0; n < count; n++) {
		const plant = sown[n]!;
		const k = n * 4;
		feet[k] = plant.x;
		feet[k + 1] = plant.y;
		feet[k + 2] = plant.z;
		feet[k + 3] = plant.height;
		for (let channel = 0; channel < 3; channel++) {
			ground[k + channel] = Math.round(Math.sqrt(plant.colour[channel]!) * 255);
		}
		ground[k + 3] = Math.round(plant.colour[3] * 255);
		// Rounded down, as a plant must be gone by the distance that `counts` leaves it out at.
		const reach = Math.floor(plant.reach * 255);
		kinds[k] = Math.round(plant.turn * 255);
		kinds[k + 1] = reach;
		kinds[k + 2] = numbers.get(plant.plant)!;
		kinds[k + 3] = Math.round(plant.dry * 255);
		const x = -slopeAt(input, plant.sample, 1);
		const z = slopeAt(input, plant.sample, size);
		const length = Math.sqrt(x * x + z * z + 1);
		slopes[k] = Math.round((x / length) * 127);
		slopes[k + 1] = Math.round((z / length) * 127);
		slopes[k + 2] = Math.round(plant.first * 127);
		slopes[k + 3] = Math.round(plant.second * 127);
		for (let k = Math.floor((reach / 255) * COUNT_STEPS); k >= 0 && counts[k]! <= n; k--) {
			counts[k] = n + 1;
		}
		low = Math.min(low, plant.y);
		high = Math.max(high, plant.y + plant.height);
	}
	return { count, feet, ground, kinds, slopes, counts, low, high };
}

/** Linear light of a value in sRGB. */
function linear(value: number): number {
	return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** Surfaces with a texture of their own close up, in the order of the renderer's layers. */
export const SURFACES = ["turf", "chalk", "tarmac", "soil"] as const;
type SurfaceName = (typeof SURFACES)[number];
/** Numbers for each class in `surfaceTable`: its shares of `SURFACES`, then how much of it is each of `SORTS`. */
const SHARES = SURFACES.length + 5;
const CHALK = SURFACES.indexOf("chalk");
const TARMAC = SURFACES.indexOf("tarmac");
const GOOD = SURFACES.length;
const CHALKY = GOOD + 1;
const GRASSY = CHALKY + 1;
const DARK = GRASSY + 1;
const LEAFY = DARK + 1;
/**
 * Parts of a surface that look different: tarmac in good repair, soil with the
 * chalk showing, tracks with grass between the wheels, tarmac that is dark, and the
 * floor of a wood.
 */
const SORTS = ["good", "chalky", "grassy", "dark", "leafy"] as const;

/** What each class is made of close up. Those not here have no detail. */
const SURFACE_OF: Readonly<
	Record<string, Partial<Record<SurfaceName | (typeof SORTS)[number], number>>>
> = {
	chalk_grassland: { turf: 1 },
	grassland: { turf: 1 },
	temporary_grass: { turf: 1 },
	rough_grassland: { turf: 1 },
	scrub: { turf: 1 },
	built_up: { turf: 1 },
	garden: { turf: 1 },
	churchyard: { turf: 1 },
	flower_bed: { soil: 1 },
	woodland: { turf: 0.6, soil: 0.4, leafy: 1 },
	oilseed_rape: { soil: 1 },
	winter_cereal: { soil: 1 },
	spring_cereal: { soil: 1 },
	arable: { soil: 1 },
	bare_ground: { soil: 1, chalky: 1 },
	path: { turf: 0.4, soil: 0.6 },
	chalk_track: { chalk: 1 },
	grassy_track: { chalk: 1, grassy: 1 },
	tarmac: { tarmac: 1, good: 1 },
	dark_tarmac: { tarmac: 1, good: 1, dark: 1 },
	worn_tarmac: { tarmac: 1 },
};

/** What each class code is made of close up, `SHARES` numbers to a code. */
export function surfaceTable(
	table: Readonly<Record<string, Pick<GroundClass, "name" | "variant">>>,
): Float32Array<ArrayBuffer> {
	const shares = new Float32Array(256 * SHARES);
	for (const [code, entry] of Object.entries(table)) {
		const made = forClass(entry, SURFACE_OF) ?? {};
		for (const [n, surface] of ([...SURFACES, ...SORTS] as const).entries())
			shares[Number(code) * SHARES + n] = made[surface] ?? 0;
	}
	return shares;
}

export interface SurfaceInput {
	/** Crowns over the square, from its south-west sample. */
	crowns?: Crowns | undefined;
	codes: Uint8Array<ArrayBuffer>;
	/** Samples along a side of `codes`. */
	size: number;
	/** From `surfaceTable`. */
	shares: Float32Array<ArrayBuffer>;
	/** Where sealed roads are by their own lines, which then say where their edges are. */
	roads?: RoadField | undefined;
	/** Where unsealed ways are by theirs. Without it, it is worked out from the classes. */
	tracks?: TrackField | undefined;
	/** How far each sample is a verge beside a road, 0 to 1. */
	verge?: Float32Array | undefined;
	/** From `buildCanopy` and `buildWoods`, if they have been made already. */
	canopy?:
		| { closed: Float32Array; woods: Float32Array; leafLight?: Float32Array | undefined }
		| undefined;
}

/** Samples around one that are looked at to find the middle of a track. */
const TRACK_LOOK = 5;
/**
 * Metres from the edge of a road, on both sides, over which the share of tarmac
 * goes from all to none. It does so evenly, so that the edge is exactly where
 * the share is a half, wherever that is between samples.
 */
export const EDGE_SPAN = 2;
/** Samples each way along a road that its edge is smoothed over. */
const EDGE_LOOK = 6;
/** Pictures that `buildSurfaces` makes. */
export const SURFACE_PICTURES = 4;
/** Which of them has how good tarmac is, in red, and which has how dark it is, in blue, from 0. */
export const SORTS_PICTURE = 2;
export const DARK_PICTURE = 3;

/**
 * Turns a square of classes into `SURFACE_PICTURES` pictures, one after the
 * other: the shares of `SURFACES`, blended between classes as the ground's
 * colours are; how far across a road it is from its middle, in red, with how far leaves close over the ground
 * in green, the share that vehicles run on in blue, which leaves pavements out,
 * and how far inside a wood it is in alpha; the share that is tarmac
 * in good repair, in red, the distance from the middle of a track in green, how far
 * what that is made of is earth in blue, and the share that
 * is chalky soil in alpha; and how far it is a verge, in red, with how much grass
 * there is on the nearest track in green, and the share
 * that is dark tarmac in blue and that is the floor of a wood in alpha. Meant to run in a worker.
 */
export function buildSurfaces({
	codes,
	size,
	shares,
	crowns,
	roads,
	tracks,
	canopy: made,
	verge,
}: SurfaceInput): Uint8Array<ArrayBuffer> {
	const pictures = new Uint8Array(size * size * 4 * SURFACE_PICTURES);
	const canopy = made?.closed ?? (crowns?.length ? buildCanopy(crowns, size) : undefined);
	const woods = made?.woods ?? (canopy && buildWoods(canopy, size, 1));
	const inside = (n: number) => Math.min(size - 1, Math.max(0, n));
	const has = (surface: number) => (a: number, b: number) =>
		a >= 0 &&
		b >= 0 &&
		a < size &&
		b < size &&
		shares[codes[b * size + a]! * SHARES + surface]! > 0;
	const isTrack = has(CHALK);
	const isRoad = has(TARMAC);
	const blended = new Float32Array(size * size * SHARES);
	for (let b = 0; b < size; b++) {
		for (let a = 0; a < size; a++) {
			const k = (b * size + a) * SHARES;
			for (let db = -1; db <= 1; db++) {
				for (let da = -1; da <= 1; da++) {
					const code = codes[inside(b + db) * size + inside(a + da)]!;
					const weight = ((2 - Math.abs(da)) * (2 - Math.abs(db))) / 16;
					for (let n = 0; n < SHARES; n++) blended[k + n]! += shares[code * SHARES + n]! * weight;
				}
			}
		}
	}
	const sum = new Float32Array(SHARES);
	for (let b = 0; b < size; b++) {
		for (let a = 0; a < size; a++) {
			const from = (b * size + a) * SHARES;
			const k = (b * size + a) * 4;
			for (let n = 0; n < SHARES; n++) sum[n] = blended[from + n]!;
			const sample = b * size + a;
			const known = roads !== undefined && roads.edge[sample]! < EDGE_SPAN;
			if (known) takeEdge(blended, size, a, b, roads, sum);
			else if (sum[TARMAC]! > 0 && sum[TARMAC]! < 1) {
				const turn = alongWay(isRoad, a, b)?.angle;
				if (turn !== undefined) smoothEdge(blended, size, a, b, turn, sum);
			}
			for (let n = 0; n < 4; n++) pictures[k + n] = Math.round(sum[n]! * 255);
			const middle =
				tracks?.middle[sample] ??
				(sum[CHALK]! > 0 ? alongWay(isTrack, a, b)?.away : undefined) ??
				TRACK_REACH;
			const grassy = tracks?.grassy[sample] ?? sum[GRASSY]! / Math.max(sum[CHALK]!, 1e-3);
			const second = size * size * 4 + k;
			pictures[second] = Math.round((known ? roads.across[sample]! : 1) * 255);
			if (canopy) pictures[second + 1] = Math.round(canopy[sample]! * 255);
			const driven = known ? edgeShare(roads.carriageway[sample]!) : sum[TARMAC]!;
			pictures[second + 2] = Math.round(driven * 255);
			// Where nothing is overhead this only says how much light there is from the leaves around.
			const lit = made?.leafLight ?? woods;
			if (lit) pictures[second + 3] = Math.round(lit[sample]! * 255);
			const road = size * size * 8 + k;
			pictures[road] = Math.round(sum[GOOD]! * 255);
			pictures[road + 3] = Math.round(sum[CHALKY]! * 255);
			if (verge) pictures[size * size * 12 + k] = Math.round(verge[sample]! * 255);
			pictures[size * size * 12 + k + 1] = Math.round(Math.min(1, grassy) * 255);
			pictures[size * size * 12 + k + 2] = Math.round(sum[DARK]! * 255);
			pictures[size * size * 12 + k + 3] = Math.round(sum[LEAFY]! * 255);
			pictures[road + 1] = Math.round((Math.min(middle, TRACK_REACH) / TRACK_REACH) * 255);
			pictures[road + 2] = Math.round((tracks?.earthy[sample] ?? 0.4) * 255);
		}
	}
	return pictures;
}

/** Share of tarmac at some metres from its edge. */
function edgeShare(metres: number): number {
	return Math.min(1, Math.max(0, 0.5 - metres / (2 * EDGE_SPAN)));
}

/** Samples around one that are looked at for what is beside a road. */
const BESIDE_LOOK = 4;

/**
 * Puts the share of tarmac that a road's own line gives into `sum`. The rest is
 * shared out as the ground beside the road is, by the classes of the nearest
 * samples that have any.
 */
function takeEdge(
	blended: Float32Array,
	size: number,
	a: number,
	b: number,
	roads: RoadField,
	sum: Float32Array,
): void {
	const sample = b * size + a;
	const sealed = edgeShare(roads.edge[sample]!);
	const before = sum[TARMAC]!;
	const repair = before > 0.05 ? sum[GOOD]! / before : roads.good[sample]!;
	const dark = before > 0.05 ? sum[DARK]! / before : 0;
	let others = 1 - before;
	// Not on the road itself, where nothing else shows.
	const look = sealed < 1 && others < 0.02 ? BESIDE_LOOK : 0;
	if (look > 0) {
		others = 0;
		for (let n = 0; n < SHARES; n++) sum[n] = 0;
		for (let y = Math.max(0, b - look); y <= Math.min(size - 1, b + look); y++) {
			for (let x = Math.max(0, a - look); x <= Math.min(size - 1, a + look); x++) {
				const k = (y * size + x) * SHARES;
				const weight = (1 - blended[k + TARMAC]!) / (1 + (x - a) ** 2 + (y - b) ** 2) ** 2;
				if (weight <= 0) continue;
				others += weight * (1 - blended[k + TARMAC]!);
				for (let n = 0; n < SHARES; n++) sum[n]! += blended[k + n]! * weight;
			}
		}
	}
	const scale = others > 0 ? (1 - sealed) / others : 0;
	for (let n = 0; n < SHARES; n++) sum[n]! *= scale;
	sum[TARMAC] = sealed;
	sum[GOOD] = sealed * repair;
	sum[DARK] = sealed * dark;
}

/**
 * Takes the mean of the shares along a road, for a place on its edge, into
 * `sum`. The edge of a class goes in steps of a sample, which show as waves
 * beside a road that has a clean edge.
 */
function smoothEdge(
	blended: Float32Array,
	size: number,
	a: number,
	b: number,
	angle: number,
	sum: Float32Array,
): void {
	const mean = new Float32Array(SHARES);
	const last = size - 1;
	let count = 0;
	for (let step = -EDGE_LOOK; step <= EDGE_LOOK; step++) {
		const x = a + step * Math.cos(angle);
		const y = b + step * Math.sin(angle);
		if (x < 0 || y < 0 || x > last || y > last) continue;
		count++;
		const [x0, y0] = [Math.min(Math.floor(x), last - 1), Math.min(Math.floor(y), last - 1)];
		const [u, v] = [x - x0, y - y0];
		const k = (y0 * size + x0) * SHARES;
		for (let n = 0; n < SHARES; n++) {
			const south = blended[k + n]! * (1 - u) + blended[k + SHARES + n]! * u;
			const north =
				blended[k + size * SHARES + n]! * (1 - u) + blended[k + (size + 1) * SHARES + n]! * u;
			mean[n]! += south * (1 - v) + north * v;
		}
	}
	// A large change is a corner or the end of a road, and not a step. Plants go by the classes as
	// they are, so moving an edge like that would leave them standing on the road.
	const change = Math.abs(mean[TARMAC]! / count - sum[TARMAC]!);
	const much = Math.min(1, Math.max(0, (0.3 - change) / 0.15));
	for (let n = 0; n < SHARES; n++) sum[n]! += (mean[n]! / count - sum[n]!) * much;
}

/**
 * The line that best fits the samples of a way around a place on or beside it:
 * how many samples away it is, and its angle from east.
 */
function alongWay(isWay: (a: number, b: number) => boolean, a: number, b: number) {
	let [count, x, y, xx, xy, yy] = [0, 0, 0, 0, 0, 0];
	for (let db = -TRACK_LOOK; db <= TRACK_LOOK; db++) {
		for (let da = -TRACK_LOOK; da <= TRACK_LOOK; da++) {
			if (da * da + db * db > TRACK_LOOK * TRACK_LOOK || !isWay(a + da, b + db)) continue;
			count++;
			x += da;
			y += db;
			xx += da * da;
			xy += da * db;
			yy += db * db;
		}
	}
	if (count < 3) return undefined;
	x /= count;
	y /= count;
	const [varX, varXY, varY] = [xx / count - x * x, xy / count - x * y, yy / count - y * y];
	// The line runs along the greater axis of the samples' spread.
	const angle = Math.atan2(2 * varXY, varX - varY) / 2;
	return { away: Math.abs(x * Math.sin(angle) - y * Math.cos(angle)), angle };
}
