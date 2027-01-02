import {
	BufferAttribute,
	BufferGeometry,
	type DataArrayTexture,
	Group,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	Mesh,
	type MeshLambertNodeMaterial,
	type NodeMaterial,
	Sphere,
	Vector2,
	Vector3,
} from "three/webgpu";
import { uniform } from "three/tsl";
import type { BarrierRecord } from "../data/vectors.ts";
import {
	BARRIER_PATCH,
	type BarrierInstances,
	type BarrierMeshData,
	barriersWithin,
} from "../streaming/barrier-mesh.ts";
import type { LayerChunk } from "../streaming/chunk-layer.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import { FrameBudget } from "../streaming/frame-budget.ts";
import type { JobRunner } from "../streaming/job-runner.ts";
import type { VectorChunkData } from "../streaming/jobs.ts";
import {
	createBarrierMaterial,
	createHedgeLeafMaterials,
	createPieceMaterial,
	createStemMaterial,
	keptRank,
} from "./barrier-materials.ts";
import { inSunlight } from "./daylight.ts";
import { DRAW_ORDER } from "./draw-order.ts";
import { BYTES, example, FLOATS, SIGNED_BYTES, type Values } from "./examples.ts";
import type { DetailTier } from "./detail-tiers.ts";
import { lightAfter, type TwoSteps } from "./two-steps.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

export interface BarrierStats {
	/** Chunks of hedges and walls in GPU memory, and their triangles this frame, in view or not. */
	chunks: number;
	hullTriangles: number;
	/** Patches near the viewer, with the sprays of leaves and pieces of fence that they draw. */
	patches: number;
	sprays: number;
	pieces: number;
	/** And of stems and twigs. */
	stems: number;
	/** Triangles of those. */
	triangles: number;
	gpuBytes: number;
	/** Chunks and patches that are still to be made or sent to the GPU. */
	waiting: number;
}

interface Hull {
	mesh: Mesh<BufferGeometry, MeshLambertNodeMaterial>;
	near: BufferAttribute;
	far: BufferAttribute;
	bytes: number;
}

/** The boundaries of gardens in one chunk, a hull for each square that has any. */
interface Gardens {
	hulls: Hull[];
}

interface Part {
	mesh: Mesh<InstancedBufferGeometry, MeshLambertNodeMaterial>;
	counts: Uint32Array;
	kind: "sprays" | "pieces" | "stems";
	bytes: number;
}

interface Patch {
	readonly chunk: LayerChunk<VectorChunkData>;
	/** Its south-west corner, in metres from that of the chunk. */
	readonly east: number;
	readonly north: number;
	parts: Part[] | undefined;
	failed: boolean;
}

/** Metres from a chunk within which its hedges have all their lumps. */
const NEAR = 350;
/** Patches being laid out at once. */
const AT_ONCE = 3;
/** Patches stay this much further away than where they start, in metres. */
const SLACK = 24;

/** An example of what is drawn many times over near the viewer. */
export function barrierExample(
	material: NodeMaterial | TwoSteps,
	each: Readonly<Record<string, Values>> = { position: FLOATS(3) },
): Mesh {
	return example({
		each,
		instances: { barrierFirst: FLOATS(4), barrierSecond: FLOATS(4), barrierLook: BYTES },
		material,
		light: (mesh) => inSunlight(mesh, "near"),
		order: "lit" in material ? DRAW_ORDER.bushes : DRAW_ORDER.solids,
	});
}

/**
 * Draws hedges, fences and walls. Hedges and walls are drawn as far as features
 * are loaded. With a tier, hedges near the viewer have leaves, and there are fences.
 */
export class BarrierRenderer {
	readonly object = new Group();
	readonly #features: FeatureStreamer;
	readonly #terrain: TerrainRenderer;
	#jobs: JobRunner | undefined;
	readonly #origin = uniform(new Vector2());
	readonly #reach = uniform(0);
	readonly #hullMaterial: ReturnType<typeof createBarrierMaterial>;
	readonly #pieceMaterial: MeshLambertNodeMaterial;
	#leafMaterials: TwoSteps | undefined;
	#leafExamples: Mesh[] = [];
	#stemMaterial: MeshLambertNodeMaterial | undefined;
	readonly #hulls = new Map<LayerChunk<VectorChunkData>, Hull | undefined>();
	readonly #gardens = new Map<LayerChunk<VectorChunkData>, Gardens>();
	readonly #patches = new Map<string, Patch>();
	readonly #uploads = new FrameBudget(256 * 2 ** 10);
	readonly #quad = quad();
	readonly #box = box();
	readonly #stem = stem();
	#tier: DetailTier["barriers"] | undefined;
	#running = 0;
	#disposed = false;
	#lastError: unknown;
	readonly #fresh: Mesh[] = [];
	readonly #stats: BarrierStats = {
		chunks: 0,
		hullTriangles: 0,
		patches: 0,
		sprays: 0,
		pieces: 0,
		stems: 0,
		triangles: 0,
		gpuBytes: 0,
		waiting: 0,
	};

	constructor(options: { features: FeatureStreamer; terrain: TerrainRenderer }) {
		this.#features = options.features;
		this.#terrain = options.terrain;
		const uniforms = { origin: this.#origin, reach: this.#reach, viewer: this.#terrain.viewer };
		this.#hullMaterial = createBarrierMaterial(uniforms);
		this.#pieceMaterial = createPieceMaterial(uniforms);
		this.object.name = "barriers";
		this.object.add(
			example({
				each: { position: FLOATS(3), barrierSurface: SIGNED_BYTES, barrierLook: BYTES },
				material: this.#hullMaterial,
				light: inSunlight,
			}),
			barrierExample(this.#pieceMaterial, { position: FLOATS(3), normal: FLOATS(3) }),
		);
	}

	get stats(): Readonly<BarrierStats> {
		return this.#stats;
	}

	get lastError(): unknown {
		return this.#lastError;
	}

	/** Changes how much is drawn near the viewer, or stops it without a tier. See `CloseDetail`. */
	setTier(tier: undefined): void;
	setTier(tier: DetailTier["barriers"], jobs: JobRunner): void;
	setTier(tier: DetailTier["barriers"] | undefined, jobs?: JobRunner): void {
		this.#tier = tier;
		this.#jobs = jobs;
		if (tier) return;
		for (const key of this.#patches.keys()) this.#dropPatch(key);
		for (const chunk of this.#gardens.keys()) this.#dropGardens(chunk);
	}

	/** Gives hedges their leaves. Until then they have none. */
	setLeaves(leaves: DataArrayTexture | undefined): void {
		if (leaves && !this.#leafMaterials) {
			const uniforms = { origin: this.#origin, reach: this.#reach, viewer: this.#terrain.viewer };
			this.#leafMaterials = createHedgeLeafMaterials(leaves, uniforms);
			this.#stemMaterial = createStemMaterial(leaves, uniforms);
			this.#hullMaterial.thicket.value = leaves;
			this.#leafExamples = [this.#leafMaterials, this.#stemMaterial].map((each) =>
				barrierExample(each),
			);
			this.object.add(...this.#leafExamples);
		} else if (!leaves && this.#leafMaterials) {
			for (const key of this.#patches.keys()) this.#dropPatch(key);
			this.object.remove(...this.#leafExamples);
			this.#leafMaterials.depths.dispose();
			this.#leafMaterials.lit.dispose();
			this.#leafMaterials = undefined;
			this.#stemMaterial?.dispose();
			this.#stemMaterial = undefined;
		}
	}

	/** Call in every frame, after the terrain's update. */
	update(eye?: { easting: number; northing: number; height: number }): void {
		for (const mesh of this.#fresh) mesh.frustumCulled = true;
		this.#fresh.length = 0;
		const stats = this.#stats;
		stats.waiting = stats.hullTriangles = stats.sprays = stats.pieces = 0;
		stats.stems = stats.triangles = 0;
		const { originEast, originNorth } = this.#terrain;
		this.#origin.value.set(originEast, originNorth);
		this.#uploads.beginFrame();
		this.#drawHulls();
		this.#drawGardens(eye);
		const reach = this.#tier && this.#jobs ? this.#tier.reach : 0;
		this.#reach.value = this.#leafMaterials ? reach : 0;
		if (eye && reach > 0) this.#drawPatches(eye, reach);
		stats.patches = this.#patches.size;
	}

	dispose(): void {
		this.#disposed = true;
		for (const key of this.#patches.keys()) this.#dropPatch(key);
		for (const chunk of this.#gardens.keys()) this.#dropGardens(chunk);
		for (const hull of this.#hulls.values()) this.#dropHull(hull);
		this.#hulls.clear();
		this.#quad.dispose();
		this.#box.dispose();
		this.#stem.dispose();
		this.#stemMaterial?.dispose();
		this.#hullMaterial.dispose();
		this.#pieceMaterial.dispose();
		this.#leafMaterials?.depths.dispose();
		this.#leafMaterials?.lit.dispose();
	}

	#drawHulls(): void {
		const { vectors } = this.#features;
		const stats = this.#stats;
		for (const [chunk, hull] of this.#hulls) {
			if (chunk.data !== undefined) continue;
			this.#dropHull(hull);
			this.#hulls.delete(chunk);
		}
		for (const chunk of vectors.loaded) {
			if (!this.#hulls.has(chunk)) {
				const { barriers } = chunk.data!;
				if (barriers && !this.#uploads.take(bytesOf(barriers))) {
					stats.waiting++;
					continue;
				}
				this.#hulls.set(chunk, barriers && this.#createHull(barriers));
			}
			const hull = this.#hulls.get(chunk);
			if (!hull) continue;
			const { mesh, near, far } = hull;
			const index = chunk.distance < NEAR ? near : far;
			if (mesh.geometry.index !== index) mesh.geometry.setIndex(index);
			stats.hullTriangles += index.count / 3;
			this.#place(mesh, chunk, 0, 0);
		}
	}

	/** What is around gardens, which is invented, so there is none of it without a tier. */
	#drawGardens(eye?: { easting: number; northing: number }): void {
		const gardens = this.#tier?.gardens;
		const { vectors } = this.#features;
		const reach = gardens?.reach ?? 0;
		for (const chunk of this.#gardens.keys()) {
			if (chunk.data === undefined || chunk.distance > reach + 2 * SLACK) this.#dropGardens(chunk);
		}
		if (!gardens || !eye) return;
		for (const chunk of vectors.loaded) {
			const squares = chunk.data!.gardens;
			if (squares.length === 0 || chunk.distance > reach) continue;
			let made = this.#gardens.get(chunk);
			if (!made) this.#gardens.set(chunk, (made = { hulls: [] }));
			while (made.hulls.length < squares.length) {
				const next = squares[made.hulls.length]!;
				if (!this.#uploads.take(bytesOf(next))) {
					this.#stats.waiting++;
					break;
				}
				// Low walls and fences cast too little to see into a map that reaches far.
				made.hulls.push(this.#createHull(next, gardens.shadows));
			}
			const { grid } = vectors;
			const x = eye.easting - grid.toEasting(chunk.x, 0);
			const y = eye.northing - grid.toNorthing(chunk.y, 0);
			for (const { mesh, near, far } of made.hulls) {
				const { center, radius } = mesh.geometry.boundingSphere!;
				const away = Math.max(0, Math.hypot(center.x - x, center.z + y) - radius);
				mesh.visible = away < reach || this.#fresh.includes(mesh);
				if (!mesh.visible) continue;
				const index = away < gardens.near ? near : far;
				if (mesh.geometry.index !== index) mesh.geometry.setIndex(index);
				this.#stats.hullTriangles += index.count / 3;
				this.#place(mesh, chunk, 0, 0);
			}
		}
	}

	#dropGardens(chunk: LayerChunk<VectorChunkData>): void {
		for (const hull of this.#gardens.get(chunk)?.hulls ?? []) this.#dropHull(hull);
		this.#gardens.delete(chunk);
	}

	#place(mesh: Mesh, { x, y }: { x: number; y: number }, east: number, north: number): void {
		const { grid } = this.#features.vectors;
		this.#terrain.toScene(
			grid.toEasting(x, 0) + east,
			grid.toNorthing(y, 0) + north,
			0,
			mesh.position,
		);
	}

	#drawPatches(eye: { easting: number; northing: number; height: number }, reach: number): void {
		const { vectors } = this.#features;
		const { grid } = vectors;
		const stats = this.#stats;
		const away = (chunk: { x: number; y: number }, east: number, north: number) => {
			const x = eye.easting - grid.toEasting(chunk.x, 0) - east;
			const y = eye.northing - grid.toNorthing(chunk.y, 0) - north;
			return Math.hypot(Math.max(-x, 0, x - BARRIER_PATCH), Math.max(-y, 0, y - BARRIER_PATCH));
		};
		for (const [key, patch] of this.#patches) {
			if (patch.chunk.data && away(patch.chunk, patch.east, patch.north) < reach + SLACK) continue;
			this.#dropPatch(key);
		}
		const wanted: { patch: Patch; key: string; distance: number }[] = [];
		const many = grid.size / BARRIER_PATCH;
		for (const chunk of vectors.loaded) {
			if (chunk.distance > reach || chunk.data!.records.barriers.length === 0) continue;
			const x = (eye.easting - grid.toEasting(chunk.x, 0)) / BARRIER_PATCH;
			const y = (eye.northing - grid.toNorthing(chunk.y, 0)) / BARRIER_PATCH;
			const far = reach / BARRIER_PATCH;
			for (let j = Math.max(0, Math.floor(y - far)); j <= Math.min(many - 1, y + far); j++) {
				for (let i = Math.max(0, Math.floor(x - far)); i <= Math.min(many - 1, x + far); i++) {
					const [east, north] = [i * BARRIER_PATCH, j * BARRIER_PATCH];
					const distance = away(chunk, east, north);
					const key = `${chunk.x},${chunk.y}/${i},${j}`;
					if (distance > reach || this.#patches.has(key)) continue;
					const patch = { chunk, east, north, parts: undefined, failed: false };
					wanted.push({ patch, key, distance });
				}
			}
		}
		wanted.sort((a, b) => a.distance - b.distance);
		// There is no hurry for the leaves, but a patch is made with them or without.
		const ready = this.#leafMaterials !== undefined;
		for (const { patch, key } of ready ? wanted : []) {
			if (this.#running >= AT_ONCE) break;
			this.#start(patch, key);
		}
		stats.waiting +=
			this.#running +
			(ready ? wanted.filter(({ key }) => !this.#patches.has(key)).length : wanted.length);
		for (const { chunk, east, north, parts } of this.#patches.values()) {
			if (!parts) continue;
			for (const { mesh, counts, kind } of parts) {
				const { center, radius } = mesh.geometry.boundingSphere!;
				const above = Math.max(0, Math.abs(eye.height - center.y) - radius);
				const distance = Math.hypot(away(chunk, east, north), above);
				const count = barriersWithin(counts, keptRank(distance, reach));
				mesh.geometry.instanceCount = count;
				mesh.visible = count > 0 || this.#fresh.includes(mesh);
				this.#place(mesh, chunk, 0, 0);
				stats[kind] += count;
				stats.triangles += count * (kind === "sprays" ? 2 : 12);
			}
		}
	}

	#start(patch: Patch, key: string): void {
		const { chunk, east, north } = patch;
		this.#patches.set(key, patch);
		const { records, plan } = chunk.data!;
		const near = records.barriers.flatMap((each, k) =>
			reaches(each, east, north) ? [[each, plan.hedges[k]] as const] : [],
		);
		if (near.length === 0) {
			patch.parts = [];
			return;
		}
		this.#running++;
		this.#jobs!.run("barrier-detail", {
			barriers: near.map(([barrier]) => barrier),
			hedges: near.map(([, name]) => name),
			gates: plan.gates,
			east,
			north,
		})
			.then(
				(detail) => {
					if (this.#disposed || this.#patches.get(key) !== patch || !this.#leafMaterials) return;
					patch.parts = [];
					if (detail?.leaves) {
						patch.parts.push(this.#createPart("sprays", detail.leaves, this.#leafMaterials));
					}
					if (detail?.pieces) {
						patch.parts.push(this.#createPart("pieces", detail.pieces, this.#pieceMaterial));
					}
					if (detail?.stems && this.#stemMaterial) {
						patch.parts.push(this.#createPart("stems", detail.stems, this.#stemMaterial));
					}
				},
				(error: unknown) => {
					patch.failed = true;
					this.#lastError = error;
				},
			)
			.finally(() => this.#running--);
	}

	#createPart(
		kind: Part["kind"],
		data: BarrierInstances,
		material: MeshLambertNodeMaterial | TwoSteps,
	): Part {
		const isLeaves = "lit" in material;
		const shared = { sprays: this.#quad, pieces: this.#box, stems: this.#stem }[kind];
		const geometry = new InstancedBufferGeometry();
		geometry.setAttribute("position", shared.getAttribute("position"));
		if (kind === "pieces") geometry.setAttribute("normal", shared.getAttribute("normal"));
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
			isLeaves ? material.depths : material,
		) as unknown as Part["mesh"];
		if (isLeaves) lightAfter(mesh, material.lit);
		// Too fine for the maps that reach far, where the hedge behind the leaves casts alone.
		inSunlight(mesh, "near");
		this.#show(mesh, isLeaves ? DRAW_ORDER.bushes : DRAW_ORDER.solids);
		const bytes = first.byteLength + second.byteLength + look.byteLength;
		this.#stats.gpuBytes += bytes;
		return { mesh, counts: data.counts, kind, bytes };
	}

	#createHull(data: BarrierMeshData, where: "near" | "everywhere" = "everywhere"): Hull {
		const geometry = new BufferGeometry();
		geometry.setAttribute("position", new BufferAttribute(data.positions, 3));
		geometry.setAttribute("barrierSurface", new BufferAttribute(data.surfaces, 4, true));
		geometry.setAttribute("barrierLook", new BufferAttribute(data.looks, 4, true));
		const near = new BufferAttribute(data.near, 1);
		const far = new BufferAttribute(data.far, 1);
		geometry.setIndex(far);
		const [x, y, z, radius] = data.sphere;
		geometry.boundingSphere = new Sphere(new Vector3(x, y, z), radius);
		const mesh = new Mesh(geometry, this.#hullMaterial);
		inSunlight(mesh, where);
		this.#show(mesh, DRAW_ORDER.solids);
		const bytes = bytesOf(data);
		this.#stats.gpuBytes += bytes;
		this.#stats.chunks++;
		return { mesh, near, far, bytes };
	}

	/** Sent to the GPU now, in view or not. */
	#show(mesh: Mesh, order: number): void {
		mesh.frustumCulled = false;
		mesh.renderOrder = order;
		this.#fresh.push(mesh);
		this.object.add(mesh);
	}

	#dropHull(hull: Hull | undefined): void {
		if (!hull) return;
		this.#remove(hull.mesh, hull.bytes);
		this.#stats.chunks--;
		hull.mesh.geometry.dispose();
	}

	#dropPatch(key: string): void {
		const patch = this.#patches.get(key);
		this.#patches.delete(key);
		for (const { mesh, bytes } of patch?.parts ?? []) {
			this.#remove(mesh, bytes);
			// Disposing a geometry destroys its buffers, so detach those that are shared.
			mesh.geometry.deleteAttribute("position");
			mesh.geometry.deleteAttribute("normal");
			mesh.geometry.setIndex(null);
			mesh.geometry.dispose();
		}
	}

	#remove(mesh: Mesh, bytes: number): void {
		const fresh = this.#fresh.indexOf(mesh);
		if (fresh >= 0) this.#fresh.splice(fresh, 1);
		this.object.remove(mesh);
		this.#stats.gpuBytes -= bytes;
	}
}

function reaches({ bounds }: BarrierRecord, east: number, north: number): boolean {
	const [west, south, right, top] = bounds;
	const size = BARRIER_PATCH * 100;
	// Half of a gate beyond its end is enough for the gate to be in this patch.
	const more = 200;
	return (
		right >= east * 100 - more &&
		west <= east * 100 + size + more &&
		top >= north * 100 - more &&
		south <= north * 100 + size + more
	);
}

function bytesOf({ positions, surfaces, looks, near, far }: BarrierMeshData): number {
	return [positions, surfaces, looks, near, far].reduce((sum, each) => sum + each.byteLength, 0);
}

/** A square card, which each spray of leaves is. */
export function quad(): BufferGeometry {
	const geometry = new BufferGeometry();
	const corners = new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]);
	geometry.setAttribute("position", new BufferAttribute(corners, 3));
	geometry.setIndex([0, 1, 2, 2, 1, 3]);
	return geometry;
}

/** Sides of a stem. */
const SIDES = 6;

/** A tube of radius 1 from y of 0 to 1, without ends, which are always inside something or too thin to see. */
export function stem(): BufferGeometry {
	const positions: number[] = [];
	const index: number[] = [];
	for (let k = 0; k <= SIDES; k++) {
		const turn = (k / SIDES) * 2 * Math.PI;
		for (const y of [0, 1]) positions.push(Math.cos(turn), y, Math.sin(turn));
		if (k === 0) continue;
		const at = k * 2;
		index.push(at - 2, at - 1, at, at, at - 1, at + 1);
	}
	const geometry = new BufferGeometry();
	geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
	geometry.setIndex(index);
	return geometry;
}

/** A box from y of 0 to 1, and from -1 to 1 across. */
export function box(): BufferGeometry {
	const positions: number[] = [];
	const normals: number[] = [];
	const index: number[] = [];
	for (let axis = 0; axis < 3; axis++) {
		for (const side of [-1, 1]) {
			const first = positions.length / 3;
			for (const [a, b] of [
				[-1, -1],
				[1, -1],
				[1, 1],
				[-1, 1],
			] as const) {
				const at = [0, 0, 0];
				at[axis] = side;
				at[(axis + 1) % 3] = a * side;
				at[(axis + 2) % 3] = b;
				positions.push(at[0]!, (at[1]! + 1) / 2, at[2]!);
				const normal = [0, 0, 0];
				normal[axis] = side;
				normals.push(...normal);
			}
			index.push(first, first + 1, first + 2, first, first + 2, first + 3);
		}
	}
	const geometry = new BufferGeometry();
	geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
	geometry.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
	geometry.setIndex(index);
	return geometry;
}
