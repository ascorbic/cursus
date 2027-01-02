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
	bool,
	Break,
	dot,
	exp,
	float,
	Fn,
	fract,
	If,
	Loop,
	mix,
	normalize,
	screenCoordinate,
	select,
	sign,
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
 * little is drawn there, so it is better done seldom. Up among the clouds they go by quickly.
 */
const EVERY = { below: 4, among: 1 } as const;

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
/** Metres below the bases at which a viewer starts to see clouds all round, and stops. */
const AMONG = { from: 100, until: 200 } as const;
/** Metres from a viewer among the clouds within which they thin out to mist. */
const MISTY = [40, 420] as const;
/** Metres over which clouds fade into the haze, and beyond which none are looked for. */
const FADES = 17_000;
const FURTHEST = 60_000;
/** Most of a picture that is kept from the one before, which takes the grain out of both. */
const KEPT = 0.6;
/** Share of the light that is left after a metre of cloud: its natural logarithm. */
const THICKENS = -0.03;

/** How much larger the broadest billows are than the others. It has to go into `BILLOWS.across`'s 27. */
const BROAD = 3;

/** Numbers of `startOf`: see "interleaved gradient noise". The last is the golden ratio's. */
const GRAIN = { x: 0.06711056, y: 0.00583715, by: 52.9829189, turn: 0.618034 } as const;

/**
 * How far into its first stride the ray of a pixel starts, 0 to 1. Neighbours start far apart,
 * and so does the same pixel from one picture to the next, so that strides never show as layers. The
 * streaks that there are in such numbers run another way in every other picture.
 */
export function startOf(x: number, y: number, turn: number): number {
	const part = (value: number) => value - Math.floor(value);
	const [a, b] = turn % 2 < 1 ? [x, y] : [y, -x];
	return part(GRAIN.by * part(GRAIN.x * a + GRAIN.y * b) + GRAIN.turn * turn);
}

const startAt = (pixel: Node<"vec2">, turn: Node<"float">): Node<"float"> =>
	fract(
		fract(
			dot(
				select(turn.mod(2).lessThan(1), pixel, vec2(pixel.y, pixel.x.negate())),
				vec2(GRAIN.x, GRAIN.y),
			),
		)
			.mul(GRAIN.by)
			.add(turn.mul(GRAIN.turn)),
	);

/**
 * Where in the picture a direction is, of any length. An octahedron around the viewer is
 * opened out into a square, which needs no angles, and is as sharp all over: the half of it above
 * the horizon, or the `whole` of it for a viewer who is up among the clouds.
 */
function pictured(direction: Node<"vec3">, whole: Node<"float">): Node<"vec2"> {
	const { x, y, z } = direction;
	const flat = direction.xz.div(x.abs().add(y.abs()).add(z.abs()));
	const level = direction.xz.div(x.abs().add(z.abs()).max(1e-6));
	const above = select(y.greaterThan(0), flat, level);
	const half = vec2(above.x.add(above.y), above.x.sub(above.y));
	const folded = vec2(flat.y.abs().oneMinus(), flat.x.abs().oneMinus()).mul(
		vec2(select(x.lessThan(0), -1, 1), select(z.lessThan(0), -1, 1)),
	);
	const all = select(y.greaterThan(0), flat, folded);
	return mix(half, all, whole).mul(0.5).add(0.5);
}

/** The direction of a place in the picture, as a unit vector. */
function directed(place: Node<"vec2">, whole: Node<"float">): Node<"vec3"> {
	const at = place.mul(2).sub(1);
	const half = vec2(at.x.add(at.y), at.x.sub(at.y)).mul(0.5);
	const up = float(1).sub(at.x.abs()).sub(at.y.abs());
	const under = up.negate().max(0);
	const all = vec3(at.x.sub(sign(at.x).mul(under)), up, at.y.sub(sign(at.y).mul(under)));
	const above = vec3(half.x, float(1).sub(half.x.abs()).sub(half.y.abs()), half.y);
	return normalize(mix(above, all, whole));
}

/** Metres up and down to what is seen of the clouds above and below a viewer, about. */
function offFrom(height: number): [up: number, down: number] {
	const among = height > CLOUD_LAYER.base;
	return [
		Math.max(among ? 250 : 50, MIDDLE + (among ? 300 : 0) - height),
		Math.max(250, height - MIDDLE),
	];
}

/** How a direction that is seen now was seen in an earlier picture. */
function earlier(direction: Node<"vec3">, off: Node<"vec2">, moved: Node<"vec3">): Node<"vec3"> {
	const { y } = direction;
	return direction.mul(select(y.greaterThan(0), off.x, off.y)).add(moved.mul(y.abs()));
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
	/** What of the picture before it goes into it, and how that has moved since. */
	readonly #before;
	readonly #kept = uniform(0);
	readonly #keptMoved = uniform(new Vector3());
	readonly #keptOff = uniform(new Vector2());

	/** Of what is seen. */
	readonly #shown;
	readonly #moved = [uniform(new Vector3()), uniform(new Vector3())] as const;
	readonly #blend = uniform(0);
	readonly #off = uniform(new Vector2());
	/** 1 when pictures are of what is below the viewer too. */
	readonly #whole = uniform(0);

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
		this.#before = texture(this.#empty);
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
		material.fragmentNode = this.#march(steps, 1 / strips, pixels);
		this.#quad.material = material;
		this.#fresh = true;
	}

	/** Draws the next strip, and says how what there is has moved. */
	update(renderer: WebGPURenderer, viewer: SkyViewer, seconds: number): void {
		const tier = this.#tier;
		if (!tier) return;
		const now = { ...viewer, seconds };
		const last = this.#pictures[1]!;
		const whole = this.among;
		const below = CLOUD_LAYER.base - viewer.height;
		if (below < AMONG.from && !whole) this.#whole.value = 1;
		if (below > AMONG.until && whole) this.#whole.value = 0;
		if (whole !== this.among) this.#fresh = true;
		const every = this.among ? EVERY.among : EVERY.below;
		if (this.#fresh || movedSince(last.from, now).length() > JUMP) {
			// Twice, so that there are two to blend.
			for (let n = 0; n < 2; n++) {
				this.#drawStrips(renderer, now, tier.strips);
				this.#fresh = false;
			}
			this.#waited = 0;
		} else if (++this.#waited >= every) {
			this.#waited = 0;
			this.#drawStrips(renderer, now, 1);
		}
		for (const n of [0, 1] as const) {
			this.#shown[n].value = this.#pictures[n]!.target.texture;
			movedSince(this.#pictures[n]!.from, now, this.#moved[n].value);
		}
		this.#blend.value = (this.#done + this.#waited / every) / tier.strips;
		this.#off.value.set(...offFrom(viewer.height));
	}

	/** Whether the viewer is so high that clouds are all round, and in front of the land. */
	get among(): boolean {
		return this.#whole.value === 1;
	}

	/** Has the next picture be drawn all at once, when what is in it has changed. */
	refresh(): void {
		this.#fresh = true;
	}

	/** What is seen in a direction: light from the clouds, and how much they hide of what is behind. */
	towards(direction: Node<"vec3">): Node<"vec4"> {
		const [before, after] = [0, 1].map((n) => {
			const was = earlier(direction, this.#off, this.#moved[n]!);
			return this.#shown[n]!.sample(pictured(was, this.#whole)).level(float(0));
		});
		// Half a picture ends at the horizon.
		const above = smoothstep(0.002, 0.025, direction.y).max(this.#whole);
		return mix(before!, after!, this.#blend).mul(above);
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
				this.#rise.value = (now.seconds * 1.2) % (BROAD * BILLOWS.across);
				this.#turn.value = (this.#turn.value + 1) % 64;
				const last = this.#pictures[1]!;
				this.#before.value = last.target.texture;
				const moved = movedSince(last.from, now, this.#keptMoved.value).length();
				this.#keptOff.value.set(...offFrom(now.height));
				// What is near goes by faster than the picture as a whole.
				const near = this.among ? 60 : 120;
				this.#kept.value = this.#fresh ? 0 : KEPT * Math.exp(-moved / near);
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
	#march(steps: number, width: number, pixels: number): Node<"vec4"> {
		const { base, depth, across } = CLOUD_LAYER;
		const field = this.#clouds.texture;
		const { towardsSun, sun, sky, land } = this.#light;
		/** Where a place is in the field, by its metres from the viewer. */
		const place = (at: Node<"vec2">) => at.mul(vec2(1, -1)).div(across).add(this.#shift);
		// A whole number of times across the field, so that there is no seam where that repeats.
		const times = Math.round(across / BILLOWS.across);
		const billow = (at: Node<"vec3">) => texture3D(this.#billows, at).level(float(0)).r;
		/** Metres towards the sun at which a place looks for a billow that shades it. */
		const beside = vec3(towardsSun.x, towardsSun.y, towardsSun.z.negate()).mul(70 / BILLOWS.across);

		return Fn(() => {
			const own = uv();
			const spot = vec2(own.x.mul(width).add(this.#column), own.y);
			const direction = directed(spot, this.#whole).toVar();
			const up = direction.y
				.abs()
				.max(0.005)
				.mul(select(direction.y.lessThan(0), -1, 1))
				.toVar();
			/** Metres to where the ray meets the bases, and the height that none reach. */
			const first = float(base).sub(this.#height).div(up);
			const second = float(base + depth)
				.sub(this.#height)
				.div(up);
			const near = first.min(second).max(0).toVar();
			const among = near.lessThan(1).toVar();
			const far = first
				.max(second)
				.min(near.add(select(among, float(20_000), float(10_000))))
				.toVar();
			// Strides are long through clear air, and short in a cloud. Those of a ray that starts among
			// the clouds get longer as it goes.
			const long = far.sub(near).div(steps * 0.6);
			const clearStride = (away: Node<"float">) =>
				select(among, away.mul(0.045).clamp(50, 600).min(long.max(50)), long);
			const start = startAt(vec2(spot.x.mul(pixels), screenCoordinate.y), this.#turn).toVar();
			const light = vec3(0).toVar();
			const left = float(1).toVar();
			/** Metres to what is seen of the clouds, weighted by how much. */
			const seenAt = float(0).toVar();
			const facing = direction.dot(towardsSun).max(0).toVar();
			// Brighter around the sun, where light comes through the edges.
			const towards = facing.pow(6).mul(0.45).add(0.92).toVar();
			const silver = facing.pow(28).mul(0.9).toVar();
			const away = near.add(clearStride(near).mul(start)).toVar();
			/** The stride that it came by, whether that was a short one, and as far as they have to be. */
			const came = clearStride(near).mul(start).toVar();
			const close = bool(false).toVar();
			const until = float(0).toVar();

			If(near.lessThan(FURTHEST).and(far.greaterThan(near)), () => {
				Loop(steps, ({ i }) => {
					If(away.greaterThan(far).or(left.lessThan(0.035)), () => {
						Break();
					});
					const height = this.#height.add(away.mul(up)).sub(base).div(depth).toVar();
					const at = place(direction.xz.mul(away)).toVar();
					const thick = texture(field, at).level(float(0)).r.toVar();
					const inside = thick.greaterThan(height).toVar();
					// As short as makes a difference from here, and longer when there are few left.
					const short = away.mul(0.0033).max(17).mul(float(i).div(steps).mul(1.5).add(1)).toVar();
					If(inside.and(close.not()), () => {
						// It is somewhere in a cloud, so it goes back to where it last was in clear air.
						until.assign(away);
						away.assign(away.sub(came).max(near).add(short.mul(start)));
						close.assign(true);
					}).Else(() => {
						If(inside, () => {
							const billowed = vec3(
								at.x.mul(times),
								height.mul(depth).sub(this.#rise).div(BILLOWS.across),
								at.y.mul(times),
							).toVar();
							const broad = billow(billowed.div(BROAD)).toVar();
							const lumps = billow(billowed).toVar();
							// Creases are cut into the tops and sides, and a little into the base.
							const top = thick
								.sub(height)
								.sub(broad.oneMinus().mul(0.12))
								.sub(lumps.oneMinus().mul(0.26))
								.toVar();
							// Small ones only show at the surface.
							If(top.greaterThan(0).and(top.lessThan(0.17)), () => {
								top.subAssign(billow(billowed.mul(3)).oneMinus().mul(0.12));
							});
							const ragged = broad.oneMinus().mul(0.07).add(lumps.oneMinus().mul(0.06));
							const dense = smoothstep(0, 0.05, top)
								.mul(smoothstep(0, 0.05, height.sub(ragged)))
								// Scraps of cloud, and its edges, are thin.
								.mul(thick.mul(3.2).clamp(0.2, 1))
								.mul(select(among, smoothstep(...MISTY, away), float(1)))
								.toVar();
							If(dense.greaterThan(0.01), () => {
								const reaches = texture3D(this.#clouds.sunGrid, vec3(at, height))
									.level(float(0))
									.r.toVar();
								// Each billow has a side towards the sun, and one in its own shade.
								const shaded = billow(billowed.add(beside)).sub(lumps);
								const sunlit = reaches
									.pow(2.75)
									.mul(towards.add(silver).mul(0.82))
									.add(reaches.sqrt().mul(0.1))
									.mul(shaded.mul(-1.7).add(0.98).clamp(0.35, 1.2));
								const shade = mix(vec3(...land), vec3(...sky), height.mul(1.3).add(0.3).clamp())
									// Creases are darker, and so is what is beneath a great depth of cloud.
									.mul(mix(broad, lumps, height.mul(3).clamp(0.15, 0.6)).mul(0.9).add(0.42))
									.mul(thick.sub(height).mul(-0.62).add(1.08));
								const own = vec3(...sun)
									.mul(sunlit)
									.add(shade);
								const through = exp(dense.mul(short).mul(THICKENS));
								const share = left.mul(through.oneMinus()).toVar();
								light.addAssign(own.mul(share));
								seenAt.addAssign(away.mul(share));
								left.mulAssign(through);
							});
						});
						close.assign(inside.or(away.lessThan(until)));
						came.assign(select(close, short, clearStride(away)));
						away.addAssign(came);
					});
				});
			});
			const hidden = left.oneMinus();
			const mean = seenAt.div(hidden.max(0.001));
			const found = vec4(light, hidden).mul(exp(mean.div(-FADES)));
			const was = earlier(direction, this.#keptOff, this.#keptMoved);
			const before = this.#before.sample(pictured(was, this.#whole)).level(float(0));
			return mix(found, before, this.#kept);
		})();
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
