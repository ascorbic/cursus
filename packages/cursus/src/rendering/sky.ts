import {
	BackSide,
	CustomBlending,
	DataTexture,
	DataUtils,
	HalfFloatType,
	LinearFilter,
	Mesh,
	type Node,
	NodeMaterial,
	OneFactor,
	OneMinusSrcAlphaFactor,
	type PerspectiveCamera,
	RGBAFormat,
	SphereGeometry,
	Vector3,
	type WebGPURenderer,
} from "three/webgpu";
import {
	exp,
	float,
	Fn,
	If,
	interleavedGradientNoise,
	mix,
	normalize,
	output,
	positionGeometry,
	positionWorld,
	renderGroup,
	screenCoordinate,
	smoothstep,
	sqrt,
	step,
	texture,
	uniform,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import { CLOUD_LAYER, type CloudCover } from "./cloud-field.ts";
import { CloudPicture, type CloudTier } from "./cloud-picture.ts";
import { type Daylight, DAYLIGHT } from "./daylight.ts";
import type { DetailLevel } from "./detail-tiers.ts";
import { DRAW_ORDER } from "./draw-order.ts";
import { HAZE, throughHaze } from "./haze.ts";
import { buildSkyTable, SKY_TABLE } from "./sky-colours.ts";

/** Clouds with volume for each level. With detail off there is a flat layer of them. */
export const CLOUD_TIERS: Readonly<Record<Exclude<DetailLevel, "off">, CloudTier>> = {
	low: { pixels: 768, strips: 16, steps: 58 },
	high: { pixels: 1408, strips: 16, steps: 116 },
};

/** Sine of the elevation below which the sky has one colour, which haze has too, so that no line shows. */
const HORIZON = 0.015;

/** Light inside a cloud, which comes from all round. */
const MIST = [0.78, 0.84, 0.92] as const;

/** How the light of the thinnest haze differs from that of the thickest. */
const THIN = vec3(-0.22, -0.08, 0.05);

const shares = (light: readonly number[], by: number) =>
	light.map((each) => each * by) as unknown as readonly [number, number, number];

export interface SkyOptions {
	light: Daylight;
	/** How much cloud there is. The default is `fair`. */
	cover?: CloudCover;
	/** Density of haze per metre near the ground, or 0 for none. The default is `HAZE.density`. */
	haze?: number;
}

/**
 * The sky, its clouds, and the haze that far land fades into, all for where `Daylight` has
 * the sun. Add `object` to the scene, and give the scene `haze` as its `fogNode`. Then call
 * `blow` and `update` in every frame, after the terrain's own update and before drawing.
 */
export class Sky {
	readonly object: Mesh;
	/** Clouds in front of the land, for a viewer who is as high as they are. It is part of `object`. */
	readonly #veil: Mesh;
	readonly #veiled = uniform(0);
	/** How deep in a cloud the viewer is, 0 to 1. */
	readonly #mist = uniform(0);
	/** For the scene's `fogNode`. */
	readonly haze: Node<"vec4">;
	/** Seconds for which the wind has blown. Clouds are in the same places at the same time. */
	seconds = 0;
	readonly #light: Daylight;
	/** Where the viewer is in the scene: three.js's own is the sun's while shadows are drawn. */
	readonly #viewer = uniform(new Vector3()).setGroup(renderGroup);
	readonly #density = uniform(0).setGroup(renderGroup);
	readonly #table: DataTexture;
	readonly #sun = new Vector3();
	readonly #picture: CloudPicture;
	#level: DetailLevel | undefined;

	constructor({ light, cover = "fair", haze = HAZE.density }: SkyOptions) {
		this.#light = light;
		light.clouds.cover = cover;
		this.#density.value = haze;
		const { around, up } = SKY_TABLE;
		const data = new Uint16Array(around * up * 4);
		this.#table = new DataTexture(data, around, up, RGBAFormat, HalfFloatType);
		this.#table.minFilter = this.#table.magFilter = LinearFilter;
		const { colour, strength } = DAYLIGHT.sun;
		this.#picture = new CloudPicture(light.clouds, {
			towardsSun: light.towardsSun,
			sun: shares(colour, strength / Math.PI),
			sky: shares(DAYLIGHT.sky, 0.34),
			land: shares([1, 1.03, 1.2], 0.3),
		});
		this.#followSun();

		this.haze = Fn(() => {
			const seen = output.toVar();
			const from = positionWorld.sub(this.#viewer).toVar();
			const away = from.length().toVar();
			// What is close is most of what there is to draw, leaf upon leaf, and has none to work out.
			If(away.greaterThan(HAZE.from), () => {
				const left = throughHaze(this.#density, from, away, this.#viewer.y);
				// A little of it is bluer than a great deal, which has the colour of the horizon.
				const light = this.horizon(from).mul(left.mul(THIN).add(1));
				seen.rgb.assign(mix(light, seen.rgb, left));
			});
			return seen;
		})();

		const material = new NodeMaterial();
		material.name = "sky";
		material.side = BackSide;
		material.fog = false;
		material.depthWrite = false;
		this.object = new Mesh(new SphereGeometry(1, 48, 24), material);
		this.object.name = "sky";
		this.object.frustumCulled = false;
		this.object.renderOrder = DRAW_ORDER.sky;
		const veil = new NodeMaterial();
		veil.name = "clouds in front";
		veil.side = BackSide;
		veil.fog = false;
		veil.transparent = true;
		veil.depthTest = veil.depthWrite = false;
		veil.blending = CustomBlending;
		veil.blendSrc = OneFactor;
		veil.blendDst = OneMinusSrcAlphaFactor;
		this.#veil = new Mesh(this.object.geometry, veil);
		this.#veil.name = "clouds in front";
		this.#veil.frustumCulled = false;
		// After everything, water too.
		this.#veil.renderOrder = 3e6;
		this.#veil.visible = false;
		this.object.add(this.#veil);
		this.setLevel("off");
	}

	/** How much cloud there is. */
	get cover(): CloudCover {
		return this.#light.clouds.cover;
	}

	set cover(cover: CloudCover) {
		this.#light.clouds.cover = cover;
		this.#picture.refresh();
	}

	/** Draws clouds as is right for a level of detail. The sky's material is compiled again. */
	setLevel(level: DetailLevel): void {
		if (level === this.#level) return;
		const flat = level === "off";
		const was = this.#level;
		this.#level = level;
		this.#picture.setTier(flat ? undefined : CLOUD_TIERS[level]);
		if (was !== undefined && flat === (was === "off")) return;
		const material = this.object.material as NodeMaterial;
		material.fragmentNode = this.#seen(flat);
		material.needsUpdate = true;
		const veil = this.#veil.material as NodeMaterial;
		const direction = normalize(varying(positionGeometry));
		const clouds = flat ? this.#flat(direction) : this.#picture.towards(direction);
		veil.fragmentNode = mix(clouds, vec4(...MIST, 1), this.#mist);
		veil.needsUpdate = true;
	}

	/** Lets the wind blow for some seconds. */
	blow(seconds: number): void {
		this.seconds += seconds;
	}

	/**
	 * Draws the next part of the clouds, and puts their shadows where they belong. `origin` is
	 * the terrain, which says where the scene's origin is.
	 */
	update(
		renderer: WebGPURenderer,
		camera: PerspectiveCamera,
		origin: { originEast: number; originNorth: number },
	): void {
		this.#followSun();
		const { x, y, z } = camera.position;
		this.#viewer.value.copy(camera.position);
		this.object.position.copy(camera.position);
		this.object.scale.setScalar(camera.far * 0.9);
		const { originEast: east, originNorth: north } = origin;
		this.#light.clouds.update(this.seconds, { east, north });
		const viewer = { easting: east + x, northing: north - z, height: y };
		this.#picture.update(renderer, viewer, this.seconds);
		const among = this.#level === "off" ? y > CLOUD_LAYER.base : this.#picture.among;
		this.#veil.visible = among;
		this.#veiled.value = among ? 1 : 0;
		this.#mist.value = among ? 0.97 * this.#light.clouds.insideAt(this.seconds, viewer) : 0;
	}

	/** Colour of the sky at the horizon below or above a direction, which far land fades into. */
	horizon(direction: Node<"vec3">): Node<"vec3"> {
		return this.#clear(direction, float(HORIZON));
	}

	/** Colour of the sky in a direction as if there were no clouds, for what reflects it. */
	without(direction: Node<"vec3">): Node<"vec3"> {
		return this.#clear(direction, direction.y.max(HORIZON));
	}

	/** The sky in a direction, with its clouds: as a flat layer where detail is off. */
	reflected(direction: Node<"vec3">, flat: boolean): Node<"vec3"> {
		const clouds = flat ? this.#flat(direction) : this.#picture.towards(direction);
		return this.without(direction).mul(clouds.a.oneMinus()).add(clouds.rgb);
	}

	/** A clear sky's colour in a direction, at the sine of an elevation. */
	#clear(direction: Node<"vec3">, up: Node<"float">): Node<"vec3"> {
		const sun = this.#light.towardsSun;
		const apart = direction.xz
			.dot(sun.xz)
			.div(direction.xz.length().mul(sun.xz.length()).max(1e-5));
		const place = vec2(sqrt(apart.oneMinus().div(2).max(0)), sqrt(up));
		// The first and last of its samples are at the edges of the table.
		const { around, up: rows } = SKY_TABLE;
		const size = vec2(around, rows);
		const at = place.mul(size.sub(1)).add(0.5).div(size);
		return texture(this.#table, at).level(float(0)).rgb;
	}

	/** All that is seen of the sky, with clouds from their picture or as a flat layer. */
	#seen(flat: boolean): Node<"vec4"> {
		const direction = normalize(varying(positionGeometry));
		const up = direction.y.max(HORIZON);
		const sun = this.#light.towardsSun;
		const facing = direction.dot(sun).max(0);
		// Glare, which whitens the sky more and more towards the sun, and the sun itself.
		// Its wide part has less red, as that would make the blue around it look mauve.
		const wide = vec3(0.3, 0.6, 0.42).mul(facing.pow(90));
		const glare = vec3(2.2, 2.08, 1.8).mul(facing.pow(900)).add(wide);
		const disc = smoothstep(0.99993, 0.99997, facing).mul(40);
		const above = smoothstep(-0.01, 0.03, direction.y);
		const clear = this.#clear(direction, up).add(glare.mul(above));
		const all = flat ? this.#flat(direction) : this.#picture.towards(direction);
		// What is in front of the land is drawn after it.
		const clouds = all.mul(this.#veiled.oneMinus());
		const left = clouds.a.oneMinus();
		// Cloud that lets some light through still hides the shape of the sun.
		const seen = clear
			.add(disc.mul(left.pow(4)))
			.mul(left)
			.add(clouds.rgb);
		// Less than a step of the display's, so that there are no bands in what changes so slowly.
		const grain = interleavedGradientNoise(screenCoordinate.xy).sub(0.5).mul(0.014);
		return vec4(seen.mul(grain.add(1)), 1);
	}

	/** Clouds as a layer without thickness, as light and as how much it hides. */
	#flat(direction: Node<"vec3">): Node<"vec4"> {
		const over = float(CLOUD_LAYER.base).sub(this.#viewer.y);
		// Up to it from below, or down to it from above.
		const ahead = step(0, over.mul(direction.y));
		const away = over.abs().max(1).div(direction.y.abs().max(0.005));
		const at = this.#viewer.xz.add(direction.xz.mul(away));
		const clouds = this.#light.clouds;
		const look = (metres: Node<"vec2">, times = 1) =>
			texture(clouds.texture, clouds.place(at.add(metres)).mul(times)).level(float(0)).r;
		const whole = look(vec2(0)).toVar();
		// The same clouds, much smaller, break up the edges of the large ones and pile up on them.
		const lumps = look(vec2(0), 11).sub(0.25).mul(0.45);
		const thick = whole.add(lumps.mul(smoothstep(0, 0.12, whole))).toVar();
		const { colour, strength } = DAYLIGHT.sun;
		// What rises towards the sun is bright and what is behind that is in its shade, as with anything round.
		const sun = this.#light.towardsSun;
		const rises = thick.sub(look(sun.xz.normalize().mul(330)).add(lumps));
		const facing = rises.mul(2.6).add(0.62).sub(whole.mul(0.55)).clamp();
		const lit = mix(
			vec3(...shares([1, 1.05, 1.16], 0.78)),
			vec3(...shares(colour, (strength / Math.PI) * 0.78)),
			facing,
		);
		const hidden = smoothstep(0.02, 0.42, thick)
			.mul(0.92)
			.mul(exp(away.div(-17_000)))
			.mul(smoothstep(0.01, 0.04, direction.y.abs()))
			.mul(over.abs().div(150).clamp())
			.mul(ahead);
		return vec4(lit, 1).mul(hidden);
	}

	#followSun(): void {
		const sun = this.#light.towardsSun.value;
		if (this.#sun.distanceToSquared(sun) < 1e-6) return;
		this.#sun.copy(sun);
		const table = buildSkyTable(sun.y);
		const data = this.#table.image.data as unknown as Uint16Array;
		for (const [n, each] of table.entries()) data[n] = DataUtils.toHalfFloat(each);
		this.#table.needsUpdate = true;
		this.#picture.refresh();
	}

	dispose(): void {
		this.#table.dispose();
		this.#picture.dispose();
		this.object.geometry.dispose();
		(this.object.material as NodeMaterial).dispose();
	}
}
