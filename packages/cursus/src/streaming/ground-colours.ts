import type { TileLayout } from "../data/tile.ts";

/** Floats per class code in a `GroundPalette`. */
export const PALETTE_FLOATS = 8;

/**
 * Colours by class code, `PALETTE_FLOATS` for each of the 256 codes: linear
 * red, green and blue, how much the ground varies (0 to 1), then a second
 * red, green and blue, and 1 if broad patches of the second show through.
 */
export type GroundPalette = Float32Array<ArrayBuffer>;

export interface GroundInput {
	/** Class codes of the tile's whole file, apron included. */
	codes: Uint8Array<ArrayBuffer>;
	palette: GroundPalette;
	/** Lattice position of the tile's south-west sample, and lattice samples between its samples. */
	i: number;
	j: number;
	step: number;
}

/** Size in metres of the patches of a class that has two colours. */
const PATCH = 220;

function scramble(x: number, y: number): number {
	let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263);
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}

/** Smooth noise from 0 to 1, the same for a place whichever tile asks. */
export function patches(i: number, j: number): number {
	const x = Math.floor(i / PATCH);
	const y = Math.floor(j / PATCH);
	const ease = (t: number) => t * t * (3 - 2 * t);
	const u = ease(i / PATCH - x);
	const v = ease(j / PATCH - y);
	const south = scramble(x, y) * (1 - u) + scramble(x + 1, y) * u;
	const north = scramble(x, y + 1) * (1 - u) + scramble(x + 1, y + 1) * u;
	return ease(south * (1 - v) + north * v);
}

/** Linear light, in steps of 1/4096, in sRGB. */
export const SRGB = new Uint8Array(4097);
for (let k = 0; k <= 4096; k++) {
	const value = k / 4096;
	const encoded = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
	SRGB[k] = Math.round(encoded * 255);
}

/**
 * Turns a tile's ground classes into a picture with a pixel for each sample in
 * its file, apron included, in sRGB with the variation in the alpha channel.
 * Each pixel is a weighted mean of the nine samples around it (by 4, 2 and 1),
 * so that an edge between classes is spread over about three samples. Pixels of
 * the apron lack some of the nine, and are only there to be blended with.
 * Meant to run in a worker.
 */
export function buildGroundColours(
	{ codes, palette, i, j, step }: GroundInput,
	{ intervals, apron }: Pick<TileLayout, "intervals" | "apron">,
): Uint8Array<ArrayBuffer> {
	const stride = intervals + 1 + 2 * apron;
	const picture = new Uint8Array(stride * stride * 4);
	const end = intervals + apron;
	const colour = new Float64Array(4);

	/** Adds the colour of sample `(a, b)` to `colour`. */
	const add = (a: number, b: number, weight: number) => {
		const from = codes[(b + apron) * stride + a + apron]! * PALETTE_FLOATS;
		const second = palette[from + 7]! > 0 ? patches(i + a * step, j + b * step) : 0;
		for (let channel = 0; channel < 3; channel++) {
			const first = palette[from + channel]!;
			const other = palette[from + 4 + channel]!;
			colour[channel]! += (first + (other - first) * second) * weight;
		}
		colour[3]! += palette[from + 3]! * weight;
	};

	const clamp = (index: number) => Math.min(end, Math.max(-apron, index));
	for (let b = -apron; b <= end; b++) {
		for (let a = -apron; a <= end; a++) {
			colour.fill(0);
			const k = (b + apron) * stride + a + apron;
			const code = codes[k];
			let same = true;
			for (let db = -1; db <= 1 && same; db++) {
				for (let da = -1; da <= 1 && same; da++) {
					same = codes[(clamp(b + db) + apron) * stride + clamp(a + da) + apron] === code;
				}
			}
			if (same) {
				// Patches are far larger than a sample, so the mean would come out the same.
				add(a, b, 1);
			} else {
				for (let db = -1; db <= 1; db++) {
					for (let da = -1; da <= 1; da++) {
						add(clamp(a + da), clamp(b + db), ((2 - Math.abs(da)) * (2 - Math.abs(db))) / 16);
					}
				}
			}
			const pixel = k * 4;
			for (let channel = 0; channel < 3; channel++) {
				picture[pixel + channel] = SRGB[Math.round(Math.min(1, colour[channel]!) * 4096)]!;
			}
			picture[pixel + 3] = Math.round(colour[3]! * 255);
		}
	}
	return picture;
}
