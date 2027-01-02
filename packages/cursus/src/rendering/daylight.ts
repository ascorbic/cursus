import {
	ACESFilmicToneMapping,
	Color,
	type DepthTexture,
	Group,
	HemisphereLight,
	type Mesh,
	type Node,
	type NodeBuilder,
	type NodeFrame,
	type OrthographicCamera,
	type PerspectiveCamera,
	type RenderTarget,
	type Scene,
	type Sphere,
	UnsignedShortType,
	Vector2,
	Vector3,
	type Vector4,
	type WebGPURenderer,
} from "three/webgpu";
import { positionView, positionWorld, smoothstep, uniform, vertexStage } from "three/tsl";
import { SunLight } from "three/addons/lights/SunLight.js";
import { SunLightNode } from "three/addons/lights/SunLightNode.js";
import { SunLightShadow } from "three/addons/lights/SunLightShadow.js";
import { SunShadowNode } from "three/addons/lights/SunShadowNode.js";
import { CloudShade } from "./cloud-shade.ts";
import { FoliageMaterial } from "./foliage-light.ts";
import { isSmall, softEdges } from "./shadow-filters.ts";
import { type CascadeFit, fitCascade, lightAxes, type ViewShape } from "./cascades.ts";

/**
 * Light on a bright afternoon in spring. Everything that is drawn is lit by these
 * numbers and nothing else, so colours elsewhere are those of the things
 * themselves: the share of light that they give back, in linear light.
 */
export const DAYLIGHT = {
	/** Where the sun is: degrees clockwise from north, and above the horizon, as at about 4.30 pm on 1 May. */
	bearing: 245,
	elevation: 35,
	sun: { colour: [1, 0.9, 0.74], strength: 10.6 },
	/** From straight above, and off the ground. */
	sky: [1.4, 1.68, 2.08],
	bounce: [1, 1.03, 0.54],
	/** What light of 1 is multiplied by before the tone curve. */
	exposure: 1,
} as const;

/** A shadow map, and what casts into it. */
export interface CascadeTier {
	/** Metres from the viewer to which it reaches. */
	to: number;
	/** Whether trees cast the shadows of their leaves, or those of flat pictures, which cost little. */
	leaves: boolean;
}

/** Shadows of the sun for a level of detail. */
export interface ShadowTier {
	/** From the nearest outwards. Two at most. */
	cascades: readonly CascadeTier[];
	/** Pixels along a side of each map. */
	mapSize: number;
}

/**
 * Layers of what casts shadows: into maps that have leaves, and into those that do
 * not. Cameras see layer 0 alone, so what is only on these is never drawn itself.
 */
const LEAVES = 1;
const PICTURES = 2;
/** Both of them, as a mask. */
export const CASTS = (1 << LEAVES) | (1 << PICTURES);
/** Metres towards the sun, beyond what a map covers, from which things cast shadows into it. */
const CASTERS = 250;
/** Share of the last map over which its shadows fade out, as `SunLightShadow` has it. */
const FADE = 0.1;

/**
 * How much wider a map is than what it covers when it is drawn, where there are two: each is then
 * drawn in every other frame, and the viewer moves and turns a little before its next turn.
 */
const SPARE = 1.05;

/** Has a mesh take shadows, and cast them: into both sorts of map, or only into that near the viewer. */
export function inSunlight(mesh: Mesh, where: "near" | "everywhere" = "everywhere"): void {
	mesh.receiveShadow = mesh.castShadow = true;
	mesh.layers.mask |= where === "near" ? 1 << LEAVES : CASTS;
}

/** Makes a mesh one that is never seen, and only casts shadows into maps of one sort. */
export function onlyCasts(mesh: Mesh, leaves: boolean): void {
	mesh.castShadow = true;
	mesh.receiveShadow = false;
	mesh.layers.set(leaves ? LEAVES : PICTURES);
}

/** What `SunShadowNode` reads of a `SunLightShadow`, which the types leave out. */
interface Internals {
	_cameras: OrthographicCamera[];
	_matrices: unknown[];
	_frustums: unknown[];
	_viewports: Vector4[];
	_cascadeData: Vector4[];
	_viewportCount: number;
	_frameExtents: Vector2;
	_updateMatrix(camera: OrthographicCamera, matrix: unknown, frustum: unknown, at: Vector4): void;
}

/**
 * Shadow maps with reaches of their own, for a scene whose origin moves.
 * `SunLightShadow` keeps its pixels in step with the scene's origin, so its
 * shadows would crawl whenever that moved on.
 */
class SunShadow extends SunLightShadow {
	readonly tier: ShadowTier;
	readonly origin = { east: 0, north: 0 };
	/** The map to be drawn next, and how each of them lies: `x`, `y` and `z` are from the lattice's origin. */
	turn = 0;
	/** Whether all the maps have been drawn. */
	ready = false;
	readonly #fits: (CascadeFit | undefined)[] = [];

	constructor(tier: ShadowTier) {
		super();
		this.tier = tier;
		this.mapSize.set(tier.mapSize, tier.mapSize);
		(this as unknown as { filterNode: unknown }).filterNode = softEdges;
		// In shares of how deep a map is, so there is more where pixels are larger.
		this.bias = -0.00015;
		this.normalBias = 0.04;
		this.#own._viewportCount = tier.cascades.length;
		this.#own._frameExtents.set(1, 1);
		for (const [n, { leaves }] of tier.cascades.entries()) {
			this.getCamera(n).layers.set(leaves ? LEAVES : PICTURES);
		}
	}

	get #own(): Internals {
		return this as unknown as Internals;
	}

	override updateMatrices(light: SunLight, viewer?: PerspectiveCamera): void {
		if (!viewer) return;
		const own = this.#own;
		const { cascades, mapSize } = this.tier;
		const axes = lightAxes(light.position);
		const [across, , , , , tall] = viewer.projectionMatrix.elements as unknown as number[];
		const view: ViewShape = {
			eye: new Vector3().setFromMatrixPosition(viewer.matrixWorld),
			forward: new Vector3(0, 0, -1).transformDirection(viewer.matrixWorld),
			slope: Math.hypot(1 / across!, 1 / tall!),
		};
		// Kept clear around each map, so that soft edges have something to be read from.
		const margin = 3 / mapSize;
		let from = 0;
		for (const [n, { to }] of cascades.entries()) {
			own._viewports[n]!.set(margin, margin, 1 - 2 * margin, 1 - 2 * margin);
			const pixels = mapSize * (1 - 2 * margin);
			// Where the scene's origin is along each of the light's axes, which its maps must not follow.
			const along = (axis: Vector3) => axis.x * this.origin.east - axis.z * this.origin.north;
			const shift = { x: along(axes.right), y: along(axes.up), z: along(axes.towards) };
			if (n === this.turn || !this.ready) {
				const spare = cascades.length > 1 ? SPARE : 1;
				const fit = fitCascade(view, from, to, axes, this.origin, pixels, spare);
				fit.x += shift.x;
				fit.y += shift.y;
				fit.z += shift.z;
				this.#fits[n] = fit;
			}
			const fit = this.#fits[n]!;
			const { radius } = fit;
			const [x, y, z] = [fit.x - shift.x, fit.y - shift.y, fit.z - shift.z];
			const camera = this.getCamera(n);
			camera.position
				.copy(axes.right)
				.multiplyScalar(x)
				.addScaledVector(axes.up, y)
				.addScaledVector(axes.towards, z + radius + CASTERS);
			camera.matrix.makeBasis(axes.right, axes.up, axes.towards);
			camera.quaternion.setFromRotationMatrix(camera.matrix);
			camera.left = camera.bottom = -radius;
			camera.right = camera.top = radius;
			camera.near = 0;
			camera.far = 2 * radius + CASTERS;
			camera.coordinateSystem = this.camera.coordinateSystem;
			(camera as unknown as { _reversedDepth: boolean })._reversedDepth = this.camera.reversedDepth;
			camera.updateProjectionMatrix();
			camera.updateMatrixWorld();
			own._updateMatrix(camera, own._matrices[n], own._frustums[n], own._viewports[n]!);
			// Each reaches back over the fade of the one before, so that the two can be blended.
			const fade = to - FADE * (to - (n === 0 ? 0 : cascades[n - 1]!.to));
			own._cascadeData[n]!.set(n === 0 ? -1e10 : from, to, fade, 0);
			from = fade;
		}
	}
}

/**
 * Draws the maps with as little going to and from memory as there can be, which is most
 * of what they cost: `SunShadowNode` has them side by side in one texture, which has to be
 * brought back for the second, clears that in a pass of its own, and has depths of 32 bits. With a
 * texture for each, two maps also take turns, a frame each. Shadows move so little in that
 * time that it does not show.
 */
class SunShadowMaps extends SunShadowNode {
	#targets: RenderTarget[] = [];
	#looks = 0;

	override setupRenderTarget(shadow: SunLightShadow, builder: NodeBuilder) {
		const { cascades } = (shadow as SunShadow).tier;
		this.#dropOthers();
		const made = cascades.map(() => {
			const each = super.setupRenderTarget(shadow, builder);
			// Light in parallel rays has depths that are even, so 16 bits are a centimetre or so.
			each.depthTexture.type = UnsignedShortType;
			return each;
		});
		this.#targets = made.map(({ shadowMap }) => shadowMap as RenderTarget);
		(shadow as SunShadow).ready = false;
		return made[0]!;
	}

	/** `SunShadowNode` asks once for each map, from the furthest to the nearest, and always names the first. */
	setupShadowFilter(builder: NodeBuilder, input: { depthTexture: DepthTexture }): Node {
		const count = this.#targets.length;
		const own = this.#targets[count - 1 - (this.#looks++ % count)]!.depthTexture!;
		own.minFilter = input.depthTexture.minFilter;
		own.magFilter = input.depthTexture.magFilter;
		// The types leave it out.
		const usual = (SunShadowNode.prototype as unknown as Pick<SunShadowMaps, "setupShadowFilter">)
			.setupShadowFilter;
		return usual.call(this, builder, { ...input, depthTexture: own });
	}

	override renderShadow(frame: NodeFrame): void {
		const { renderer, scene, camera } = frame as unknown as {
			renderer: WebGPURenderer;
			scene: Scene;
			camera: PerspectiveCamera;
		};
		const shadow = this.shadow as unknown as SunShadow;
		shadow.updateMatrices(this.light as unknown as SunLight, camera);
		renderer.autoClear = true;
		for (const [n, target] of this.#targets.entries()) {
			if (n !== shadow.turn && shadow.ready) continue;
			const { x, y, z, w } = shadow.getViewport(n);
			const size = shadow.tier.mapSize;
			target.viewport.set(size * x, size * (1 - y - w), size * z, size * w);
			renderer.setRenderTarget(target);
			renderer.render(scene, shadow.getCamera(n));
		}
		shadow.ready = true;
		shadow.turn = (shadow.turn + 1) % this.#targets.length;
	}

	override dispose(): void {
		this.#dropOthers();
		super.dispose();
	}

	/** The first is the node's own, and goes with it. */
	#dropOthers(): void {
		for (const target of this.#targets.slice(1)) target.dispose();
		this.#targets = [];
	}
}

/** About what the shadows of leaves take off a crown as a whole, for a tier that has none of them. */
const AMONG_LEAVES = 0.78;

/** The sun's light, less what the clouds over a place take of it. */
class CloudedSunNode extends SunLightNode {
	override setupDirect(builder?: NodeBuilder) {
		const direct = super.setupDirect() as {
			lightDirection: Node<"vec3">;
			lightColor: Node<"vec3">;
		};
		const { clouds, amongLeaves } = (this as unknown as { light: CloudedSun }).light;
		const clear = clouds.sunlight(positionWorld);
		// Leaves and grass lie many deep and are small beside a cloud's edge, so their corners will do.
		const sunlight = clouds.beneath(
			direct.lightColor,
			isSmall(builder) ? vertexStage(clear) : clear,
		);
		const isLeaves = builder?.material instanceof FoliageMaterial;
		return { ...direct, lightColor: isLeaves ? sunlight.mul(amongLeaves) : sunlight };
	}
}

class CloudedSun extends SunLight {
	readonly clouds: CloudShade;
	/** Share of the sun that gets to a leaf past others, where no shadow map has leaves to say so. */
	amongLeaves = 1;

	constructor(colour: Color, strength: number, clouds: CloudShade) {
		super(colour, strength);
		this.clouds = clouds;
	}
}

/**
 * The sun, the light of the sky and what the ground throws back, and the sun's
 * shadows. Add `object` to the scene, have `prepare` set up the renderer, and call
 * `update` in every frame after the terrain's update and before that of `CloseDetail`,
 * which decides what shadows there are.
 */
export class Daylight {
	readonly object = new Group();
	/** Unit vector towards the sun. Change it with `setSun`. */
	readonly towardsSun = uniform(new Vector3());
	/** Metres from the viewer over which shadows fade out. Both are 0 when there are none. */
	readonly #fade = uniform(new Vector2());
	/** The clouds that the sun shines through. There are none until they are given a cover, as `Sky` does. */
	readonly clouds = new CloudShade();
	#sun = new CloudedSun(new Color(), 0, this.clouds);
	#shadow: SunShadow | undefined;

	constructor() {
		CloudedSun.registerNode(CloudedSunNode);
		this.object.name = "daylight";
		const sky = new HemisphereLight(new Color(...DAYLIGHT.sky), new Color(...DAYLIGHT.bounce), 1);
		this.object.add(sky);
		this.setShadows(undefined);
		this.setSun(DAYLIGHT.bearing, DAYLIGHT.elevation);
	}

	/** Gives a renderer the exposure and the tone curve that the light is made for, and shadows. */
	prepare(renderer: WebGPURenderer): void {
		renderer.toneMapping = ACESFilmicToneMapping;
		renderer.toneMappingExposure = DAYLIGHT.exposure;
		renderer.shadowMap.enabled = true;
		// Leaves are drawn before what is behind them, and leave how see-through the picture is as it was.
		renderer.setClearAlpha(1);
	}

	/** Puts the sun somewhere: degrees clockwise from north, and above the horizon. */
	setSun(bearing: number, elevation: number): void {
		const [around, up] = [(bearing * Math.PI) / 180, (elevation * Math.PI) / 180];
		const level = Math.cos(up);
		const towards = this.towardsSun.value;
		towards.set(Math.sin(around) * level, Math.sin(up), -Math.cos(around) * level);
		this.#sun.position.copy(towards);
		this.clouds.setSun(towards);
	}

	/** What shadows there are, if any. Materials are compiled again, so it can hold up a frame. */
	setShadows(tier: ShadowTier | undefined): void {
		// How many maps there are is part of every material, so it takes a new light.
		this.object.remove(this.#sun);
		this.#sun.dispose();
		const { colour, strength } = DAYLIGHT.sun;
		const sun = new CloudedSun(new Color(...colour), strength, this.clouds);
		sun.position.copy(this.towardsSun.value);
		sun.castShadow = tier !== undefined;
		if (tier && !tier.cascades.some(({ leaves }) => leaves)) sun.amongLeaves = AMONG_LEAVES;
		this.#shadow = tier && new SunShadow(tier);
		if (this.#shadow) {
			sun.shadow = this.#shadow;
			const maps = new SunShadowMaps(sun, this.#shadow);
			(sun.shadow as unknown as { shadowNode: SunShadowMaps }).shadowNode = maps;
		}
		this.#sun = sun;
		this.object.add(sun);
		const to = tier?.cascades.at(-1)?.to ?? 0;
		const before = tier?.cascades.at(-2)?.to ?? 0;
		this.#fade.value.set(to - FADE * (to - before), to);
	}

	/** Metres from the viewer to which there are shadows. */
	get reach(): number {
		return this.#fade.value.y;
	}

	/** Fits the shadow maps to a view. `origin` is the terrain, which says where the scene's origin is. */
	update(camera: PerspectiveCamera, origin: { originEast: number; originNorth: number }): void {
		const shadow = this.#shadow;
		if (!shadow) return;
		shadow.origin.east = origin.originEast;
		shadow.origin.north = origin.originNorth;
		shadow.updateMatrices(this.#sun, camera);
	}

	/** Whether something in the scene could cast the shadow of its leaves. */
	wantsLeaves(sphere: Sphere): boolean {
		const shadow = this.#shadow;
		if (!shadow) return false;
		return shadow.tier.cascades.some(
			({ leaves }, n) => leaves && shadow.getFrustum(n).intersectsSphere(sphere),
		);
	}

	/** Metres from the viewer beyond which nothing casts the shadow of its leaves, or 0 if nothing does. */
	get leavesReach(): number {
		const near = this.#shadow?.tier.cascades.find(({ leaves }) => leaves);
		// A ball around the view goes further than its depth, and a tall tree's shadow is a long one.
		return near ? near.to * 1.5 + 30 / Math.max(0.2, this.towardsSun.value.y) : 0;
	}

	/** Lowest upward part of a surface's normal that could still be in no shadow of its own. */
	get grazing(): number {
		return Math.cos(Math.asin(Math.min(1, Math.max(0, this.towardsSun.value.y))));
	}

	/** At a pixel, how far beyond the shadows it is, from 0 to 1: where something has to stand in for them. */
	beyond(): Node<"float"> {
		return smoothstep(this.#fade.x, this.#fade.y, positionView.z.negate());
	}

	dispose(): void {
		this.clouds.dispose();
		this.#sun.dispose();
	}
}
