import {
	Data3DTexture,
	DataTexture,
	HalfFloatType,
	LinearFilter,
	type Node,
	NodeMaterial,
	QuadMesh,
	RedFormat,
	RenderTarget,
	RepeatWrapping,
	type Texture,
	Vector2,
	Vector3,
	type WebGPURenderer,
} from "three/webgpu";
import {
	Break,
	exp,
	float,
	Fn,
	If,
	interleavedGradientNoise,
	Loop,
	mix,
	normalize,
	screenCoordinate,
	smoothstep,
	texture,
	texture3D,
	uniform,
	uv,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import { BILLOWS, buildBillows, CLOUD_LAYER } from "./cloud-field.ts";
import { type CloudShade, driftAfter } from "./cloud-shade.ts";

/** How clouds are drawn: into a picture of the whole sky, a strip at a time. */
export interface CloudTier {
	/** Pixels along a side of the picture. */
	pixels: number;
	/** Parts that it is drawn in, each a whole number of pixels wide. */
	strips: number;
	/** Places along each ray at which the clouds are looked at. */
	steps: number;
}

/**
 * Frames to each strip. Going to draw anywhere else holds up the GPU by some 2 ms, however
 * little is drawn there, so it is better done seldom.
 */
const EVERY = 4;

/** Where the viewer is: metres east and north, as the clouds have them, and above datum. */
export interface SkyViewer {
	easting: number;
	northing: number;
	height: number;
}

/** Height in the clouds that their picture is moved by, as the viewer and the wind move. */
const MIDDLE = CLOUD_LAYER.base + 200;
/** Metres moved since a picture was made beyond which a new one is drawn all at once. */
const JUMP = 700;
/** Metres below the bases over which a viewer who flies up to them loses sight of the clouds. */
const LEAVING = 150;
/** Metres over which clouds fade into the haze, and beyond which none are looked for. */
const FADES = 17_000;
const FURTHEST = 60_000;

/**
 * Where in the picture a direction is, of any length. The half of an octahedron above the
 * horizon is opened out into a square, which needs no angles, and is as sharp all over.
 */
function pictured(direction: Node<"vec3">): Node<"vec2"> {
	const { x, y, z } = direction;
	const flat = direction.xz.div(x.abs().add(y.max(0)).add(z.abs()));
	return vec2(flat.x.add(flat.y), flat.x.sub(flat.y)).mul(0.5).add(0.5);
}

/** The direction of a place in the picture, as a unit vector. */
function directed(place: Node<"vec2">): Node<"vec3"> {
	const x = place.x.add(place.y).sub(1);
	const z = place.x.sub(place.y);
	return normalize(vec3(x, float(1).sub(x.abs()).sub(z.abs()), z));
}

/**
 * How far a place among the clouds has moved against the viewer since a picture of it was
 * made, in the scene's axes: what to add to where it is seen now to have where it was then.
 */
export function movedSince(
	then: SkyViewer & { seconds: number },
	now: SkyViewer & { seconds: number },
	to = new Vector3(),
): Vector3 {
	const [east, north] = driftAfter(now.seconds - then.seconds);
	return to.set(
		now.easting - then.easting - east,
		now.height - then.height,
		-(now.northing - then.northing - north),
	);
}

/** What lights the clouds, in the units of `DAYLIGHT`. */
export interface CloudLight {
	/** Unit vector towards the sun. */
	towardsSun: Node<"vec3">;
	sun: readonly [number, number, number];
	/** Of the sky from above, and off the land from below. */
	sky: readonly [number, number, number];
	land: readonly [number, number, number];
}

/** One picture of the clouds all round, and when and from where it was made. */
interface Picture {
	target: RenderTarget;
	from: SkyViewer & { seconds: number };
}

/**
 * Clouds with volume, at a small cost that is the same in every frame. They are far away and
 * move slowly, so they are not drawn afresh for each view: rays are marched into a picture of
 * the whole sky, in which a narrow strip is done in every few frames. What is seen is a blend from the last
 * picture to the one after it, each moved along with the wind and against the viewer, so
 * nothing jumps when a new one is ready, and there is no grain.
 */
export class CloudPicture {
	readonly #clouds: CloudShade;
	readonly #light: CloudLight;
	readonly #billows: Data3DTexture;
	readonly #empty: DataTexture;
	readonly #quad = new QuadMesh(new NodeMaterial());
	readonly #onto = new Vector2();
	/** The one before, the one taking its place, and the one that is being drawn. */
	#pictures: Picture[] = [];
	#strip: RenderTarget | undefined;
	#tier: CloudTier | undefined;
	#done = 0;
	/** Frames since the last strip. */
	#waited = 0;
	#fresh = true;

	/** Of the picture being drawn: see `#march`. */
	readonly #column = uniform(0);
	readonly #height = uniform(0);
	readonly #shift = uniform(new Vector2());
	readonly #rise = uniform(0);
	readonly #turn = uniform(0);

	/** Of what is seen. */
	readonly #shown;
	readonly #moved = [uniform(new Vector3()), uniform(new Vector3())] as const;
	readonly #blend = uniform(0);
	readonly #over = uniform(0);
	readonly #beneath = uniform(1);

	constructor(clouds: CloudShade, light: CloudLight) {
		this.#clouds = clouds;
		this.#light = light;
		const { samples } = BILLOWS;
		const billows = new Data3DTexture(buildBillows(), samples, samples, samples);
		billows.format = RedFormat;
		billows.wrapS = billows.wrapT = billows.wrapR = RepeatWrapping;
		billows.minFilter = billows.magFilter = LinearFilter;
		billows.unpackAlignment = 1;
		billows.needsUpdate = true;
		this.#billows = billows;
		this.#empty = new DataTexture(new Uint8Array(4), 1, 1);
		this.#empty.needsUpdate = true;
		this.#shown = [texture(this.#empty), texture(this.#empty)] as const;
	}

	/** Changes how the clouds are drawn, or stops drawing them. */
	setTier(tier: CloudTier | undefined): void {
		if (tier === this.#tier) return;
		this.#release();
		this.#tier = tier;
		if (!tier) return;
		const { pixels, strips, steps } = tier;
		const options = { type: HalfFloatType, depthBuffer: false } as const;
		this.#strip = new RenderTarget(pixels / strips, pixels, options);
		this.#pictures = Array.from({ length: 3 }, () => {
			const target = new RenderTarget(pixels, pixels, options);
			return { target, from: { easting: 0, northing: 0, height: 0, seconds: 0 } };
		});
		const material = new NodeMaterial();
		material.name = "clouds";
		material.fog = false;
		material.depthTest = material.depthWrite = false;
		material.fragmentNode = this.#march(steps, 1 / strips);
		this.#quad.material = material;
		this.#fresh = true;
	}

	/** Draws the next strip, and says how what there is has moved. */
	update(renderer: WebGPURenderer, viewer: SkyViewer, seconds: number): void {
		const tier = this.#tier;
		if (!tier) return;
		const now = { ...viewer, seconds };
		const last = this.#pictures[1]!;
		if (this.#fresh || movedSince(last.from, now).length() > JUMP) {
			this.#fresh = false;
			// Twice, so that there are two to blend.
			for (let n = 0; n < 2; n++) this.#drawStrips(renderer, now, tier.strips);
			this.#waited = 0;
		} else if (++this.#waited === EVERY) {
			this.#waited = 0;
			this.#drawStrips(renderer, now, 1);
		}
		for (const n of [0, 1] as const) {
			this.#shown[n].value = this.#pictures[n]!.target.texture;
			movedSince(this.#pictures[n]!.from, now, this.#moved[n].value);
		}
		this.#blend.value = (this.#done + this.#waited / EVERY) / tier.strips;
		this.#over.value = Math.max(50, MIDDLE - viewer.height);
		this.#beneath.value = Math.min(1, Math.max(0, (CLOUD_LAYER.base - viewer.height) / LEAVING));
	}

	/** Has the next picture be drawn all at once, when what is in it has changed. */
	refresh(): void {
		this.#fresh = true;
	}

	/** What is seen in a direction: light from the clouds, and how much they hide of what is behind. */
	towards(direction: Node<"vec3">): Node<"vec4"> {
		const [before, after] = [0, 1].map((n) => {
			const moved = this.#moved[n]!;
			const was = direction.mul(this.#over).add(moved.mul(direction.y));
			return this.#shown[n]!.sample(pictured(was)).level(float(0));
		});
		// The picture ends at the horizon.
		const above = smoothstep(0.002, 0.025, direction.y);
		return mix(before!, after!, this.#blend).mul(this.#beneath).mul(above);
	}

	#drawStrips(renderer: WebGPURenderer, now: SkyViewer & { seconds: number }, count: number): void {
		const { strips, pixels } = this.#tier!;
		const target = renderer.getRenderTarget();
		const clear = renderer.autoClear;
		renderer.autoClear = true;
		if (count === strips) this.#done = 0;
		for (let n = 0; n < count; n++) {
			const picture = this.#pictures[2]!;
			if (this.#done === 0) {
				Object.assign(picture.from, now);
				this.#height.value = now.height;
				this.#clouds.shiftAt(now.seconds, now.easting, now.northing, this.#shift.value);
				// Billows rise slowly through a cloud, so that it changes as it goes.
				this.#rise.value = (now.seconds * 1.2) % BILLOWS.across;
				this.#turn.value = (this.#turn.value + 1) % 64;
			}
			this.#column.value = this.#done / strips;
			renderer.setRenderTarget(this.#strip!);
			this.#quad.render(renderer);
			this.#onto.set((this.#done * pixels) / strips, 0);
			renderer.copyTextureToTexture(this.#strip!.texture, picture.target.texture, null, this.#onto);
			if (++this.#done === strips) {
				this.#done = 0;
				this.#pictures.push(this.#pictures.shift()!);
			}
		}
		renderer.setRenderTarget(target);
		renderer.autoClear = clear;
	}

	/** Light from the clouds along the ray of each pixel of a strip. */
	#march(steps: number, width: number): Node<"vec4"> {
		const { base, depth, across } = CLOUD_LAYER;
		const field = this.#clouds.texture;
		const { towardsSun, sun, sky, land } = this.#light;
		/** Where a place is in the field, by its metres from the viewer. */
		const place = (at: Node<"vec2">) => at.mul(vec2(1, -1)).div(across).add(this.#shift);
		const thickness = (at: Node<"vec2">) => texture(field, at).level(float(0)).r;
		// A whole number of times across the field, so that there is no seam where that repeats.
		const times = Math.round(across / BILLOWS.across);

		return Fn(() => {
			const own = uv();
			const direction = directed(vec2(own.x.mul(width).add(this.#column), own.y)).toVar();
			const up = direction.y.max(0.005);
			const near = float(base).sub(this.#height).max(0).div(up).toVar();
			const far = float(base + depth)
				.sub(this.#height)
				.div(up)
				.min(near.add(10_000));
			const stride = far.sub(near).div(steps).toVar();
			const light = vec3(0).toVar();
			const left = float(1).toVar();
			/** Metres to what is seen of the clouds, weighted by how much. */
			const seenAt = float(0).toVar();
			// Rays start at slightly different places, which hides the steps.
			const start = interleavedGradientNoise(screenCoordinate.xy.add(this.#turn.mul(5.588238)))
				.mul(0.2)
				.toVar();
			const facing = direction.dot(towardsSun);
			// Brighter around the sun, where light comes through the edges.
			const towards = facing.max(0).pow(6).mul(0.5).add(0.9).toVar();

			If(near.lessThan(FURTHEST), () => {
				Loop(steps, ({ i }) => {
					const away = near.add(stride.mul(float(i).add(start)));
					const height = this.#height.add(away.mul(up)).sub(base).div(depth).toVar();
					const at = place(direction.xz.mul(away)).toVar();
					const thick = thickness(at).toVar();
					If(thick.greaterThan(height), () => {
						const inside = vec3(
							at.x.mul(times),
							height.mul(depth).sub(this.#rise).div(BILLOWS.across),
							at.y.mul(times),
						);
						const billow = (by: number) =>
							texture3D(this.#billows, inside.mul(by)).level(float(0)).r;
						const lumps = billow(1).mul(0.72).add(billow(3).mul(0.28)).toVar();
						// Creases are cut into the tops and sides, and the base is left flat.
						const top = thick.sub(lumps.oneMinus().mul(0.38)).sub(height);
						const dense = smoothstep(0, 0.09, top)
							.mul(smoothstep(0, 0.05, height.add(lumps.mul(0.03))))
							.toVar();
						If(dense.greaterThan(0.01), () => {
							// How much cloud is between here and the sun.
							const over = float(0).toVar();
							for (const [metres, length] of [
								[50, 90],
								[160, 150],
								[380, 300],
							] as const) {
								const beyond = thickness(at.add(place2(towardsSun.xz.mul(metres))));
								const above = height.add(towardsSun.y.mul(metres / depth));
								over.addAssign(
									beyond
										.sub(0.08)
										.sub(above)
										.mul(depth / 90)
										.clamp()
										.mul(length),
								);
							}
							const sunlit = exp(over.mul(-0.011))
								.mul(0.82)
								.add(exp(over.mul(-0.002)).mul(0.1));
							const shade = mix(vec3(...land), vec3(...sky), height.mul(1.3).add(0.35).clamp())
								// Creases are darker,
								.mul(lumps.mul(0.5).add(0.75))
								// and so is what is beneath a great depth of cloud.
								.mul(thick.mul(-0.55).add(1.15));
							const own = vec3(...sun)
								.mul(sunlit)
								.mul(towards)
								.add(shade);
							const through = exp(dense.mul(stride).mul(-0.016));
							const share = left.mul(through.oneMinus()).toVar();
							light.addAssign(own.mul(share));
							seenAt.addAssign(away.mul(share));
							left.mulAssign(through);
						});
					});
					If(left.lessThan(0.02), () => {
						Break();
					});
				});
			});
			const hidden = left.oneMinus();
			const mean = seenAt.div(hidden.max(0.001));
			const clear = exp(mean.div(-FADES));
			return vec4(light, hidden).mul(clear);
		})();

		function place2(at: Node<"vec2">): Node<"vec2"> {
			return at.mul(vec2(1, -1)).div(across);
		}
	}

	#release(): void {
		for (const { target } of this.#pictures) target.dispose();
		this.#pictures = [];
		this.#strip?.dispose();
		this.#strip = undefined;
		if (this.#tier) (this.#quad.material as NodeMaterial).dispose();
		for (const shown of this.#shown) shown.value = this.#empty as Texture;
		this.#done = 0;
	}

	dispose(): void {
		this.setTier(undefined);
		this.#billows.dispose();
		this.#empty.dispose();
	}
}
