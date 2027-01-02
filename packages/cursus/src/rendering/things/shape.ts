/**
 * Builds the models of things out of posts, tubes, boards and plates. A model is
 * in metres around the place where the thing stands: x is the way that it faces or the line that it
 * is along, y is up and z is to the right of x. It may go below the ground, which hides that part.
 */

export type Vector = readonly [x: number, y: number, z: number];
/** What a surface gives back of red, green and blue light, in linear light. */
export type Colour = readonly [red: number, green: number, blue: number];

/** What a surface is of, which decides how it has weathered. As a signed byte in a vertex. */
export const FINISH = {
	/** Paint, plastic or plate that is the same all over. */
	plain: 0,
	/** Sawn or round timber, with its grain along the piece. */
	timber: 16,
	/** The cut end of one. */
	endGrain: 32,
	/** Steel dipped in zinc. */
	galvanised: 48,
	/** Steel or iron that has rusted. */
	rust: 64,
	concrete: 80,
	stone: 96,
	/** Paint that has chipped off steel. */
	paint: 112,
	/** What flies in the wind. Only the material `flag` moves it. */
	cloth: -16,
} as const;
export type Finish = keyof typeof FINISH;

export interface Look {
	finish: Finish;
	colour: Colour;
}

export const GALVANISED: Look = { finish: "galvanised", colour: [0.33, 0.345, 0.345] };
export const RUST: Look = { finish: "rust", colour: [0.19, 0.082, 0.04] };
/** Timber that has stood outside for years, which is grey, and some that is newer. */
export const OLD_TIMBER: Look = { finish: "timber", colour: [0.235, 0.215, 0.185] };
export const TIMBER: Look = { finish: "timber", colour: [0.27, 0.2, 0.125] };

export interface ShapeData {
	positions: Float32Array<ArrayBuffer>;
	/** The unit normal as signed normalised bytes, then a `FINISH`. */
	surfaces: Int8Array<ArrayBuffer>;
	/** Square roots of its colour, then half the thickness of the piece in `THICKNESS`. */
	looks: Uint8Array<ArrayBuffer>;
	/** Metres along the piece and around it. */
	grains: Float32Array<ArrayBuffer>;
	index: Uint16Array<ArrayBuffer>;
	/** Metres from the origin to the furthest corner. */
	radius: number;
}

/**
 * Metres for each step of half a thickness. What is thinner than a pixel is drawn
 * as wide as one, or a gate would break up into dots a little way off. 0 is for what never is.
 */
export const THICKNESS = 0.001;

const add = (a: Vector, b: Vector, k = 1): Vector => [
	a[0] + b[0] * k,
	a[1] + b[1] * k,
	a[2] + b[2] * k,
];
const cross = (a: Vector, b: Vector): Vector => [
	a[1] * b[2] - a[2] * b[1],
	a[2] * b[0] - a[0] * b[2],
	a[0] * b[1] - a[1] * b[0],
];
const unit = (a: Vector): Vector => {
	const length = Math.hypot(...a) || 1;
	return [a[0] / length, a[1] / length, a[2] / length];
};

export class Shape {
	readonly #positions: number[] = [];
	readonly #surfaces: number[] = [];
	readonly #looks: number[] = [];
	readonly #grains: number[] = [];
	readonly #index: number[] = [];
	#radius = 0;

	#corner(at: Vector, normal: Vector, look: Look, half: number, along: number, around: number) {
		this.#positions.push(...at);
		this.#surfaces.push(...normal.map((each) => Math.round(each * 127)), FINISH[look.finish]);
		for (const each of look.colour) {
			this.#looks.push(Math.round(Math.sqrt(Math.min(1, Math.max(0, each))) * 255));
		}
		this.#looks.push(Math.min(255, Math.round(half / THICKNESS)));
		this.#grains.push(along, around);
		this.#radius = Math.max(this.#radius, Math.hypot(...at));
		return this.#positions.length / 3 - 1;
	}

	/** A flat piece with corners in order, anticlockwise from the side that it is seen from. */
	face(corners: readonly Vector[], look: Look, half = 0): this {
		const [a, b, c] = corners as [Vector, Vector, Vector];
		const normal = unit(cross(add(b, a, -1), add(c, a, -1)));
		const along = unit(add(b, a, -1));
		const around = cross(normal, along);
		const dot = (p: Vector, q: Vector) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
		const placed = corners.map((each) => {
			const from = add(each, a, -1);
			return this.#corner(each, normal, look, half, dot(from, along), dot(from, around));
		});
		for (let k = 2; k < placed.length; k++) {
			this.#index.push(placed[0]!, placed[k - 1]!, placed[k]!);
		}
		return this;
	}

	/**
	 * A straight piece from one place to another with flat sides, `wide` across and `deep`
	 * through. `wide` is measured along `across`, as far as that is square to the piece.
	 */
	bar(
		from: Vector,
		to: Vector,
		[wide, deep]: readonly [number, number],
		look: Look,
		{ across = [0, 0, 1], ends = true }: { across?: Vector; ends?: boolean } = {},
	): this {
		const along = unit(add(to, from, -1));
		const through = unit(cross(along, across));
		const side = cross(through, along);
		const half = Math.min(wide, deep) / 2;
		const length = Math.hypot(...add(to, from, -1));
		const at = (end: Vector, a: number, b: number) =>
			add(add(end, side, (a * wide) / 2), through, (b * deep) / 2);
		const turns = [
			[1, 1],
			[-1, 1],
			[-1, -1],
			[1, -1],
		] as const;
		let around = 0;
		for (let k = 0; k < 4; k++) {
			const [[a, b], [c, d]] = [turns[k]!, turns[(k + 1) % 4]!];
			const normal = unit(add(add([0, 0, 0], side, (a + c) / 2), through, (b + d) / 2));
			const width = k % 2 === 0 ? wide : deep;
			const corners = [
				this.#corner(at(from, a, b), normal, look, half, 0, around),
				this.#corner(at(from, c, d), normal, look, half, 0, around + width),
				this.#corner(at(to, c, d), normal, look, half, length, around + width),
				this.#corner(at(to, a, b), normal, look, half, length, around),
			] as const;
			this.#quad(corners, normal);
			around += width;
		}
		if (ends) {
			const cut: Look = look.finish === "timber" ? { ...look, finish: "endGrain" } : look;
			for (const [end, way] of [
				[from, -1],
				[to, 1],
			] as const) {
				const ring = way === 1 ? turns : [...turns].reverse();
				const corners = ring.map(([a, b]) =>
					this.#corner(
						at(end, a, b),
						add([0, 0, 0], along, way),
						cut,
						half,
						(a * wide) / 2,
						(b * deep) / 2,
					),
				) as unknown as readonly [number, number, number, number];
				this.#quad(corners, add([0, 0, 0], along, way));
			}
		}
		return this;
	}

	/** A box, by its middle and its size along each axis. */
	box(middle: Vector, [x, y, z]: Vector, look: Look): this {
		return this.bar(add(middle, [0, y / 2, 0], -1), add(middle, [0, y / 2, 0]), [z, x], look);
	}

	/** A round piece along a line of places, such as a hoop, a rail or a pole. `radius` may taper to its end. */
	tube(
		path: readonly Vector[],
		radius: number | readonly [start: number, end: number],
		look: Look,
		{ sides = 8, ends = true }: { sides?: number; ends?: boolean } = {},
	): this {
		const [start, finish] = typeof radius === "number" ? [radius, radius] : radius;
		const count = path.length - 1;
		const ways = path.map((each, k) =>
			unit(add(path[Math.min(k + 1, count)]!, path[Math.max(k - 1, 0)]!, -1)),
		);
		// Carried along, so that it does not twist.
		const first = ways[0]!;
		let side = unit(cross(first, Math.abs(first[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));
		const rings: number[][] = [];
		let along = 0;
		for (const [k, each] of path.entries()) {
			if (k > 0) along += Math.hypot(...add(each, path[k - 1]!, -1));
			const up = unit(cross(side, ways[k]!));
			side = unit(cross(ways[k]!, up));
			const thick = start + ((finish - start) * k) / count;
			const ring: number[] = [];
			for (let n = 0; n <= sides; n++) {
				const turn = (n / sides) * 2 * Math.PI;
				const out = add(add([0, 0, 0], side, Math.cos(turn)), up, Math.sin(turn));
				ring.push(this.#corner(add(each, out, thick), out, look, thick, along, turn * thick));
			}
			const before = rings.at(-1);
			if (before) {
				for (let n = 0; n < sides; n++) {
					const [a, b, c, d] = [before[n]!, before[n + 1]!, ring[n + 1]!, ring[n]!];
					this.#index.push(a, c, b, a, d, c);
				}
			}
			rings.push(ring);
		}
		if (!ends) return this;
		const cut: Look = look.finish === "timber" ? { ...look, finish: "endGrain" } : look;
		for (const [k, way] of [
			[0, -1],
			[count, 1],
		] as const) {
			const [at, thick] = [path[k]!, k === 0 ? start : finish];
			const normal = add([0, 0, 0], ways[k]!, way);
			const middle = this.#corner(at, normal, cut, thick, 0, 0);
			const edge = rings[k]!.map((corner) => {
				const place = this.#positions.slice(corner * 3, corner * 3 + 3) as unknown as Vector;
				const out = add(place, at, -1);
				const [x, y] = [out[0] * side[0] + out[1] * side[1] + out[2] * side[2], Math.hypot(...out)];
				return this.#corner(place, normal, cut, thick, x, Math.sqrt(Math.max(0, y * y - x * x)));
			});
			for (let n = 0; n < sides; n++) {
				const [a, b] = way === 1 ? [edge[n]!, edge[n + 1]!] : [edge[n + 1]!, edge[n]!];
				this.#index.push(middle, b, a);
			}
		}
		return this;
	}

	/**
	 * A flat board of any outline, `thick` through. The outline is anticlockwise in the
	 * plane of `right` and `up`, which are square to each other, from a corner.
	 */
	board(
		corner: Vector,
		right: Vector,
		up: Vector,
		outline: readonly (readonly [number, number])[],
		thick: number,
		look: Look,
		edge: Look = look,
	): this {
		const out = cross(right, up);
		const at = ([x, y]: readonly [number, number], k: number) =>
			add(add(add(corner, right, x), up, y), out, k * thick);
		const half = thick / 2;
		for (const way of [0.5, -0.5]) {
			const ring = way > 0 ? outline : [...outline].reverse();
			const corners = ring.map((each) =>
				this.#corner(
					at(each, way),
					add([0, 0, 0], out, Math.sign(way)),
					look,
					half,
					each[0],
					each[1],
				),
			);
			for (let k = 2; k < corners.length; k++) {
				this.#index.push(corners[0]!, corners[k - 1]!, corners[k]!);
			}
		}
		for (const [k, each] of outline.entries()) {
			const next = outline[(k + 1) % outline.length]!;
			this.face([at(each, 0.5), at(each, -0.5), at(next, -0.5), at(next, 0.5)], edge, half);
		}
		return this;
	}

	/** Adds all of another shape, turned clockwise from above by some degrees and then moved. */
	include(other: Shape, degrees: number, [x, y, z]: Vector): this {
		const first = this.#positions.length / 3;
		const turn = (degrees * Math.PI) / 180;
		const [cosine, sine] = [Math.cos(turn), Math.sin(turn)];
		const count = other.#positions.length / 3;
		for (let k = 0; k < count; k++) {
			const [a, b, c] = other.#positions.slice(k * 3, k * 3 + 3) as unknown as Vector;
			const at: Vector = [x + a * cosine - c * sine, y + b, z + a * sine + c * cosine];
			this.#positions.push(...at);
			this.#radius = Math.max(this.#radius, Math.hypot(...at));
			const [n, up, m, finish] = other.#surfaces.slice(k * 4, k * 4 + 4) as [
				number,
				number,
				number,
				number,
			];
			this.#surfaces.push(
				Math.round(n * cosine - m * sine),
				up,
				Math.round(n * sine + m * cosine),
				finish,
			);
		}
		for (const each of other.#looks) this.#looks.push(each);
		for (const each of other.#grains) this.#grains.push(each);
		for (const each of other.#index) this.#index.push(first + each);
		return this;
	}

	/** Two triangles, turned so that they face the way that the normal does. */
	#quad([a, b, c, d]: readonly [number, number, number, number], normal: Vector): void {
		const at = (k: number) => this.#positions.slice(k * 3, k * 3 + 3) as unknown as Vector;
		const facing = cross(add(at(b), at(a), -1), add(at(c), at(a), -1));
		const same = facing[0] * normal[0] + facing[1] * normal[1] + facing[2] * normal[2] >= 0;
		this.#index.push(...(same ? [a, b, c, a, c, d] : [a, c, b, a, d, c]));
	}

	finish(): ShapeData {
		if (this.#positions.length / 3 > 65_535) throw new Error("A thing has too many corners");
		return {
			positions: new Float32Array(this.#positions),
			surfaces: new Int8Array(this.#surfaces),
			looks: new Uint8Array(this.#looks),
			grains: new Float32Array(this.#grains),
			index: new Uint16Array(this.#index),
			radius: this.#radius,
		};
	}
}
