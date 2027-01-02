import {
	Color,
	DataArrayTexture,
	LinearFilter,
	DataTexture,
	FloatType,
	LinearMipmapLinearFilter,
	type MeshLambertNodeMaterial,
	NearestFilter,
	type Node,
	RedFormat,
	RepeatWrapping,
	RGBAFormat,
	Vector2,
} from "three/webgpu";
import {
	abs,
	atan,
	cos,
	dFdx,
	dFdy,
	float,
	Fn,
	hash,
	If,
	int,
	ivec2,
	Loop,
	mix,
	positionView,
	positionWorld,
	property,
	select,
	sin,
	smoothstep,
	texture,
	textureLoad,
	transformNormalToView,
	uniform,
	vec2,
	vec3,
	vec4,
	diffuseColor,
	varying,
	vertexStage,
} from "three/tsl";
import { DETAIL_LAYERS, DETAIL_SIZE, NOISE_LAYER } from "../streaming/detail-textures.ts";
import { CANOPY, LITTER } from "../streaming/canopy.ts";
import {
	CONTACT_SHADE,
	EDGE_SPAN,
	SURFACE_PICTURES,
	TRACK_REACH,
} from "../streaming/ground-cover.ts";
import { LEVELS, STROKE_KINDS, STROKE_PICTURE } from "../streaming/road-lines.ts";
import { SURFACE } from "../streaming/solid-mesh.ts";
import {
	acrossRows,
	BROAD_OFFSET,
	DRILL,
	DRILLED,
	lushness,
	patternOf,
	scrapedShare,
	SHEET,
	SWARD_COLOURS,
	SWATH,
	SWARD_WRAP,
	swardColour,
	TRAMLINES,
	VERGE_TRAITS,
} from "../streaming/sward.ts";
import type { Daylight } from "./daylight.ts";
import { GROUND_COLOURS } from "./palette.ts";
import type { DetailTier } from "./detail-tiers.ts";
import type { GroundNoise } from "./material.ts";
import { NODES } from "./sward-nodes.ts";

/** Samples along a side of the square of ground around the viewer that has close-up texture. */
export const WINDOW = 256;

/** Metres that every texture below repeats after a whole number of times, so that positions can stay small. */
const WRAP = 1088;

/** Pixels along a side of the picture of where stones darken the ground, and metres between them. */
export const CONTACT = { size: 512, spacing: 0.25 } as const;

/**
 * The picture of what sort of ground there is around the viewer, by which it is
 * coloured beyond the plants: pixels along a side, and the level of the classes
 * that it is made from, which is a sample to a pixel.
 */
export const TRAIT_PICTURE = { size: 512, level: 1 } as const;
/** Metres to which there are streaks of grass on the ground, which are read from the sheet at its close size. */
const STREAKS = { near: 140, far: 320, much: 0.5 } as const;

/**
 * The broad noise that shades the ground, from the sheet at its two sizes. Both
 * are in it, as the repeat of the fine one alone could be seen from high up.
 */
function noiseOf(fine: Node<"vec4">, broad: Node<"vec4">): GroundNoise {
	return { broad: fine.x.sub(0.5), gold: fine.y.add(broad.y).sub(1).mul(0.35) };
}

/** Mean of the texture's channels that are about a middle value. */
const MIDDLE = 128 / 255;

function colour(css: string) {
	const { r, g, b } = new Color(css);
	return vec3(r, g, b);
}

/** The colours that ways have in the ground's picture. */
const WAY_CHALK = colour(GROUND_COLOURS.chalk_track!.colour);
const GRASSY_TRACK = colour(GROUND_COLOURS.grassy_track!.colour);
/** Between the wheels of a track that is seldom used. */
const UNUSED_GRASS = colour(GROUND_COLOURS.rough_grassland!.colour);
const TARMAC = colour(GROUND_COLOURS.tarmac!.colour);
const DARK_TARMAC = colour(GROUND_COLOURS.dark_tarmac!.colour);
const WORN_TARMAC = colour(GROUND_COLOURS.worn_tarmac!.colour);
const CHALK = colour("#a8a497");
const DAMP_CHALK = colour("#908672");
const FLINT = colour("#43464b");
/** Ground that is worn bare on the chalk, and the earth that is trodden into it. */
const WORN_GROUND = colour(GROUND_COLOURS.bare_ground!.colour);
const EARTH = colour("#7c6e57");
const CHALK_BIT = colour("#aeaa99");
/** Young corn in its rows, and tilled earth between them that is still a little damp. */
const SEEDLING = colour("#4f6a2c");
const TILTH = vec3(...SWARD_COLOURS.tilth);
/** Leaves that fell last autumn, among those that have turned to mould. */
const DEAD_LEAF = colour("#6e5a43");
const SARSEN = colour("#847f76");
const SARSEN_BUFF = colour("#8e826c");
const LICHEN = colour("#737c5f");
const PALE_LICHEN = colour("#9e9f90");
const OCHRE_LICHEN = colour("#957935");
/** Spotted dolerite is grey-green to blue-grey, and weathers pale, with lichen over it. */
const BLUESTONE = colour("#626b69");
const BLUESTONE_SPOT = colour("#848c89");
const BLUESTONE_LICHEN = colour("#8f9588");
const SANDSTONE = colour("#737c6c");
const STONE = colour("#7e7c76");
/** Grass that is left to grow beneath trees. */
const SHADED_GRASS = colour("#4d5f2d");
/** Grass that has been cut, and how far from the edge of a road it is, in metres. */
const CUT_GRASS = colour("#76763f");
const CUT_STRIP = 1.1;
/** Earth and grit beside a road, slabs and kerbs, and paint that has been driven over for years. */
const ROADSIDE = colour("#6c5f4e");
const GRIT = colour("#898174");
const PAVEMENT = colour("#7a7773");
const KERB = colour("#9b9992");
const PAINT = colour("#cbcac0");

/** Metres from the viewer at which painted lines start to fade, and are gone. */
const LINES_FADE = [75, 112] as const;
/** Metres across a kerb. */
const KERB_WIDTH = 0.13;

/**
 * Metres between places where a road may have been mended, which has to go into
 * `WRAP`, how far each is kept from the edge of its square, which no mend is
 * longer than, and how many of those on a road have one, by its grade.
 */
const MENDS = { spacing: 8.5, margin: 2.3, good: 0.3, worn: 0.75 } as const;

/** How much a place changes from one pixel to the next, across the screen and up it. */
interface Steps {
	right: Node<"vec2">;
	up: Node<"vec2">;
}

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

/** Layer of the texture that is dead leaves, and how far up ground has to face not to be a bank. */
const LITTER_LAYER = DETAIL_LAYERS.indexOf("litter");
const BANK_FROM = 0.84;

/**
 * A surface's colour, and its normal in the scene's axes. Both come from the same
 * few samples, which are taken once, with the colour: three.js works out a
 * material's colour before its lighting, so the normal can read what that left.
 */
export interface Surface {
	colour: Node<"vec3">;
	normal: Node<"vec3">;
	/** Gives a material both, and what keeps light from the surface. */
	light(material: MeshLambertNodeMaterial): void;
}

/**
 * Share of the sky's light that is lost beneath leaves, at the edge of a wood or under
 * a single tree and inside a wood. What they keep of the sun's is for shadows to say.
 */
const UNDER_LEAVES = { outside: 0.25, woods: 0.5 } as const;
/**
 * Light of the sun that comes through the leaves and off the ground between trees, which is green:
 * in the units of `DAYLIGHT`, beneath a closed canopy in the middle of a wood. At the edge of one, and
 * in an avenue, there is less, and in a gap between crowns too, as the shares that are given.
 */
export const LEAF_LIGHT = { colour: [1.9, 2.5, 0.85], outside: 0.25, gaps: 0.7 } as const;

/** Share of the sun's that is lost there, for where it is too far away for shadows. */
const FAR_SHADE = { outside: 0.6, woods: 0.88 } as const;

/**
 * The close-up look of the ground and of stone, as textures shared by their
 * materials. It fades in once the textures are there, and out with distance.
 */
export class DetailSurfaces {
	readonly #textures: DataArrayTexture;
	readonly #window: DataArrayTexture;
	readonly #contact: DataTexture;
	/** What is painted on roads, as `packStrokes` has it. */
	readonly #strokes: DataTexture;
	/** From `swardSheet`, and from `buildTraitPicture`. */
	readonly #sheet: DataTexture;
	readonly #traits: DataTexture;
	readonly #patterned = uniform(0);
	/** Lattice position of the scene's origin within a repeat of the pattern, and metres across the rows of crops. */
	readonly #swardAt = uniform(new Vector2());
	readonly #rows = uniform(0);
	/** Lattice position of the scene's origin from the corner of the picture of traits. */
	readonly #traitCorner = uniform(new Vector2());
	readonly #traitsAt = new Vector2();
	#sheeted = false;
	#described = false;
	readonly #strength = uniform(0);
	/** Lattice position of the scene's origin from the corner of the contact picture. */
	readonly #contactCorner = uniform(new Vector2());
	readonly #contactAt = new Vector2();
	/** Lattice position of the scene's origin: within a wrap, and from the window's corner. */
	readonly #wrapped = uniform(new Vector2());
	readonly #corner = uniform(new Vector2());
	readonly #light: Daylight | undefined;
	readonly #range: number;
	readonly #pattern: DetailTier["pattern"];
	readonly #spacing: number;
	readonly #windowAt = new Vector2();
	#painted = false;
	#placed = false;

	constructor(options: {
		textureSize: number;
		anisotropy: number;
		range: number;
		spacing: number;
		pattern: DetailTier["pattern"];
		light?: Daylight | undefined;
	}) {
		this.#light = options.light;
		this.#pattern = options.pattern;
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
		this.#textures.anisotropy = options.anisotropy;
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
		const { width, height } = STROKE_PICTURE;
		const none = new Float32Array(width * height * 4);
		this.#strokes = new DataTexture(none, width, height, RGBAFormat, FloatType);
		this.#strokes.magFilter = this.#strokes.minFilter = NearestFilter;
		this.#strokes.needsUpdate = true;
		const { size: along } = SHEET;
		this.#sheet = new DataTexture(new Uint8Array(along * along * 4).fill(128), along, along);
		this.#sheet.wrapS = this.#sheet.wrapT = RepeatWrapping;
		this.#sheet.magFilter = LinearFilter;
		this.#sheet.minFilter = LinearMipmapLinearFilter;
		this.#sheet.generateMipmaps = true;
		const { size: wide } = TRAIT_PICTURE;
		this.#traits = new DataTexture(new Uint8Array(wide * wide * 4), wide, wide);
		this.#traits.magFilter = this.#traits.minFilter = LinearFilter;
		this.#textures.needsUpdate = this.#window.needsUpdate = this.#contact.needsUpdate = true;
		this.#sheet.needsUpdate = this.#traits.needsUpdate = true;
	}

	get bytes(): number {
		const { width, height, depth } = this.#textures.image;
		const strokes = STROKE_PICTURE.width * STROKE_PICTURE.height * 16;
		const windows = WINDOW * WINDOW * 4 * SURFACE_PICTURES + CONTACT.size ** 2 + strokes;
		const pattern = (SHEET.size ** 2 * 16) / 3 + TRAIT_PICTURE.size ** 2 * 4;
		return Math.ceil((width * height * depth * 4 * 4) / 3 + pattern) + windows;
	}

	/** Gives it what `buildDetailTextures` made. */
	setTextures(pixels: Uint8Array<ArrayBuffer>): void {
		this.#textures.image.data = pixels;
		this.#textures.needsUpdate = true;
		this.#painted = true;
	}

	/**
	 * Gives it what `buildSurfaces` and `packStrokes` made, and where the
	 * south-west sample of both is in metres on the lattice.
	 */
	setWindow(
		pixels: Uint8Array<ArrayBuffer>,
		strokes: Float32Array<ArrayBuffer>,
		east: number,
		north: number,
	): void {
		this.#window.image.data = pixels;
		this.#window.needsUpdate = true;
		this.#strokes.image.data = strokes;
		this.#strokes.needsUpdate = true;
		this.#windowAt.set(east, north);
		this.#placed = true;
	}

	/** Gives it what `swardSheet` makes. */
	setSheet(pixels: Uint8Array<ArrayBuffer>): void {
		this.#sheet.image.data = pixels;
		this.#sheet.needsUpdate = true;
		this.#sheeted = true;
	}

	/** Gives it what `buildTraitPicture` made, and where its south-west sample is in metres on the lattice. */
	setTraits(pixels: Uint8Array<ArrayBuffer>, east: number, north: number): void {
		this.#traits.image.data = pixels;
		this.#traits.needsUpdate = true;
		this.#traitsAt.set(east, north);
		this.#described = true;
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
		this.#swardAt.value.set(east % SWARD_WRAP, north % SWARD_WRAP);
		this.#rows.value = acrossRows(east, north) % TRAMLINES.apart;
		this.#traitCorner.value.set(east - this.#traitsAt.x, north - this.#traitsAt.y);
		if (this.#sheeted && this.#described) {
			this.#patterned.value = Math.min(1, this.#patterned.value + seconds / 0.8);
		}
		if (this.#painted && this.#placed) {
			this.#strength.value = Math.min(1, this.#strength.value + seconds / 0.8);
		}
	}

	dispose(): void {
		this.#textures.dispose();
		this.#window.dispose();
		this.#contact.dispose();
		this.#strokes.dispose();
		this.#sheet.dispose();
		this.#traits.dispose();
	}

	/** The broad noise that shades the ground, from the sheet, for plants: `place` is in metres on the lattice. */
	groundNoise(place: Node<"vec2">): GroundNoise {
		const read = (size: number, u = 0, v = 0) =>
			texture(this.#sheet, place.div(size).add(vec2(u, v))).level(
				int(0),
			) as unknown as Node<"vec4">;
		return noiseOf(read(SHEET.fine), read(SHEET.broad, BROAD_OFFSET.u, BROAD_OFFSET.v));
	}

	/**
	 * The pattern that plants are placed by, at the pixel being drawn, and what it
	 * does to the ground. `others` is the share of the ground that is a road or a
	 * track, where there is none of it, and `verge` is how far it is right beside a
	 * road, where the classes can still have the road itself.
	 */
	#sward(normal: Node<"vec3">, others: Node<"float">, verge: Node<"float">) {
		const { size, level } = TRAIT_PICTURE;
		const across = size * this.#spacing * 2 ** level;
		const scene = vec2(positionWorld.x, positionWorld.z.negate()).toVar();
		const at = scene
			.add(this.#traitCorner)
			.div(across)
			.add(0.5 / size)
			.toVar();
		const edge = abs(at.sub(0.5)).toVar();
		const distance = positionView.length().toVar();
		const much = smoothstep(this.#pattern.fade[1], this.#pattern.fade[0], distance)
			.mul(smoothstep(0.5, 0.46, edge.x.max(edge.y)))
			.mul(this.#patterned)
			.mul(others.oneMinus())
			.toVar();
		// Every sample that depends on how far apart pixels are is taken before any branch.
		const place = scene.add(this.#swardAt).toVar();
		const read = (size: number, u = 0, v = 0) =>
			(texture(this.#sheet, place.div(size).add(vec2(u, v))) as unknown as Node<"vec4">).toVar();
		const channels = (from: Node<"vec4">) => [from.x, from.y, from.z, from.w] as const;
		const fine = read(SHEET.fine);
		const broad = read(SHEET.broad, BROAD_OFFSET.u, BROAD_OFFSET.v);
		const hasStreaks = this.#pattern.streaks;
		const close = read(SHEET.close);
		const streak = close.x.sub(0.5);
		// Across the rows from the nearest pair of bare lines, and the share of a pixel that they fill.
		const rows = this.#rows.add(scene.x.mul(DRILLED.north)).sub(scene.y.mul(DRILLED.east)).toVar();
		const pixel = abs(dFdx(rows))
			.add(abs(dFdy(rows)))
			.toVar();
		const found = (texture(this.#traits, at).level(int(0)) as unknown as Node<"vec4">).toVar();

		const isThere = much.greaterThan(0);
		const steep = normal.y.oneMinus().mul(5).clamp().toVar();
		const scraped = float(0).toVar();
		const lush = float(0).toVar();
		const line = float(0).toVar();
		const whole = vec4(0).toVar();
		const rest = vec2(0).toVar();
		const pattern = {
			tall: whole.x,
			dry: whole.y,
			drift: whole.z,
			scraped: whole.w,
			other: rest.x,
			tufts: rest.y,
		};
		const traits = { rough: found.x, chalky: found.y, flowers: found.z, crop: found.w };
		If(isThere, () => {
			const { rough, chalky, flowers, crop } = VERGE_TRAITS;
			found.assign(mix(found, vec4(rough, chalky, flowers, crop), verge));
			const made = patternOf(NODES, channels(close), channels(fine), channels(broad));
			whole.assign(vec4(made.tall, made.dry, made.drift, made.scraped));
			rest.assign(vec2(made.other, made.tufts));
			scraped.assign(scrapedShare(NODES, traits, pattern.scraped, steep).mul(much));
			lush.assign(lushness(NODES, traits).mul(much));
		});
		return {
			scraped,
			lush,
			/** How far it is a crop, and one that has hardly covered the soil. */
			crop: found.w.mul(much),
			thin: found.w.mul(found.x).mul(much),
			/** Metres across the rows, and that a pixel covers of that. */
			rows,
			pixel,
			/** How much of it is a tramline, once `colour` has been worked out. */
			line,
			/** How much of it is beneath grass that stands tall. */
			tall: whole.x.mul(found.x).mul(found.w.oneMinus()).mul(much),
			noise: noiseOf(fine, broad),
			colour(ground: Node<"vec3">): Node<"vec3"> {
				const colour = ground.toVar();
				If(isThere, () => {
					const { apart, pair, width, edge: soft } = TRAMLINES;
					const from = abs(rows.sub(rows.div(apart).add(0.5).floor().mul(apart)));
					const blur = pixel.mul(0.5).add(soft).toVar();
					line.assign(
						smoothstep(
							blur.add(width / 2),
							blur
								.negate()
								.add(width / 2)
								.max(0),
							abs(from.sub(pair / 2)),
						)
							.mul(float(width).div(pixel.max(width)))
							.mul(smoothstep(0.6, 1, traits.crop)),
					);
					// As `swathAt` has it, but never finer than a pixel.
					const way = abs(rows.div(SWATH).fract().sub(0.5)).mul(2);
					const edge = pixel.div(SWATH).add(0.05).toVar();
					const swath = smoothstep(edge.negate().add(0.5), edge.add(0.5), way);
					const streaks = !hasStreaks
						? float(1)
						: streak
								.mul(traits.rough.mul(0.7).add(0.3).mul(traits.crop.mul(0.5).oneMinus()))
								.mul(smoothstep(STREAKS.far, STREAKS.near, distance))
								.mul(STREAKS.much)
								.add(1);
					const plain = [colour.x, colour.y, colour.z] as const;
					const made = vec3(...swardColour(NODES, plain, traits, pattern, steep, swath)).mul(
						streaks,
					);
					const lined = mix(made, vec3(...SWARD_COLOURS.tramline), line.mul(0.72));
					colour.assign(mix(colour, lined, much));
				});
				return colour;
			},
		};
	}

	#sample(at: Node<"vec2">, layer: Node<"int">, steps?: Steps): Node<"vec4"> {
		const plain = texture(this.#textures, at).depth(layer);
		return (steps ? plain.grad(steps.right, steps.up) : plain) as unknown as Node<"vec4">;
	}

	/** One of the pictures of the square around the viewer. They have no smaller copies. */
	#windowAtLayer(at: Node<"vec2">, layer: number): Node<"vec4"> {
		return texture(this.#window, at).depth(int(layer)).level(int(0)) as unknown as Node<"vec4">;
	}

	/**
	 * Two samples at different sizes and angles, more of one here and of the
	 * other there, so that the repeat of neither can be picked out. The angle is
	 * that of a 3, 4, 5 triangle, which comes back to the start after `WRAP` metres.
	 * `steps` is how far `at` goes from one pixel to the next, as it can jump.
	 */
	#detail(at: Node<"vec2">, layer: Node<"int">, much: Node<"float">, steps: Steps): Detail {
		const whole = (of: Node<"vec2">) => of.div(DETAIL_SIZE);
		const turned = (of: Node<"vec2">) =>
			vec2(of.x.mul(3).add(of.y.mul(4)), of.y.mul(3).sub(of.x.mul(4))).div(17);
		const through = (way: typeof whole) => ({ right: way(steps.right), up: way(steps.up) });
		const first = this.#sample(whole(at), layer, through(whole)).toVar();
		const second = this.#sample(turned(at), layer, through(turned)).toVar();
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
	 * How much of a pixel is paint, how much is the joint down the middle of a
	 * road, and how much lighter or darker it is for having been mended. `place` is in metres from the window's first sample, and `right` and
	 * `up` are how much that changes from one pixel to the next. Each stroke is
	 * averaged over what the pixel covers, across it and along it, so that lines
	 * fade into the road with distance and do not shimmer.
	 */
	#lines(place: Node<"vec2">, right: Node<"vec2">, up: Node<"vec2">, level: number): Node<"vec4"> {
		const { width, cell, margin } = STROKE_PICTURE;
		const across = Math.ceil(((WINDOW - 1) * this.#spacing) / cell);
		const load = (n: Node<"int">) =>
			textureLoad(
				this.#strokes,
				ivec2(n.mod(int(width)), n.div(int(width))),
			) as unknown as Node<"vec4">;
		const found = vec4(0).toVar();
		const at = place.div(cell).floor().toVar();
		const inside = at.x
			.greaterThanEqual(0)
			.and(at.y.greaterThanEqual(0))
			.and(at.x.lessThan(across))
			.and(at.y.lessThan(across));
		If(inside, () => {
			const head = load(int(at.y.mul(across).add(at.x))).toVar();
			const first = int(head.x).toVar();
			Loop({ start: int(0), end: int(head.y), type: "int", condition: "<" }, ({ i }) => {
				const next = first.add(int(i).mul(int(2))).toVar();
				const ends = load(next).toVar();
				const look = load(next.add(int(1))).toVar();
				const where = look.w.mod(4);
				// Not what is on the deck above, nor on the road beneath.
				const other = level === LEVELS.deck ? LEVELS.ground : LEVELS.deck;
				If(abs(where.sub(other)).greaterThan(0.5), () => {
					const whole = ends.zw.sub(ends.xy).toVar();
					const length = whole.length().max(1e-3).toVar();
					const along = whole.div(length).toVar();
					const from = place.sub(ends.xy).toVar();
					const t = from.dot(along).toVar();
					const sideways = (by: Node<"vec2">) => by.x.mul(along.y).sub(by.y.mul(along.x));
					const aside = sideways(from).toVar();
					const half = look.z.toVar();
					/** Metres that a pixel covers, across the stroke and along it. */
					const wide = abs(sideways(right))
						.add(abs(sideways(up)))
						.max(0.004)
						.toVar();
					const long = abs(right.dot(along))
						.add(abs(up.dot(along)))
						.max(0.004)
						.toVar();
					// A stroke is only known of within the margin around a cell.
					const most = 2 * margin;
					const overlap = (
						middle: Node<"float">,
						size: Node<"float">,
						low: Node<"float">,
						high: Node<"float">,
					) => {
						const reach = size.min(most).div(2).toVar();
						return middle
							.add(reach)
							.min(high)
							.sub(middle.sub(reach).max(low))
							.max(0)
							.div(reach.mul(2));
					};
					const over = overlap(aside, wide, half.negate(), half);
					const within = overlap(t, long, float(0), length);
					/** Marks that have gone by, counting parts of one. */
					const share = look.w.div(16).floor().div(100).toVar();
					const passed = (by: Node<"float">) => {
						const marks = look.x.add(by.mul(look.y)).toVar();
						return marks.floor().mul(share).add(marks.fract().min(share));
					};
					const marked = select(
						look.y.greaterThan(0),
						passed(t.add(long.div(2)))
							.sub(passed(t.sub(long.div(2))))
							.div(long.mul(look.y).max(1e-5)),
						float(1),
					);
					const much = over
						.mul(within)
						.mul(marked)
						.mul(smoothstep(2 * most, most, wide))
						.toVar();
					const kind = look.w.div(4).floor().mod(4).toVar();
					found.addAssign(
						select(
							kind.greaterThan(STROKE_KINDS.kerb - 0.5),
							vec4(0, 0, 0, much),
							select(
								kind.lessThan(STROKE_KINDS.seam - 0.5),
								vec4(much, 0, 0, 0),
								// A patch has a joint around it, which closes as it gets further away.
								select(
									kind.lessThan(STROKE_KINDS.patch - 0.5),
									vec4(0, much, 0, 0),
									vec4(
										0,
										smoothstep(
											0.05,
											0,
											abs(abs(aside).sub(half)).min(
												abs(t.sub(length.div(2)))
													.sub(length.div(2))
													.abs(),
											),
										)
											.mul(much)
											.mul(smoothstep(0.1, 0.02, wide)),
										much.mul(look.x),
										0,
									),
								),
							),
						),
					);
				});
			});
		});
		return vec4(found.xy.min(1), found.z, found.w.min(1));
	}

	/**
	 * The ground at the pixel being drawn. `base` gives its colour as it is from
	 * far away, for an offset in metres that makes the edges between classes ragged,
	 * and has to put the colour that it reads there through `separate`. It is given the
	 * noise to shade the ground with, where there is any. What is above
	 * the ground gives `own`, the first and third of what `buildSurfaces` makes for
	 * it: the square around the viewer has those of the ground beneath.
	 */
	ground(
		base: (
			offset: Node<"vec2">,
			separate: (blended: Node<"vec3">) => Node<"vec3">,
			noise?: GroundNoise,
		) => Node<"vec3">,
		normal: Node<"vec3">,
		own?: { shares: Node<"vec4">; sorts: Node<"vec4"> },
	): Surface {
		const lean = property("vec3", "groundLean");
		/** Shares of the light of the sky, of the sun beyond the shadows, and of `LEAF_LIGHT`, that reach it. */
		const open = property("vec3", "groundOpen");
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
			const [right, up] = [dFdx(local).toVar(), dFdy(local).toVar()];
			const around = this.#windowAtLayer(square, 1).toVar();
			/** Share of the ground that vehicles run on, as tarmac is shared out at an edge. */
			const driven = (own?.shares.z ?? around.z).toVar();
			// A road has a clean edge, and a good one cleaner, where tracks and crops do not.
			const clean = smoothstep(0.1, 0.4, (own?.sorts ?? this.#windowAtLayer(square, 2)).x)
				.mul(0.8)
				.max(smoothstep(0.1, 0.4, driven).mul(0.65))
				.toVar();
			const ragged = noise.xy.mul(0.5).mul(near).mul(clean.oneMinus()).toVar();
			const at = square.add(ragged.div(this.#spacing * WINDOW)).toVar();
			const shares = (own?.shares ?? this.#windowAtLayer(at, 0)).toVar();

			const wayShare = shares.y.add(shares.z).toVar();
			const inWindow = smoothstep(0.5, 0.42, edge.x.max(edge.y)).mul(this.#strength).toVar();
			const last = this.#windowAtLayer(square, 3).toVar();
			const verge = last.x.mul(inWindow).toVar();
			/** Of the track here, how much has grass between the wheels. */
			const grassy = (own ? float(0) : last.y.div(shares.y.max(0.01)).clamp()).toVar();
			const sward = own
				? undefined
				: this.#sward(normal, smoothstep(0.3, 0.6, wayShare).mul(inWindow), verge);
			/** Of the soil here, and where turf is scraped away, how much has the chalk showing. */
			const sorts = (own?.sorts ?? this.#windowAtLayer(at, 2)).toVar();
			if (sward) {
				const bare = sward.scraped.mul(shares.x).mul(1.45).toVar();
				// What is sown stops at a verge.
				// Nor does anyone plough a bank, whatever the crop map has there.
				const unploughed = smoothstep(0.94, 0.88, normal.y).mul(sward.crop.oneMinus());
				const turned = shares.w.sub(sorts.w).max(0).mul(sward.lush.max(unploughed)).toVar();
				shares.x.addAssign(turned);
				shares.w.addAssign(bare.sub(turned));
				sorts.w.addAssign(bare);
			}
			const wild = shares.x.add(shares.w).toVar();
			// First whether it is a way at all, or beside one there would be a strip that is nothing in
			// particular, where what grows is in several parts.
			const onWay = wayShare.greaterThanEqual(wild).toVar();
			const isTarmac = onWay.and(shares.z.greaterThanEqual(shares.y)).toVar();
			const isChalk = onWay.and(shares.z.lessThan(shares.y)).toVar();
			const isSoil = onWay.not().and(shares.w.greaterThanEqual(shares.x)).toVar();
			/** Of the tarmac here, how much is in good repair. The two grades meet at a joint. */
			const repair = sorts.x.div(shares.z.max(0.01)).toVar();
			const good = smoothstep(0.42, 0.58, repair).toVar();
			/** Of the soil here, how much has the chalk showing. */
			const chalky = sorts.w.div(shares.w.max(0.01)).clamp().toVar();
			/** Of the tarmac here, how much is of the dark sort, as that of trunk roads is. */
			const dark = (own?.sorts.y ?? last.z).div(shares.z.max(0.01)).clamp().toVar();
			const tarmacs = mix(mix(WORN_TARMAC, TARMAC, good), DARK_TARMAC, dark).toVar();
			/** Metres from the edge of the tarmac, and of where vehicles go: below 0 on it. */
			const edgeBy = (share: Node<"float">) =>
				float(0.5)
					.sub(share)
					.mul(2 * EDGE_SPAN);
			const beside = edgeBy(shares.z).toVar();
			const offRoad = edgeBy(driven).add(noise.x.mul(0.015)).toVar();
			/** A good road is only cracked near its edges, and here and there. */
			const sound = repair
				.greaterThan(0.5)
				.and(offRoad.add(noise.y.mul(0.5)).lessThan(-0.55))
				.and(noise.w.lessThan(0.3));
			const closed = around.y.mul(inWindow).toVar();
			/** How far inside a wood it is. */
			const woods = around.w.toVar();
			const natural = shares.y.add(shares.z).oneMinus().clamp().toVar();
			/** How much of it is dead leaves: as `underCanopy` has it, or the floor of what is mapped as a wood. */
			const litter = smoothstep(CANOPY.litterFrom, CANOPY.litterTo, closed)
				.mul(CANOPY.litterMost)
				.mul(woods)
				.max(
					own
						? float(0)
						: last.w
								.mul(inWindow)
								.mul(noise.w.mul(0.3).add(0.72))
								.mul(closed.mul(0.75).add(0.35).min(1)),
				)
				.mul(natural)
				.toVar();
			const isLitter = onWay.not().and(litter.greaterThan(0.35)).toVar();
			const layer = select(
				isLitter,
				int(LITTER_LAYER),
				select(
					isChalk,
					int(1),
					select(
						isTarmac,
						select(sound, int(2), int(6)),
						select(isSoil, select(chalky.greaterThan(0.5), int(1), int(3)), int(0)),
					),
				),
			).toVar();
			// A texture laid from above is drawn out on a bank, so a steep one has it from the side.
			const sideways = abs(normal.x).greaterThan(abs(normal.z)).toVar();
			const isBank = own
				? float(0).greaterThan(1)
				: normal.y.add(noise.x.mul(0.05)).lessThan(BANK_FROM).toVar();
			const onBank = (along: Node<"vec2">, height: Node<"float">) =>
				select(isBank, vec2(select(sideways, along.y, along.x), height), along);
			const height = positionWorld.y;
			const steps = {
				right: onBank(right, dFdx(height)).toVar(),
				up: onBank(up, dFdy(height)).toVar(),
			};
			const light = float(0).toVar();
			const mark = float(0).toVar();
			const leaning = vec2(0).toVar();
			// It is told how far apart pixels are, so it can be left out where there is nothing to see.
			If(near.greaterThan(0), () => {
				const detail = this.#detail(
					onBank(place, height).toVar(),
					layer,
					smoothstep(-0.25, 0.25, noise.z),
					steps,
				);
				light.assign(detail.light);
				mark.assign(detail.mark);
				leaning.assign(detail.lean);
			});

			// How far the surface here outweighs the others: none of it shows where two are equal,
			// which is where the texture changes from one to the other.
			const over = select(
				onWay,
				abs(shares.z.sub(shares.y)).min(wayShare.sub(wild)),
				abs(shares.x.sub(shares.w)).min(wild.sub(wayShare)),
			).toVar();
			const soft = mix(0.12, 0.03, clean).toVar();
			const amount = select(
				isLitter,
				smoothstep(0, 0.12, litter.sub(0.35)),
				smoothstep(soft.negate(), soft, over),
			)
				.mul(near)
				.toVar();

			// Ways have sharp edges close up, where from far away they blend over some metres. The
			// picture's blend is undone beside them, or their colour would spread on to the grass.
			const isWay = smoothstep(0, soft, over).mul(near).toVar();
			const spread = shares.y.add(shares.z).mul(near).mul(0.6).min(0.45).toVar();
			const ways = mix(WAY_CHALK, GRASSY_TRACK, grassy)
				.mul(shares.y)
				.add(mix(mix(WORN_TARMAC, TARMAC, repair.clamp()), DARK_TARMAC, dark).mul(shares.z))
				.div(shares.y.add(shares.z).max(0.01));
			const shown = base(
				ragged,
				(blended) => {
					const ground = blended.sub(ways.mul(spread)).div(spread.oneMinus()).max(blended.mul(0.5));
					return sward ? sward.colour(ground) : ground;
				},
				sward?.noise,
			).toVar();
			// Beneath a row of trees there is long grass, whatever is sown beside it.
			const green = mix(
				shown,
				SHADED_GRASS,
				smoothstep(0.1, 0.6, closed).mul(woods.oneMinus()).mul(natural).mul(0.75),
			);
			// Grass is worn away to earth in places right beside where vehicles go.
			const bare = smoothstep(0.5, 0.05, beside.add(noise.y.mul(0.45)).max(beside.mul(0.9)))
				.mul(smoothstep(1.2, 0.6, offRoad))
				.mul(near);
			// The strip along a road that is cut for drivers to see is paler, down to last year's stalks.
			const cut = smoothstep(CUT_STRIP + 0.3, CUT_STRIP - 0.2, offRoad.add(noise.y.mul(0.5)))
				.mul(smoothstep(0.1, 0.5, offRoad))
				.mul(natural)
				.mul(near);
			const grown = mix(green, mix(green, CUT_GRASS, 0.55), cut);
			// Little light comes down between the blades of tall grass to the ground that they stand on.
			const deep = sward ? sward.tall.mul(near).mul(cut.oneMinus()).mul(0.4).oneMinus() : float(1);
			const picture = mix(grown, ROADSIDE.mul(0.92), bare.mul(0.75)).mul(deep).toVar();

			const close = vec3(0).toVar();
			const bump = float(0.42).toVar();
			const rutted = vec2(0).toVar();
			// Flints lie in patches, where the ground has worn down to them.
			const flinty = smoothstep(-0.12, 0.1, noise.w.add(noise.x.mul(0.3)))
				.mul(0.85)
				.add(0.15);
			// Further off there is nothing of it to see.
			If(amount.greaterThan(0), () => {
				If(isLitter, () => {
					bump.assign(0.5);
					close.assign(picture);
				})
					.ElseIf(isChalk, () => {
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
						// Down the middle it is never driven on. `out` is from the middle of a rut. Between
						// samples the distance can be as much as 0.5 where the middle is, so all nearer than
						// that has to be grass, or there would be a bead of it at each sample on the middle.
						const unused = smoothstep(-0.18, -0.35, out.add(light.mul(0.3))).mul(grassy);
						const turf = UNUSED_GRASS.mul(light.mul(0.8).add(0.95)).mul(noise.y.mul(0.3).add(1));
						const surface = mix(chalk, picture.mul(light.mul(0.8).add(0.95)), creeping.mul(0.8));
						close.assign(mix(picture, mix(surface, turf, unused.mul(0.85)), isWay));
					})
					.ElseIf(isTarmac, () => {
						// Earth and grit gather at the sides, more where a road is not looked after.
						const sides = mix(0.9, 0.45, good);
						const dusty = smoothstep(sides.negate(), 0, offRoad.add(noise.w.mul(0.5)))
							.mul(smoothstep(-0.3, 0.3, light.add(noise.y)).mul(0.5).add(0.5))
							.mul(mix(0.6, 0.5, good));
						// Wheels polish two tracks in each lane, and what drips falls between them.
						const wheels = smoothstep(0.17, 0.03, abs(around.x.sub(0.285)))
							.add(smoothstep(0.17, 0.03, abs(around.x.sub(0.7))))
							.mul(noise.z.mul(0.8).add(0.9));
						// Which way a road runs is not known above the ground, so it has none there.
						const often = own ? float(0) : mix(MENDS.worn, MENDS.good, good);
						const mend = this.#mend(place, square, often);
						const inside = mend.inside.toVar();
						// Cracks only in places, and none in what has been laid since.
						const cracked = mark
							.mul(mix(smoothstep(-0.15, 0.2, noise.w), 0.7, good))
							.mul(inside.oneMinus());
						const tone = noise.w
							.mul(mix(0.3, 0.22, good))
							.add(noise.z.mul(mix(0.16, 0.1, good)))
							.add(own ? float(0) : wheels.mul(0.17).sub(0.08))
							.add(inside.mul(mend.tone.mul(0.24).sub(0.36)));
						const road = mix(tarmacs, mix(GRIT, ROADSIDE, noise.y.add(0.5).clamp()), dusty)
							.mul(light.mul(mix(0.6, 0.45, good)).add(1))
							.mul(tone.add(1))
							.mul(cracked.mul(0.6).oneMinus())
							.mul(mend.seam.mul(0.35).oneMinus())
							.toVar();
						const tarmac = vec3(road).toVar();
						if (!own) {
							// What is tarmac but not for vehicles is a pavement, with a kerb along it.
							const paved = smoothstep(0.3, 0.6, offRoad.sub(beside)).toVar();
							const gutter = smoothstep(-0.16, 0, offRoad).mul(paved);
							const middle = KERB_WIDTH / 2;
							const kerb = smoothstep(0.02, -0.02, abs(offRoad.sub(middle)).sub(middle)).mul(paved);
							const walked = PAVEMENT.mul(light.mul(0.35).add(1)).mul(noise.w.mul(0.14).add(1));
							const slabs = smoothstep(-0.02, 0.02, offRoad.sub(KERB_WIDTH)).mul(paved);
							tarmac.assign(mix(road.mul(gutter.mul(0.25).oneMinus()), walked, slabs));
							tarmac.assign(mix(tarmac, KERB.mul(light.mul(0.3).add(1)), kerb));
						}
						bump.assign(mix(0.28, 0.25, good));
						close.assign(mix(picture, tarmac, isWay));
					})
					.ElseIf(isSoil, () => {
						const earthy = picture.mul(light.mul(0.7).add(0.97));
						// Between the plants of a crop it is bare, and they stand in rows.
						const row = abs(sward ? sward.rows.div(DRILL).fract().sub(0.5) : float(0)).mul(2);
						const sharp = sward ? sward.pixel.div(DRILL).mul(1.3).oneMinus().clamp() : float(0);
						const green = mix(float(0.55), smoothstep(0.35, 0.9, row), sharp)
							.mul(noise.y.mul(0.5).add(0.85))
							.mul(0.8);
						const flinted = mix(
							TILTH.mul(light.mul(1.1).add(0.98)),
							mix(FLINT, CHALK_BIT, smoothstep(-0.1, 0.25, light)),
							mark.mul(0.7),
						);
						const drilled = mix(flinted, SEEDLING.mul(light.mul(0.5).add(1)), green);
						// Beneath a thick crop hardly any light comes down to it.
						const sown = mix(flinted.mul(0.55), drilled, sward?.thin ?? float(0));
						const line = sward?.line ?? float(0);
						const soil = mix(
							earthy,
							mix(sown, flinted.mul(0.9), line),
							(sward?.crop ?? float(0)).mul(0.8),
						);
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
								.mul(light.mul(0.65).add(0.82))
								.mul(mix(vec3(1), vec3(1.14, 1.05, 0.88), mark.mul(0.6))),
						);
					});
			});
			const across = leaning.mul(bump).mul(amount).add(rutted);
			lean.assign(
				select(
					isBank,
					select(sideways, vec3(0, across.y, across.x.negate()), vec3(across.x, across.y, 0)),
					vec3(across.x, 0, across.y.negate()),
				),
			);
			// It reaches further away than there is any texture.
			const ground = mix(picture, close, amount).toVar();
			const lined = smoothstep(LINES_FADE[1], LINES_FADE[0], positionView.length())
				.mul(inWindow)
				.toVar();
			If(isTarmac.and(lined.greaterThan(0)).and(driven.greaterThan(0.5)), () => {
				// What is straight on a plan has never been quite so on a road.
				const near = local.add(noise.xy.mul(0.012));
				const painted = this.#lines(near, right, up, own ? LEVELS.deck : LEVELS.ground).toVar();
				// Worn through to the chippings, more in some places than others.
				const left = smoothstep(-0.5, 0.15, noise.w.add(noise.y.mul(0.8)).sub(light.mul(1.6)))
					.mul(0.65)
					.add(0.22);
				const joint = smoothstep(-0.35, 0.2, noise.w.add(noise.x)).mul(0.5);
				ground.mulAssign(painted.y.mul(joint).mul(lined).oneMinus());
				ground.mulAssign(painted.z.mul(lined).add(1));
				ground.assign(mix(ground, PAINT, painted.x.mul(left).mul(lined)));
				ground.assign(mix(ground, KERB.mul(light.mul(0.3).add(1)), painted.w.mul(lined)));
			});
			const dead = mix(
				vec3(...LITTER),
				DEAD_LEAF,
				select(isLitter, mark, float(0.2)).mul(amount).mul(0.75),
			).mul(light.mul(amount).mul(1.3).add(1));
			const shaded = mix(ground, dead, litter);
			open.assign(this.#openTo(closed, woods, this.#besideStone(positionWorld).mul(near)));
			return shaded;
		})();
		const leaning = normal.add(lean).normalize();
		const light = (material: MeshLambertNodeMaterial) => {
			material.normalNode = transformNormalToView(leaning);
			material.aoNode = open.x;
			material.emissiveNode = this.#leafLight(open.z, positionWorld);
			const beyond = this.#light?.beyond();
			material.colorNode = beyond ? colour : colour.mul(open.y);
			// Its type leaves out that it is given the shadow that there would be.
			const standIn = (shadow: Node<"float">) =>
				shadow.mul(mix(float(1), open.y, beyond ?? float(0)));
			material.receivedShadowNode = beyond
				? (standIn as unknown as MeshLambertNodeMaterial["receivedShadowNode"])
				: null;
		};
		return { colour, normal: leaning, light };
	}

	/** How much a stone keeps the light of the sky from the ground beside it. The picture has none at its edge. */
	#besideStone(at: Node<"vec3">): Node<"float"> {
		const under = vec2(at.x.add(this.#contactCorner.x), this.#contactCorner.y.sub(at.z)).div(
			CONTACT.size * CONTACT.spacing,
		);
		return (texture(this.#contact, under).level(int(0)) as unknown as Node<"vec4">).x;
	}

	/** Shares of the light of the sky, of the sun where it is too far away for shadows, and of `LEAF_LIGHT`, that get through. */
	#openTo(closed: Node<"float">, woods: Node<"float">, beside: Node<"float">): Node<"vec3"> {
		const lost = (by: { outside: number; woods: number }) =>
			closed.mul(mix(by.outside, by.woods, woods)).oneMinus();
		// Each keeps its share of what light the other leaves.
		const green = closed
			.mul(mix(float(LEAF_LIGHT.outside), float(1), woods))
			.max(woods.mul(LEAF_LIGHT.gaps));
		return vec3(lost(UNDER_LEAVES), lost(FAR_SHADE), green).mul(
			beside.mul(CONTACT_SHADE).oneMinus(),
		);
	}

	/** What a surface gives back of a share of `LEAF_LIGHT`, for an `emissiveNode`. Clouds take it away with the sun. */
	#leafLight(share: Node<"float">, at: Node<"vec3">): Node<"vec3"> {
		const sun = this.#light ? vertexStage(this.#light.clouds.sunlight(at)) : float(1);
		return diffuseColor.rgb.mul(vec3(...LEAF_LIGHT.colour).div(Math.PI)).mul(share.mul(sun));
	}

	/**
	 * Lights what stands on the ground at a place in the scene, beneath whatever leaves are
	 * over it. `open` is how much of that it has by itself, and `spread` the share of the sky's that
	 * it has wherever it is. It is worked out for each vertex.
	 */
	lightUnder(
		material: MeshLambertNodeMaterial,
		at: Node<"vec3">,
		{ open = float(1), spread = 0 }: { open?: Node<"float">; spread?: number } = {},
	): void {
		const found = this.#above(at);
		const shares = varying(vec2(found.x.mul(1 - spread).add(spread), found.z).mul(open));
		material.aoNode = shares.x;
		material.emissiveNode = this.#leafLight(shares.y, at);
	}

	#above(at: Node<"vec3">): Node<"vec3"> {
		const local = vec2(at.x.add(this.#corner.x), this.#corner.y.sub(at.z));
		const square = local.div(this.#spacing).add(0.5).div(WINDOW);
		const around = this.#windowAtLayer(square, 1);
		// The picture says nothing of what is beyond its edge, where some plants are.
		const edge = abs(square.sub(0.5));
		const inside = smoothstep(0.5, 0.42, edge.x.max(edge.y));
		const closed = around.y.mul(this.#strength).mul(inside);
		return this.#openTo(closed, around.w, this.#besideStone(at));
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
				mix(
					select(isSandstone, SANDSTONE, BLUESTONE),
					BLUESTONE_SPOT,
					// The spots are small, and weather and lichen have blurred them.
					middle.w.mul(0.08).add(fine.w.mul(0.16)),
				),
				BLUESTONE_LICHEN,
				smoothstep(-0.06, 0.16, coarse.x.sub(MIDDLE).add(middle.x.sub(MIDDLE))).mul(0.24),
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
			return face.mul(mix(vec3(1), vec3(0.6, 0.64, 0.54), foot));
		})();
		const leaning = normal.add(lean).normalize();
		const light = (material: MeshLambertNodeMaterial) => {
			material.normalNode = transformNormalToView(leaning).normalize();
			material.colorNode = colour;
		};
		return { colour, normal: leaning, light };
	}
}
