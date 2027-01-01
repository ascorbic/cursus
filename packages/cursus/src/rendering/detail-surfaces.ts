import {
	Color,
	DataArrayTexture,
	LinearFilter,
	DataTexture,
	LinearMipmapLinearFilter,
	type Node,
	RedFormat,
	RepeatWrapping,
	Vector2,
} from "three/webgpu";
import {
	abs,
	atan,
	cos,
	float,
	Fn,
	hash,
	If,
	int,
	mix,
	positionView,
	positionWorld,
	property,
	select,
	sin,
	smoothstep,
	texture,
	uniform,
	vec2,
	vec3,
} from "three/tsl";
import { DETAIL_LAYERS, DETAIL_SIZE, NOISE_LAYER } from "../streaming/detail-textures.ts";
import { CANOPY, LITTER } from "../streaming/canopy.ts";
import { CONTACT_SHADE, SURFACE_PICTURES, TRACK_REACH } from "../streaming/ground-cover.ts";
import { SURFACE } from "../streaming/solid-mesh.ts";
import { GROUND_COLOURS } from "./palette.ts";

/** Samples along a side of the square of ground around the viewer that has close-up texture. */
export const WINDOW = 256;

/** Metres that every texture below repeats after a whole number of times, so that positions can stay small. */
const WRAP = 1088;

/** Pixels along a side of the picture of where stones darken the ground, and metres between them. */
export const CONTACT = { size: 512, spacing: 0.25 } as const;

/** Mean of the texture's channels that are about a middle value. */
const MIDDLE = 128 / 255;

function colour(css: string) {
	const { r, g, b } = new Color(css);
	return vec3(r, g, b);
}

/** The colours that ways have in the ground's picture. */
const WAY_CHALK = colour(GROUND_COLOURS.chalk_track!.colour);
const TARMAC = colour(GROUND_COLOURS.tarmac!.colour);
const WORN_TARMAC = colour(GROUND_COLOURS.worn_tarmac!.colour);
const CHALK = colour("#e4dfcd");
const DAMP_CHALK = colour("#b3a589");
const FLINT = colour("#4d5056");
/** Ground that is worn bare on the chalk, and the earth that is trodden into it. */
const WORN_GROUND = colour(GROUND_COLOURS.bare_ground!.colour);
const EARTH = colour("#a08d6c");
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

/**
 * Metres between places where a road may have been mended, which has to go into
 * `WRAP`, how far each is kept from the edge of its square, which no mend is
 * longer than, and how many of those on a road have one, by its grade.
 */
const MENDS = { spacing: 8.5, margin: 2.3, good: 0.12, worn: 0.45 } as const;

/** What a surface is like at a place close up. */
interface Detail {
	/** About 0: how much lighter or darker. */
	light: Node<"float">;
	/** How the surface leans along u and v. */
	lean: Node<"vec2">;
	/** How much there is of the second colour. */
	mark: Node<"float">;
}

/** Metres that the noise layer is stretched over: it has to go into `WRAP`, and its jagged features are half a metre. */
const NOISE_SIZE = 17;

/**
 * A surface's colour, and its normal in the scene's axes. Both come from the same
 * few samples, which are taken once, with the colour: three.js works out a
 * material's colour before its lighting, so the normal can read what that left.
 */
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
	readonly #contact: DataTexture;
	readonly #strength = uniform(0);
	/** Lattice position of the scene's origin from the corner of the contact picture. */
	readonly #contactCorner = uniform(new Vector2());
	readonly #contactAt = new Vector2();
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
		const layers = DETAIL_LAYERS.length + 1;
		// It has its full size from the start, as a texture cannot change its size on the GPU.
		const pixels = new Uint8Array(size * size * 4 * layers).fill(128);
		this.#textures = new DataArrayTexture(pixels, size, size, layers);
		this.#textures.wrapS = this.#textures.wrapT = RepeatWrapping;
		this.#textures.magFilter = LinearFilter;
		this.#textures.minFilter = LinearMipmapLinearFilter;
		this.#textures.generateMipmaps = true;
		this.#textures.anisotropy = 8;
		this.#window = new DataArrayTexture(
			new Uint8Array(WINDOW * WINDOW * 4 * SURFACE_PICTURES),
			WINDOW,
			WINDOW,
			SURFACE_PICTURES,
		);
		this.#window.magFilter = this.#window.minFilter = LinearFilter;
		const { size: across } = CONTACT;
		this.#contact = new DataTexture(new Uint8Array(across * across), across, across, RedFormat);
		this.#contact.magFilter = this.#contact.minFilter = LinearFilter;
		this.#textures.needsUpdate = this.#window.needsUpdate = this.#contact.needsUpdate = true;
	}

	get bytes(): number {
		const { width, height, depth } = this.#textures.image;
		const windows = WINDOW * WINDOW * 4 * SURFACE_PICTURES + CONTACT.size ** 2;
		return Math.ceil((width * height * depth * 4 * 4) / 3) + windows;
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

	/** Gives it what `buildContact` made, and where its south-west corner is in metres on the lattice. */
	setContact(pixels: Uint8Array<ArrayBuffer>, east: number, north: number): void {
		this.#contact.image.data = pixels;
		this.#contact.needsUpdate = true;
		this.#contactAt.set(east, north);
	}

	/** Lattice position of the scene's origin, in metres. Call in every frame. */
	update(east: number, north: number, seconds: number): void {
		this.#wrapped.value.set(east % WRAP, north % WRAP);
		this.#corner.value.set(east - this.#windowAt.x, north - this.#windowAt.y);
		this.#contactCorner.value.set(east - this.#contactAt.x, north - this.#contactAt.y);
		if (this.#painted && this.#placed) {
			this.#strength.value = Math.min(1, this.#strength.value + seconds / 0.8);
		}
	}

	dispose(): void {
		this.#textures.dispose();
		this.#window.dispose();
		this.#contact.dispose();
	}

	#sample(at: Node<"vec2">, layer: Node<"int">): Node<"vec4"> {
		return texture(this.#textures, at).depth(layer) as unknown as Node<"vec4">;
	}

	/** One of the pictures of the square around the viewer. They have no smaller copies. */
	#windowAtLayer(at: Node<"vec2">, layer: number): Node<"vec4"> {
		return texture(this.#window, at).depth(int(layer)).level(int(0)) as unknown as Node<"vec4">;
	}

	/**
	 * Two samples at different sizes and angles, more of one here and of the
	 * other there, so that the repeat of neither can be picked out. The angle is
	 * that of a 3, 4, 5 triangle, which comes back to the start after `WRAP` metres.
	 */
	#detail(at: Node<"vec2">, layer: Node<"int">, much: Node<"float">): Detail {
		const first = this.#sample(at.div(DETAIL_SIZE), layer).toVar();
		const turned = vec2(at.x.mul(3).add(at.y.mul(4)), at.y.mul(3).sub(at.x.mul(4))).div(17);
		const second = this.#sample(turned, layer).toVar();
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
	 * Where a road has been dug up or patched: how much of this pixel is inside
	 * the mend, how much is the seam around it, and a random number for it. Each is
	 * a rectangle that lies along or across the road, a long way from the next.
	 */
	#mend(place: Node<"vec2">, square: Node<"vec2">, share: Node<"float">) {
		const { spacing, margin } = MENDS;
		const cell = place.div(spacing).floor().toVar();
		const many = WRAP / spacing;
		const wrapped = cell.sub(cell.div(many).floor().mul(many));
		const seed = wrapped.x.add(wrapped.y.mul(many)).mul(8).toVar();
		const random = (n: number) => hash(seed.add(n));
		const middle = vec2(random(0), random(1))
			.mul(spacing - 2 * margin)
			.add(margin);
		const offset = place.sub(cell.mul(spacing)).sub(middle).toVar();
		// Which way the road runs at the middle of the mend, if it is on a road at all.
		const road = this.#windowAtLayer(square.sub(offset.div(this.#spacing * WINDOW)), 2)
			.yz.sub(MIDDLE)
			.mul(2)
			.toVar();
		const angle = atan(road.y, road.x).div(2).toVar();
		const along = offset.x.mul(cos(angle)).add(offset.y.mul(sin(angle)));
		const across = offset.y.mul(cos(angle)).sub(offset.x.mul(sin(angle)));
		const half = select(
			random(2).lessThan(0.4),
			// A trench across the road, or a patch.
			vec2(random(3).mul(0.15).add(0.2), 2.2),
			vec2(random(3).mul(1.2).add(0.4), random(4).mul(0.4).add(0.3)),
		);
		const out = abs(vec2(along, across)).sub(half).toVar();
		const beyond = out.x.max(out.y).toVar();
		// Wider and fainter with distance, as a pixel covers more.
		const blur = positionView.length().mul(0.004).add(0.008).toVar();
		const there = random(5).lessThan(share).and(road.length().greaterThan(0.5));
		const much = select(there, float(1), float(0)).toVar();
		return {
			inside: smoothstep(blur, blur.negate(), beyond).mul(much),
			seam: smoothstep(blur.add(0.012), 0, abs(beyond))
				.mul(float(0.02).div(blur.add(0.012)))
				.mul(much),
			tone: random(6),
		};
	}

	/**
	 * The ground at the pixel being drawn. `base` gives its colour as it is from
	 * far away, for an offset in metres that makes the edges between classes ragged,
	 * and has to put the colour that it reads there through `separate`. What is above
	 * the ground gives `own`, the first and last of what `buildSurfaces` makes for
	 * it: the square around the viewer has those of the ground beneath.
	 */
	ground(
		base: (offset: Node<"vec2">, separate: (blended: Node<"vec3">) => Node<"vec3">) => Node<"vec3">,
		normal: Node<"vec3">,
		own?: { shares: Node<"vec4">; sorts: Node<"vec4"> },
	): Surface {
		const lean = property("vec3", "groundLean");
		const colour = Fn(() => {
			const place = vec2(
				positionWorld.x.add(this.#wrapped.x),
				this.#wrapped.y.sub(positionWorld.z),
			).toVar();
			const local = vec2(positionWorld.x.add(this.#corner.x), this.#corner.y.sub(positionWorld.z));
			const square = local.div(this.#spacing).add(0.5).div(WINDOW).toVar();
			const edge = abs(square.sub(0.5)).toVar();
			const near = smoothstep(this.#range, this.#range * 0.45, positionView.length())
				.mul(smoothstep(0.5, 0.46, edge.x.max(edge.y)))
				.mul(this.#strength)
				.toVar();
			const noise = this.#sample(place.div(NOISE_SIZE), int(NOISE_LAYER))
				.sub(MIDDLE)
				.mul(2)
				.toVar();
			// A good road has a clean edge.
			const clean = smoothstep(0.1, 0.4, (own?.sorts ?? this.#windowAtLayer(square, 2)).x)
				.mul(0.75)
				.toVar();
			const ragged = noise.xy.mul(0.5).mul(near).mul(clean.oneMinus()).toVar();
			const at = square.add(ragged.div(this.#spacing * WINDOW)).toVar();
			const shares = (own?.shares ?? this.#windowAtLayer(at, 0)).toVar();

			const most = shares.x.max(shares.y).max(shares.z).max(shares.w).toVar();
			const isChalk = shares.y.greaterThanEqual(most).toVar();
			const isTarmac = shares.z.greaterThanEqual(most).toVar();
			const isSoil = shares.w.greaterThanEqual(most).toVar();
			/** Of the tarmac here, how much is in good repair. The two grades meet at a joint. */
			const sorts = (own?.sorts ?? this.#windowAtLayer(at, 2)).toVar();
			const repair = sorts.x.div(shares.z.max(0.01)).toVar();
			const good = smoothstep(0.42, 0.58, repair).toVar();
			/** Of the soil here, how much has the chalk showing. */
			const chalky = sorts.w.div(shares.w.max(0.01)).clamp().toVar();
			const tarmacs = mix(WORN_TARMAC, TARMAC, good).toVar();
			const layer = select(
				isChalk,
				int(1),
				select(
					isTarmac,
					select(repair.greaterThan(0.5), int(2), int(6)),
					select(isSoil, select(chalky.greaterThan(0.5), int(1), int(3)), int(0)),
				),
			).toVar();
			// Every sample that depends on how far apart pixels are is taken before any branch.
			const detail = this.#detail(place, layer, smoothstep(-0.25, 0.25, noise.z));
			const light = detail.light.toVar();
			const mark = detail.mark.toVar();
			const leaning = detail.lean.toVar();

			// How far the surface here outweighs the others: none of it shows where two are equal,
			// which is where the texture changes from one to the other.
			const over = most.mul(2).sub(shares.x.add(shares.y).add(shares.z).add(shares.w)).toVar();
			const soft = mix(0.12, 0.03, clean).toVar();
			const amount = smoothstep(soft.negate(), soft, over).mul(near).toVar();

			// Ways have sharp edges close up, where from far away they blend over some metres. The
			// picture's blend is undone beside them, or their colour would spread on to the grass.
			const isWay = smoothstep(0, soft, over).mul(near).toVar();
			const spread = shares.y.add(shares.z).mul(near).mul(0.6).min(0.45).toVar();
			const ways = WAY_CHALK.mul(shares.y)
				.add(mix(WORN_TARMAC, TARMAC, repair.clamp()).mul(shares.z))
				.div(shares.y.add(shares.z).max(0.01));
			const picture = base(ragged, (blended) =>
				blended.sub(ways.mul(spread)).div(spread.oneMinus()).max(blended.mul(0.5)),
			).toVar();

			const close = vec3(0).toVar();
			const bump = float(0.42).toVar();
			const rutted = vec2(0).toVar();
			// Flints lie in patches, where the ground has worn down to them.
			const flinty = smoothstep(-0.12, 0.1, noise.w.add(noise.x.mul(0.3)))
				.mul(0.85)
				.add(0.15);
			If(isChalk, () => {
				// Two ruts, worn smooth, where wheels go either side of the middle.
				const middle = (offset: Node<"vec2">) =>
					own
						? float(TRACK_REACH * this.#spacing)
						: this.#windowAtLayer(square.add(offset.div(WINDOW)), 1).x.mul(
								TRACK_REACH * this.#spacing,
							);
				const out = middle(vec2(0, 0)).sub(0.85).toVar();
				const rut = smoothstep(0.38, 0.1, abs(out.add(ragged.x.mul(0.3)))).toVar();
				const slope = vec2(
					middle(vec2(0.5, 0)).sub(middle(vec2(-0.5, 0))),
					middle(vec2(0, 0.5)).sub(middle(vec2(0, -0.5))),
				).div(this.#spacing);
				rutted.assign(
					slope
						.mul(smoothstep(0.45, 0, abs(out)))
						.mul(out)
						.mul(-1.1)
						.mul(amount),
				);
				const worn = mix(CHALK, DAMP_CHALK, rut.mul(0.62).add(ragged.y.mul(0.5)).clamp());
				const chalk = mix(
					worn.mul(light.mul(0.6).add(1)),
					FLINT.mul(light.mul(0.9).add(1)),
					mark.mul(rut.mul(0.6).oneMinus()).mul(flinty),
				);
				// Grass creeps in from the sides, other than where wheels go.
				// It starts in the hollows between the rubble, so the grain of the chalk breaks it up.
				const creeping = smoothstep(
					0,
					0.12,
					shares.y.oneMinus().mul(1.1).add(noise.y.mul(0.5)).sub(light.mul(1.1)).sub(0.38),
				).mul(rut.oneMinus());
				close.assign(
					mix(picture, mix(chalk, picture.mul(light.mul(0.8).add(0.95)), creeping.mul(0.8)), isWay),
				);
			})
				.ElseIf(isTarmac, () => {
					// Earth and dust gather at the sides of a road that is not looked after.
					const dusty = smoothstep(mix(0.95, 0.7, good), 0.5, shares.z).mul(mix(0.45, 0.15, good));
					// Which way a road runs is not known above the ground, so it has none there.
					const often = own ? float(0) : mix(MENDS.worn, MENDS.good, good);
					const mend = this.#mend(place, square, often);
					const inside = mend.inside.toVar();
					// Cracks only in places, and none in what has been laid since.
					const cracked = mark
						.mul(smoothstep(-0.15, 0.2, noise.w))
						.mul(good.oneMinus())
						.mul(inside.oneMinus());
					const tone = noise.w
						.mul(mix(0.16, 0.1, good))
						.add(inside.mul(mend.tone.mul(0.14).sub(0.28)).mul(mix(1, 0.6, good)));
					const tarmac = mix(tarmacs, picture.mul(1.15), dusty)
						.mul(light.mul(mix(0.6, 0.45, good)).add(1))
						.mul(tone.add(1))
						.mul(cracked.mul(0.6).oneMinus())
						.mul(mend.seam.mul(0.3).oneMinus());
					bump.assign(mix(0.28, 0.25, good));
					close.assign(mix(picture, tarmac, isWay));
				})
				.ElseIf(isSoil, () => {
					const soil = mix(picture.mul(light.mul(0.7).add(0.97)), CHALK_BIT, mark.mul(0.18));
					// Broken chalk and flints trodden into a pale ground, with more earth in some places.
					const earth = smoothstep(-0.1, 0.5, noise.w.add(noise.x.mul(0.6)));
					const trodden = mix(
						mix(WORN_GROUND.mul(1.12), EARTH, earth.mul(0.45)).mul(light.mul(0.7).add(1)),
						FLINT.mul(light.mul(0.9).add(1)),
						mark.mul(0.7).mul(flinty),
					);
					bump.assign(mix(0.42, 0.34, chalky));
					close.assign(mix(soil, mix(picture, trodden, 0.85), smoothstep(0.4, 0.6, chalky)));
				})
				.Else(() => {
					bump.assign(0.13);
					close.assign(
						picture
							.mul(light.mul(0.6).add(0.88))
							.mul(mix(vec3(1), vec3(1.2, 1.06, 0.78), mark.mul(0.6))),
					);
				});
			const across = leaning.mul(bump).mul(amount).add(rutted);
			lean.assign(vec3(across.x, 0, across.y.negate()));
			// Beneath trees, as `underCanopy` has it, and further away than there is any texture.
			const ground = mix(picture, close, amount).toVar();
			const inside = smoothstep(0.5, 0.42, edge.x.max(edge.y)).mul(this.#strength);
			const closed = this.#windowAtLayer(at, 1).y.mul(inside).toVar();
			const natural = shares.y.add(shares.z).oneMinus().clamp();
			const litter = smoothstep(CANOPY.litterFrom, CANOPY.litterTo, closed)
				.mul(CANOPY.litterMost)
				.mul(natural);
			const dead = vec3(...LITTER).mul(light.mul(near).mul(1.1).add(1));
			const shaded = mix(ground, dead, litter).mul(closed.mul(CANOPY.dark).oneMinus());
			// Little light reaches the ground at the foot of a stone. The picture has none at its
			// edge, so it can be read beyond it.
			const under = vec2(
				positionWorld.x.add(this.#contactCorner.x),
				this.#contactCorner.y.sub(positionWorld.z),
			).div(CONTACT.size * CONTACT.spacing);
			const shade = (texture(this.#contact, under).level(int(0)) as unknown as Node<"vec4">).x;
			// Under a tree as well, each keeps its share of what light the other leaves.
			return shaded.mul(shade.mul(near).mul(CONTACT_SHADE).oneMinus());
		})();
		return { colour, normal: normal.add(lean).normalize() };
	}

	/**
	 * A face of a solid, from where it is in metres, the way it faces and what it
	 * is made of (a `SURFACE`). Faces are flat, so each can be covered by the
	 * texture along its own two directions, with no unwrapping and no blending.
	 * Where faces are round they have been unwrapped already: with `unwrapped`,
	 * `at` is where it is in the texture and then its height above the ground, near
	 * which the stone is darker.
	 */
	stone(
		at: Node<"vec3">,
		normal: Node<"vec3">,
		kind: Node<"float">,
		wall: Node<"vec3">,
		unwrapped = false,
	): Surface {
		const lean = property("vec3", "stoneLean");
		const colour = Fn(() => {
			const flat = abs(normal.y).greaterThan(0.7);
			const across = select(
				flat,
				vec3(1, 0, 0),
				vec3(normal.z, 0, normal.x.negate()).normalize(),
			).toVar();
			const along = select(flat, vec3(0, 0, -1), vec3(0, 1, 0)).toVar();
			// Each way that a face can look has its own part of the texture.
			const place = (
				unwrapped
					? at.xy
					: vec2(at.dot(across).add(normal.x.mul(0.77)), at.dot(along).add(normal.z.mul(0.61)))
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
			const lichen = mix(
				LICHEN,
				PALE_LICHEN,
				smoothstep(0.1, 0.6, coarse.w.add(fine.x.sub(MIDDLE))),
			);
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
			const leaning = coarse.yz
				.sub(MIDDLE)
				.mul(0.7)
				.add(middle.yz.sub(MIDDLE).mul(0.9))
				.add(fine.yz.sub(MIDDLE).mul(0.6))
				.mul(select(isBlue, float(0.7), float(1)));
			const isWall = kind.lessThan(SURFACE.sarsen / 2).toVar();
			lean.assign(select(isWall, vec3(0), across.mul(leaning.x).add(along.mul(leaning.y))));
			const face = select(isWall, wall, select(isBlue, bluestone.toVar(), sarsen.toVar()));
			if (!unwrapped) return face;
			const foot = smoothstep(0.75, -0.05, at.z.add(light.mul(0.5)));
			return face.mul(mix(vec3(1), vec3(0.42, 0.47, 0.36), foot));
		})();
		return { colour, normal: normal.add(lean).normalize() };
	}
}
