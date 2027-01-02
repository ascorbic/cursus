import {
	type BufferGeometry,
	type DataArrayTexture,
	Group,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	Mesh,
	type MeshLambertNodeMaterial,
	type Node,
	Sphere,
	Vector2,
	Vector3,
} from "three/webgpu";
import { uniform } from "three/tsl";
import { type BarrierInstances, barriersWithin } from "../streaming/barrier-mesh.ts";
import type { CoverPatch, CoverStreamer } from "../streaming/cover-streamer.ts";
import { FrameBudget } from "../streaming/frame-budget.ts";
import { createHedgeLeafMaterials, createStemMaterial, keptRank } from "./barrier-materials.ts";
import { barrierExample, quad, stem } from "./barrier-renderer.ts";
import { inSunlight } from "./daylight.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { DRAW_ORDER } from "./draw-order.ts";
import { lightAfter, type TwoSteps } from "./two-steps.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

export interface ShrubStats {
	/** Patches in GPU memory. */
	patches: number;
	/** Sprays of leaves and lengths of stem submitted this frame, before what is out of view is left out. */
	sprays: number;
	stems: number;
	triangles: number;
	gpuBytes: number;
	/** Patches waiting to be built or sent to the GPU. */
	waiting: number;
}

/** Share of the sky's light that bushes have wherever they are: above the floor of a wood some comes from the sides. */
const SPREAD = 0.55;

interface Part {
	mesh: Mesh<BufferGeometry, MeshLambertNodeMaterial>;
	counts: Uint32Array;
	kind: "sprays" | "stems";
	bytes: number;
}

/**
 * Draws bushes and saplings around a viewer, with the same leaves as hedges have.
 * Those of each patch are one draw, and go one by one with distance.
 */
export class ShrubRenderer {
	readonly object = new Group();
	readonly #cover: CoverStreamer;
	readonly #terrain: TerrainRenderer;
	readonly #surfaces: DetailSurfaces;
	readonly #origin = uniform(new Vector2());
	readonly #reach = uniform(0);
	#stems: MeshLambertNodeMaterial | undefined;
	#examples: Mesh[] = [];
	#leaves: TwoSteps | undefined;
	readonly #quad = quad();
	readonly #stem = stem();
	readonly #patches = new Map<CoverPatch, Part[]>();
	readonly #uploads = new FrameBudget(256 * 2 ** 10);
	readonly #fresh: Mesh[] = [];
	readonly #stats: ShrubStats = {
		patches: 0,
		sprays: 0,
		stems: 0,
		triangles: 0,
		gpuBytes: 0,
		waiting: 0,
	};

	constructor(cover: CoverStreamer, terrain: TerrainRenderer, surfaces: DetailSurfaces) {
		this.#cover = cover;
		this.#terrain = terrain;
		this.#surfaces = surfaces;
		this.#reach.value = cover.reach;
		this.object.name = "shrubs";
	}

	get #uniforms() {
		return { origin: this.#origin, reach: this.#reach, viewer: this.#terrain.viewer };
	}

	get stats(): Readonly<ShrubStats> {
		return this.#stats;
	}

	/** Gives them the pictures of leaves that trees have. Until then there are no bushes. */
	setLeaves(leaves: DataArrayTexture | undefined): void {
		if (leaves && !this.#leaves) {
			const light = (material: MeshLambertNodeMaterial, at: Node<"vec3">) =>
				this.#surfaces.lightUnder(material, at, { spread: SPREAD });
			this.#leaves = createHedgeLeafMaterials(leaves, this.#uniforms, light);
			this.#stems = createStemMaterial(leaves, this.#uniforms, light);
			this.#examples = [this.#leaves, this.#stems].map((each) => barrierExample(each));
			this.object.add(...this.#examples);
		} else if (!leaves && this.#leaves) {
			for (const patch of this.#patches.keys()) this.#drop(patch);
			this.object.remove(...this.#examples);
			this.#leaves.depths.dispose();
			this.#leaves.lit.dispose();
			this.#leaves = undefined;
			this.#stems?.dispose();
			this.#stems = undefined;
		}
	}

	/** Call after the terrain's update. */
	update(eye: { height: number }): void {
		for (const mesh of this.#fresh) mesh.frustumCulled = true;
		this.#fresh.length = 0;
		const { originEast, originNorth, spacing } = this.#terrain;
		this.#origin.value.set(originEast, originNorth);
		const stats = this.#stats;
		stats.waiting = this.#cover.waiting;
		stats.sprays = stats.stems = stats.triangles = 0;
		const wanted = new Set(this.#cover.patches);
		for (const patch of this.#patches.keys()) if (!wanted.has(patch)) this.#drop(patch);
		this.#uploads.beginFrame();
		for (const patch of wanted) {
			const parts = this.#patches.get(patch) ?? this.#create(patch);
			for (const { mesh, counts, kind } of parts) {
				const { center, radius } = mesh.geometry.boundingSphere!;
				const above = Math.max(0, Math.abs(eye.height - center.y) - radius);
				const distance = Math.hypot(patch.distance, above);
				const count = barriersWithin(counts, keptRank(distance, this.#cover.reach));
				(mesh.geometry as InstancedBufferGeometry).instanceCount = count;
				mesh.visible = count > 0 || this.#fresh.includes(mesh);
				mesh.position.set(patch.i * spacing - originEast, 0, originNorth - patch.j * spacing);
				stats[kind] += count;
				stats.triangles += count * (kind === "sprays" ? 2 : 12);
			}
		}
		stats.patches = this.#patches.size;
	}

	dispose(): void {
		this.setLeaves(undefined);
		for (const patch of this.#patches.keys()) this.#drop(patch);
		this.#quad.dispose();
		this.#stem.dispose();
	}

	#create(patch: CoverPatch): Part[] {
		const { shrubs } = patch;
		if (!shrubs || !this.#leaves) {
			if (shrubs) this.#stats.waiting++;
			return [];
		}
		if (!this.#uploads.take(bytesOf(shrubs.leaves) + bytesOf(shrubs.stems))) {
			this.#stats.waiting++;
			return [];
		}
		const parts = [
			...(shrubs.leaves ? [this.#part("sprays", shrubs.leaves, this.#leaves, shrubs.open)] : []),
			...(shrubs.stems ? [this.#part("stems", shrubs.stems, this.#stems!)] : []),
		];
		this.#patches.set(patch, parts);
		// The streamer has no more use for it.
		patch.shrubs = undefined;
		return parts;
	}

	#part(
		kind: Part["kind"],
		data: BarrierInstances,
		material: MeshLambertNodeMaterial | TwoSteps,
		casts = false,
	): Part {
		const shared = kind === "sprays" ? this.#quad : this.#stem;
		const geometry = new InstancedBufferGeometry();
		geometry.setAttribute("position", shared.getAttribute("position"));
		geometry.setIndex(shared.index);
		const { first, second, look } = data.columns;
		geometry.setAttribute("barrierFirst", new InstancedBufferAttribute(first, 4));
		geometry.setAttribute("barrierSecond", new InstancedBufferAttribute(second, 4));
		geometry.setAttribute("barrierLook", new InstancedBufferAttribute(look, 4, true));
		geometry.instanceCount = data.count;
		const [x, y, z, radius] = data.sphere;
		geometry.boundingSphere = new Sphere(new Vector3(x, y, z), radius);
		const mesh = new Mesh(
			geometry as BufferGeometry,
			"lit" in material ? material.depths : material,
		) as Part["mesh"];
		if ("lit" in material) lightAfter(mesh, material.lit);
		if (casts) inSunlight(mesh, "near");
		else mesh.receiveShadow = true;
		// Sent to the GPU now, in view or not.
		mesh.frustumCulled = false;
		mesh.renderOrder = "lit" in material ? DRAW_ORDER.bushes : DRAW_ORDER.solids;
		this.#fresh.push(mesh);
		this.object.add(mesh);
		const bytes = bytesOf(data);
		this.#stats.gpuBytes += bytes;
		return { mesh, counts: data.counts, kind, bytes };
	}

	#drop(patch: CoverPatch): void {
		for (const { mesh, bytes } of this.#patches.get(patch) ?? []) {
			const fresh = this.#fresh.indexOf(mesh);
			if (fresh >= 0) this.#fresh.splice(fresh, 1);
			this.object.remove(mesh);
			this.#stats.gpuBytes -= bytes;
			// Disposing a geometry destroys its buffers, so detach those that are shared.
			mesh.geometry.deleteAttribute("position");
			mesh.geometry.setIndex(null);
			mesh.geometry.dispose();
		}
		this.#patches.delete(patch);
	}
}

function bytesOf(data: BarrierInstances | undefined): number {
	if (!data) return 0;
	const { first, second, look } = data.columns;
	return first.byteLength + second.byteLength + look.byteLength;
}
