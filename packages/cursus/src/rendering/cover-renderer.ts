import {
	BufferAttribute,
	BufferGeometry,
	type DataArrayTexture,
	DataTexture,
	DoubleSide,
	Group,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	Mesh,
	MeshLambertNodeMaterial,
	type Node,
	Sphere,
	Vector2,
	Vector3,
} from "three/webgpu";
import {
	attribute,
	cos,
	float,
	int,
	ivec2,
	mix,
	modelWorldMatrix,
	positionGeometry,
	select,
	sin,
	smoothstep,
	sqrt,
	textureLoad,
	transformNormalToView,
	uniform,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import type { CoverPatch, CoverStreamer } from "../streaming/cover-streamer.ts";
import { FrameBudget } from "../streaming/frame-budget.ts";
import { type CoverData, countWithin, FADE_START } from "../streaming/ground-cover.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { DRAW_ORDER } from "./draw-order.ts";
import { BYTES, example, FLOATS, SIGNED_BYTES } from "./examples.ts";
import { groundShade } from "./material.ts";
import {
	CARD_HALVES,
	CARDS,
	createPicturedMaterials,
	createPicturedModels,
} from "./pictured-plants.ts";
import { CORNER_PIXELS, createPlantModels, KITES, SOLID, STIFF } from "./plant-models.ts";
import { releaseValues } from "./release.ts";
import { quickShadows } from "./shadow-filters.ts";
import { lightAfter, type TwoSteps } from "./two-steps.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";
import { gustAt, gustFront } from "./wind.ts";

export interface CoverStats {
	/** Patches in GPU memory, and those drawn this frame if they are in view. */
	patches: number;
	shown: number;
	/** Plants in GPU memory, and those submitted this frame, before what is out of view is left out. */
	plants: number;
	submitted: number;
	triangles: number;
	gpuBytes: number;
	/** Patches waiting to be built or sent to the GPU. */
	waiting: number;
}

interface PatchMesh extends Mesh<InstancedBufferGeometry, MeshLambertNodeMaterial> {
	userData: { grown: number; counts: Uint32Array; bytes: number; plants: number };
}

/**
 * Shares of the reach between which each plant goes from all of its kites to the first
 * half of them, which grow wider for it. Patches all beyond that are drawn with those alone.
 */
const HALVES = { from: 0.2, to: 0.34, wider: 0.8 } as const;

/** Seconds in which plants come up that were built too late to have faded in with distance. */
const GROW = 0.6;
const NAMES = ["coverFoot", "coverGround", "coverKind", "coverSlope"] as const;

/** Draws the plants around a viewer, one draw for each patch in view. */
export class CoverRenderer {
	readonly object = new Group();
	readonly #cover: CoverStreamer;
	readonly #terrain: TerrainRenderer;
	readonly #models: DataTexture;
	readonly #origin = uniform(new Vector2());
	readonly #material: MeshLambertNodeMaterial;
	/** Lights what `#material` finds to be in front, for plants with pictures. */
	readonly #lit: MeshLambertNodeMaterial | undefined;
	/** Pieces that each plant is made of, and the share of the reach beyond which it has half of them. */
	readonly #pieces: number;
	readonly #halved: number;
	readonly #corners: BufferAttribute;
	readonly #index: BufferAttribute;
	readonly #meshes = new Map<CoverPatch, PatchMesh>();
	readonly #uploads = new FrameBudget(384 * 2 ** 10);
	readonly #fresh: PatchMesh[] = [];
	readonly #stats: CoverStats = {
		patches: 0,
		shown: 0,
		plants: 0,
		submitted: 0,
		triangles: 0,
		gpuBytes: 0,
		waiting: 0,
	};

	/** Without `pictures`, which are from `buildPlantPictures`, its plants are those of `PLANTS`. */
	constructor(
		cover: CoverStreamer,
		terrain: TerrainRenderer,
		surfaces: DetailSurfaces,
		pictures?: DataArrayTexture,
	) {
		this.#cover = cover;
		this.#terrain = terrain;
		this.#models = pictures ? createPicturedModels() : createPlantModels();
		const around = [this.#origin, cover.reach, terrain.viewer, surfaces] as const;
		const made: TwoSteps | undefined =
			pictures && createPicturedMaterials(this.#models, pictures, ...around);
		this.#material = made?.depths ?? createCoverMaterial(this.#models, ...around);
		this.#lit = made?.lit;
		const pieces = (this.#pieces = pictures ? CARDS : KITES);
		this.#halved = pictures ? CARD_HALVES.to : HALVES.to;
		// The place of a corner is looked up by its number.
		const corners = new Float32Array(pieces * 4 * 3);
		const index: number[] = [];
		for (let k = 0; k < pieces * 4; k++) corners[k * 3] = k;
		for (let k = 0; k < pieces * 4; k += 4) index.push(k, k + 1, k + 2, k + 2, k + 1, k + 3);
		this.#corners = new BufferAttribute(corners, 3);
		this.#index = new BufferAttribute(new Uint16Array(index), 1);
		this.object.name = "ground cover";
		this.object.add(
			example({
				each: { position: FLOATS(3) },
				instances: {
					coverFoot: FLOATS(4),
					coverGround: BYTES,
					coverKind: BYTES,
					coverSlope: SIGNED_BYTES,
				},
				material: made ?? this.#material,
				light: (mesh) => (mesh.receiveShadow = true),
				order: made ? DRAW_ORDER.bushes : DRAW_ORDER.plants,
			}),
		);
	}

	get stats(): Readonly<CoverStats> {
		return this.#stats;
	}

	/** Call after the terrain's update, with the lattice position of the scene's origin in metres. */
	update(eye: { easting: number; northing: number; height: number }, seconds: number): void {
		const { originEast, originNorth } = this.#terrain;
		this.#origin.value.set(originEast, originNorth);
		for (const mesh of this.#fresh) {
			mesh.frustumCulled = true;
			for (const lit of mesh.children) lit.frustumCulled = true;
			// The GPU has a copy now.
			for (const name of NAMES) {
				releaseValues(mesh.geometry.getAttribute(name) as BufferAttribute);
			}
		}
		this.#fresh.length = 0;

		const wanted = new Set(this.#cover.patches);
		for (const [patch, mesh] of this.#meshes) {
			if (!wanted.has(patch)) this.#drop(patch, mesh);
		}
		const stats = this.#stats;
		stats.waiting = this.#cover.waiting;
		stats.shown = stats.submitted = stats.triangles = 0;
		this.#uploads.beginFrame();
		for (const patch of wanted) {
			let mesh = this.#meshes.get(patch);
			if (!mesh) {
				if (!patch.data) continue;
				if (!this.#uploads.take(bytesOf(patch.data))) {
					stats.waiting++;
					continue;
				}
				mesh = this.#create(patch.data);
				this.#meshes.set(patch, mesh);
				// The streamer has no more use for it.
				patch.data = undefined;
			}
			const { userData, geometry, position } = mesh;
			const sphere = geometry.boundingSphere!;
			const above = Math.max(0, Math.abs(eye.height - sphere.center.y) - sphere.radius);
			const away = Math.hypot(patch.distance, above) / this.#cover.reach;
			geometry.instanceCount = countWithin(userData.counts, away);
			mesh.visible = geometry.instanceCount > 0 || this.#fresh.includes(mesh);
			// Out of sight, it will fade in with distance, so it need not grow as well.
			userData.grown = mesh.visible ? Math.min(1, userData.grown + seconds / GROW) : 1;
			const { spacing } = this.#terrain;
			position.set(patch.i * spacing - originEast, 0, originNorth - patch.j * spacing);
			if (!mesh.visible) continue;
			const pieces = away >= this.#halved ? this.#pieces / 2 : this.#pieces;
			geometry.setDrawRange(0, pieces * 6);
			stats.shown++;
			stats.submitted += geometry.instanceCount;
			stats.triangles += geometry.instanceCount * pieces * 2;
		}
	}

	dispose(): void {
		for (const [patch, mesh] of this.#meshes) this.#drop(patch, mesh);
		this.#material.dispose();
		this.#lit?.dispose();
		this.#models.dispose();
	}

	#create(data: CoverData): PatchMesh {
		const geometry = new InstancedBufferGeometry();
		geometry.setAttribute("position", this.#corners);
		geometry.setIndex(this.#index);
		geometry.setAttribute("coverFoot", new InstancedBufferAttribute(data.feet, 4));
		geometry.setAttribute("coverGround", new InstancedBufferAttribute(data.ground, 4, true));
		geometry.setAttribute("coverKind", new InstancedBufferAttribute(data.kinds, 4, true));
		geometry.setAttribute("coverSlope", new InstancedBufferAttribute(data.slopes, 4, true));
		geometry.instanceCount = data.count;
		const middle = (data.low + data.high) / 2;
		const half = (this.#cover.patch * this.#terrain.spacing) / 2;
		geometry.boundingSphere = new Sphere(
			new Vector3(half, middle, -half),
			Math.hypot(half, half, data.high - middle) + 1.5,
		);
		const mesh = new Mesh(geometry as BufferGeometry, this.#material) as unknown as PatchMesh;
		const bytes = bytesOf(data);
		mesh.userData = { grown: 0, counts: data.counts, bytes, plants: data.count };
		// Sent to the GPU now, in view or not.
		mesh.frustumCulled = false;
		// They cast none: there are too many, and the ground has their shade in its texture.
		mesh.receiveShadow = true;
		mesh.renderOrder = this.#lit ? DRAW_ORDER.bushes : DRAW_ORDER.plants;
		if (this.#lit) {
			const lit = lightAfter(mesh, this.#lit);
			lit.userData = mesh.userData;
			// It uses more of the values than `mesh` does, and has to send those before they are let go.
			lit.frustumCulled = false;
		}
		this.#fresh.push(mesh);
		this.object.add(mesh);
		this.#count(mesh, 1);
		return mesh;
	}

	#count({ userData }: PatchMesh, sign: 1 | -1): void {
		this.#stats.patches += sign;
		this.#stats.plants += sign * userData.plants;
		this.#stats.gpuBytes += sign * userData.bytes;
	}

	#drop(patch: CoverPatch, mesh: PatchMesh): void {
		const { geometry } = mesh;
		const fresh = this.#fresh.indexOf(mesh);
		if (fresh >= 0) this.#fresh.splice(fresh, 1);
		this.#meshes.delete(patch);
		this.object.remove(mesh);
		this.#count(mesh, -1);
		// Disposing a geometry destroys its buffers, so detach those that all patches share.
		geometry.deleteAttribute("position");
		geometry.setIndex(null);
		geometry.dispose();
	}
}

function bytesOf({ feet, ground, kinds, slopes }: CoverData): number {
	return feet.byteLength + ground.byteLength + kinds.byteLength + slopes.byteLength;
}

/**
 * Stands each plant on its place, scaled down towards the end of its reach, and
 * gives it the colour and lighting of the ground beneath, so that plants and bare
 * ground come to the same thing in the distance.
 */
function createCoverMaterial(
	models: DataTexture,
	origin: Node<"vec2">,
	reach: number,
	viewer: Node<"vec3">,
	surfaces: DetailSurfaces,
): MeshLambertNodeMaterial {
	const foot = attribute<"vec4">("coverFoot", "vec4");
	const ground = attribute<"vec4">("coverGround", "vec4");
	const kind = attribute<"vec4">("coverKind", "vec4");
	const slope = attribute<"vec4">("coverSlope", "vec4");
	const grown = uniform(0).onObjectUpdate((frame, self) => {
		self.value = ((frame.object as Mesh).userData as PatchMesh["userData"]).grown;
	});

	const column = int(positionGeometry.x.add(0.5)).mul(CORNER_PIXELS);
	const row = int(kind.z.mul(255).add(0.5));
	const pixel = (n: number) => textureLoad(models, ivec2(column.add(n), row)) as Node<"vec4">;
	const spine = pixel(0);
	const side = pixel(1);
	const tint = pixel(2);

	const root = modelWorldMatrix.mul(vec4(foot.xyz, 1)).xyz;
	const distance = root.distance(viewer);
	const far = distance.div(reach);
	const end = kind.y.max(0.004);
	const seen = smoothstep(0, 1, end.sub(far).div(end.mul(1 - FADE_START)));
	const size = foot.w.mul(seen).mul(grown);

	const turn = kind.x.mul(2 * Math.PI);
	const turned = (at: Node<"vec3">) =>
		vec3(
			at.x.mul(cos(turn)).sub(at.z.mul(sin(turn))),
			at.y,
			at.x.mul(sin(turn)).add(at.z.mul(cos(turn))),
		);
	// There are fewer plants further away, so their leaves are wider, to cover as much.
	const solid = tint.w.greaterThan(0.5).and(tint.w.lessThan((1 + SOLID) / 2));
	const stiff = solid.or(tint.w.greaterThan(STIFF / 2).and(tint.w.lessThan(0.5)));
	const width = select(
		stiff,
		float(1),
		select(tint.w.greaterThan(0.5), distance.mul(0.07).add(1), distance.mul(0.035).add(1)),
	);
	const gone = smoothstep(HALVES.from, HALVES.to, far);
	const halved = select(
		positionGeometry.x.lessThan((KITES / 2) * 4 - 0.5),
		select(stiff, float(1), gone.mul(HALVES.wider).add(1)),
		gone.oneMinus(),
	);
	const shape = turned(spine.xyz.add(side.xyz.mul(width).mul(halved))).mul(size);
	const place = vec2(root.x.add(origin.x), origin.y.sub(root.z));
	const gust = gustAt(root, origin, slope.w.mul(1.5));
	const front = gustFront(root, origin);
	// Tall grass gives way to a gust, and short turf hardly moves.
	const gives = smoothstep(0.15, 0.6, size).mul(front);
	const loose = select(stiff, float(0), spine.y.mul(size));
	const sway = spine.y.mul(loose).mul(gust.mul(0.09).add(0.05).add(gives.mul(0.3)));
	// Each leans a way of its own.
	const lean = select(solid, float(0), spine.y.mul(size)).mul(0.35);
	const up = sqrt(float(1).sub(slope.xy.dot(slope.xy)).max(0.05));
	const x = shape.x.add(sway).add(lean.mul(slope.z.sub(0.5)));
	const z = shape.z.add(sway.mul(0.5)).add(lean.mul(slope.w.sub(0.5)));
	const downhill = x.mul(slope.x).add(z.mul(slope.y)).div(up);

	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	material.contextNode = quickShadows();
	material.positionNode = foot.xyz.add(vec3(x, shape.y.sub(downhill), z));

	const normal = vec3(slope.x, up, slope.y);
	const away = smoothstep(0.35, 0.95, far);
	const faces = turned(vec3(spine.x, 0.05, spine.z))
		.normalize()
		.mul(0.27)
		.mul(away.oneMinus());
	material.normalNode = transformNormalToView(
		varying(normal.add(select(spine.y.greaterThan(0.01), faces, vec3(0)))),
	).normalize();

	const earth = groundShade(
		ground.xyz.mul(ground.xyz),
		ground.w,
		place,
		normal.y,
		surfaces.groundNoise(place),
	);
	// Dark at the foot, where little light reaches, and light at the tip.
	const standing = mix(float(0.36), float(1.6), spine.w.clamp());
	const mound = mix(float(0.84), float(1), spine.w.clamp());
	const shade = mix(select(solid, mound, standing), float(1), away);
	const dry = kind.w.mul(slope.z).mul(spine.w).mul(away.oneMinus());
	const fresh = mix(vec3(0.9, 1.04, 0.84), vec3(1.32, 1.17, 0.96), dry.mul(1.4).clamp());
	// Bent over, leaves show their pale backs to the sky.
	const turnedOver = gives.mul(spine.w.clamp()).mul(0.4).add(1);
	const leaf = earth
		.mul(shade)
		.mul(mix(tint.xyz, vec3(1), away))
		// Much of a mound is moss and bare earth.
		.mul(select(solid, vec3(1.16, 1, 1.12), vec3(1)))
		.mul(mix(fresh, vec3(1), away))
		.mul(turnedOver);
	// Their colours are as things look in sunlight, which is brighter than what they give back of it.
	const flower = tint.xyz.mul(0.7).mul(mix(float(0.75), float(1.05), spine.w.clamp()));
	// Less of the sky is seen from down among the blades.
	const open = mix(float(0.55), float(1), spine.w.clamp().max(away));
	surfaces.lightUnder(material, root, { open });
	material.colorNode = varying(select(tint.w.greaterThan(0.5), leaf, flower));
	return material;
}
