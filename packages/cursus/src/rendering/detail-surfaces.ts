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
	asin,
	atan,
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
import { CONTACT_SHADE, EDGE_SPAN, SURFACE_PICTURES } from "../streaming/ground-cover.ts";
import { TRACK_REACH, WHEEL_LINE, WHEELS } from "../streaming/tracks.ts";
import {
	LEVELS,
	MINI_ARROWS,
	SAWN,
	STROKE_KINDS,
	STROKE_PICTURE,
} from "../streaming/road-lines.ts";
import { SURFACE } from "../streaming/solid-mesh.ts";
import { YARD_FINER, YARD_SPAN } from "../streaming/yard-picture.ts";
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
/** Metres from the viewer at which tufts of rank grass in a pasture are all there, and are only a faint mottling. */
const TUFTS = { near: 12, far: 55 } as const;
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
/** What grows between the wheels of a track, where it is green. */
const TRACK_GRASS = colour(GROUND_COLOURS.grassland!.colour);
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
/** Leaves and shade beneath a crop that is in flower. */
const UNDER_FLOWERS = vec3(0.034, 0.05, 0.022);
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
const CUT_GRASS = colour("#6c743e");
const CUT_STRIP = 1.1;
/** Earth and grit beside a road, slabs and kerbs, and paint that has been driven over for years. */
const ROADSIDE = colour("#6c5f4e");
const GRIT = colour("#898174");
const EDGE_GRIT = colour("#716c62");
const PAVEMENT = colour("#7a7773");
const KERB = colour("#9b9992");
const PAINT = colour("#cbcac0");

/** Hard stone and earth that is trodden into a track, and grass that wheels go over now and then. */
const TRACK_STONE = colour("#827c6d");
/** Surfacing that is laid to slow traffic, and the bars across it, both worn. */
const RED_SURFACE = colour("#6b4139");
const YELLOW_PAINT = colour("#b8a063");
/** What `#lines` has for it in place of how much lighter a mend is, which is never as much. */
const RED_AS_TONE = 10;
const DRY_MUD = colour("#6f6659");
const TRODDEN_GRASS = colour("#7d7c5b");
/** Metres to which the wheel lines of a way through grass start to fade, and are gone. */
const REACHES = { ways: [70, 105] } as const;
/** Hard ground beside buildings: tarmac that nobody looks after, concrete, gravel, and blocks. */
const YARD_TARMAC = colour(GROUND_COLOURS.yard_tarmac!.colour);
const YARD_CONCRETE = colour(GROUND_COLOURS.yard_concrete!.colour);
const YARD_GRAVEL = colour(GROUND_COLOURS.yard_gravel!.colour);
const YARD_PAVING = colour(GROUND_COLOURS.yard_paving!.colour);
/** What it has along its edge, and how wide that is in metres. */
const YARD_EDGING = colour("#827e75");
const EDGING = 0.1;
/** Metres between the joints of concrete, and along and across a block. */
const SLAB = 4.25;
const BLOCK = [0.2125, 0.10625] as const;

/** Metres from the viewer at which painted lines start to fade, and are gone. */
const LINES_FADE = [75, 112] as const;
/** Metres across a kerb. */
const KERB_WIDTH = 0.13;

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
export const LEAF_LIGHT = { colour: [2.05, 2.3, 1.1], outside: 0.25, gaps: 0.7 } as const;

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
	/** Yards, drives and paths beside buildings, from `buildYardPicture`. */
	readonly #yards: DataTexture;
	readonly #hasYards = uniform(0);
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
	readonly #plants: { reach: number; density: number };
	readonly #pattern: DetailTier["pattern"];
	readonly #spacing: number;
	readonly #windowAt = new Vector2();
	#painted = false;
	#placed = false;

	constructor(options: {
		textureSize: number;
		anisotropy: number;
		range: number;
		/** Metres to the furthest plant of a crop, and share of them that there are. */
		plants: { reach: number; density: number };
		spacing: number;
		pattern: DetailTier["pattern"];
		light?: Daylight | undefined;
	}) {
		this.#light = options.light;
		this.#plants = options.plants;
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
		const finer = WINDOW * YARD_FINER;
		this.#yards = new DataTexture(new Uint8Array(finer * finer * 4), finer, finer);
		this.#yards.magFilter = this.#yards.minFilter = LinearFilter;
		this.#yards.needsUpdate = true;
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
		const yards = (WINDOW * YARD_FINER) ** 2 * 4;
		const windows = WINDOW * WINDOW * 4 * SURFACE_PICTURES + CONTACT.size ** 2 + strokes + yards;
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
		yards?: Uint8Array<ArrayBuffer>,
	): void {
		this.#hasYards.value = yards ? 1 : 0;
		if (yards) {
			this.#yards.image.data = yards;
			this.#yards.needsUpdate = true;
		}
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
		this.#yards.dispose();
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
		const rest = vec4(0).toVar();
		const pattern = {
			tall: whole.x,
			dry: whole.y,
			drift: whole.z,
			scraped: whole.w,
			other: rest.x,
			// Where it is not seen that they are tufts, they would only be spots.
			tufts: rest.y.mul(smoothstep(TUFTS.far, TUFTS.near, distance).mul(0.7).add(0.3)),
			sweep: rest.z,
			mown: rest.w,
		};
		const traits = { rough: found.x, chalky: found.y, flowers: found.z, crop: found.w };
		If(isThere, () => {
			const { rough, chalky, flowers, crop } = VERGE_TRAITS;
			found.assign(mix(found, vec4(rough, chalky, flowers, crop), verge));
			const made = patternOf(NODES, channels(close), channels(fine), channels(broad));
			whole.assign(vec4(made.tall, made.dry, made.drift, made.scraped));
			rest.assign(vec4(made.other, made.tufts, made.sweep, made.mown));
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
			/** How far it is a crop in flower. */
			flowering: found.w.mul(found.z).mul(much),
			colour(ground: Node<"vec3">, varies: Node<"float">): Node<"vec3"> {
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
					const way = abs(rows.add(pattern.sweep).div(SWATH).fract().sub(0.5)).mul(2);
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
					const made = vec3(
						...swardColour(NODES, plain, traits, pattern, steep, swath, varies),
					).mul(streaks);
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
	 * How much of a pixel is paint, how much is a joint or a crack, or the tar around a
	 * mend, how much lighter or darker it is for having been mended, and how much of it is
	 * kerb, or below 0 how much mud is on it. `place` is in metres from the window's first
	 * sample, `rough` is the same pushed about by noise, for what no machine laid, and `right` and
	 * `up` are how much that changes from one pixel to the next. Each stroke is
	 * averaged over what the pixel covers, across it and along it, so that lines
	 * fade into the road with distance and do not shimmer.
	 */
	#lines(
		place: Node<"vec2">,
		rough: Node<"vec2">,
		right: Node<"vec2">,
		up: Node<"vec2">,
		level: number,
	): Node<"vec4"> {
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
					const kind = look.w.div(4).floor().mod(8).toVar();
					const isLaid = kind
						.lessThan(STROKE_KINDS.kerb + 0.5)
						.or(kind.greaterThan(STROKE_KINDS.mini - 0.5))
						.or(
							abs(kind.sub(STROKE_KINDS.patch))
								.lessThan(0.5)
								.and(look.y.lessThan(SAWN + 0.005)),
						);
					const from = select(isLaid, place, rough).sub(ends.xy).toVar();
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
					const share = look.w.div(32).floor().div(100).toVar();
					const passed = (by: Node<"float">) => {
						const marks = look.x.add(by.mul(look.y)).toVar();
						return marks.floor().mul(share).add(marks.fract().min(share));
					};
					If(kind.lessThan(STROKE_KINDS.patch - 0.5), () => {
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
						found.addAssign(
							select(
								kind.lessThan(STROKE_KINDS.kerb - 0.5),
								vec4(much, 0, 0, 0),
								select(
									kind.lessThan(STROKE_KINDS.seam - 0.5),
									vec4(0, 0, 0, much),
									vec4(0, much.mul(share), 0, 0),
								),
							),
						);
					})
						.ElseIf(abs(kind.sub(STROKE_KINDS.mini)).lessThan(0.5), () => {
							const blur = wide.max(long).mul(0.5).toVar();
							const much = this.#mini(vec2(t.sub(half), aside), look, blur);
							found.x.addAssign(much.mul(smoothstep(2 * most, most, wide)));
						})
						.Else(() => {
							const middle = length.div(2);
							const beside = abs(vec2(t.sub(middle), aside)).toVar();
							// A pixel covers more of it along the view than across, and its edge is as soft as that.
							const blur = wide.min(long).mul(0.5).add(0.012).toVar();
							const inner = vec2(middle, half).sub(look.y);
							const corner = beside.sub(inner).toVar();
							const out = corner
								.max(0)
								.length()
								.add(corner.x.max(corner.y).min(0))
								.sub(look.y)
								.toVar();
							const inside = smoothstep(blur, blur.negate(), out);
							// Tar is brushed along the edge, and is too thin to see from far off.
							const tar = smoothstep(blur.add(0.01), blur.mul(0.5), abs(out))
								.mul(float(0.016).div(blur.add(0.006)).min(1))
								.mul(share);
							// What is on the road is thickest in the middle and peters out, by how far along it is too.
							const far = vec2(t.sub(middle).div(middle.add(half)), aside.div(half));
							const mud = far.dot(far).oneMinus().max(0).mul(share);
							found.addAssign(
								select(
									kind.lessThan(STROKE_KINDS.mud - 0.5),
									vec4(0, tar.mul(0.6), inside.mul(look.x), 0),
									select(
										kind.lessThan(STROKE_KINDS.mini),
										vec4(0, 0, 0, mud.negate()),
										vec4(0, 0, inside.mul(RED_AS_TONE), 0),
									),
								),
							);
						});
				});
			});
		});
		return vec4(found.xy.min(1), found.z, found.w.clamp(-1, 1));
	}

	/**
	 * How much of a pixel is the paint of a mini-roundabout: a disc, and three arrows round it
	 * that go clockwise. `from` is metres from its middle, to the east and to the south, so that
	 * angles grow that way. `look` is as `packStrokes` has it, and `blur` half of what the pixel covers.
	 */
	#mini(from: Node<"vec2">, look: Node<"vec4">, blur: Node<"float">): Node<"float"> {
		const { length, inside, half, head, wide } = MINI_ARROWS;
		const away = from.length().toVar();
		const within = (by: Node<"float">) => smoothstep(blur.negate(), blur, by);
		const disc = within(look.y.sub(away));
		/** To the middle of the arrows, and how far each goes along that. */
		const reach = look.z.sub(inside).toVar();
		const whole = asin(
			float(length / 2)
				.div(look.z)
				.min(1),
		)
			.mul(2)
			.mul(reach)
			.toVar();
		const third = reach.mul((2 * Math.PI) / 3);
		const turn = atan(from.y, from.x.add(1e-4)).div((2 * Math.PI) / 3);
		const along = turn.add(3).fract().mul(third).toVar();
		const left = whole.sub(along).toVar();
		const broad = select(left.lessThan(head), left.div(head).mul(wide), float(half)).toVar();
		const arrow = within(broad.sub(abs(away.sub(reach))))
			// What is thinner than a pixel covers only some of it.
			.mul(broad.div(blur).clamp())
			.mul(within(left))
			.mul(within(along));
		return disc.add(arrow).min(1);
	}

	/**
	 * How much of a pixel is hard ground beside a building, how far inside its edge that is in
	 * metres, and how much of it is concrete, gravel and blocks. `place` is in metres from the
	 * window's first sample.
	 */
	#yard(place: Node<"vec2">, inWindow: Node<"float">) {
		const samples = place.div(this.#spacing).mul(YARD_FINER).add(0.5);
		const found = (
			texture(this.#yards, samples.div(WINDOW * YARD_FINER)).level(
				int(0),
			) as unknown as Node<"vec4">
		).toVar();
		const inside = found.x
			.sub(0.5)
			.mul(2 * YARD_SPAN)
			.toVar();
		const blur = positionView.length().mul(0.0012).add(0.012);
		const much = smoothstep(blur.negate(), blur, inside).mul(this.#hasYards).mul(inWindow).toVar();
		// Where two sorts meet there is a line between them.
		const sort = (share: Node<"float">) => smoothstep(0.42, 0.58, share).toVar();
		return { much, inside, concrete: sort(found.y), gravel: sort(found.z), paving: sort(found.w) };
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
			separate: (blended: Node<"vec3">, varies: Node<"float">) => Node<"vec3">,
			noise?: GroundNoise,
		) => Node<"vec3">,
		normal: Node<"vec3">,
		own?: { shares: Node<"vec4">; sorts: Node<"vec4"> },
	): Surface {
		// What a deck has none of is a uniform and not a number. A sum of nothing but numbers can come
		// out of a shader's builder as a call that Firefox refuses, and the whole deck is then not drawn.
		const none = uniform(0);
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
			/**
			 * How far it is inside the square around the viewer. Nothing that is read from that counts
			 * beyond it, where the GPU goes on giving the last row, drawn out to the horizon.
			 */
			const inWindow = smoothstep(0.5, 0.42, edge.x.max(edge.y)).mul(this.#strength).toVar();
			const around = this.#windowAtLayer(square, 1).mul(inWindow).toVar();
			/** Share of the ground that vehicles run on, as tarmac is shared out at an edge. */
			const driven = (own?.shares.z ?? around.z).toVar();
			// A road has a clean edge, and a good one cleaner, where tracks and crops do not.
			const plain = this.#windowAtLayer(square, 2).mul(inWindow).toVar();
			const clean = smoothstep(0.1, 0.4, (own?.sorts ?? plain).x)
				.mul(0.8)
				.max(smoothstep(0.1, 0.4, driven).mul(0.65))
				.toVar();
			const ragged = noise.xy.mul(0.5).mul(near).mul(clean.oneMinus()).toVar();
			const at = square.add(ragged.div(this.#spacing * WINDOW)).toVar();
			// Beyond it all is turf, as far as this goes: what colour it has is for the picture to say.
			const shares = (
				own?.shares ?? mix(vec4(1, 0, 0, 0), this.#windowAtLayer(at, 0), inWindow)
			).toVar();

			const wayShare = shares.y.add(shares.z).toVar();
			const last = this.#windowAtLayer(square, 3).mul(inWindow).toVar();
			const verge = last.x;
			/** How much grass the nearest track has on it, and how far what it is made of is earth. */
			const grassy = (own ? none : last.y).toVar();
			const earthy = (own ? uniform(0.4) : plain.z).toVar();
			/** Metres from the line that a wheel takes along it, below 0 towards its middle. */
			const wheel = (own ? uniform(TRACK_REACH) : plain.y.mul(TRACK_REACH).sub(WHEELS)).toVar();
			const yard = own ? undefined : this.#yard(local, inWindow);
			const sward = own
				? undefined
				: this.#sward(normal, smoothstep(0.3, 0.6, wayShare).max(yard?.much ?? none), verge);
			/** Of the soil here, and where turf is scraped away, how much has the chalk showing. */
			const sorts = (own?.sorts ?? this.#windowAtLayer(at, 2).mul(inWindow)).toVar();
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
			/** A road goes on over whatever is beside it. */
			const yards = (yard ? select(onWay, float(0), yard.much) : none).toVar();
			const isYard = yards.greaterThan(0.5).toVar();
			const isTarmac = onWay.and(shares.z.greaterThanEqual(shares.y)).toVar();
			const isChalk = onWay.and(shares.z.lessThan(shares.y)).toVar();
			const isSoil = onWay.not().and(isYard.not()).and(shares.w.greaterThanEqual(shares.x)).toVar();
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
			/** How far what is tarmac here is for walking on, with a kerb along it. */
			const paved = own ? none : smoothstep(0.3, 0.6, offRoad.sub(beside)).toVar();
			/**
			 * Metres beyond the broken lip of the tarmac, which has crumbled back from its own line by
			 * up to a hand's width, and more where a track comes out.
			 */
			const lip = beside
				.add(
					noise.x
						.mul(0.15)
						.add(noise.y.mul(0.11))
						.add(0.06)
						.max(0)
						.mul(shares.y.mul(2).clamp().add(1))
						.mul(paved.oneMinus()),
				)
				.toVar();
			/** As far as a pixel goes across it. */
			const lipBlur = abs(dFdx(beside))
				.add(abs(dFdy(beside)))
				.mul(0.6)
				.add(0.007)
				.toVar();
			/** A good road is only cracked near its edges, and here and there. */
			const sound = repair
				.greaterThan(0.5)
				.and(offRoad.add(noise.y.mul(0.5)).lessThan(-0.55))
				.and(noise.w.lessThan(0.3));
			const closed = around.y;
			/** How far inside a wood it is. */
			const woods = around.w;
			const natural = shares.y.add(shares.z).oneMinus().clamp().toVar();
			/** How much of it is dead leaves: as `underCanopy` has it, or the floor of what is mapped as a wood. */
			const litter = smoothstep(CANOPY.litterFrom, CANOPY.litterTo, closed)
				.mul(CANOPY.litterMost)
				.mul(woods)
				.max(
					own
						? none
						: last.w.mul(noise.w.mul(0.3).add(0.72)).mul(closed.mul(0.75).add(0.35).min(1)),
				)
				.mul(natural)
				.mul(yards.mul(0.85).oneMinus())
				.toVar();
			const isLitter = onWay.not().and(isYard.not()).and(litter.greaterThan(0.35)).toVar();
			const underfoot = select(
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
			);
			const layer = (
				yard
					? select(isYard, select(yard.gravel.greaterThan(0.5), int(1), int(2)), underfoot)
					: underfoot
			).toVar();
			// A texture laid from above is drawn out on a bank, so a steep one has it from the side.
			const sideways = abs(normal.x).greaterThan(abs(normal.z)).toVar();
			const isBank = own
				? none.greaterThan(1)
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
				isYard,
				float(1),
				select(
					isLitter,
					smoothstep(0, 0.12, litter.sub(0.35)),
					smoothstep(soft.negate(), soft, over),
				),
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
				(blended, varies) => {
					const ground = blended.sub(ways.mul(spread)).div(spread.oneMinus()).max(blended.mul(0.5));
					return sward ? sward.colour(ground, varies) : ground;
				},
				sward?.noise,
			).toVar();
			// Beneath a row of trees there is long grass, whatever is sown beside it.
			const green = mix(
				shown,
				SHADED_GRASS,
				smoothstep(0.1, 0.6, closed).mul(woods.oneMinus()).mul(natural).mul(0.75),
			);
			// Broken tarmac and grit lie along the edge, as far as the grass has not closed over them, and
			// soil shows through further out. Both are in grains, and are nowhere the same width.
			const grain = noise.y.mul(0.34).add(noise.w.mul(0.16)).sub(light.mul(0.38)).toVar();
			const besideWheels = smoothstep(1.2, 0.6, offRoad)
				.mul(near)
				.mul(natural.sub(shares.y).clamp());
			const gritty = smoothstep(0.05, -0.05, beside.sub(mix(0.12, 0.03, good)).add(grain)).mul(
				besideWheels,
			);
			const worn = smoothstep(0.09, -0.09, beside.sub(mix(0.3, 0.13, good)).add(grain.mul(1.5)))
				.mul(besideWheels)
				.mul(0.75);
			// The strip along a road that is cut for drivers to see is paler, down to last year's stalks.
			const cut = smoothstep(CUT_STRIP + 0.3, CUT_STRIP - 0.2, offRoad.add(noise.y.mul(0.5)))
				.mul(smoothstep(0.1, 0.5, offRoad))
				.mul(natural)
				.mul(near);
			const grown = mix(green, mix(green, CUT_GRASS, 0.55), cut);
			// Little light comes down between the blades of tall grass to the ground that they stand on.
			const deep = sward ? sward.tall.mul(near).mul(cut.oneMinus()).mul(0.4).oneMinus() : float(1);
			// Two lines are worn through the grass of a way that has no surface of its own.
			const way = smoothstep(
				WHEEL_LINE + 0.14,
				WHEEL_LINE - 0.12,
				abs(wheel.add(noise.y.mul(0.16))),
			)
				.mul(shares.y.oneMinus().mul(shares.z.oneMinus()).clamp())
				.mul(grassy)
				.mul(noise.w.mul(0.9).add(noise.z.mul(0.5)).add(0.95).clamp())
				.mul(smoothstep(REACHES.ways[1], REACHES.ways[0], positionView.length()))
				.mul(inWindow);
			const rubbed = mix(grown, mix(TRODDEN_GRASS, TRACK_STONE, earthy.mul(0.7)), way.mul(0.8));
			const soiled = mix(rubbed, ROADSIDE.mul(light.mul(0.5).add(0.9)), worn);
			const picture = mix(soiled, EDGE_GRIT.mul(light.mul(1.3).add(0.95)), gritty.mul(0.85))
				.mul(deep)
				.toVar();

			if (yard) {
				const { concrete, gravel, paving, inside } = yard;
				const made = mix(
					mix(mix(YARD_TARMAC, YARD_CONCRETE, concrete), YARD_GRAVEL, gravel),
					YARD_PAVING,
					paving,
				);
				// Stained and mended, and greener in the corners that nobody uses.
				const stain = noise.w.mul(0.2).add(noise.z.mul(0.12)).add(1);
				const edging = smoothstep(EDGING + 0.02, EDGING - 0.01, inside)
					.mul(gravel.oneMinus())
					.mul(mix(float(0.3), float(1), paving.max(concrete.mul(0.5))))
					.mul(smoothstep(60, 25, positionView.length()));
				picture.assign(mix(picture, mix(made.mul(stain), YARD_EDGING, edging.mul(0.6)), yards));
			}

			const lined = smoothstep(LINES_FADE[1], LINES_FADE[0], positionView.length())
				.mul(inWindow)
				.toVar();
			const hasLines = isTarmac.and(lined.greaterThan(0)).and(driven.greaterThan(0.45)).toVar();
			/** From `#lines`, faded with distance. */
			const painted = vec4(0).toVar();
			If(hasLines, () => {
				// What is straight on a plan has never been quite so on a road.
				const near = local.add(noise.xy.mul(0.012));
				const rough = local.add(noise.xy.mul(0.1)).add(noise.zw.mul(0.16));
				painted.assign(
					this.#lines(near, rough, right, up, own ? LEVELS.deck : LEVELS.ground).mul(lined),
				);
			});

			const close = vec3(0).toVar();
			const bump = float(0.42).toVar();
			const rutted = vec2(0).toVar();
			// Flints lie in patches, where the ground has worn down to them.
			const flinty = smoothstep(-0.12, 0.1, noise.w.add(noise.x.mul(0.3)))
				.mul(0.85)
				.add(0.15);
			// Further off there is nothing of it to see.
			If(amount.greaterThan(0), () => {
				If(isYard, () => {
					const { concrete, gravel, paving, inside } = yard ?? {
						concrete: none,
						gravel: none,
						paving: none,
						inside: none,
					};
					const pixel = abs(right).add(abs(up)).toVar();
					/** How much of a pixel is a joint between things this far apart. */
					const joint = (at: Node<"float">, apart: number, wide: number, blur: Node<"float">) =>
						smoothstep(
							blur.add(wide),
							float(wide).mul(0.4),
							abs(at.div(apart).fract().sub(0.5)).sub(0.5).negate().mul(apart),
						).mul(smoothstep(apart * 0.5, apart * 0.12, blur));
					const slabs = joint(place.x, SLAB, 0.014, pixel.x)
						.max(joint(place.y, SLAB, 0.014, pixel.y))
						.mul(concrete);
					const row = place.y.div(BLOCK[1]).floor();
					const along = place.x.add(row.mul(BLOCK[0] / 2));
					const fine = smoothstep(0.05, 0.015, pixel.x.max(pixel.y)).toVar();
					const blocks = joint(along, BLOCK[0], 0.006, pixel.x)
						.max(joint(place.y, BLOCK[1], 0.006, pixel.y))
						.mul(fine)
						.mul(paving);
					const each = hash(along.div(BLOCK[0]).floor().add(row.mul(5120)).add(4096))
						.sub(0.5)
						.mul(0.34)
						.mul(fine)
						.mul(paving);
					const grain = mix(float(0.5), float(0.95), gravel).mul(paving.mul(0.4).oneMinus());
					const stones = mix(vec3(1), vec3(0.72, 0.72, 0.76), mark.mul(gravel).mul(0.6));
					// Weeds and moss come up at the edges and along the joints.
					const weeds = smoothstep(0.55, 0, inside.add(noise.y.mul(0.5)))
						.mul(smoothstep(-0.1, 0.35, noise.x.add(light)))
						.mul(0.4);
					close.assign(
						mix(
							picture
								.mul(light.mul(grain).add(1))
								.mul(stones)
								.mul(each.add(1))
								.mul(slabs.mul(0.5).oneMinus())
								.mul(blocks.mul(0.45).oneMinus()),
							SHADED_GRASS,
							weeds,
						),
					);
					bump.assign(mix(float(0.14), float(0.34), gravel));
				})
					.ElseIf(isLitter, () => {
						bump.assign(0.5);
						close.assign(picture);
					})
					.ElseIf(isChalk, () => {
						// Two ruts, worn smooth, where wheels go either side of the middle. They are wider, deeper
						// and wetter in some places than in others.
						const middle = (offset: Node<"vec2">) =>
							own
								? uniform(TRACK_REACH)
								: this.#windowAtLayer(square.add(offset.div(WINDOW)), 2).y.mul(TRACK_REACH);
						const out = wheel.add(noise.z.mul(0.12)).add(ragged.x.mul(0.3)).toVar();
						const wide = noise.w.mul(0.22).add(0.34).add(grassy.mul(-0.08)).toVar();
						const rut = smoothstep(wide, wide.mul(0.3), abs(out))
							.mul(smoothstep(TRACK_REACH * 0.99, TRACK_REACH * 0.9, wheel.add(WHEELS)))
							.toVar();
						const slope = vec2(
							middle(vec2(0.5, 0)).sub(middle(vec2(-0.5, 0))),
							middle(vec2(0, 0.5)).sub(middle(vec2(0, -0.5))),
						).div(this.#spacing);
						const deep = noise.z.mul(0.9).add(0.9).toVar();
						rutted.assign(
							slope
								.mul(smoothstep(0.45, 0, abs(out)))
								.mul(out)
								.mul(deep)
								.mul(-1.25)
								.mul(amount),
						);
						// From clean chalk, through what is stained by the soil, to trodden stone and earth.
						const stain = earthy
							.mul(0.85)
							.add(noise.w.mul(0.3))
							.add(ragged.y.mul(0.5))
							.add(rut.mul(0.3))
							.clamp();
						const made = mix(
							mix(CHALK, DAMP_CHALK, stain.mul(1.25).clamp()),
							TRACK_STONE,
							smoothstep(0.45, 1, stain),
						);
						// Water stands in the ruts, and what it leaves is dark and smooth.
						const wet = smoothstep(0.1, 0.9, noise.w.add(noise.z.mul(0.5)))
							.mul(smoothstep(0.35, 1, rut))
							.mul(earthy.mul(0.5).add(0.4))
							.toVar();
						const chalk = mix(
							made.mul(light.mul(wet.mul(-0.5).add(0.75)).add(1)),
							FLINT.mul(light.mul(0.9).add(1)),
							mark.mul(rut.mul(0.6).oneMinus()).mul(flinty).mul(earthy.mul(0.5).add(0.55)),
						).mul(mix(vec3(1), vec3(0.74, 0.7, 0.65), wet));
						// Grass creeps in from the sides, other than where wheels go.
						// It starts in the hollows between the rubble, so the grain of the chalk breaks it up.
						const creeping = smoothstep(
							0,
							0.12,
							shares.y
								.oneMinus()
								.mul(1.1)
								.add(noise.y.mul(0.5))
								.sub(light.mul(1.1))
								.sub(grassy.mul(-0.14).add(0.38)),
						).mul(rut.oneMinus());
						// Down the middle it is never driven on. Between samples the distance can be as much as
						// 0.5 where the middle is, so all nearer than that has to be grass, or there would be a
						// bead of it at each sample on the middle. Where there is less, it is in tufts.
						const unused = smoothstep(
							0.06,
							-0.1,
							out
								.add(light.mul(0.35))
								.add(0.3)
								.add(noise.y.mul(0.35))
								.add(grassy.mul(-0.75).add(0.5)),
						);
						const tufted = unused.mul(smoothstep(0.15, 0.4, grassy));
						const turf = mix(UNUSED_GRASS, TRACK_GRASS, noise.w.mul(0.5).add(0.6).clamp())
							.mul(light.mul(0.8).add(0.95))
							.mul(noise.y.mul(0.3).add(1));
						const surface = mix(chalk, picture.mul(light.mul(0.8).add(0.95)), creeping.mul(0.8));
						close.assign(mix(picture, mix(surface, turf, tufted.mul(0.85)), isWay));
					})
					.ElseIf(isTarmac, () => {
						// Earth and grit gather at the sides, more where a road is not looked after, and lie
						// between the chippings before they cover them.
						const sides = mix(0.55, 0.24, good);
						const dusty = smoothstep(
							0.1,
							-0.16,
							offRoad.negate().div(sides).sub(0.45).add(noise.y.mul(1.1)).add(light.mul(0.9)),
						).mul(mix(0.45, 0.28, good));
						// Wheels polish two tracks in each lane, and what drips falls between them. Neither goes
						// on for long without a break.
						const wheels = smoothstep(0.17, 0.03, abs(around.x.sub(0.285)))
							.add(smoothstep(0.17, 0.03, abs(around.x.sub(0.7))))
							.mul(noise.w.mul(0.7).add(0.8).clamp());
						/** How far it is inside a mend, where nothing has cracked yet. */
						const mended = smoothstep(0.02, 0.06, abs(painted.z)).toVar();
						// Cracks only in places, and none in what has been laid since.
						const cracked = mark
							.mul(mix(smoothstep(-0.15, 0.2, noise.w), 0.7, good))
							.mul(mended.oneMinus());
						// Older tarmac is mottled with what has stained it, been rubbed off it, and dried on it.
						const tone = noise.w
							.mul(mix(0.17, 0.09, good))
							.add(noise.z.mul(mix(0.12, 0.06, good)))
							.add(noise.x.mul(noise.y).mul(0.2))
							.add(own ? none : wheels.mul(0.15).sub(0.07));
						const road = mix(tarmacs, mix(GRIT, ROADSIDE, noise.y.add(0.5).clamp()), dusty)
							.mul(light.mul(mix(0.95, 0.85, good).sub(mended.mul(0.2))).add(1))
							.mul(tone.add(1))
							.mul(cracked.mul(0.6).oneMinus())
							.toVar();
						const tarmac = vec3(road).toVar();
						if (!own) {
							const gutter = smoothstep(-0.16, 0, offRoad).mul(paved);
							const middle = KERB_WIDTH / 2;
							const kerb = smoothstep(0.02, -0.02, abs(offRoad.sub(middle)).sub(middle)).mul(paved);
							const walked = PAVEMENT.mul(light.mul(0.35).add(1)).mul(noise.w.mul(0.14).add(1));
							const slabs = smoothstep(-0.02, 0.02, offRoad.sub(KERB_WIDTH)).mul(paved);
							tarmac.assign(mix(road.mul(gutter.mul(0.25).oneMinus()), walked, slabs));
							tarmac.assign(mix(tarmac, KERB.mul(light.mul(0.3).add(1)), kerb));
						}
						bump.assign(mix(0.28, 0.25, good));
						// The lip is crumbled, and a little dark where it is broken off.
						const crumbled = lip.add(light.mul(0.045).mul(paved.oneMinus()));
						const top = smoothstep(lipBlur, lipBlur.negate(), crumbled).mul(near);
						const broken = smoothstep(0.05, 0.01, abs(lip.add(0.025))).mul(paved.oneMinus());
						const debris = picture.mul(light.mul(1.2).add(0.8));
						close.assign(mix(debris, tarmac.mul(broken.mul(0.22).oneMinus()), top));
					})
					.ElseIf(isSoil, () => {
						const earthy = picture.mul(light.mul(0.7).add(0.97));
						// Between the plants of a crop it is bare, and they stand in rows.
						const rows = sward
							? mix(
									float(0.55),
									smoothstep(0.35, 0.9, abs(sward.rows.div(DRILL).fract().sub(0.5)).mul(2)),
									sward.pixel.div(DRILL).mul(1.3).oneMinus().clamp(),
								)
							: uniform(0.55);
						const green = rows.mul(noise.y.mul(0.5).add(0.85)).mul(0.8);
						const flinted = mix(
							TILTH.mul(light.mul(1.1).add(0.98)),
							mix(FLINT, CHALK_BIT, smoothstep(-0.1, 0.25, light)),
							mark.mul(0.7),
						);
						const drilled = mix(flinted, SEEDLING.mul(light.mul(0.5).add(1)), green);
						// Beneath a thick crop hardly any light comes down to it.
						const sown = mix(flinted.mul(0.55), drilled, sward?.thin ?? none);
						const soil = sward
							? mix(earthy, ...this.#cropped(sward, { picture, sown, flinted, green, light }))
							: earthy;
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
			If(hasLines, () => {
				// Worn through to the chippings, more in some places than others.
				const left = smoothstep(-0.5, 0.15, noise.w.add(noise.y.mul(0.8)).sub(light.mul(1.6)))
					.mul(0.65)
					.add(0.22);
				const sides = smoothstep(lipBlur, lipBlur.negate(), lip);
				// No mend is as much lighter as this, so it is red surfacing.
				const red = painted.z
					.sub(0.3)
					.max(0)
					.div(RED_AS_TONE - 0.3)
					.clamp()
					.mul(sides)
					.toVar();
				ground.mulAssign(painted.z.min(0.2).mul(sides).mul(red.oneMinus()).add(1));
				ground.assign(
					mix(ground, RED_SURFACE.mul(light.mul(0.7).add(1)), red.mul(left.mul(0.5).add(0.5))),
				);
				// Tar has the look of a wet line, and a crack has dirt in it.
				const joint = smoothstep(-0.45, 0.1, noise.w.add(noise.x)).mul(0.3).add(0.5);
				ground.mulAssign(painted.y.mul(joint).mul(sides).oneMinus());
				// Mud is in clots, and what is thin is only between the chippings.
				const mud = smoothstep(
					0.3,
					0.5,
					painted.w.negate().sub(light.mul(0.75)).add(noise.y.mul(0.55)).add(noise.w.mul(0.3)),
				)
					.mul(painted.w.lessThan(-0.01).select(float(1), float(0)))
					.mul(sides);
				const dirt = mix(DRY_MUD, TRACK_STONE, noise.z.add(0.5).clamp()).mul(
					light.mul(0.6).add(0.9),
				);
				ground.assign(mix(ground, dirt, mud.mul(0.62)));
				ground.assign(
					mix(
						ground,
						mix(PAINT, YELLOW_PAINT, red),
						painted.x.mul(left).mul(mud.mul(0.6).oneMinus()),
					),
				);
				ground.assign(mix(ground, KERB.mul(light.mul(0.3).add(1)), painted.w.max(0)));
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

	/**
	 * The ground that a crop stands in, and how much of the ground there is that. Plants thin out with
	 * distance, and it takes on the colour of the crop as fast as they do. Were it slower there would be a
	 * ring of bare soil around the viewer.
	 */
	#cropped(
		sward: Record<"crop" | "thin" | "line" | "flowering", Node<"float">>,
		of: Record<"picture" | "sown" | "flinted", Node<"vec3">> &
			Record<"green" | "light", Node<"float">>,
	): [ground: Node<"vec3">, much: Node<"float">] {
		const { reach, density } = this.#plants;
		const left = positionView
			.length()
			.div(reach * 0.55)
			.oneMinus()
			.clamp();
		const standing = left.mul(left).mul(Math.sqrt(density));
		const covered = sward.thin.oneMinus().mul(standing.oneMinus());
		// Its rows still show faintly in it.
		const crop = of.picture.mul(of.light.mul(0.5).add(1)).mul(of.green.mul(0.4).add(0.8));
		const beneath = mix(of.sown, UNDER_FLOWERS.mul(of.light.mul(0.6).add(1)), sward.flowering);
		const ground = mix(mix(beneath, crop, covered), of.flinted.mul(0.9), sward.line);
		return [ground, sward.crop.mul(covered.max(sward.flowering).mul(0.2).add(0.8))];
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

	/** How much lighter or darker something laid by hand is at a place in the scene, up close and broadly. */
	worked(at: Node<"vec3">): { light: Node<"float">; broad: Node<"float"> } {
		const place = vec2(at.x.add(this.#wrapped.x), this.#wrapped.y.sub(at.z));
		return {
			light: this.#sample(place.div(DETAIL_SIZE), int(2)).x.sub(MIDDLE).mul(2),
			broad: this.#sample(place.div(NOISE_SIZE), int(NOISE_LAYER)).w.sub(MIDDLE).mul(2),
		};
	}

	#above(at: Node<"vec3">): Node<"vec3"> {
		const local = vec2(at.x.add(this.#corner.x), this.#corner.y.sub(at.z));
		const square = local.div(this.#spacing).add(0.5).div(WINDOW);
		// The picture says nothing of what is beyond its edge, where some plants are.
		const edge = abs(square.sub(0.5));
		const inside = smoothstep(0.5, 0.42, edge.x.max(edge.y)).mul(this.#strength);
		const around = this.#windowAtLayer(square, 1).mul(inside);
		return this.#openTo(around.y, around.w, this.#besideStone(at));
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
