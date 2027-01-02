import { scatter } from "./scatter.ts";

/**
 * Pictures of plants that are made of many small things: oilseed rape in flower, and cow
 * parsley. All are drawn here in code, from what the plants are like, and none of it is from
 * a photograph.
 */
export const PLANT_PICTURES = ["rapeSide", "rapeTop", "parsleySide", "umbel"] as const;
export type PlantPicture = (typeof PLANT_PICTURES)[number];

type Rgb = readonly [red: number, green: number, blue: number];

/** In sRGB, from 0 to 255, as things look in even light. */
const COLOURS = {
	rapePetal: [226, 200, 26],
	rapePetalDeep: [204, 172, 14],
	rapeBud: [158, 168, 44],
	rapeStem: [122, 142, 92],
	/** With the bloom that cabbages have. */
	rapeLeaf: [98, 128, 78],
	rapeRib: [136, 154, 118],
	pod: [118, 140, 66],
	parsleyStem: [120, 144, 74],
	parsleyLeaf: [84, 120, 50],
	parsleyPetal: [232, 232, 218],
	parsleyShade: [186, 196, 160],
} as const satisfies Record<string, Rgb>;

/** Pixels with a colour and an alpha, drawn on in order. Places go from 0 to 1, up from the bottom. */
class Sheet {
	readonly size: number;
	readonly pixels: Uint8Array;

	/** What does not show has a colour too, as smaller copies are averages: `low` at the foot and `high` at the top. */
	constructor(size: number, pixels: Uint8Array, low: Rgb, high: Rgb) {
		this.size = size;
		this.pixels = pixels;
		for (let y = 0; y < size; y++) {
			const t = Math.min(1, Math.max(0, (y / size - 0.45) * 4));
			for (let x = 0; x < size; x++) {
				for (let n = 0; n < 3; n++)
					pixels[(y * size + x) * 4 + n] = low[n]! + (high[n]! - low[n]!) * t;
			}
		}
	}

	/** Something long that runs from a place along an angle. `outline` gives its half width, 0 to 1, for a share of its length. */
	along(
		x: number,
		y: number,
		angle: number,
		length: number,
		width: number,
		colour: Rgb,
		light: number,
		outline: (t: number) => number = () => 1,
		rib?: Rgb,
	): void {
		const { size, pixels } = this;
		const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
		// Never thinner than a pixel, or there would be gaps in it.
		const half = Math.max(width / 2, 0.62 / size);
		const [x1, y1] = [x + cos * length, y + sin * length];
		const from = (a: number, b: number) => Math.max(1, Math.floor((Math.min(a, b) - half) * size));
		const to = (a: number, b: number) =>
			Math.min(size - 2, Math.ceil((Math.max(a, b) + half) * size));
		for (let row = from(y, y1); row <= to(y, y1); row++) {
			for (let column = from(x, x1); column <= to(x, x1); column++) {
				const [dx, dy] = [(column + 0.5) / size - x, (row + 0.5) / size - y];
				const t = (dx * cos + dy * sin) / length;
				if (t < 0 || t > 1) continue;
				const across = (dy * cos - dx * sin) / half;
				if (Math.abs(across) > outline(t)) continue;
				const own = light * (1 + across * 0.1);
				const of = rib && Math.abs(across) < 0.13 ? rib : colour;
				const k = (row * size + column) * 4;
				for (let n = 0; n < 3; n++) pixels[k + n] = Math.min(255, Math.round(of[n]! * own));
				pixels[k + 3] = 255;
			}
		}
	}

	/** A line through places, each with a width of its own. */
	stem(
		places: readonly (readonly [x: number, y: number, width: number])[],
		colour: Rgb,
		light: (y: number) => number,
	): void {
		for (let k = 1; k < places.length; k++) {
			const [a, b] = [places[k - 1]!, places[k]!];
			const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
			if (length === 0) continue;
			const width = Math.max(a[2], b[2]);
			const narrowing = (t: number) => (a[2] + (b[2] - a[2]) * t) / width;
			const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
			this.along(
				a[0],
				a[1],
				angle,
				length * 1.02,
				width,
				colour,
				light((a[1] + b[1]) / 2),
				narrowing,
			);
		}
	}
}

const leafy = (t: number) => Math.sin(Math.PI * t ** 0.7) ** 0.8;
const petal = (t: number) => Math.sin(Math.PI * Math.min(1, t * 0.82 + 0.02)) ** 0.6;
const between = (low: number, high: number, t: number) => low + (high - low) * t;

/** One flower of a cabbage's kind: four petals in a cross. `flat` is how far it is seen from the side. */
function cross(
	sheet: Sheet,
	x: number,
	y: number,
	size: number,
	turn: number,
	light: number,
	flat = 0,
) {
	for (let n = 0; n < 4; n++) {
		const angle = turn + (n * Math.PI) / 2;
		// Seen at a slant it is narrower, one way.
		const [dx, dy] = [Math.cos(angle), Math.sin(angle) * (1 - flat)];
		const length = size * Math.hypot(dx, dy);
		const colour = n % 2 === 0 ? COLOURS.rapePetal : COLOURS.rapePetalDeep;
		sheet.along(x, y, Math.atan2(dy, dx), length, size * 0.82, colour, light, petal);
	}
	sheet.along(x - size * 0.12, y, 0, size * 0.24, size * 0.24, COLOURS.rapeBud, light * 0.9);
}

/** How much light there is at a height in a crop that closes at its top, as a share. */
const inCrop = (y: number) => between(0.5, 1, Math.min(1, Math.max(0, (y - 0.25) / 0.6)) ** 1.3);

/** A spike of rape: young pods at its foot, open flowers around it, and buds at its tip. */
function spike(sheet: Sheet, x: number, y: number, lean: number, long: number, seed: number) {
	const r = (n: number, salt: number) => scatter(seed, n, 700 + salt);
	const angle = Math.PI / 2 + lean;
	const [ax, ay] = [Math.cos(angle), Math.sin(angle)];
	const at = (t: number) => [x + ax * long * t, y + ay * long * t] as const;
	sheet.along(x, y, angle, long * 0.95, 0.005, COLOURS.rapeStem, inCrop(y));
	for (let n = 0; n < 4; n++) {
		const [px, py] = at(n * 0.07);
		const side = n % 2 === 0 ? 1 : -1;
		sheet.along(px, py, angle - side * 0.75, 0.032, 0.0045, COLOURS.pod, inCrop(py));
	}
	const flowers = 30;
	for (let n = 0; n < flowers; n++) {
		// Those at the back first, and the top ones last.
		const t = 0.26 + 0.66 * ((n + 0.5 * r(n, 1)) / flowers);
		const [px, py] = at(t);
		const wide = 0.036 * Math.sqrt(Math.max(0.1, 1 - ((t - 0.5) / 0.56) ** 2));
		const out = (r(n, 2) * 2 - 1) * wide;
		const light = inCrop(py) * between(0.82, 1.1, r(n, 3)) * (1 - 0.14 * Math.abs(out / wide));
		cross(
			sheet,
			px + out,
			py + (r(n, 4) - 0.5) * 0.014,
			between(0.0095, 0.0125, r(n, 5)),
			r(n, 6) * 3,
			light,
			0.55 * r(n, 7),
		);
	}
	for (let n = 0; n < 9; n++) {
		const [px, py] = at(0.93 + 0.07 * r(n, 8));
		const out = (r(n, 9) - 0.5) * 0.026;
		sheet.along(px + out, py, angle - out * 14, 0.011, 0.007, COLOURS.rapeBud, inCrop(py), leafy);
	}
}

/** Several plants side by side, from the ground up. */
function drawRape(sheet: Sheet): void {
	const plants = 7;
	for (let k = 0; k < plants; k++) {
		const r = (salt: number) => scatter(k, salt, 690);
		// From both sides in to the middle, so that none is always in front.
		const place = ((k * 3) % plants) / (plants - 1);
		const x = between(0.13, 0.87, place) + (r(0) - 0.5) * 0.05;
		const top = between(0.72, 0.84, r(1));
		const lean = (r(2) - 0.5) * 0.12;
		const back = between(0.78, 1, k / (plants - 1));
		const at = (y: number) => x + lean * (y / top) ** 1.6;
		const light = (y: number) => inCrop(y) * back;
		sheet.stem(
			[0, 0.2, 0.4, 0.6, 1].map((t) => [at(t * top), t * top, between(0.017, 0.006, t)] as const),
			COLOURS.rapeStem,
			light,
		);
		const branches = 6;
		for (let n = 0; n < branches; n++) {
			const own = (salt: number) => scatter(k * 20 + n, salt, 691);
			const side = n % 2 === 0 ? 1 : -1;
			const from = top * between(0.42, 0.9, n / branches);
			const out = between(0.045, 0.1, own(0)) * (1.1 - 0.4 * (n / branches));
			const up = Math.min(0.86, from + between(0.16, 0.3, own(1)));
			const [bx, by] = [at(from), from];
			sheet.stem(
				[
					[bx, by, 0.007],
					[bx + side * out * 0.7, between(by, up, 0.45), 0.006],
					[bx + side * out, up, 0.004],
				],
				COLOURS.rapeStem,
				light,
			);
			// A leaf clasps the stem below each branch, and the lower ones are larger.
			const long = between(0.17, 0.08, n / branches) * between(0.85, 1.15, own(2));
			for (const [height, way] of [
				[from - 0.02, side],
				[from * 0.62 - 0.06, -side],
			] as const) {
				if (height < 0.02) continue;
				const turn = Math.PI / 2 - way * between(0.7, 1.35, own(3));
				sheet.along(
					at(height),
					height,
					turn,
					long,
					long * 0.36,
					COLOURS.rapeLeaf,
					light(height + 0.05) * between(0.85, 1.1, own(4)),
					leafy,
					COLOURS.rapeRib,
				);
			}
			spike(
				sheet,
				bx + side * out,
				up - 0.02,
				-side * 0.12 + (own(5) - 0.5) * 0.2,
				between(0.1, 0.135, own(6)),
				k * 20 + n + 1,
			);
		}
		spike(sheet, at(top), top - 0.02, (r(3) - 0.5) * 0.2, 0.15, k * 20);
	}
}

/** The same from above: rounds of flowers about a knot of buds, and nothing between them, where the picture from the side shows. */
function drawRapeTop(sheet: Sheet): void {
	const spikes = 30;
	for (let k = 0; k < spikes; k++) {
		const r = (n: number, salt: number) => scatter(k * 50 + n, salt, 693);
		const [angle, out] = [k * 2.399963 + 1, 0.42 * Math.sqrt((k + 0.5) / spikes)];
		const [x, y] = [
			0.5 + Math.cos(angle) * out + (r(0, 0) - 0.5) * 0.05,
			0.5 + Math.sin(angle) * out + (r(0, 1) - 0.5) * 0.05,
		];
		const wide = between(0.045, 0.062, r(0, 2));
		const own = between(0.84, 1.04, r(0, 3));
		const flowers = 24;
		for (let n = flowers - 1; n >= 0; n--) {
			const turn = n * 2.399963;
			const far = wide * Math.sqrt((n + 0.6) / flowers);
			const light = own * between(1.06, 0.72, n / flowers) * between(0.9, 1.06, r(n, 4));
			cross(
				sheet,
				x + Math.cos(turn) * far,
				y + Math.sin(turn) * far,
				between(0.012, 0.016, r(n, 5)),
				r(n, 6) * 3,
				light,
			);
		}
		for (let n = 0; n < 8; n++) {
			const turn = n * 2.4;
			sheet.along(
				x + Math.cos(turn) * 0.005,
				y + Math.sin(turn) * 0.005,
				turn,
				0.008,
				0.007,
				COLOURS.rapeBud,
				own,
				leafy,
			);
		}
	}
}

/** A leaf cut into leaflets, and those into smaller ones, as a fern's is. */
function frond(
	sheet: Sheet,
	x: number,
	y: number,
	angle: number,
	long: number,
	light: number,
	seed: number,
) {
	sheet.along(x, y, angle, long, 0.0035, COLOURS.parsleyStem, light);
	const pairs = 7;
	for (let n = 0; n < pairs * 2 + 1; n++) {
		const t = between(0.3, 1, Math.floor(n / 2) / pairs);
		const side = n === pairs * 2 ? 0 : n % 2 === 0 ? 1 : -1;
		const [px, py] = [x + Math.cos(angle) * long * t, y + Math.sin(angle) * long * t];
		const length = side === 0 ? long * 0.12 : long * 0.46 * (1.08 - t) ** 0.8;
		const turn = angle + side * between(1.1, 0.8, t);
		const small = Math.max(2, Math.round(length / 0.013));
		for (let k = 0; k < small * 2 + 1; k++) {
			const s = between(0.12, 1, Math.floor(k / 2) / small);
			const way = k === small * 2 ? 0 : k % 2 === 0 ? 1 : -1;
			const [qx, qy] = [px + Math.cos(turn) * length * s, py + Math.sin(turn) * length * s];
			const size = between(0.021, 0.01, s) * (0.6 + length * 3);
			const own = light * between(0.82, 1.14, scatter(seed * 40 + n, k, 695));
			sheet.along(qx, qy, turn + way * 0.8, size, size * 0.38, COLOURS.parsleyLeaf, own, leafy);
		}
	}
}

/** Specks of flowers about a place. `flat` is how far they are seen from the side. */
function floret(
	sheet: Sheet,
	x: number,
	y: number,
	wide: number,
	count: number,
	flat: number,
	light: number,
	seed: number,
) {
	for (let n = 0; n < count; n++) {
		const r = (salt: number) => scatter(seed, n, 696 + salt);
		const turn = n * 2.399963 + r(0);
		const out = wide * Math.sqrt((n + 0.4) / count);
		const [px, py] = [x + Math.cos(turn) * out, y + Math.sin(turn) * out * (1 - flat)];
		const colour = r(1) < 0.24 ? COLOURS.parsleyShade : COLOURS.parsleyPetal;
		const size = between(0.0042, 0.0062, r(2));
		for (let k = 0; k < 5; k++) {
			const way = (k / 5) * 2 * Math.PI + r(3) * 6;
			sheet.along(px, py, way, size, size * 0.72, colour, light * between(0.88, 1.06, r(4)), petal);
		}
	}
}

/** Where the heads of cow parsley are on its picture, and how wide. The cards that lie across them go by this. */
export const PARSLEY_HEADS: readonly (readonly [x: number, y: number, wide: number])[] = [
	[0.5, 0.95, 0.1],
	[0.3, 0.86, 0.085],
	[0.71, 0.88, 0.09],
	[0.16, 0.72, 0.065],
	[0.86, 0.74, 0.07],
	[0.42, 0.78, 0.06],
];

/** A whole plant: branching stems, leaves like ferns, and flat heads of small white flowers on rays. */
function drawParsley(sheet: Sheet): void {
	const light = (y: number) => between(0.5, 1, Math.min(1, y * 1.5));
	for (const [n, [x, turn, long]] of (
		[
			[0.47, 2.5, 0.4],
			[0.52, 0.62, 0.42],
			[0.5, 1.95, 0.44],
			[0.5, 1.12, 0.4],
			[0.49, 2.85, 0.34],
			[0.52, 0.28, 0.36],
		] as const
	).entries()) {
		frond(sheet, x, 0.03 + 0.02 * n, turn, long, 0.72 + 0.05 * n, n + 1);
	}
	const main = [
		[0.5, 0, 0.014],
		[0.49, 0.3, 0.012],
		[0.51, 0.55, 0.01],
		[0.5, 0.74, 0.008],
	] as const;
	sheet.stem(main, COLOURS.parsleyStem, light);
	const joints = [
		[0.5, 0.74],
		[0.49, 0.42],
		[0.505, 0.5],
		[0.49, 0.3],
		[0.505, 0.5],
		[0.51, 0.55],
	] as const;
	for (const [n, [x, y, wide]] of PARSLEY_HEADS.entries()) {
		const [jx, jy] = joints[n]!;
		const foot = y - wide * 0.62;
		const knee = [between(jx, x, 0.55), between(jy, foot, 0.5)] as const;
		sheet.stem(
			[
				[jx, jy, 0.008],
				[...knee, 0.0065],
				[x, foot, 0.005],
			],
			COLOURS.parsleyStem,
			light,
		);
		if (n > 0)
			frond(sheet, jx, jy, Math.PI / 2 + (x < jx ? 1 : -1) * 1.15, 0.19, light(jy), 10 + n);
		const rays = 11;
		for (let k = 0; k < rays; k++) {
			const t = (k / (rays - 1)) * 2 - 1;
			const [hx, hy] = [x + t * wide, y - 0.012 * t * t - 0.006 * (k % 2)];
			sheet.along(
				x,
				foot,
				Math.atan2(hy - foot, hx - x),
				Math.hypot(hx - x, hy - foot),
				0.0025,
				COLOURS.parsleyStem,
				light(y),
			);
			floret(
				sheet,
				hx,
				hy,
				wide * 0.15,
				11,
				0.62,
				light(y) * between(0.9, 1.04, (k % 3) / 2),
				n * 20 + k,
			);
		}
	}
}

/** One head from above: rounds of flowers at the ends of its rays, with gaps between them. */
function drawUmbel(sheet: Sheet): void {
	const rays = 15;
	for (let k = 0; k < rays; k++) {
		const [turn, out] = [k * 2.399963, 0.38 * Math.sqrt((k + 0.5) / rays)];
		const [x, y] = [0.5 + Math.cos(turn) * out, 0.5 + Math.sin(turn) * out];
		sheet.along(0.5, 0.5, turn, out, 0.012, COLOURS.parsleyStem, 0.8);
		const own = between(0.9, 1.04, scatter(k, 0, 699));
		for (let n = 0; n < 17; n++) {
			const r = (salt: number) => scatter(k * 40 + n, salt, 698);
			const [way, far] = [n * 2.399963 + r(0), 0.088 * Math.sqrt((n + 0.4) / 17)];
			const [px, py] = [x + Math.cos(way) * far, y + Math.sin(way) * far];
			const size = between(0.018, 0.026, r(1));
			for (let petalAt = 0; petalAt < 5; petalAt++) {
				const angle = (petalAt / 5) * 2 * Math.PI + r(2) * 6;
				const colour = r(3) < 0.2 ? COLOURS.parsleyShade : COLOURS.parsleyPetal;
				sheet.along(px, py, angle, size, size * 0.7, colour, own * between(0.9, 1.05, r(4)), petal);
			}
			sheet.along(px - 0.003, py, 0, 0.006, 0.006, COLOURS.parsleyShade, 0.8);
		}
	}
}

/** All the pictures, one after another, in sRGB. Meant to run in a worker. */
export function buildPlantPictures(size: number): Uint8Array<ArrayBuffer> {
	const bytes = size * size * 4;
	const pixels = new Uint8Array(bytes * PLANT_PICTURES.length);
	const { rapeLeaf, rapePetal, parsleyLeaf, parsleyPetal, parsleyStem } = COLOURS;
	const dim = (colour: Rgb, by: number) => colour.map((each) => each * by) as unknown as Rgb;
	const draw: Readonly<
		Record<PlantPicture, readonly [(sheet: Sheet) => void, low: Rgb, high: Rgb]>
	> = {
		rapeSide: [drawRape, dim(rapeLeaf, 0.5), dim(rapePetal, 0.85)],
		rapeTop: [drawRapeTop, dim(rapePetal, 0.8), dim(rapePetal, 0.8)],
		parsleySide: [drawParsley, dim(parsleyLeaf, 0.8), dim(parsleyStem, 1)],
		umbel: [drawUmbel, dim(parsleyPetal, 0.9), dim(parsleyPetal, 0.9)],
	};
	for (const [layer, name] of PLANT_PICTURES.entries()) {
		const [paint, low, high] = draw[name];
		paint(new Sheet(size, pixels.subarray(layer * bytes, (layer + 1) * bytes), low, high));
	}
	return pixels;
}
