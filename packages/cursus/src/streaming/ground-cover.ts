import { forClass } from "../data/classes.ts";
import type { GroundClass } from "../data/manifest.ts";
import type { TileLayout } from "../data/tile.ts";
import { buildCanopy, buildWoods, type Crowns, underCanopy } from "./canopy.ts";
import { type CoverRule, type CoverTable, MOST_PLANTS, type Plant, PLANTS } from "./cover-rules.ts";
import { buildGroundColours, type GroundPalette } from "./ground-colours.ts";
import type { GroundWindow } from "./ground-window.ts";
import { FAR, type RoadField } from "./road-field.ts";
import { contactShade, type StoneFoot } from "./stone-contact.ts";
import { scatter, smoothScatter } from "./scatter.ts";

/** Lattice samples along the side of a patch of plants. Tiles hold a whole number of them. */
export const PATCH = 16;
/** Samples that are read around a patch: how far a road makes the grass beside it a verge. */
export const PATCH_MARGIN = 4;
/** Entries in `CoverData.counts`. */
export const COUNT_STEPS = 64;

export interface CoverInput {
	/** The patch's samples, with `PATCH_MARGIN` more on each side. */
	window: GroundWindow;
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
	/** What is known of the ground from further around it than the window is, for each of its samples. */
	setting?: Setting | undefined;
}

/** What the ground beside roads and beneath trees is like, for a square of samples. */
export interface Setting {
	/** Metres to the edge of a sealed road, below 0 on it, as `RoadField` has it. */
	edge: Float32Array<ArrayBuffer>;
	/** How far inside a wood it is, 0 to 1, as `buildWoods` has it. */
	woods: Float32Array<ArrayBuffer>;
}

/** Metres from the edge of a road by its own line within which the classes of the ground can be off. */
const EDGE_OFF = 1.6;
/** Metres from the edge of a road to where grass grows as thickly, and as high, as it does further off. */
const VERGE_FILLS = 0.6;
const VERGE_RISES = 1.3;

/** Share of the light that is lost where a stone meets the ground. The ground's material loses as much. */
export const CONTACT_SHADE = 0.8;

/** Plants of a patch, in the order that they go out of sight, last first. */
export interface CoverData {
	count: number;
	/** Per plant: x, y and z of its foot, from the patch's south-west corner and datum, and its height. */
	feet: Float32Array<ArrayBuffer>;
	/** Per plant: square roots of the red, green and blue of its ground, and how much that varies. */
	ground: Uint8Array<ArrayBuffer>;
	/** Per plant: which way it faces, its reach, its number in `PLANTS`, and how dry it is. */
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
/** Which way crops are drilled, as a whole-number direction so that it is exact: about 23 degrees. */
const DRILLED = { east: 5 / 13, north: 12 / 13 };

/**
 * How far away a plant can be seen, as a share of how far any can, for a random
 * number that puts the plants in order. Most are only there close to the viewer.
 */
export function reachOf(rank: number): number {
	return 1 - rank ** (1 / 2.2);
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
	plant: Plant;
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
	const { window, layout, spacing, table, palette, density, stones = [], setting } = input;
	const { samples, size } = window;
	const at = (a: number, b: number) => (b + PATCH_MARGIN) * size + a + PATCH_MARGIN;
	/** What there would be without roads, where their own lines say where their edges are. */
	const codes = setting
		? besideRoads(window.codes, size, setting.edge, (code) => table.sealed[code]!)
		: window.codes;
	const ruleAt = (k: number): CoverRule | undefined => table.rules[codes[k]!];
	let any = false;
	for (let b = 0; b <= PATCH && !any; b++) {
		for (let a = 0; a <= PATCH && !any; a++) any = ruleAt(at(a, b)) !== undefined;
	}
	if (!any) return undefined;

	// The same colours as the terrain's, blended between classes in the same way.
	const picture = buildGroundColours(
		{ codes, palette, i: window.i + PATCH_MARGIN, j: window.j + PATCH_MARGIN, step: 1 },
		{ intervals: PATCH, apron: PATCH_MARGIN },
	);

	/** Share of the ground around a sample that is bare, by the weights that colours blend with. */
	const bare = new Float32Array(size * size);
	/** Distance in samples to the nearest way, up to beyond the margin. */
	const wayDistance = new Float32Array(size * size).fill(PATCH_MARGIN + 1);
	for (let b = -1; b <= PATCH + 1; b++) {
		for (let a = -1; a <= PATCH + 1; a++) {
			const k = at(a, b);
			for (let db = -1; db <= 1; db++) {
				for (let da = -1; da <= 1; da++) {
					if (ruleAt(at(a + da, b + db))) continue;
					bare[k]! += ((2 - Math.abs(da)) * (2 - Math.abs(db))) / 16;
				}
			}
			if (!table.hasVerge[codes[k]!]) continue;
			for (let db = -PATCH_MARGIN; db <= PATCH_MARGIN; db++) {
				for (let da = -PATCH_MARGIN; da <= PATCH_MARGIN; da++) {
					const [x, y] = [a + da, b + db];
					const out = PATCH + PATCH_MARGIN;
					if (Math.min(x, y) < -PATCH_MARGIN || Math.max(x, y) > out) continue;
					if (!table.way[window.codes[at(x, y)]!]) continue;
					wayDistance[k] = Math.min(wayDistance[k]!, Math.hypot(da, db));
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

	const sown: Sown[] = [];
	/** Lattice position of the patch's corner. */
	const west = window.i + PATCH_MARGIN;
	const south = window.j + PATCH_MARGIN;
	const add = (
		x: number,
		y: number,
		rule: Pick<CoverRule, "height">,
		plant: Plant,
		dry: number,
		reach: number,
		cellX: number,
		cellY: number,
		salt: number,
		size: number,
	) => {
		const ground = surface(x, y);
		if (ground === undefined) return;
		const shade = contactShade(stones, x * spacing, y * spacing);
		// A stone is on top of it.
		if (shade === 1) return;
		const [low, high] = rule.height;
		const colour = [0, 1, 2, 3].map((channel) => between(picture, x, y, 4, channel) / 255);
		for (let n = 0; n < 3; n++) colour[n] = linear(colour[n]!);
		const inside = setting ? between(setting.woods, x, y) : 1;
		if (canopy) underCanopy(colour, between(canopy, x, y), inside);
		// Of the light that leaves let through, a stone beside it takes its share, as on the ground.
		for (let n = 0; n < 3; n++) colour[n]! *= 1 - shade * CONTACT_SHADE;
		sown.push({
			x: x * spacing,
			y: ground,
			z: -y * spacing,
			height: (low + (high - low) * scatter(cellX, cellY, salt + 1)) * size,
			plant,
			reach,
			sample: at(Math.round(x), Math.round(y)),
			dry,
			turn: scatter(cellX, cellY, salt + 2),
			first: scatter(cellX, cellY, salt + 3),
			second: scatter(cellX, cellY, salt + 4),
			colour: colour as Sown["colour"],
		});
	};

	/** The rule for a place, its sample chosen a little at random so that edges between crops are ragged. */
	const growing = (x: number, y: number, cellX: number, cellY: number) => {
		const k = at(
			Math.round(x + (scatter(cellX, cellY, 90) - 0.5) * 0.7),
			Math.round(y + (scatter(cellX, cellY, 91) - 0.5) * 0.7),
		);
		// Nothing grows on a sample that is itself bare, however the edge beside it is blurred.
		if (!ruleAt(at(Math.round(x), Math.round(y)))) return undefined;
		const rule = ruleAt(k);
		if (!rule) return undefined;
		// Little grows in deep shade.
		const shade = canopy ? between(canopy, x, y) : 0;
		const inside = setting ? between(setting.woods, x, y) : 1;
		const open = (1 - between(bare, x, y)) * (1 - 0.75 * shade * shade * inside);
		const edge = setting ? between(setting.edge, x, y) : FAR;
		if (edge < 0.04) return undefined;
		// What is sown stops short of a tree, and the grass beneath is never cut or grazed.
		const wild = table.sown[codes[k]!]! && shade * (1 - inside) > 0.25;
		const verge = wayDistance[k]! <= PATCH_MARGIN || wild;
		return {
			rule: verge ? table.verge : rule,
			open: open * Math.sqrt(0.06 + 0.94 * smooth(edge / VERGE_FILLS)),
			low: 0.3 + 0.7 * smooth(edge / VERGE_RISES),
		};
	};

	const cells = Math.round(PATCH * spacing * PER_METRE);
	const cell = PATCH / cells;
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
			const { rule, open, low } = found;
			// Thinner towards a worn edge, and then shorter.
			if (scatter(cellX, cellY, 4) * MOST_PLANTS >= rule.density * open * open) continue;
			if (rule.rows !== undefined) {
				const row = rule.rows / spacing;
				const across = (west + x) * DRILLED.north - (south + y) * DRILLED.east;
				const shift = (Math.round(across / row) + (scatter(cellX, cellY, 5) - 0.5) * 0.16) * row;
				x = Math.min(PATCH, Math.max(0, x + (shift - across) * DRILLED.north));
				y = Math.min(PATCH, Math.max(0, y - (shift - across) * DRILLED.east));
				if (!ruleAt(at(Math.round(x), Math.round(y)))) continue;
			}
			const plant = rule.plants[Math.floor(scatter(cellX, cellY, 6) * rule.plants.length)]!;
			// Long and short in patches, as grazing leaves it.
			const tall = 0.75 + 0.5 * smoothScatter((west + x) / 2.3, (south + y) / 2.3, 7);
			// The reach is by rank among the plants that there would be at full density.
			const reach = reachOf(rank);
			add(x, y, rule, plant, rule.dry, reach, cellX, cellY, 10, tall * low * (0.45 + 0.55 * open));
		}
	}

	// Flowers, on a coarser layout of their own for each sort.
	const flowers = Math.round(PATCH * spacing * FLOWERS_PER_METRE);
	const bed = PATCH / flowers;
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
			const { rule, open, low } = found;
			let chance = scatter(cellX, cellY, 33) * FLOWERS_PER_METRE ** 2;
			for (const flower of rule.flowers) {
				const salt = 40 + PLANTS.indexOf(flower.plant);
				const scale = flower.clump / spacing;
				const clump = smoothScatter((west + x) / scale, (south + y) / scale, salt);
				// Noise of this sort is rarely near its ends, so the share is only about right.
				const inside = Math.min(1, Math.max(0, (clump - (0.85 - 0.7 * flower.share)) * 6));
				const here = flower.density * inside * open * open;
				chance -= here;
				if (chance >= 0) continue;
				const reach = 0.25 + 0.75 * reachOf(rank);
				add(x, y, flower, flower.plant, 0.2, reach, cellX, cellY, 50, low);
				break;
			}
		}
	}
	if (sown.length === 0) return undefined;
	return pack(sown, input);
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
		const look = edge[k]! > -EDGE_OFF - 1 ? 3 : 0;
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

/** Candidates along a metre for flowers. */
const FLOWERS_PER_METRE = 4;

function pack(sown: Sown[], { window, layout, spacing }: CoverInput): CoverData {
	const { samples, size } = window;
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
	const slope = (k: number, delta: number) => {
		const [before, after] = [samples[k - delta]!, samples[k + delta]!];
		if (before === layout.noData || after === layout.noData) return 0;
		return ((after - before) * layout.scale) / (2 * spacing);
	};
	for (const [n, plant] of sown.entries()) {
		feet.set([plant.x, plant.y, plant.z, plant.height], n * 4);
		for (let channel = 0; channel < 3; channel++) {
			ground[n * 4 + channel] = Math.round(Math.sqrt(plant.colour[channel]!) * 255);
		}
		ground[n * 4 + 3] = Math.round(plant.colour[3] * 255);
		// Rounded down, as a plant must be gone by the distance that `counts` leaves it out at.
		const reach = Math.floor(plant.reach * 255);
		kinds.set(
			[
				Math.round(plant.turn * 255),
				reach,
				PLANTS.indexOf(plant.plant),
				Math.round(plant.dry * 255),
			],
			n * 4,
		);
		const x = -slope(plant.sample, 1);
		const z = slope(plant.sample, size);
		const length = Math.hypot(x, z, 1);
		slopes.set(
			[(x / length) * 127, (z / length) * 127, plant.first * 127, plant.second * 127].map(
				Math.round,
			),
			n * 4,
		);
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
const SHARES = SURFACES.length + 2;
const CHALK = SURFACES.indexOf("chalk");
const TARMAC = SURFACES.indexOf("tarmac");
const GOOD = SURFACES.length;
const CHALKY = GOOD + 1;
/** Parts of a surface that look different: tarmac in good repair, and soil with the chalk showing. */
const SORTS = ["good", "chalky"] as const;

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
	woodland: { turf: 0.4, soil: 0.6 },
	oilseed_rape: { soil: 1 },
	winter_cereal: { soil: 1 },
	spring_cereal: { soil: 1 },
	arable: { soil: 1 },
	bare_ground: { soil: 1, chalky: 1 },
	path: { turf: 0.4, soil: 0.6 },
	chalk_track: { chalk: 1 },
	tarmac: { tarmac: 1, good: 1 },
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
	/** From `buildCanopy` and `buildWoods`, if they have been made already. */
	canopy?: { closed: Float32Array; woods: Float32Array } | undefined;
}

/** Metres from the middle of a track that the second layer's red channel can hold. */
export const TRACK_REACH = 4;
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
export const SURFACE_PICTURES = 3;

/**
 * Turns a square of classes into `SURFACE_PICTURES` pictures, one after the
 * other: the shares of `SURFACES`, blended between classes as the ground's
 * colours are; the distance from the middle of a chalk track, in red, or how far
 * across a road it is from its middle, with how far leaves close over the ground
 * in green, the share that vehicles run on in blue, which leaves pavements out,
 * and how far inside a wood it is in alpha; and for tarmac, the share that is
 * in good repair, in red, and which way the road runs, in green and blue, as the
 * cosine and sine of twice its angle about a middle of 128, with the share that
 * is chalky soil in alpha. Meant to run in a worker.
 */
export function buildSurfaces({
	codes,
	size,
	shares,
	crowns,
	roads,
	canopy: made,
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
			let turn: number | undefined;
			if (known) {
				turn = roads.angle[sample]!;
				takeEdge(blended, size, a, b, roads, sum);
			} else if (sum[TARMAC]! > 0) {
				turn = alongWay(isRoad, a, b)?.angle;
				if (turn !== undefined && sum[TARMAC]! < 1) smoothEdge(blended, size, a, b, turn, sum);
			}
			for (let n = 0; n < 4; n++) pictures[k + n] = Math.round(sum[n]! * 255);
			const middle = (sum[CHALK]! > 0 ? alongWay(isTrack, a, b)?.away : undefined) ?? TRACK_REACH;
			const second = size * size * 4 + k;
			const isAcross = known && sum[CHALK] === 0;
			const out = isAcross ? roads.across[sample]! : Math.min(middle, TRACK_REACH) / TRACK_REACH;
			pictures[second] = Math.round(out * 255);
			if (canopy) pictures[second + 1] = Math.round(canopy[sample]! * 255);
			const driven = known ? edgeShare(roads.carriageway[sample]!) : sum[TARMAC]!;
			pictures[second + 2] = Math.round(driven * 255);
			if (woods) pictures[second + 3] = Math.round(woods[sample]! * 255);
			const road = size * size * 8 + k;
			pictures[road] = Math.round(sum[GOOD]! * 255);
			pictures[road + 3] = Math.round(sum[CHALKY]! * 255);
			pictures[road + 1] = 128 + (turn === undefined ? 0 : Math.round(Math.cos(turn * 2) * 127));
			pictures[road + 2] = 128 + (turn === undefined ? 0 : Math.round(Math.sin(turn * 2) * 127));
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
