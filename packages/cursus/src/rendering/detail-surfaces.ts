import {
	Color,
	DataArrayTexture,
	LinearFilter,
	LinearMipmapLinearFilter,
	type Node,
	RepeatWrapping,
	Vector2,
} from "three/webgpu";
import {
	abs,
	float,
	int,
	mix,
	mx_noise_float,
	positionView,
	positionWorld,
	select,
	smoothstep,
	texture,
	uniform,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import { DETAIL_LAYERS, DETAIL_SIZE } from "../streaming/detail-textures.ts";
import { TRACK_REACH } from "../streaming/ground-cover.ts";
import { SURFACE } from "../streaming/solid-mesh.ts";
import { GROUND_COLOURS } from "./palette.ts";

/** Samples along a side of the square of ground around the viewer that has close-up texture. */
export const WINDOW = 256;

/** Metres that every texture below repeats after a whole number of times, so that positions can stay small. */
const WRAP = 1088;

/** Mean of the texture's channels that are about a middle value. */
const MIDDLE = 128 / 255;

function colour(css: string) {
	const { r, g, b } = new Color(css);
	return vec3(r, g, b);
}

/** The colours that ways have in the ground's picture. */
const WAY_CHALK = colour(GROUND_COLOURS.chalk_track!.colour);
const WAY_TARMAC = colour(GROUND_COLOURS.tarmac!.colour);
const CHALK = colour("#e4dfcd");
const DAMP_CHALK = colour("#b3a589");
const FLINT = colour("#4d5056");
const TARMAC = colour("#73716c");
const CHALK_BIT = colour("#d9d2bd");
const SARSEN = colour("#a39e92");
const SARSEN_BUFF = colour("#b0a183");
const LICHEN = colour("#8c9774");
const PALE_LICHEN = colour("#c3c5b4");
const OCHRE_LICHEN = colour("#b08f3d");
const BLUESTONE = colour("#5a656b");
const BLUESTONE_SPOT = colour("#909a98");
const SANDSTONE = colour("#8d9a83");
const STONE = colour("#98978f");

/** What a surface is like at a place close up. */
interface Detail {
	/** About 0: how much lighter or darker. */
	light: Node<"float">;
	/** How the surface leans along u and v. */
	lean: Node<"vec2">;
	/** How much there is of the second colour. */
	mark: Node<"float">;
}

/** A surface's colour, and its normal in the scene's axes. */
export interface Surface {
	colour: Node<"vec3">;
	normal: Node<"vec3">;
}

/**
 * The close-up look of the ground and of stone, as textures shared by their
 * materials. It fades in once the textures are there, and out with distance.
 */
export class DetailSurfaces {
	readonly #textures: DataArrayTexture;
	readonly #window: DataArrayTexture;
	readonly #strength = uniform(0);
	/** Lattice position of the scene's origin: within a wrap, and from the window's corner. */
	readonly #wrapped = uniform(new Vector2());
	readonly #corner = uniform(new Vector2());
	readonly #range: number;
	readonly #spacing: number;
	readonly #windowAt = new Vector2();
	#painted = false;
	#placed = false;

	constructor(options: { textureSize: number; range: number; spacing: number }) {
		const { textureSize: size, range, spacing } = options;
		this.#range = range;
		this.#spacing = spacing;
		const layers = DETAIL_LAYERS.length;
		// It has its full size from the start, as a texture cannot change its size on the GPU.
		const pixels = new Uint8Array(size * size * 4 * layers).fill(128);
		this.#textures = new DataArrayTexture(pixels, size, size, layers);
		this.#textures.wrapS = this.#textures.wrapT = RepeatWrapping;
		this.#textures.magFilter = LinearFilter;
		this.#textures.minFilter = LinearMipmapLinearFilter;
		this.#textures.generateMipmaps = true;
		this.#textures.anisotropy = 8;
		this.#window = new DataArrayTexture(new Uint8Array(WINDOW * WINDOW * 8), WINDOW, WINDOW, 2);
		this.#window.magFilter = this.#window.minFilter = LinearFilter;
		this.#textures.needsUpdate = this.#window.needsUpdate = true;
	}

	get bytes(): number {
		const { width, height, depth } = this.#textures.image;
		return Math.ceil((width * height * depth * 4 * 4) / 3) + WINDOW * WINDOW * 8;
	}

	/** Gives it what `buildDetailTextures` made. */
	setTextures(pixels: Uint8Array<ArrayBuffer>): void {
		this.#textures.image.data = pixels;
		this.#textures.needsUpdate = true;
		this.#painted = true;
	}

	/** Gives it what `buildSurfaces` made, and where its south-west sample is in metres on the lattice. */
	setWindow(pixels: Uint8Array<ArrayBuffer>, east: number, north: number): void {
		this.#window.image.data = pixels;
		this.#window.needsUpdate = true;
		this.#windowAt.set(east, north);
		this.#placed = true;
	}

	/** Lattice position of the scene's origin, in metres. Call in every frame. */
	update(east: number, north: number, seconds: number): void {
		this.#wrapped.value.set(east % WRAP, north % WRAP);
		this.#corner.value.set(east - this.#windowAt.x, north - this.#windowAt.y);
		if (this.#painted && this.#placed) {
			this.#strength.value = Math.min(1, this.#strength.value + seconds / 0.8);
		}
	}

	dispose(): void {
		this.#textures.dispose();
		this.#window.dispose();
	}

	#sample(at: Node<"vec2">, layer: Node<"int">): Node<"vec4"> {
		return texture(this.#textures, at).depth(layer) as unknown as Node<"vec4">;
	}

	/**
	 * Two samples at different sizes and angles, more of one here and of the
	 * other there, so that the repeat of neither can be picked out. The angle is
	 * that of a 3, 4, 5 triangle, which comes back to the start after `WRAP` metres.
	 */
	#detail(at: Node<"vec2">, layer: Node<"int">, much: Node<"float">): Detail {
		const first = this.#sample(at.div(DETAIL_SIZE), layer);
		const turned = vec2(at.x.mul(3).add(at.y.mul(4)), at.y.mul(3).sub(at.x.mul(4))).div(17);
		const second = this.#sample(turned, layer);
		const u = second.y.sub(MIDDLE);
		const v = second.z.sub(MIDDLE);
		const lean = vec2(u.mul(3).sub(v.mul(4)), u.mul(4).add(v.mul(3))).div(5);
		return {
			light: mix(first.x, second.x, much).sub(MIDDLE).mul(2),
			lean: mix(first.yz.sub(MIDDLE), lean, much).mul(2),
			mark: mix(first.w, second.w, much),
		};
	}

	/**
	 * The ground at the pixel being drawn. `base` gives its colour as it is from
	 * far away, for an offset in metres that makes the edges between classes ragged,
	 * and has to put the colour that it reads there through `separate`.
	 */
	ground(
		base: (offset: Node<"vec2">, separate: (blended: Node<"vec3">) => Node<"vec3">) => Node<"vec3">,
		normal: Node<"vec3">,
	): Surface {
		const place = vec2(
			positionWorld.x.add(this.#wrapped.x),
			this.#wrapped.y.sub(positionWorld.z),
		).toVar();
		const local = vec2(positionWorld.x.add(this.#corner.x), this.#corner.y.sub(positionWorld.z));
		const distance = positionView.length();
		const square = local.div(this.#spacing).add(0.5).div(WINDOW);
		const edge = abs(square.sub(0.5));
		const near = smoothstep(this.#range, this.#range * 0.45, distance)
			.mul(smoothstep(0.5, 0.46, edge.x.max(edge.y)))
			.mul(this.#strength)
			.toVar();
		const ragged = vec2(mx_noise_float(place.mul(1.9)), mx_noise_float(place.mul(1.9).add(31.7)))
			.mul(0.32)
			.add(mx_noise_float(place.mul(9)).mul(0.1))
			.mul(near)
			.toVar();
		const at = square.add(ragged.div(this.#spacing * WINDOW));
		const shares = texture(this.#window, at).depth(int(0)).toVar();
		const middle = (offset: Node<"vec2">) =>
			texture(this.#window, at.add(offset.div(WINDOW)))
				.depth(int(1))
				.r.mul(TRACK_REACH * this.#spacing);

		const most = shares.x.max(shares.y).max(shares.z).max(shares.w);
		const layer = select(
			shares.y.greaterThanEqual(most),
			int(1),
			select(
				shares.z.greaterThanEqual(most),
				int(2),
				select(shares.w.greaterThanEqual(most), int(3), int(0)),
			),
		).toVar();
		const much = smoothstep(-0.2, 0.2, mx_noise_float(place.mul(0.37).add(7.3)));
		const detail = this.#detail(place, layer, much);
		// How far the surface here outweighs the others: none of it shows where two are equal, which
		// is where the texture changes from one to the other.
		const over = most.mul(2).sub(shares.x.add(shares.y).add(shares.z).add(shares.w)).toVar();
		const amount = smoothstep(-0.12, 0.12, over).mul(near).toVar();
		const light = detail.light.toVar();
		const mark = detail.mark.toVar();

		// Ways have sharp edges close up, where from far away they blend over some metres.
		const isWay = smoothstep(0, 0.12, over).mul(near);
		// The picture's blend is undone beside them, or their colour would spread on to the grass.
		const spread = shares.y.add(shares.z).mul(near).mul(0.6).min(0.45);
		const ways = WAY_CHALK.mul(shares.y)
			.add(WAY_TARMAC.mul(shares.z))
			.div(shares.y.add(shares.z).max(0.01));
		const picture = base(ragged, (blended) =>
			blended.sub(ways.mul(spread)).div(spread.oneMinus()).max(blended.mul(0.5)),
		).toVar();

		// Two ruts, worn smooth, where wheels go either side of the middle.
		const out = middle(vec2(0, 0)).toVar();
		const rut = smoothstep(0.38, 0.1, abs(out.sub(0.85).add(ragged.x.mul(0.3)))).toVar();
		const slope = vec2(
			middle(vec2(0.5, 0)).sub(middle(vec2(-0.5, 0))),
			middle(vec2(0, 0.5)).sub(middle(vec2(0, -0.5))),
		).div(this.#spacing);
		const side = smoothstep(0.45, 0, abs(out.sub(0.85)))
			.mul(out.sub(0.85))
			.mul(-1.1);

		const turf = picture
			.mul(light.mul(0.6).add(0.88))
			.mul(mix(vec3(1), vec3(1.2, 1.06, 0.78), mark.mul(0.6)));
		const worn = mix(CHALK, DAMP_CHALK, rut.mul(0.55).add(ragged.y.mul(0.5)).clamp());
		const chalk = mix(
			worn.mul(light.mul(0.6).add(1)),
			FLINT.mul(light.mul(0.9).add(1)),
			mark.mul(rut.mul(0.75).oneMinus()),
		);
		const dusty = smoothstep(0.95, 0.5, shares.z).mul(0.45);
		const tarmac = mix(TARMAC, picture.mul(1.15), dusty)
			.mul(light.mul(0.55).add(1))
			.mul(mark.mul(0.55).oneMinus());
		const soil = mix(picture.mul(light.mul(0.7).add(0.97)), CHALK_BIT, mark.mul(0.18));
		const close = select(
			layer.equal(int(1)),
			mix(picture, chalk, isWay),
			select(
				layer.equal(int(2)),
				mix(picture, tarmac, isWay),
				select(layer.equal(int(3)), soil, turf),
			),
		);
		const bump = select(layer.equal(int(0)), float(0.13), float(0.42));
		const lean = detail.lean
			.mul(bump)
			.mul(amount)
			.add(select(layer.equal(int(1)), slope.mul(side).mul(amount), vec2(0)));
		return {
			colour: mix(picture, close, amount),
			normal: normal.add(vec3(lean.x, 0, lean.y.negate())).normalize(),
		};
	}

	/**
	 * A face of a solid, from where it is in metres, the way it faces and what it
	 * is made of (a `SURFACE`). Faces are flat, so each can be covered by the
	 * texture along its own two directions, with no unwrapping and no blending.
	 */
	stone(at: Node<"vec3">, normal: Node<"vec3">, kind: Node<"float">, wall: Node<"vec3">): Surface {
		const flat = abs(normal.y).greaterThan(0.7);
		const across = select(flat, vec3(1, 0, 0), vec3(normal.z, 0, normal.x.negate()).normalize());
		const along = select(flat, vec3(0, 0, -1), vec3(0, 1, 0));
		// Each way that a face can look has its own part of the texture.
		const place = vec2(
			at.dot(across).add(normal.x.mul(0.77)),
			at.dot(along).add(normal.z.mul(0.61)),
		).toVar();
		const isBlue = kind
			.greaterThan((SURFACE.sarsen + SURFACE.bluestone) / 2)
			.and(kind.lessThan((SURFACE.sandstone + SURFACE.stone) / 2))
			.toVar();
		const isSandstone = kind.greaterThan((SURFACE.bluestone + SURFACE.sandstone) / 2);
		const isUnknown = kind.greaterThan((SURFACE.sandstone + SURFACE.stone) / 2);
		const layer = select(isBlue, int(5), int(4)).toVar();
		const coarse = this.#sample(place.div(6.7), layer).toVar();
		const middle = this.#sample(place.div(DETAIL_SIZE), layer).toVar();
		const fine = this.#sample(place.div(0.57).add(0.37), layer).toVar();
		// Rain runs down the sides and leaves streaks.
		const streak = this.#sample(vec2(place.x.div(2.3), place.y.div(21)), int(4)).x.sub(MIDDLE);
		const dark = select(flat, float(0), streak.mul(1.3));
		const light = coarse.x
			.sub(MIDDLE)
			.mul(1.1)
			.add(middle.x.sub(MIDDLE).mul(1.5))
			.add(fine.x.sub(MIDDLE).mul(0.8))
			.add(dark)
			.toVar();

		const buff = smoothstep(-0.1, 0.12, coarse.x.sub(MIDDLE));
		const grey = mix(select(isUnknown, STONE, SARSEN), SARSEN_BUFF, buff.mul(0.6)).mul(
			light.add(1),
		);
		const lichen = mix(LICHEN, PALE_LICHEN, smoothstep(0.1, 0.6, coarse.w.add(fine.x.sub(MIDDLE))));
		const growth = middle.w.mul(0.6).add(fine.w.mul(coarse.w).mul(0.5)).clamp();
		const ochre = smoothstep(0.75, 1, fine.w.mul(middle.w.oneMinus())).mul(0.5);
		const sarsen = mix(
			mix(grey, lichen.mul(light.mul(0.6).add(1)), growth.mul(0.9)),
			OCHRE_LICHEN,
			ochre.mul(smoothstep(0.2, 0.5, coarse.w)),
		);
		const bluestone = mix(
			select(isSandstone, SANDSTONE, BLUESTONE),
			BLUESTONE_SPOT,
			middle.w.mul(0.22).add(fine.w.mul(0.2)),
		).mul(light.mul(0.85).add(1));
		const lean = coarse.yz
			.sub(MIDDLE)
			.mul(0.7)
			.add(middle.yz.sub(MIDDLE).mul(0.9))
			.add(fine.yz.sub(MIDDLE).mul(0.6))
			.mul(select(isBlue, float(0.7), float(1)));
		const isWall = kind.lessThan(SURFACE.sarsen / 2);
		const surface = vec4(select(isBlue, bluestone, sarsen), 1);
		return {
			colour: select(isWall, wall, surface.rgb),
			normal: select(
				isWall,
				normal,
				normal.add(across.mul(lean.x)).add(along.mul(lean.y)).normalize(),
			),
		};
	}
}
