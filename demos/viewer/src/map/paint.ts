import type { Box, Digest, Line, MapWater, WayKind } from "./digest.ts";
import { waterCell, WAYS } from "./digest.ts";
import { contours, fillShaped, type GroundTable, hillShade, smooth, tint } from "./ground.ts";
import type { MapSource } from "./source.ts";
import * as style from "./style.ts";
import { paintThings } from "./things.ts";

export type Canvas = OffscreenCanvas;
export type Brush = OffscreenCanvasRenderingContext2D;

/** Side of a tile of the map in CSS pixels. */
export const TILE = 256;
/** Samples of ground past each side of a tile. */
const MARGIN = 4;

/** A square of the map to draw: its south-west corner from the lattice's first sample, in metres. */
export interface Square {
	west: number;
	south: number;
	metres: number;
	metresPerPixel: number;
	/** Pixels of the screen to a CSS pixel. */
	ratio: number;
}

interface Samples {
	values: Float32Array<ArrayBuffer>;
	size: number;
	/** Metres between samples, and the position of the first. */
	spacing: number;
	x: number;
	y: number;
}

/** What a tile needs of the ground, which has come before it is drawn. */
export interface SquareGround {
	codes: Uint8Array<ArrayBuffer>;
	/** Of `codes`; its values are 1 for a wood. */
	woods: Samples;
	heights: Samples;
}

export async function loadGround(
	source: MapSource,
	{ west, south, metres, metresPerPixel }: Square,
	table: GroundTable,
): Promise<SquareGround> {
	const { grid } = source.world;
	const window = (wanted: number) => {
		const level = Math.min(grid.levels - 1, Math.max(0, Math.round(Math.log2(wanted))));
		const spacing = grid.step(level) * grid.spacing;
		const i = Math.floor(west / spacing) - MARGIN;
		const j = Math.floor(south / spacing) - MARGIN;
		const size = Math.ceil(metres / spacing) + 2 * MARGIN + 1;
		return { level, i, j, size, spacing };
	};
	const fine = window(metresPerPixel);
	const coarse = window(metresPerPixel * 2);
	const [codes, heights] = await Promise.all([
		source.codes(fine.level, fine.i, fine.j, fine.size),
		source.heights(coarse.level, coarse.i, coarse.j, coarse.size),
	]);
	fillShaped(codes, fine.size, table.shaped);
	return {
		codes,
		woods: {
			values: Float32Array.from(codes, (code) => Number(table.wood.has(code))),
			size: fine.size,
			spacing: fine.spacing,
			x: fine.i * fine.spacing,
			y: fine.j * fine.spacing,
		},
		heights: {
			values: smooth(heights, coarse.size, 2),
			size: coarse.size,
			spacing: coarse.spacing,
			x: coarse.i * coarse.spacing,
			y: coarse.j * coarse.spacing,
		},
	};
}

/** Box of a square with some pixels around it. */
export function around({ west, south, metres, metresPerPixel }: Square, pixels: number): Box {
	const more = pixels * metresPerPixel;
	return [west - more, south - more, west + metres + more, south + metres + more];
}

/** Draws a tile. Without `chunks` it is only the ground. */
export function paintTile(
	square: Square,
	ground: SquareGround,
	table: GroundTable,
	source: MapSource,
	chunks: readonly Digest[] | undefined,
): Canvas {
	const { ratio, metresPerPixel: scale } = square;
	const canvas = new OffscreenCanvas(TILE * ratio, TILE * ratio);
	const brush = canvas.getContext("2d")!;
	brush.fillStyle = style.PAPER;
	brush.fillRect(0, 0, canvas.width, canvas.height);
	// From here on, positions are in metres, with north up.
	const k = ratio / scale;
	brush.setTransform(k, 0, 0, -k, -square.west * k, (square.south + square.metres) * k);
	brush.lineCap = brush.lineJoin = "round";

	const { codes, woods, heights } = ground;
	brush.imageSmoothingQuality = "high";
	picture(brush, woods, tint(codes, woods.size, table));
	// The land is gentle, and more so from far away.
	const steepen = Math.min(7, 2.6 + scale * 0.14);
	picture(brush, heights, hillShade(heights.values, heights.size, heights.spacing, steepen));
	if (scale <= 8.1) {
		const even = { ...woods, values: smooth(woods.values, woods.size, 1) };
		for (const pairs of contours(even.values, even.size, 0.5, 1).values()) {
			strokePairs(brush, even, pairs, style.WOOD_EDGE, 0.9 * scale);
		}
	}
	paintContours(brush, heights, scale);

	if (chunks) {
		paintLandBeyond(brush, square, source);
		paintChunks(brush, square, chunks);
		paintDangers(brush, square, source.dangers);
	}
	return canvas;
}

function picture(
	brush: Brush,
	{ size, spacing, x, y }: Samples,
	pixels: Uint8ClampedArray<ArrayBuffer>,
): void {
	const canvas = new OffscreenCanvas(size, size);
	canvas.getContext("2d")!.putImageData(new ImageData(pixels, size, size), 0, 0);
	brush.save();
	// Pixels are centred on their samples, and the north row is at the top.
	brush.translate(x - spacing / 2, y + (size - 0.5) * spacing);
	brush.scale(spacing, -spacing);
	brush.drawImage(canvas, 0, 0);
	brush.restore();
}

function paintContours(brush: Brush, heights: Samples, scale: number): void {
	const every = scale <= 11.5 ? 10 : scale <= 33 ? 20 : 50;
	// A hair off the whole number, as level ground is often exactly at one.
	for (const [level, pairs] of contours(heights.values, heights.size, 0.013, every)) {
		const index = every < 50 && Math.round(level) % 50 === 0;
		const colour = index ? style.INDEX_CONTOUR : style.CONTOUR;
		strokePairs(brush, heights, pairs, colour, (index ? 0.9 : 0.7) * scale);
	}
}

function strokePairs(
	brush: Brush,
	{ spacing, x, y }: Samples,
	pairs: readonly number[],
	colour: string,
	width: number,
): void {
	brush.beginPath();
	for (let k = 0; k < pairs.length; k += 4) {
		brush.moveTo(x + pairs[k]! * spacing, y + pairs[k + 1]! * spacing);
		brush.lineTo(x + pairs[k + 2]! * spacing, y + pairs[k + 3]! * spacing);
	}
	brush.strokeStyle = colour;
	brush.lineWidth = width;
	brush.stroke();
}

function trace(brush: Brush | Path2D, line: Line, close = false): void {
	brush.moveTo(line[0]!, line[1]!);
	for (let k = 2; k < line.length; k += 2) brush.lineTo(line[k]!, line[k + 1]!);
	if (close) brush.closePath();
}

const touches = (line: Line, [west, south, east, north]: Box): boolean => {
	let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
	for (let k = 0; k < line.length; k += 2) {
		const [x, y] = [line[k]!, line[k + 1]!];
		if (x < w) w = x;
		if (x > e) e = x;
		if (y < s) s = y;
		if (y > n) n = y;
	}
	return w <= east && e >= west && s <= north && n >= south;
};

/** Roads, each with its casing, all of the casings first so that roads run into each other. */
function paintRoads(
	brush: Brush,
	roads: ReadonlyMap<WayKind, { width: number; line: Line }[]>,
	scale: number,
): void {
	for (const cased of [true, false]) {
		for (const kind of WAYS) {
			const { until, casing, fill, dash } = style.WAY_STYLES[kind];
			const lines = roads.get(kind);
			if (!lines || scale > until || (cased && !casing)) continue;
			brush.strokeStyle = cased ? casing! : fill;
			brush.lineCap = dash ? "butt" : "round";
			brush.setLineDash(dash ? dash.map((each) => each * scale) : []);
			// As few strokes as there are widths.
			const widths = new Map<number, Line[]>();
			for (const { width, line } of lines) {
				const pixels = dash
					? style.WAY_STYLES[kind].least
					: Math.round(style.wayWidth(kind, width, scale) * 4) / 4;
				const same = widths.get(pixels);
				if (same) same.push(line);
				else widths.set(pixels, [line]);
			}
			for (const [pixels, same] of widths) {
				brush.lineWidth = (pixels + (cased ? 1.3 : 0)) * scale;
				brush.beginPath();
				for (const line of same) trace(brush, line);
				brush.stroke();
			}
		}
	}
	brush.setLineDash([]);
	brush.lineCap = "round";
}

function paintLandBeyond(brush: Brush, square: Square, source: MapSource): void {
	const [west, south, east, north] = source.edge;
	const near = around(square, 8);
	if (near[0] >= west && near[1] >= south && near[2] <= east && near[3] <= north) return;
	const scale = square.metresPerPixel;
	const land = source.beyond;
	if (land) {
		const layout = land.data.backdrop.layout;
		const { manifest } = source.world;
		const table = manifest.version === 1 ? manifest.classes.table : {};
		const roads = new Map<WayKind, { width: number; line: Line }[]>();
		const others = new Map<string, Line[]>();
		for (const { ground, width, points, bounds } of land.data.lines) {
			const [w, s, e, n] = bounds;
			if (
				w + layout.west > near[2] ||
				e + layout.west < near[0] ||
				s + layout.south > near[3] ||
				n + layout.south < near[1]
			)
				continue;
			const line = points.map((each, k) => each + (k % 2 ? layout.south : layout.west));
			const { name = "", variant = name } = table[String(ground)] ?? {};
			if (name === "tarmac") {
				const kind = style.beyondWay(variant, width);
				const same = roads.get(kind);
				if (same) same.push({ width, line });
				else roads.set(kind, [{ width, line }]);
			} else {
				const same = others.get(name);
				if (same) same.push(line);
				else others.set(name, [line]);
			}
		}
		for (const [name, lines] of others) {
			brush.strokeStyle = name === "water" ? style.WATER : "#6f6a63";
			brush.lineWidth = (name === "water" ? 1.6 : 1.1) * scale;
			brush.beginPath();
			for (const line of lines) trace(brush, line);
			brush.stroke();
		}
		paintRoads(brush, roads, scale);
	}
	const edge = new Path2D();
	edge.rect(west, south, east - west, north - south);
	// A rectangle around both, with the world as a hole in it.
	const wash = new Path2D(edge);
	wash.rect(west - 1e6, south - 1e6, east - west + 2e6, north - south + 2e6);
	brush.fillStyle = style.BEYOND;
	brush.fill(wash, "evenodd");
	brush.strokeStyle = style.EDGE;
	brush.lineWidth = scale;
	brush.stroke(edge);
}

/**
 * The edges of danger areas, each with a pale band that says which side it is on. They are drawn over
 * the roads and just inside the edge, as many follow a road.
 */
function paintDangers(brush: Brush, square: Square, areas: readonly Line[][]): void {
	const scale = square.metresPerPixel;
	const near = around(square, 12);
	for (const rings of areas) {
		if (!rings.some((ring) => touches(ring, near))) continue;
		const outline = new Path2D();
		for (const ring of rings) trace(outline, ring, true);
		brush.save();
		brush.clip(outline, "evenodd");
		brush.strokeStyle = style.DANGER_BAND;
		brush.lineWidth = 16 * scale;
		brush.stroke(outline);
		// Half of this is outside, and cut off.
		brush.strokeStyle = style.DANGER;
		brush.lineWidth = 2.8 * scale;
		brush.lineCap = "butt";
		brush.setLineDash([7 * scale, 2.5 * scale, 1.5 * scale, 2.5 * scale]);
		brush.stroke(outline);
		brush.restore();
	}
}

function paintChunks(brush: Brush, square: Square, chunks: readonly Digest[]): void {
	const scale = square.metresPerPixel;
	const near = around(square, 12);
	paintWater(
		brush,
		chunks.flatMap(({ waters }) => waters),
		near,
		scale,
	);

	if (scale <= 1.5) {
		brush.strokeStyle = style.HEDGE;
		brush.lineWidth = Math.max(1, 1.4 / scale) * scale;
		brush.beginPath();
		for (const { hedges } of chunks) {
			for (const line of hedges) if (touches(line, near)) trace(brush, line);
		}
		brush.stroke();
	}

	paintSites(brush, chunks, near, scale);

	const roads = new Map<WayKind, { width: number; line: Line }[]>();
	for (const { ways } of chunks) {
		for (const way of ways) {
			if (scale > style.WAY_STYLES[way.kind].until || !touches(way.line, near)) continue;
			const same = roads.get(way.kind);
			if (same) same.push(way);
			else roads.set(way.kind, [way]);
		}
	}
	paintRoads(brush, roads, scale);

	if (scale <= 11.5) {
		for (const church of [false, true]) {
			brush.fillStyle = church ? style.CHURCH : style.BUILDING;
			brush.beginPath();
			for (const { buildings } of chunks) {
				for (const { kind, rings, bounds } of buildings) {
					if ((kind === "church") !== church) continue;
					const [w, s, e, n] = bounds;
					if (w > near[2] || e < near[0] || s > near[3] || n < near[1]) continue;
					for (const ring of rings) trace(brush, ring, true);
				}
			}
			brush.fill("evenodd");
		}
	}
	if (scale <= 2.9) {
		brush.fillStyle = brush.strokeStyle = style.STONE;
		brush.lineWidth = 0.5 * scale;
		brush.beginPath();
		for (const { stones } of chunks) {
			for (const ring of stones) if (touches(ring, near)) trace(brush, ring, true);
		}
		brush.fill();
		brush.stroke();
	}
	paintPylons(brush, chunks, near, scale);
	const within = ({ x, y }: { x: number; y: number }) =>
		x >= near[0] && y >= near[1] && x <= near[2] && y <= near[3];
	paintThings(
		brush,
		chunks.flatMap(({ things }) => things.filter(within)),
		scale,
	);
}

/** A thin line with a tick across it at each pylon, as maps have them. */
function paintPylons(brush: Brush, chunks: readonly Digest[], near: Box, scale: number): void {
	if (scale > style.PYLONS.until) return;
	const { tick, width, colour } = style.PYLONS;
	brush.strokeStyle = colour;
	brush.lineWidth = width * scale;
	brush.beginPath();
	for (const { pylons } of chunks) {
		for (const line of pylons) {
			if (!touches(line, near)) continue;
			trace(brush, line);
			for (let k = 0; k < line.length; k += 2) {
				const [from, to] = [Math.max(0, k - 2), Math.min(line.length - 2, k + 2)];
				const [x, y] = [line[to]! - line[from]!, line[to + 1]! - line[from + 1]!];
				const half = (tick * scale) / (Math.hypot(x, y) || 1);
				brush.moveTo(line[k]! - y * half, line[k + 1]! + x * half);
				brush.lineTo(line[k]! + y * half, line[k + 1]! - x * half);
			}
		}
	}
	brush.stroke();
}

/** Earthworks: barrows as rings, and larger things by their outlines. */
function paintSites(brush: Brush, chunks: readonly Digest[], near: Box, scale: number): void {
	if (scale > 11.5) return;
	const seen = new Set<string>();
	brush.strokeStyle = brush.fillStyle = style.EARTHWORK;
	for (const { sites } of chunks) {
		for (const { id, kind, rings, bounds, area, x, y } of sites) {
			const [w, s, e, n] = bounds;
			if (seen.has(id) || w > near[2] || e < near[0] || s > near[3] || n < near[1]) continue;
			seen.add(id);
			if (kind === "barrow") {
				const real = area > 0 ? Math.sqrt(area / Math.PI) : 0;
				const radius = Math.max(real, (scale > 5.7 ? 1.5 : 2.3) * scale);
				brush.lineWidth = 0.9 * scale;
				brush.beginPath();
				brush.arc(x, y, radius, 0, 2 * Math.PI);
				brush.stroke();
				if (scale <= 5.7) {
					brush.beginPath();
					brush.arc(x, y, 0.8 * scale, 0, 2 * Math.PI);
					brush.fill();
				}
			} else if (rings && kind === "monument" && area > 900 && Math.sqrt(area) > 8 * scale) {
				brush.globalAlpha = 0.75;
				brush.lineWidth = 0.9 * scale;
				brush.setLineDash([2.5 * scale, 2 * scale]);
				brush.lineCap = "butt";
				brush.beginPath();
				for (const ring of rings) trace(brush, ring, true);
				brush.stroke();
				brush.setLineDash([]);
				brush.lineCap = "round";
				brush.globalAlpha = 1;
			}
		}
	}
}

/**
 * Water close to is as it is, a row at a time. From further off a river is narrower than a pixel, so
 * it is a line through the middle of what is wet in each cell, from cell to cell.
 */
function paintWater(brush: Brush, waters: MapWater[], near: Box, scale: number): void {
	brush.fillStyle = brush.strokeStyle = style.WATER;
	const [west, south, east, north] = near;
	const close = scale <= 2.1;
	brush.beginPath();
	for (const { rows, still } of waters) {
		if (!close && !still) continue;
		for (let k = 0; k < rows.length; k += 3) {
			const [w, e, s] = [rows[k]!, rows[k + 1]!, rows[k + 2]!];
			if (w > east || e < west || s > north || s < south) continue;
			brush.rect(w, s - 0.05, e - w, 1.1);
		}
	}
	brush.fill();
	// The same lines under it, so that a stream that is narrower than a pixel still shows.
	const cells = new Map<number, [number, number, number]>();
	for (const water of waters) {
		if (water.still) continue;
		for (const [key, [x, y, samples]] of water.cells) {
			if (x > east + 50 || x < west - 50 || y > north + 50 || y < south - 50) continue;
			const cell = cells.get(key);
			if (!cell) {
				cells.set(key, [x, y, samples]);
				continue;
			}
			// Chunks that meet both have something in a cell.
			const all = cell[2] + samples;
			cell[0] = (cell[0] * cell[2] + x * samples) / all;
			cell[1] = (cell[1] * cell[2] + y * samples) / all;
			cell[2] = all;
		}
	}
	brush.lineWidth = (close ? 1 : scale > 11.5 ? 1.25 : 1.7) * scale;
	brush.beginPath();
	for (const [key, [x, y]] of cells) {
		const b = Math.floor(key / waterCell(0, 1));
		const a = key - b * waterCell(0, 1);
		const sides = [cells.get(waterCell(a + 1, b)), cells.get(waterCell(a, b + 1))];
		for (const side of sides) {
			if (!side) continue;
			brush.moveTo(x, y);
			brush.lineTo(side[0], side[1]);
		}
		// Across a corner only where there is no way around it.
		for (const [da, side] of [
			[1, sides[0]],
			[-1, cells.get(waterCell(a - 1, b))],
		] as const) {
			const over = cells.get(waterCell(a + da, b + 1));
			if (!over || side || sides[1]) continue;
			brush.moveTo(x, y);
			brush.lineTo(over[0], over[1]);
		}
	}
	brush.stroke();
}

/** How far past its edges a tile needs chunks for, in pixels, for what is in one to be whole. */
export const TILE_MARGIN = 14;
/** And in metres, as the wires between two pylons are in the chunk that their middle is in. */
const SPAN = 230;

/** The square around a tile that it needs chunks for. */
export function chunkBox(square: Square): Box {
	return around(square, Math.max(TILE_MARGIN, SPAN / square.metresPerPixel));
}
