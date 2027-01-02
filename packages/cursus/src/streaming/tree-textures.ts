import { scatter } from "./scatter.ts";
import { BARK_PATTERNS, type BarkPattern } from "./tree-barks.ts";
import { MODEL_COUNT, modelsOf, TREE_MODELS, type TreeForm } from "./tree-forms.ts";
import { FOLIAGE, sprayGrowth, spraySize } from "./tree-levels.ts";
import {
	BARK_LAYER,
	buildTreeModel,
	IVY_LAYER,
	IVY_SPRAY_LAYER,
	LEAF_PICTURES,
	THICKET_LAYER,
	type LeafPicture,
	type TreeModel,
} from "./tree-models.ts";

/** Layers of the leaf texture. */
export const LEAF_LAYERS = THICKET_LAYER + 1;
/** Angles above the horizon that the cards have pictures from, in degrees, bottom row first. */
export const CARD_ANGLES = [0, 25, 50, 80] as const;
/** Half the width of a card, and how far it goes above the top, in crown radii, and below the foot in heights. */
export const CARD = { wide: 1.55, above: 0.28, below: 0.03 } as const;

/**
 * Draws one layer: a spray of leaves. Red is light, about a half; green is where
 * a thorn's blossom is; blue is where there is wood; and alpha is what is there.
 */
class Picture {
	readonly size: number;
	readonly pixels: Uint8Array;

	constructor(size: number, pixels: Uint8Array) {
		this.size = size;
		this.pixels = pixels;
		// Smaller copies are averages, so what does not show should not be black.
		for (let k = 0; k < pixels.length; k += 4) pixels[k] = 120;
	}

	/** A leaf from its stalk, along an angle, with its greatest width in its own units. */
	leaf(
		x: number,
		y: number,
		angle: number,
		length: number,
		width: number,
		light: number,
		kind: "leaf" | "wood" | "blossom" = "leaf",
	): void {
		const { size, pixels } = this;
		const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
		// Never thinner than a pixel, or there would be gaps.
		const half = Math.max(width / 2, 0.75 / size);
		const [x1, y1] = [x + cos * length, y + sin * length];
		const from = (a: number, b: number) => Math.max(1, Math.floor((Math.min(a, b) - half) * size));
		const to = (a: number, b: number) =>
			Math.min(size - 2, Math.ceil((Math.max(a, b) + half) * size));
		for (let row = from(y, y1); row <= to(y, y1); row++) {
			for (let column = from(x, x1); column <= to(x, x1); column++) {
				const [dx, dy] = [(column + 0.5) / size - x, (row + 0.5) / size - y];
				const along = (dx * cos + dy * sin) / length;
				if (along < 0 || along > 1) continue;
				const across = (dy * cos - dx * sin) / half;
				const outline = kind === "wood" ? 1 : Math.sqrt(Math.sin(Math.PI * along ** 0.8));
				if (Math.abs(across) > outline) continue;
				// A paler rib, and one half turned to the light.
				const rib = Math.abs(across) < 0.14 ? 1.12 : 1;
				const value = light * rib * (1 + across * 0.12);
				const k = (row * size + column) * 4;
				pixels[k] = Math.round(Math.min(1, Math.max(0, value)) * 255);
				pixels[k + 1] = kind === "blossom" ? 255 : 0;
				pixels[k + 2] = kind === "wood" ? 255 : 0;
				pixels[k + 3] = 255;
			}
		}
	}
}

function drawSpray(form: LeafPicture, picture: Picture): void {
	const random = (k: number, n: number) => scatter(k, n, 400 + LEAF_PICTURES.indexOf(form));
	const between = (low: number, high: number, t: number) => low + (high - low) * t;
	/** Places in a ragged round, those drawn last nearest to the light. */
	const place = (k: number, reach: number) => {
		const angle = k * 2.399963 + random(k, 0);
		const lobes = 0.86 + 0.14 * Math.sin(angle * 5 + 1);
		const out = reach * Math.sqrt(random(k, 1)) * lobes;
		return { x: 0.5 + Math.cos(angle) * out, y: 0.5 + Math.sin(angle) * out, angle };
	};
	if (form === "conifer") {
		// A branch from the bottom to the top, with side shoots, all thick with needles.
		const shoot = (x: number, y: number, angle: number, length: number, seed: number) => {
			picture.leaf(x, y, angle, length, 0.014, 0.4, "wood");
			const needles = Math.round(length * 150);
			for (let n = 0; n < needles; n++) {
				const t = n / needles;
				const side = n % 2 === 0 ? 1 : -1;
				const turn = angle + side * between(0.45, 1, random(seed * 100 + n, 5));
				const long = between(0.05, 0.085, random(seed * 100 + n, 6)) * (1.1 - 0.4 * t);
				const light = between(0.34, 0.66, random(seed * 100 + n, 7)) + 0.12 * t;
				const at = [x + Math.cos(angle) * length * t, y + Math.sin(angle) * length * t] as const;
				picture.leaf(...at, turn, long, 0.013, light);
			}
		};
		const up = Math.PI / 2;
		for (let k = 0; k < 14; k++) {
			const t = k / 14;
			const side = k % 2 === 0 ? 1 : -1;
			const length = between(0.4, 0.14, t) * between(0.8, 1.1, random(k, 1));
			shoot(0.5, 0.05 + t * 0.72, up - side * between(0.75, 1.1, random(k, 2)), length, k);
		}
		shoot(0.5, 0.03, up, 0.88, 20);
		return;
	}
	if (form === "pine") {
		// Tufts of long needles at the ends of short twigs, which all point out and up.
		const tufts = 15;
		for (let k = 0; k < tufts; k++) {
			const { x, y, angle } = place(k, 0.33);
			const turn = angle * 0.35 + (Math.PI / 2) * 0.65 + (random(k, 2) - 0.5) * 1.2;
			const length = between(0.12, 0.2, random(k, 3));
			const light = between(0.34, 0.6, k / tufts);
			picture.leaf(x, y, turn, length, 0.014, 0.42, "wood");
			for (let n = 0; n < 64; n++) {
				const r = (salt: number) => random(k * 100 + n, salt);
				const t = between(0.25, 1, r(4));
				const fan = (r(5) - 0.5) * between(2.9, 1.9, t);
				const at = [x + Math.cos(turn) * length * t, y + Math.sin(turn) * length * t] as const;
				picture.leaf(
					...at,
					turn + fan,
					between(0.075, 0.125, r(6)),
					0.011,
					light + 0.2 * (r(7) - 0.5),
				);
			}
		}
		return;
	}
	if (form === "tall") {
		for (let k = 0; k < 7; k++) {
			const angle = (k / 7) * 2 * Math.PI + random(k, 8);
			picture.leaf(0.5, 0.5, angle, 0.38, 0.012, 0.45, "wood");
		}
		// Leaves of many narrow leaflets, as ash has.
		for (let k = 0; k < 48; k++) {
			const { x, y } = place(k, 0.37);
			const angle = random(k, 2) * 2 * Math.PI;
			const light = between(0.3, 0.66, k / 48);
			const length = between(0.12, 0.17, random(k, 3));
			for (let n = 0; n < 9; n++) {
				const t = (Math.floor(n / 2) + 0.5) / 4.5;
				const side = n === 8 ? 0 : n % 2 === 0 ? 1 : -1;
				const [sx, sy] = [x + Math.cos(angle) * length * t, y + Math.sin(angle) * length * t];
				const own = light + (random(k * 10 + n, 4) - 0.5) * 0.12;
				picture.leaf(sx, sy, angle + side * 0.95, 0.054, 0.018, own);
			}
		}
		return;
	}
	// Shoots from the middle, of different lengths and with gaps between them, so that
	// a spray has no edge of its own. Each has leaves along it, and shoots at its sides.
	const [long, wide] = form === "thorn" ? [0.05, 0.036] : [0.055, 0.036];
	let drawn = 0;
	const shoot = (x: number, y: number, angle: number, length: number, light: number) => {
		picture.leaf(x, y, angle, length, 0.008, 0.38, "wood");
		const pairs = Math.max(2, Math.round(length / 0.036));
		for (let n = 1; n <= pairs * 2 + 1; n++) {
			const t = Math.min(1, n / (pairs * 2));
			const side = n > pairs * 2 ? 0 : n % 2 === 0 ? 1 : -1;
			const k = 1000 + drawn++;
			const at = [x + Math.cos(angle) * length * t, y + Math.sin(angle) * length * t] as const;
			const turn = angle + side * between(0.5, 1.2, random(k, 2));
			const own = light + (random(k, 4) - 0.5) * 0.24;
			picture.leaf(...at, turn, long * between(0.7, 1.2, random(k, 3)), wide, own);
		}
	};
	// Each starts somewhere near the middle, or they would be the lobes of one large leaf.
	const shoots = 26;
	for (let k = 0; k < shoots; k++) {
		const { x, y, angle } = place(k, 0.33);
		const turn = angle + (random(k, 8) - 0.5) * 2.4;
		const room = 0.47 - Math.hypot(x - 0.5, y - 0.5) * 0.75;
		const length = Math.min(room, between(0.12, 0.3, random(k, 9)));
		shoot(x, y, turn, length, between(0.34, 0.58, k / shoots));
	}
	if (form !== "thorn") return;
	// Flat heads of many small flowers, crowded together along some of the shoots.
	for (let k = 0; k < 36; k++) {
		const bunch = place(Math.floor(k / 6) * 5 + 2, 0.36);
		const along = bunch.angle + 1.2;
		const off = ((k % 6) - 2.5) * 0.05;
		const head = {
			x: bunch.x + Math.cos(along) * off + (random(k, 5) - 0.5) * 0.05,
			y: bunch.y + Math.sin(along) * off + (random(k, 6) - 0.5) * 0.05,
		};
		const radius = between(0.022, 0.046, random(k, 13));
		const florets = 15;
		for (let n = 0; n < florets; n++) {
			const r = (salt: number) => random(k * 40 + n, salt);
			const angle = n * 2.399963 + r(17);
			// A few have come away from the rest, so that a head has no edge.
			const out = radius * Math.sqrt((n + 0.5) / florets) * between(0.75, 1.5, r(14) ** 1.5);
			const [x, y] = [head.x + Math.cos(angle) * out, head.y + Math.sin(angle) * out];
			const light = between(0.34, 0.6, r(15));
			// Five round petals with green between them, about a darker middle.
			for (let petal = 0; petal < 5; petal++) {
				const turn = (petal / 5) * 2 * Math.PI + r(16) * 6;
				const own = light + 0.05 * Math.sin(turn);
				picture.leaf(x, y, turn, 0.0125, 0.0095, own, "blossom");
			}
			picture.leaf(x - 0.002, y, 0, 0.004, 0.004, light * 0.62);
		}
	}
}

/** Smooth noise from 0 to 1 over a square from 0 to 1, which repeats after it, with cells that are not square. */
function tiled(u: number, v: number, across: number, up: number, salt: number): number {
	const [x, y] = [u * across, v * up];
	const [a, b] = [Math.floor(x), Math.floor(y)];
	const ease = (t: number) => t * t * (3 - 2 * t);
	const value = (i: number, j: number) =>
		scatter(((i % across) + across) % across, ((j % up) + up) % up, salt);
	const [s, t] = [ease(x - a), ease(y - b)];
	const low = value(a, b) + (value(a + 1, b) - value(a, b)) * s;
	const high = value(a, b + 1) + (value(a + 1, b + 1) - value(a, b + 1)) * s;
	return low + (high - low) * t;
}

/** Distances to the nearest and the next nearest of some scattered points, and a number that is the nearest's own. */
function cells(u: number, v: number, across: number, up: number, salt: number) {
	const [x, y] = [u * across, v * up];
	const [a, b] = [Math.floor(x), Math.floor(y)];
	let [first, second, own] = [9, 9, 0];
	for (let j = b - 1; j <= b + 1; j++) {
		for (let i = a - 1; i <= a + 1; i++) {
			const [m, n] = [((i % across) + across) % across, ((j % up) + up) % up];
			const dx = i + 0.15 + 0.7 * scatter(m, n, salt) - x;
			const dy = j + 0.15 + 0.7 * scatter(m, n, salt + 1) - y;
			const distance = Math.hypot(dx, dy);
			if (distance < first) {
				[first, second, own] = [distance, first, scatter(m, n, salt + 2)];
			} else if (distance < second) second = distance;
		}
	}
	return { first, second, own };
}

/**
 * How far out the bark is at a place, about 0 to 1, which is also how light it is:
 * the furrows are dark. `v` is up the trunk.
 */
const HEIGHTS: Readonly<Record<BarkPattern, (u: number, v: number) => number>> = {
	// Fine wrinkles around it, soft patches, and a few small scars.
	smooth(u, v) {
		const patch = tiled(u, v, 5, 4, 460) * 0.6 + tiled(u, v, 11, 9, 461) * 0.4;
		const wrinkle = tiled(u, v + tiled(u, v, 4, 3, 462) * 0.04, 6, 64, 463);
		const scar = cells(
			u + tiled(u, v, 3, 3, 468) * 0.25,
			v + tiled(u, v, 4, 3, 469) * 0.3,
			5,
			6,
			464,
		);
		const mark = scar.own > 0.84 ? Math.max(0, 1 - scar.first / 0.22) : 0;
		return (
			0.52 +
			patch * 0.22 +
			(wrinkle - 0.5) * 0.16 * tiled(u, v, 5, 7, 459) +
			tiled(u, v, 70, 70, 467) * 0.1 -
			mark * 0.4
		);
	},
	// Long ridges that part and meet again around furrows.
	ridged(u, v) {
		const bent = u + (tiled(u, v, 4, 5, 470) - 0.5) * 0.16 + (tiled(u, v, 9, 14, 471) - 0.5) * 0.05;
		const net = Math.abs(tiled(bent, v, 9, 3, 472) * 2 - 1);
		const finer = Math.abs(tiled(bent, v, 19, 7, 473) * 2 - 1);
		const ridge = Math.min(1, net * 2.1) * 0.62 + Math.min(1, finer * 2) * 0.25;
		// Each ridge is cracked across.
		const crack = tiled(u, v, 14, 44, 474) > 0.76 ? 0.1 : 0;
		return ridge + tiled(u, v, 60, 34, 475) * 0.18 - crack;
	},
	// Flakes that are taller than they are wide and torn at their edges. Each has come loose at
	// some of its edge only, or they would look like the shell of a tortoise.
	plated(u, v) {
		const bend = (across: number, up: number, salt: number) => tiled(u, v, across, up, salt) - 0.5;
		const x = u + bend(5, 4, 480) * 0.16 + bend(13, 11, 481) * 0.08 + bend(34, 28, 482) * 0.03;
		const y = v + bend(4, 5, 483) * 0.16 + bend(12, 13, 484) * 0.08;
		const { first, second, own } = cells(x, y, 9, 4, 485);
		const loose = Math.min(1, Math.max(0, tiled(u, v, 7, 8, 488) * 2.6 - 0.9));
		const edge = Math.max(0, 1 - (second - first) * 7) * loose;
		const fissure = Math.min(1, Math.abs(tiled(x, y, 16, 5, 489) * 2 - 1) * 4);
		const grain = tiled(u, v, 64, 40, 492) * 0.6 + tiled(u, v, 30, 18, 493) * 0.4;
		return 0.34 + own * 0.16 + grain * 0.24 + fissure * 0.13 - edge * 0.26;
	},
};

/** How strongly light falls across each pattern's furrows. */
const RELIEF: Readonly<Record<BarkPattern, number>> = { smooth: 0.35, ridged: 1, plated: 0.8 };

/**
 * Draws a pattern of bark that repeats both ways. Red is light, a half on average;
 * green and blue are how steep it is across and up, about a half; and alpha is
 * smooth noise, for patches of colour that are larger than the pattern.
 */
function drawBark(pattern: BarkPattern, size: number, pixels: Uint8Array): void {
	const height = HEIGHTS[pattern];
	const heights = new Float32Array(size * size);
	let sum = 0;
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const value = height((x + 0.5) / size, (y + 0.5) / size);
			heights[y * size + x] = value;
			sum += value;
		}
	}
	const mean = sum / size ** 2;
	const at = (x: number, y: number) => heights[((y + size) % size) * size + ((x + size) % size)]!;
	const byte = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 255);
	// The same slope in the same tile, whatever the size of the texture.
	const steep = (RELIEF[pattern] * size) / 256;
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const [u, v] = [(x + 0.5) / size, (y + 0.5) / size];
			const patch = tiled(u, v, 3, 3, 490) * 0.6 + tiled(u, v, 8, 8, 491) * 0.4;
			pixels.set(
				[
					byte(0.5 * (at(x, y) / mean)),
					byte(0.5 + (at(x + 1, y) - at(x - 1, y)) * steep),
					byte(0.5 + (at(x, y + 1) - at(x, y - 1)) * steep),
					byte(patch),
				],
				(y * size + x) * 4,
			);
		}
	}
}

/** One leaf of ivy, with its lobes, hanging from its stalk. `turn` is the way that it points. */
function ivyLeaf(
	picture: Picture,
	x: number,
	y: number,
	turn: number,
	length: number,
	light: number,
) {
	for (const [lobe, share] of [
		[-1.05, 0.62],
		[1.05, 0.62],
		[0, 1],
	] as const) {
		picture.leaf(x, y, turn + lobe, length * share, length * 0.55, light);
	}
}

/** Shoots of ivy that stand out from a trunk: a ragged round of leaves. */
function drawIvySpray(picture: Picture): void {
	for (let k = 0; k < 64; k++) {
		const angle = k * 2.399963;
		const lobes = 0.8 + 0.2 * Math.sin(angle * 3 + 2);
		const out = 0.38 * Math.sqrt(scatter(k, 0, 500)) * lobes;
		const turn = -Math.PI / 2 + (scatter(k, 1, 500) - 0.5) * 2.2;
		const light = 0.26 + 0.34 * (k / 64) + (scatter(k, 2, 500) - 0.5) * 0.2;
		const length = 0.085 + 0.05 * scatter(k, 3, 500);
		ivyLeaf(
			picture,
			0.5 + Math.cos(angle) * out,
			0.52 + Math.sin(angle) * out,
			turn,
			length,
			light,
		);
	}
}

/** Ivy that covers a trunk, leaf over leaf, and repeats both ways. Red is light. */
function drawIvy(size: number, pixels: Uint8Array): void {
	// Drawn on a larger sheet, of which the edges are then laid over the opposite sides.
	const wide = Math.round(size * 1.25);
	const sheet = new Uint8Array(wide * wide * 4);
	const picture = new Picture(wide, sheet);
	for (let k = 0; k < pixels.length; k += 4) pixels.set([26, 0, 0, 255], k);
	const layers = 3;
	const side = 11;
	for (let layer = 0; layer < layers; layer++) {
		sheet.fill(0);
		for (let n = 0; n < side * side; n++) {
			const r = (salt: number) => scatter(n, layer, 510 + salt);
			const x = ((n % side) + r(0)) / side;
			const y = (Math.floor(n / side) + r(1)) / side;
			const turn = -Math.PI / 2 + (r(2) - 0.5) * 1.6;
			const light = 0.24 + 0.16 * layer + (r(3) - 0.5) * 0.22;
			const length = 0.07 + 0.035 * r(4);
			ivyLeaf(picture, 0.1 + x * 0.8, 0.1 + y * 0.8, turn, length * 0.8, light);
		}
		const from = Math.round(size * 0.125);
		for (let y = 0; y < wide; y++) {
			for (let x = 0; x < wide; x++) {
				const at = (y * wide + x) * 4;
				if (sheet[at + 3] === 0) continue;
				const to = (((y - from + size) % size) * size + ((x - from + size) % size)) * 4;
				pixels[to] = sheet[at]!;
			}
		}
	}
}

/**
 * What is seen in a hedge between its outer leaves: dark at the back, then crossing twigs, then leaf
 * over leaf, each layer with more light. It repeats both ways. Red is light, and blue is where there is wood.
 */
function drawThicket(size: number, pixels: Uint8Array): void {
	// Drawn on a larger sheet, of which the edges are then laid over the opposite sides.
	const wide = Math.round(size * 1.25);
	const sheet = new Uint8Array(wide * wide * 4);
	const picture = new Picture(wide, sheet);
	for (let k = 0; k < pixels.length; k += 4) pixels.set([38, 0, 90, 255], k);
	const lay = () => {
		const from = Math.round(size * 0.125);
		for (let y = 0; y < wide; y++) {
			for (let x = 0; x < wide; x++) {
				const at = (y * wide + x) * 4;
				if (sheet[at + 3] === 0) continue;
				const to = (((y - from + size) % size) * size + ((x - from + size) % size)) * 4;
				pixels[to] = sheet[at]!;
				pixels[to + 2] = sheet[at + 2]!;
			}
		}
		sheet.fill(0);
	};
	sheet.fill(0);
	const layers = 5;
	for (let layer = 0; layer < layers; layer++) {
		const depth = layer / (layers - 1);
		for (let n = 0; n < 34; n++) {
			const r = (salt: number) => scatter(n, layer, 530 + salt);
			// Mostly up, and every way.
			const turn = Math.PI / 2 + (r(2) - 0.5) * 2.5;
			const length = 0.08 + 0.1 * r(3);
			const at = [0.1 + 0.8 * r(0), 0.1 + 0.8 * r(1)] as const;
			picture.leaf(...at, turn, length, 0.004 + 0.007 * r(4) ** 2, 0.2 + 0.3 * depth, "wood");
		}
		lay();
		const side = 13 + layer;
		for (let n = 0; n < side * side; n++) {
			const r = (salt: number) => scatter(n, layer, 540 + salt);
			if (r(5) < 0.12 + 0.22 * depth) continue;
			const x = 0.1 + (0.8 * ((n % side) + r(0))) / side;
			const y = 0.1 + (0.8 * (Math.floor(n / side) + r(1))) / side;
			const light = 0.17 + 0.25 * depth + (r(3) - 0.5) * 0.14;
			picture.leaf(x, y, r(2) * 2 * Math.PI, 0.03 + 0.018 * r(4), 0.026, light);
		}
		lay();
	}
}

/** All the layers, one after another. Meant to run in a worker. */
export function buildLeafTextures(size: number): Uint8Array<ArrayBuffer> {
	const bytes = size * size * 4;
	const pixels = new Uint8Array(bytes * LEAF_LAYERS);
	for (const [layer, form] of LEAF_PICTURES.entries()) {
		drawSpray(form, new Picture(size, pixels.subarray(layer * bytes, (layer + 1) * bytes)));
	}
	const layer = (n: number) => pixels.subarray(n * bytes, (n + 1) * bytes);
	drawIvySpray(new Picture(size, layer(IVY_SPRAY_LAYER)));
	for (const [n, pattern] of BARK_PATTERNS.entries())
		drawBark(pattern, size, layer(BARK_LAYER + n));
	drawIvy(size, layer(IVY_LAYER));
	drawThicket(size, layer(THICKET_LAYER));
	return pixels;
}

/** Pictures of every model from several angles, for the cards that stand in for trees far away. */
export interface TreeCards {
	/** Pixels along a side of each picture. Models are in columns and angles in rows. */
	cell: number;
	/** Light, blossom, wood and what is there. */
	looks: Uint8Array<ArrayBuffer>;
	/** Direction for lighting: right, up and towards the viewer, about a half. */
	normals: Uint8Array<ArrayBuffer>;
}

/** Places across a pixel that are looked at. */
const SAMPLES = 2;

/** Draws the models with the same leaves and light as close to. Meant to run in a worker. */
export function buildTreeCards(
	models: readonly TreeModel[],
	leaves: Uint8Array,
	leafSize: number,
	cell: number,
): TreeCards {
	const width = cell * MODEL_COUNT;
	const height = cell * CARD_ANGLES.length;
	const looks = new Uint8Array(width * height * 4);
	const normals = new Uint8Array(width * height * 4).fill(128);
	const side = cell * SAMPLES;
	const depth = new Float32Array(side * side);
	/** Light, blossom, wood, and a normal. */
	const drawn = new Float32Array(side * side * 6);
	for (const [column, model] of models.entries()) {
		const form = TREE_MODELS[column]!;
		for (const [row, degrees] of CARD_ANGLES.entries()) {
			depth.fill(-Infinity);
			drawModel(model, form, (degrees * Math.PI) / 180, { leaves, leafSize, side, depth, drawn });
			for (let y = 0; y < cell; y++) {
				for (let x = 0; x < cell; x++) {
					const at = ((row * cell + y) * width + column * cell + x) * 4;
					shrink(x, y, side, depth, drawn, looks, normals, at);
				}
			}
			spread(looks, normals, width, column * cell, row * cell, cell);
		}
	}
	return { cell, looks, normals };
}

function shrink(
	x: number,
	y: number,
	side: number,
	depth: Float32Array,
	drawn: Float32Array,
	looks: Uint8Array,
	normals: Uint8Array,
	at: number,
): void {
	const sum = [0, 0, 0, 0, 0, 0];
	let count = 0;
	for (let b = 0; b < SAMPLES; b++) {
		for (let a = 0; a < SAMPLES; a++) {
			const k = (y * SAMPLES + b) * side + x * SAMPLES + a;
			if (depth[k] === -Infinity) continue;
			count++;
			for (let n = 0; n < 6; n++) sum[n]! += drawn[k * 6 + n]!;
		}
	}
	if (count === 0) return;
	const byte = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 255);
	for (let n = 0; n < 3; n++) {
		looks[at + n] = byte(sum[n]! / count);
		normals[at + n] = byte((sum[n + 3]! / count) * 0.5 + 0.5);
	}
	looks[at + 3] = byte(count / SAMPLES ** 2);
}

/** Gives pixels with nothing in them the mean of the rest, as smaller copies blend them in. */
function spread(
	looks: Uint8Array,
	normals: Uint8Array,
	width: number,
	west: number,
	south: number,
	cell: number,
): void {
	const sum = [0, 0, 0, 0, 0, 0];
	let count = 0;
	const each = (visit: (k: number) => void) => {
		for (let y = 0; y < cell; y++) {
			for (let x = 0; x < cell; x++) visit(((south + y) * width + west + x) * 4);
		}
	};
	each((k) => {
		if (looks[k + 3] === 0) return;
		count++;
		for (let n = 0; n < 3; n++) {
			sum[n]! += looks[k + n]!;
			sum[n + 3]! += normals[k + n]!;
		}
	});
	each((k) => {
		if (looks[k + 3] !== 0) return;
		for (let n = 0; n < 3; n++) {
			looks[k + n] = sum[n]! / count;
			normals[k + n] = sum[n + 3]! / count;
		}
	});
}

/** Bottom and top of a card, along the way that is up in the picture, in the units of its arguments. */
export function cardSpan(
	radius: number,
	height: number,
	angle: number,
): { low: number; high: number } {
	const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
	return {
		low: -CARD.wide * radius * sin - CARD.below * height,
		high: height * cos + radius * (CARD.above * cos + CARD.wide * sin),
	};
}

/** The texel that a place in a texture that repeats is in. */
function wrapped(at: number, size: number): number {
	const place = at * 0.9999;
	return Math.min(size - 1, Math.floor((place - Math.floor(place)) * size));
}

/** Share of the sprays that the models in the pictures have. */
const CARD_SHARE = 0.3;
/** Radius of a trunk in crown radii, at usual proportions. */
const TRUNK = 0.055;

function drawModel(
	model: TreeModel,
	form: TreeForm,
	angle: number,
	target: {
		leaves: Uint8Array;
		leafSize: number;
		side: number;
		depth: Float32Array;
		drawn: Float32Array;
	},
): void {
	const { leaves, leafSize, side, depth, drawn } = target;
	const { centres, corners, normals, uvs, index } = model;
	const { proportion: tall, cover } = FOLIAGE[form];
	const spray = Math.sqrt(cover / (4 * model.sprays)) * sprayGrowth(CARD_SHARE);
	const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
	const { low, high } = cardSpan(1, tall, angle);
	const count = centres.length / 3;
	/** Across, up and towards the viewer, in pixels for the first two. */
	const seen = new Float32Array(count * 3);
	for (let k = 0; k < count; k++) {
		const rank = corners[k * 4 + 3]!;
		const wood = uvs[k * 4 + 2] === BARK_LAYER;
		const size = wood ? TRUNK : spraySize(rank, CARD_SHARE) * spray;
		const x = centres[k * 3]! + corners[k * 4]! * size;
		const y = centres[k * 3 + 1]! * tall + corners[k * 4 + 1]! * size;
		const z = centres[k * 3 + 2]! + corners[k * 4 + 2]! * size;
		seen[k * 3] = ((x / CARD.wide) * 0.5 + 0.5) * side;
		seen[k * 3 + 1] = ((y * cos - z * sin - low) / (high - low)) * side;
		seen[k * 3 + 2] = y * sin + z * cos;
	}
	const [{ start, count: near }] = model.meshes as [TreeModel["meshes"][number]];
	for (let t = start; t < start + near; t += 3) {
		const [a, b, c] = [index[t]!, index[t + 1]!, index[t + 2]!];
		const [ax, ay] = [seen[a * 3]!, seen[a * 3 + 1]!];
		const [bx, by] = [seen[b * 3]!, seen[b * 3 + 1]!];
		const [cx, cy] = [seen[c * 3]!, seen[c * 3 + 1]!];
		const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
		if (Math.abs(area) < 1e-6) continue;
		const layer = uvs[a * 4 + 2]!;
		if (layer === IVY_SPRAY_LAYER) continue;
		const wood = layer === BARK_LAYER;
		const [x0, x1] = [Math.min(ax, bx, cx), Math.max(ax, bx, cx)];
		const [y0, y1] = [Math.min(ay, by, cy), Math.max(ay, by, cy)];
		for (let y = Math.max(0, Math.ceil(y0 - 0.5)); y <= Math.min(side - 1, y1 - 0.5); y++) {
			for (let x = Math.max(0, Math.ceil(x0 - 0.5)); x <= Math.min(side - 1, x1 - 0.5); x++) {
				const [px, py] = [x + 0.5, y + 0.5];
				const v = ((px - ax) * (cy - ay) - (py - ay) * (cx - ax)) / area;
				const w = ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / area;
				const u = 1 - v - w;
				if (u < 0 || v < 0 || w < 0) continue;
				const near = seen[a * 3 + 2]! * u + seen[b * 3 + 2]! * v + seen[c * 3 + 2]! * w;
				const k = y * side + x;
				if (near <= depth[k]!) continue;
				const s = uvs[a * 4]! * u + uvs[b * 4]! * v + uvs[c * 4]! * w;
				const r = uvs[a * 4 + 1]! * u + uvs[b * 4 + 1]! * v + uvs[c * 4 + 1]! * w;
				const texel =
					((layer * leafSize + wrapped(r, leafSize)) * leafSize + wrapped(s, leafSize)) * 4;
				if (!wood && leaves[texel + 3]! < 128) continue;
				depth[k] = near;
				const light = normals[a * 4 + 3]! * u + normals[b * 4 + 3]! * v + normals[c * 4 + 3]! * w;
				const nx = normals[a * 4]! * u + normals[b * 4]! * v + normals[c * 4]! * w;
				const ny = normals[a * 4 + 1]! * u + normals[b * 4 + 1]! * v + normals[c * 4 + 1]! * w;
				const nz = normals[a * 4 + 2]! * u + normals[b * 4 + 2]! * v + normals[c * 4 + 2]! * w;
				// Written one by one, as there are millions of these.
				const at = k * 6;
				// Its bark is as light as any is on average.
				drawn[at] = light * (wood ? 0.5 : leaves[texel]! / 255);
				drawn[at + 1] = wood ? 0 : leaves[texel + 1]! / 255;
				drawn[at + 2] = wood ? 1 : leaves[texel + 2]! / 255;
				drawn[at + 3] = nx;
				drawn[at + 4] = ny * cos - nz * sin;
				drawn[at + 5] = ny * sin + nz * cos;
			}
		}
	}
}

/** Everything that does not depend on where the trees are. */
export interface TreeKit {
	models: TreeModel[];
	leafSize: number;
	leaves: Uint8Array<ArrayBuffer>;
	cards: TreeCards;
}

export interface TreeKitInput {
	/** Sprays of leaves in each model. */
	sprays: number;
	leafSize: number;
	/** Pixels along a side of each picture on the cards. */
	cell: number;
}

/** Makes the models and textures, which are the same every time. Meant to run in a worker. */
export function buildTreeKit({ sprays, leafSize, cell }: TreeKitInput): TreeKit {
	const models = TREE_MODELS.map((form, k) =>
		buildTreeModel(form, k - modelsOf(form).first, sprays),
	);
	const leaves = buildLeafTextures(leafSize);
	return { models, leafSize, leaves, cards: buildTreeCards(models, leaves, leafSize, cell) };
}
