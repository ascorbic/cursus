import {
	BufferAttribute,
	BufferGeometry,
	Color,
	DataTexture,
	Group,
	LinearFilter,
	LinearMipmapLinearFilter,
	Mesh,
	MeshLambertNodeMaterial,
	type Node,
	RepeatWrapping,
	Sphere,
	Vector2,
	Vector3,
} from "three/webgpu";
import {
	attribute,
	float,
	Fn,
	mix,
	modelPosition,
	positionGeometry,
	positionWorld,
	smoothstep,
	texture,
	time,
	transformNormalToView,
	uniform,
	varying,
	vec2,
	vec3,
} from "three/tsl";
import type { LayerChunk } from "../streaming/chunk-layer.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import type { VectorChunkData } from "../streaming/jobs.ts";
import type { WaterMeshData } from "../streaming/water-mesh.ts";
import { example, FLOATS } from "./examples.ts";
import { Sky } from "./sky.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";
import { buildRipples, RIPPLE_SIZE } from "../streaming/ripples.ts";

/** How much there is to the look of water. */
export type WaterDetail = "plain" | "low" | "high";

/** Colours that water gives back, in linear light: as bright as the sky and the banks are. */
export interface WaterSky {
	/** The sky low down, and overhead. */
	horizon: Color;
	zenith: Color;
}

/** Metres across the picture of ripples, as they are on the surface and as they shape what is under it. */
const RIPPLES = { broad: 6, fine: 2, bed: 3, weed: 7.5, leaves: 1.5 } as const;
/** Every one of those has to go into this, so that positions can stay small. */
const WRAP = 240;

/** Metres a second that it runs at, and seconds after which the ripples on it start again. */
const SPEED = 0.55;
const RENEWED = 2.6;

/** Share of the light that is left after a metre of chalk stream, and what colour that is lost to. */
const LOST = new Color(1.0, 0.62, 0.95);
const MURK = new Color(0.014, 0.03, 0.02);
/** A pond is not clear. */
const POND_LOST = new Color(4.2, 2.6, 3.4);
const POND_MURK = new Color(0.025, 0.034, 0.02);

const GRAVEL = new Color("#72694e");
const FLINTS = new Color("#5a5443");
const SILT = new Color("#57503a");
const WEED = new Color("#48611f");
const DARK_WEED = new Color("#2d4019");
const BANK = new Color(0.1, 0.13, 0.06);
const FOAM = new Color("#c9d0cc");

/**
 * How much nearer to the viewer water is drawn than it is, as a share of its
 * distance, and how much higher. Far away the ground is drawn with fewer samples,
 * and a channel of a few metres is not in it.
 */
const NEARER = 0.003;
const HIGHER = 0.0012;

interface Drawn {
	readonly mesh: Mesh<BufferGeometry, MeshLambertNodeMaterial>;
	readonly bytes: number;
}

/**
 * Draws the rivers, streams and ponds that a feature streamer has loaded. The
 * surface is solid: the bed is a picture beneath it that is worked out for each
 * pixel, so the ground is never seen through it, other than at its very edge.
 */
export class WaterRenderer {
	readonly object = new Group();
	readonly #features: FeatureStreamer;
	readonly #terrain: TerrainRenderer;
	readonly #ripples: DataTexture;
	readonly #horizon = uniform(new Color(0.5, 0.74, 1));
	readonly #zenith = uniform(new Color(0.02, 0.18, 0.56));
	/** Lattice position of the scene's origin, within a repeat of every pattern. */
	readonly #origin = uniform(new Vector2());
	readonly #drawn = new Map<LayerChunk<VectorChunkData>, Drawn | undefined>();
	#material: MeshLambertNodeMaterial;
	readonly #example: Mesh;
	#detail: WaterDetail = "plain";
	#sky: Sky | undefined;

	constructor(features: FeatureStreamer, terrain: TerrainRenderer, sky?: WaterSky) {
		this.#features = features;
		this.#terrain = terrain;
		if (sky) this.setSky(sky);
		this.#ripples = new DataTexture(buildRipples(), RIPPLE_SIZE, RIPPLE_SIZE);
		this.#ripples.wrapS = this.#ripples.wrapT = RepeatWrapping;
		this.#ripples.magFilter = LinearFilter;
		this.#ripples.minFilter = LinearMipmapLinearFilter;
		this.#ripples.generateMipmaps = true;
		this.#ripples.anisotropy = 4;
		this.#ripples.needsUpdate = true;
		this.#material = this.#createMaterial();
		this.object.name = "water";
		this.#example = example({
			each: { position: FLOATS(3), waterLook: FLOATS(4) },
			material: this.#material,
			light: (mesh) => (mesh.receiveShadow = true),
			order: 2e6,
		});
		this.object.add(this.#example);
	}

	get gpuBytes(): number {
		let total = 0;
		for (const drawn of this.#drawn.values()) total += drawn?.bytes ?? 0;
		return total;
	}

	/** Triangles of all the water in memory. */
	get triangles(): number {
		let total = 0;
		for (const drawn of this.#drawn.values()) total += (drawn?.mesh.geometry.index!.count ?? 0) / 3;
		return total;
	}

	/** What it reflects: two colours in linear light, or a sky. */
	setSky(sky: WaterSky | Sky): void {
		if (sky instanceof Sky) {
			this.#sky = sky;
			this.#remake();
			return;
		}
		this.#horizon.value.copy(sky.horizon);
		this.#zenith.value.copy(sky.zenith);
	}

	setDetail(detail: WaterDetail): void {
		if (detail === this.#detail) return;
		this.#detail = detail;
		this.#remake();
	}

	#remake(): void {
		this.#material.dispose();
		this.#material = this.#example.material = this.#createMaterial();
		for (const drawn of this.#drawn.values()) if (drawn) drawn.mesh.material = this.#material;
	}

	/** Call in every frame after the terrain's. */
	update(): void {
		const { vectors } = this.#features;
		for (const [chunk, drawn] of this.#drawn) {
			if (chunk.data !== undefined) continue;
			if (drawn) {
				this.object.remove(drawn.mesh);
				drawn.mesh.geometry.dispose();
			}
			this.#drawn.delete(chunk);
		}
		for (const chunk of vectors.loaded) {
			if (this.#drawn.has(chunk)) continue;
			const { water } = chunk.data!;
			this.#drawn.set(chunk, water && this.#create(water));
		}
		const { grid } = vectors;
		for (const [{ x, y }, drawn] of this.#drawn) {
			if (!drawn) continue;
			const [east, north] = [grid.toEasting(x, 0), grid.toNorthing(y, 0)];
			this.#terrain.toScene(east, north, 0, drawn.mesh.position);
		}
		this.#origin.value.set(this.#terrain.originEast % WRAP, this.#terrain.originNorth % WRAP);
	}

	dispose(): void {
		for (const drawn of this.#drawn.values()) drawn?.mesh.geometry.dispose();
		this.#drawn.clear();
		this.object.clear();
		this.#material.dispose();
		this.#ripples.dispose();
	}

	#create({ positions, looks, index, sphere }: WaterMeshData): Drawn {
		const geometry = new BufferGeometry();
		geometry.setAttribute("position", new BufferAttribute(positions, 3));
		geometry.setAttribute("waterLook", new BufferAttribute(looks, 4));
		geometry.setIndex(new BufferAttribute(index, 1));
		const [x, y, z, radius] = sphere;
		geometry.boundingSphere = new Sphere(new Vector3(x, y, z), radius + 5);
		const mesh = new Mesh(geometry, this.#material);
		mesh.receiveShadow = true;
		// After everything solid, which shows through at its edge.
		mesh.renderOrder = 2e6;
		this.object.add(mesh);
		return { mesh, bytes: positions.byteLength + looks.byteLength + index.byteLength };
	}

	#read(at: Node<"vec2">): Node<"vec4"> {
		return texture(this.#ripples, at) as unknown as Node<"vec4">;
	}

	#createMaterial(): MeshLambertNodeMaterial {
		const detail = this.#detail;
		const material = new MeshLambertNodeMaterial();
		const { viewer } = this.#terrain;
		material.transparent = true;
		material.depthWrite = false;
		const from = viewer.sub(modelPosition);
		material.positionNode = mix(positionGeometry, from, NEARER).add(
			vec3(0, from.sub(positionGeometry).length().sub(40).max(0).mul(HIGHER), 0),
		);

		const look = varying(attribute<"vec4">("waterLook", "vec4"));
		const depth = look.x;
		const flow = look.yz;
		const runs = smoothstep(0.2, 0.7, flow.length());
		const white = look.w;
		const towards = viewer.sub(positionWorld);
		const distance = towards.length();
		const eye = towards.normalize();
		// East and north, where the scene has east and south.
		const place = vec2(positionWorld.x.add(this.#origin.x), this.#origin.y.sub(positionWorld.z));

		/** How the surface leans, east and north. */
		const lean = Fn(() => {
			if (detail === "plain") return vec2(0, 0);
			// Ripples go with the water for a while, and then start again from where they were, in two
			// sets by turns, as a river that bends would otherwise draw them out without end.
			const phase = (by: number) => time.div(RENEWED).add(by).fract();
			const first = phase(0).toVar();
			const second = phase(0.5).toVar();
			const moved = (t: Node<"float">) => place.sub(flow.mul(t.sub(0.5).mul(RENEWED * SPEED)));
			const even = first.mul(2).sub(1).abs().toVar();
			const slopes = (size: number, shift: number) =>
				mix(
					this.#read(moved(first).div(size).add(shift)).xy,
					this.#read(
						moved(second)
							.div(size)
							.add(shift + 0.37),
					).xy,
					even,
				).sub(0.5);
			// Ponds only stir.
			const drift = time.mul(0.018);
			const still = this.#read(place.div(RIPPLES.broad).add(drift)).xy.sub(0.5);
			let found: Node<"vec2"> = mix(still.mul(0.35), slopes(RIPPLES.broad, 0), runs);
			if (detail === "high") found = found.add(slopes(RIPPLES.fine, 0.21).mul(runs).mul(0.7));
			// From far off they are too small to see, and only make it less of a mirror.
			const much = mix(float(0.3), float(0.11), smoothstep(8, 120, distance));
			return found.mul(much.mul(white.mul(3).add(1)));
		})().toVar();
		const normal = vec3(lean.x.negate(), 1, lean.y).normalize();

		material.normalNode = transformNormalToView(normal);
		/** What is seen looking down through the surface, before light. */
		material.colorNode = Fn(() => {
			const steep = eye.y.max(0.12);
			// Bent at the surface, so that the bed looks nearer than it is.
			const through = depth.max(0).div(steep.mul(0.55).add(0.45)).toVar();
			const level = vec2(eye.x, eye.z.negate()).div(steep.add(0.75));
			const under = place
				.sub(level.mul(depth.max(0)))
				.add(lean.mul(depth.max(0)).mul(1.6))
				.toVar();
			const bed = vec3(GRAVEL.r, GRAVEL.g, GRAVEL.b).toVar();
			const silt = vec3(SILT.r, SILT.g, SILT.b);
			if (detail === "plain") {
				bed.assign(mix(silt, bed.mul(0.8), runs));
			} else {
				const stones = this.#read(under.div(RIPPLES.bed)).toVar();
				const patch = this.#read(under.div(RIPPLES.weed)).z.toVar();
				bed.assign(
					mix(bed, vec3(FLINTS.r, FLINTS.g, FLINTS.b), smoothstep(0.35, 0.95, stones.w)).mul(
						stones.z.sub(0.5).mul(0.7).add(1),
					),
				);
				bed.assign(mix(silt.mul(stones.z.mul(0.5).add(0.75)), bed, runs));
				// Crowfoot grows in the clean gravel in beds that the water combs out along it.
				const steps = detail === "high" ? [-0.9, -0.45, 0, 0.45, 0.9] : [-0.6, 0, 0.6];
				const combed = steps
					.map((by) => this.#read(under.add(flow.mul(by)).div(RIPPLES.leaves)).w as Node<"float">)
					.reduce((sum, each) => sum.add(each))
					.div(steps.length)
					.toVar();
				const weed = smoothstep(0.42, 0.66, patch.add(combed.sub(0.5).mul(0.55)))
					.mul(smoothstep(0.12, 0.3, depth))
					.mul(runs)
					.mul(0.9);
				const leaves = mix(
					vec3(DARK_WEED.r, DARK_WEED.g, DARK_WEED.b),
					vec3(WEED.r, WEED.g, WEED.b),
					smoothstep(0.4, 0.62, combed),
				);
				bed.assign(mix(bed, leaves, weed));
			}
			const lost = mix(
				vec3(POND_LOST.r, POND_LOST.g, POND_LOST.b),
				vec3(LOST.r, LOST.g, LOST.b),
				runs,
			);
			const murk = mix(
				vec3(POND_MURK.r, POND_MURK.g, POND_MURK.b),
				vec3(MURK.r, MURK.g, MURK.b),
				runs,
			);
			const left = lost.mul(through).negate().exp();
			const seen = mix(murk, bed, left);
			const broken = white.mul(
				detail === "plain"
					? float(0.6)
					: smoothstep(0.35, 0.65, this.#read(place.sub(flow.mul(time)).div(RIPPLES.fine)).z),
			);
			return mix(
				seen.mul(this.#mirror(eye, normal).oneMinus()),
				vec3(FOAM.r, FOAM.g, FOAM.b),
				broken,
			);
		})();
		/** What is reflected, which is as bright as the sky is, whatever light falls on the water. */
		material.emissiveNode = Fn(() => {
			const back = eye.negate().reflect(normal).toVar();
			const up = back.y.max(0);
			const sky = this.#sky
				? this.#sky.reflected(back, detail === "plain")
				: mix(this.#horizon, this.#zenith, up.pow(0.45));
			// Low down it is the banks, and the trees on them, that are seen in it.
			const clear = smoothstep(0.01, 0.2, up);
			const seen = mix(
				vec3(BANK.r, BANK.g, BANK.b).mul(this.#horizon.mul(0.5).add(0.5)),
				sky,
				clear,
			);
			return seen.mul(this.#mirror(eye, normal)).mul(white.mul(0.7).oneMinus());
		})();
		// It thins out to nothing at its edge, but far away only its own shape ends it.
		material.opacityNode = mix(
			smoothstep(-0.01, 0.07, depth),
			smoothstep(-0.06, 0.01, depth),
			smoothstep(30, 120, distance),
		);
		return material;
	}

	/** Share of the light from above that the surface gives back to the eye. */
	#mirror(eye: Node<"vec3">, normal: Node<"vec3">): Node<"float"> {
		const facing = eye.dot(normal).clamp(0, 1);
		return facing.oneMinus().pow(5).mul(0.94).add(0.045);
	}
}
