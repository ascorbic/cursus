import {
	BufferAttribute,
	BufferGeometry,
	Group,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	Mesh,
	type MeshLambertNodeMaterial,
	Sphere,
	Vector3,
} from "three/webgpu";
import type { ChunkLayer, LayerChunk } from "../streaming/chunk-layer.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import { FrameBudget } from "../streaming/frame-budget.ts";
import type { TreeChunkData, VectorChunkData } from "../streaming/jobs.ts";
import type { SolidMeshData } from "../streaming/solid-mesh.ts";
import type { TreeInstances } from "../streaming/tree-instances.ts";
import { BarrierRenderer } from "./barrier-renderer.ts";
import { inSunlight } from "./daylight.ts";
import { DeckRenderer } from "./deck-renderer.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import {
	createSolidMaterial,
	createTreeGeometry,
	createTreeMaterial,
} from "./feature-materials.ts";
import { releaseValues } from "./release.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";
import { ThingRenderer } from "./thing-renderer.ts";
import { WireRenderer } from "./wire-renderer.ts";
import { type WaterDetail, WaterRenderer } from "./water-renderer.ts";

export interface FeatureRendererOptions {
	features: FeatureStreamer;
	/** Gives the scene its origin. Update it first in every frame. */
	terrain: TerrainRenderer;
	/** Data sent to the GPU per frame, in bytes. Default 512 KiB. A larger chunk has a frame to itself. */
	uploadBudget?: number;
}

export interface FeatureStats {
	/** Chunks of buildings and of trees in GPU memory, and waiting to be sent there. */
	meshes: number;
	waiting: number;
	/** Buildings and stones, and trees, in GPU memory. */
	solids: number;
	trees: number;
	gpuBytes: number;
}

interface Drawn {
	readonly mesh: Mesh<BufferGeometry, MeshLambertNodeMaterial>;
	readonly solids: number;
	readonly trees: number;
	readonly bytes: number;
	/** Buffers of its own, to let go of once the GPU has a copy. */
	readonly buffers: BufferAttribute[];
	/** How much of a mesh of solids is buildings. The rest of it is blocks. */
	readonly buildingIndices: number;
	readonly indices: number;
	/** Which of the two are drawn. */
	buildings: boolean;
	blocks: boolean;
}

/**
 * Draws the buildings, stones, trees, decks, barriers, things, wires and water that a feature streamer has loaded,
 * with one mesh for each chunk of each of the first three. Add `object` to the scene, and call
 * `update` in every frame after the terrain's.
 */
export class FeatureRenderer {
	readonly object = new Group();
	/** Hedges, fences and walls. */
	readonly barriers: BarrierRenderer;
	/** Rivers, streams and ponds. */
	readonly water: WaterRenderer;
	/** Gates, pylons and other single objects. */
	readonly things: ThingRenderer;
	/** Overhead lines. */
	readonly wires: WireRenderer;
	readonly #features: FeatureStreamer;
	#plainTrees = true;
	readonly #terrain: TerrainRenderer;
	readonly #decks: DeckRenderer;
	readonly #uploads: FrameBudget;
	#solidMaterial = createSolidMaterial();
	readonly #treeMaterial = createTreeMaterial();
	readonly #treeGeometry = createTreeGeometry();
	readonly #solids = new Map<LayerChunk<VectorChunkData>, Drawn | undefined>();
	readonly #trees = new Map<LayerChunk<TreeChunkData>, Drawn | undefined>();
	readonly #fresh: Drawn[] = [];
	readonly #stats: FeatureStats = { meshes: 0, waiting: 0, solids: 0, trees: 0, gpuBytes: 0 };

	constructor(options: FeatureRendererOptions) {
		this.#features = options.features;
		this.#terrain = options.terrain;
		this.#uploads = new FrameBudget(options.uploadBudget ?? 512 * 2 ** 10);
		this.object.name = "features";
		this.#decks = new DeckRenderer(options.features, options.terrain);
		this.object.add(this.#decks.object);
		this.barriers = new BarrierRenderer(options);
		this.object.add(this.barriers.object);
		this.things = new ThingRenderer(options);
		this.object.add(this.things.object);
		this.wires = new WireRenderer(options);
		this.object.add(this.wires.object);
		this.water = new WaterRenderer(options.features, options.terrain);
		this.object.add(this.water.object);
	}

	get stats(): Readonly<FeatureStats> {
		return this.#stats;
	}

	/** Without the viewer's position, there is nothing that is only drawn near them. */
	update(eye?: { easting: number; northing: number; height: number }): void {
		this.#decks.update();
		this.barriers.update(eye);
		this.things.update(eye);
		this.wires.update();
		this.water.update();
		this.#finishUploads();
		this.#uploads.beginFrame();
		this.#stats.waiting = 0;
		const { vectors, trees } = this.#features;
		this.#follow(vectors, this.#solids, ({ mesh }) => mesh && this.#prepareSolids(mesh));
		if (!this.#plainTrees) return;
		this.#follow(trees, this.#trees, ({ instances }) => instances && this.#prepareTrees(instances));
	}

	/** Stops drawing trees, or starts again, for when something else draws them; see `CloseDetail`. */
	showTrees(show: boolean): void {
		if (show === this.#plainTrees) return;
		this.#plainTrees = show;
		if (show) return;
		for (const drawn of this.#trees.values()) this.#drop(drawn);
		this.#trees.clear();
	}

	/** Gives stones, decks and water close-up detail, or takes it away; see `CloseDetail`. */
	setDetail(detail: DetailSurfaces | undefined, water: WaterDetail = "plain"): void {
		this.water.setDetail(water);
		this.#decks.setDetail(detail);
		this.#solidMaterial.dispose();
		this.#solidMaterial = createSolidMaterial(detail);
		for (const drawn of this.#solids.values()) {
			if (drawn) drawn.mesh.material = this.#solidMaterial;
		}
	}

	/** What it draws. */
	get features(): FeatureStreamer {
		return this.#features;
	}

	/**
	 * Draws the stones of a chunk as plain blocks, which is how they start, or
	 * leaves them out. Gives `false` if the chunk is not being drawn yet.
	 */
	setBlocksShown(chunk: LayerChunk<VectorChunkData>, shown: boolean): boolean {
		return this.#show(chunk, "blocks", shown);
	}

	/** The same for its buildings, in plain colours. */
	setBuildingsShown(chunk: LayerChunk<VectorChunkData>, shown: boolean): boolean {
		return this.#show(chunk, "buildings", shown);
	}

	#show(chunk: LayerChunk<VectorChunkData>, kind: "blocks" | "buildings", shown: boolean): boolean {
		const drawn = this.#solids.get(chunk);
		if (!drawn) return false;
		const { mesh, buildingIndices, indices } = drawn;
		drawn[kind] = shown;
		// Buildings come first, so what is left is always in one piece.
		const first = drawn.buildings ? 0 : buildingIndices;
		const last = drawn.blocks ? indices : buildingIndices;
		mesh.geometry.setDrawRange(first, Math.max(0, last - first));
		mesh.visible = last > first;
		return true;
	}

	dispose(): void {
		this.#decks.dispose();
		this.barriers.dispose();
		this.things.dispose();
		this.wires.dispose();
		this.water.dispose();
		for (const drawn of [...this.#solids.values(), ...this.#trees.values()]) this.#drop(drawn);
		this.#solids.clear();
		this.#trees.clear();
		this.#solidMaterial.dispose();
		this.#treeMaterial.dispose();
		this.#treeGeometry.dispose();
	}

	/** Makes the meshes match the chunks that a layer has loaded, and moves them with the origin. */
	#follow<T>(
		layer: ChunkLayer<T>,
		meshes: Map<LayerChunk<T>, Drawn | undefined>,
		prepare: (data: T) => { bytes: number; create: () => Drawn } | undefined,
	): void {
		for (const [chunk, drawn] of meshes) {
			if (chunk.data !== undefined) continue;
			this.#drop(drawn);
			meshes.delete(chunk);
		}
		for (const chunk of layer.loaded) {
			if (meshes.has(chunk)) continue;
			const ready = prepare(chunk.data!);
			if (ready && !this.#uploads.take(ready.bytes)) {
				this.#stats.waiting++;
				continue;
			}
			const drawn = ready?.create();
			meshes.set(chunk, drawn);
			if (!drawn) continue;
			this.#fresh.push(drawn);
			this.object.add(drawn.mesh);
			this.#count(drawn, 1);
		}
		const { grid } = layer;
		for (const [{ x, y }, drawn] of meshes) {
			if (!drawn) continue;
			this.#terrain.toScene(grid.toEasting(x, 0), grid.toNorthing(y, 0), 0, drawn.mesh.position);
		}
	}

	/** Meshes drawn once are in GPU memory, so there is no need to keep a copy. */
	#finishUploads(): void {
		for (const { mesh, buffers } of this.#fresh) {
			mesh.frustumCulled = true;
			for (const buffer of buffers) releaseValues(buffer);
		}
		this.#fresh.length = 0;
	}

	#prepareSolids(data: SolidMeshData) {
		const bytes = data.positions.byteLength + data.surfaces.byteLength + data.index.byteLength;
		const create = () => {
			const geometry = new BufferGeometry();
			const positions = new BufferAttribute(data.positions, 3);
			const surfaces = new BufferAttribute(data.surfaces, 4, true);
			geometry.setAttribute("position", positions);
			geometry.setAttribute("solidSurface", surfaces);
			geometry.setIndex(new BufferAttribute(data.index, 1));
			const mesh = createMesh(geometry, this.#solidMaterial, data.sphere);
			const buffers = [positions, surfaces];
			const { buildingIndices } = data;
			const indices = data.index.length;
			const shown = { buildings: true, blocks: true };
			return {
				mesh,
				solids: data.count,
				trees: 0,
				bytes,
				buffers,
				buildingIndices,
				indices,
				...shown,
			};
		};
		return { bytes, create };
	}

	#prepareTrees(data: TreeInstances) {
		const bytes = data.feet.byteLength + data.shapes.byteLength;
		const create = () => {
			const geometry = new InstancedBufferGeometry();
			for (const name of ["position", "treeCrown"]) {
				geometry.setAttribute(name, this.#treeGeometry.getAttribute(name));
			}
			const feet = new InstancedBufferAttribute(data.feet, 4);
			const shapes = new InstancedBufferAttribute(data.shapes, 4);
			geometry.setAttribute("treeFoot", feet);
			geometry.setAttribute("treeShape", shapes);
			geometry.instanceCount = data.count;
			const mesh = createMesh(geometry, this.#treeMaterial, data.sphere);
			const buffers = [feet, shapes];
			const solids = { solids: 0, buildingIndices: 0, indices: 0, buildings: false, blocks: false };
			return { mesh, trees: data.count, bytes, buffers, ...solids };
		};
		return { bytes, create };
	}

	#count(drawn: Drawn, sign: 1 | -1): void {
		this.#stats.meshes += sign;
		this.#stats.solids += sign * drawn.solids;
		this.#stats.trees += sign * drawn.trees;
		this.#stats.gpuBytes += sign * drawn.bytes;
	}

	#drop(drawn: Drawn | undefined): void {
		if (!drawn) return;
		const { geometry } = drawn.mesh;
		const fresh = this.#fresh.indexOf(drawn);
		if (fresh >= 0) this.#fresh.splice(fresh, 1);
		this.object.remove(drawn.mesh);
		this.#count(drawn, -1);
		// Disposing a geometry destroys its buffers, so detach those that all trees share.
		if (drawn.trees > 0) {
			geometry.deleteAttribute("position");
			geometry.deleteAttribute("treeCrown");
		}
		geometry.dispose();
	}
}

function createMesh(
	geometry: BufferGeometry,
	material: MeshLambertNodeMaterial,
	[x, y, z, radius]: readonly [number, number, number, number],
): Drawn["mesh"] {
	geometry.boundingSphere = new Sphere(new Vector3(x, y, z), radius);
	const mesh = new Mesh(geometry, material);
	inSunlight(mesh);
	// Drawn at first even if out of view, so that it goes to the GPU now, and not at some later
	// moment along with everything else that the viewer has turned towards.
	mesh.frustumCulled = false;
	// After the terrain, which hides much of it.
	mesh.renderOrder = 1e6;
	return mesh;
}
