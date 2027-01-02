import {
	BufferAttribute,
	BufferGeometry,
	DataArrayTexture,
	DataTexture,
	DynamicDrawUsage,
	Frustum,
	Group,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	LinearFilter,
	LinearMipmapLinearFilter,
	Matrix4,
	Mesh,
	type NodeMaterial,
	type PerspectiveCamera,
	RepeatWrapping,
	Sphere,
	Vector2,
	Vector3,
} from "three/webgpu";
import { uniform } from "three/tsl";
import type { ChunkLayer, LayerChunk } from "../streaming/chunk-layer.ts";
import { FrameBudget } from "../streaming/frame-budget.ts";
import type { JobRunner } from "../streaming/job-runner.ts";
import type { TreeChunkData, VectorChunkData } from "../streaming/jobs.ts";
import { roadPieces } from "../streaming/roadside.ts";
import type { TreeLayout } from "../streaming/tree-forms.ts";
import { MESH_SHARES, SPRAYS } from "../streaming/tree-levels.ts";
import { type PlacedTrees, type TreeBatch, TreeSelection } from "../streaming/tree-selection.ts";
import { LEAF_LAYERS, type TreeKit } from "../streaming/tree-textures.ts";
import { type Daylight, onlyCasts } from "./daylight.ts";
import type { DetailTier } from "./detail-tiers.ts";
import { DRAW_ORDER } from "./draw-order.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";
import { BYTES, example, FLOATS } from "./examples.ts";
import { lightAfter, type TwoSteps } from "./two-steps.ts";
import {
	createTreeCardCaster,
	createTreeCardMaterial,
	createTreeMeshCaster,
	createTreeMeshMaterials,
} from "./tree-materials.ts";

export interface TreeStats {
	/** Trees in GPU memory as cards, and those drawn this frame as meshes. */
	trees: number;
	meshes: number;
	/** Draws of meshes, and of chunks of cards before those out of view are left out. */
	meshDraws: number;
	cardDraws: number;
	/** Triangles of the meshes. Cards have two each. */
	triangles: number;
	/** Metres beyond which trees are cards now. */
	reach: number;
	gpuBytes: number;
}

/** Sizes of the models and textures, which are the same for every tier. */
const KIT = { sprays: SPRAYS, leafSize: 256, cell: 128 } as const;

/** Seconds over which trees appear, once there is something to draw them with. */
const APPEARING = 1.5;

interface Cards {
	placed: PlacedTrees;
	mesh: Mesh<BufferGeometry, NodeMaterial>;
	/** Casts their shadows, if there are any, and is never seen. */
	caster: Mesh | undefined;
	bytes: number;
}

interface BatchMesh {
	readonly mesh: Mesh<InstancedBufferGeometry, NodeMaterial>;
	/** Lights what the other has found to be in front, from the same buffers, unless it only casts shadows. */
	readonly lit: Mesh<InstancedBufferGeometry, NodeMaterial> | undefined;
	readonly batch: TreeBatch;
	/** Where its part of the index starts. */
	readonly start: number;
	readonly triangles: number;
	/** Instances that there is room for on the GPU. */
	room: number;
}

const NAMES = ["treeFoot", "treeShape", "treeLook", "treeWood"] as const;
/** Trees near the viewer have at most these shares of their sprays when it is their shadows that are drawn. */
const CASTING = { full: 9, most: 0.4 } as const;
const SHARED = ["position", "treeCorner", "treeNormal", "treePlace"] as const;

/**
 * Draws trees with leaves and boughs near the viewer, and as cards further away,
 * in place of the plain trees of a `FeatureRenderer`. Until it is `ready` there are
 * none, and then they all fade in. If it has `failed`, the plain ones are all there are.
 */
export class TreeRenderer {
	readonly object = new Group();
	readonly #trees: ChunkLayer<TreeChunkData>;
	readonly #vectors: ChunkLayer<VectorChunkData>;
	readonly #jobs: JobRunner;
	readonly #terrain: TerrainRenderer;
	readonly #layouts = new Map<LayerChunk<TreeChunkData>, { layout?: TreeLayout | undefined }>();
	readonly #cards = new Map<LayerChunk<TreeChunkData>, Cards>();
	readonly #selection = new TreeSelection();
	/** Trees whose shadows are drawn leaf by leaf, in view or not. */
	readonly #casting = new TreeSelection();
	readonly #light: Daylight | undefined;
	readonly #uploads = new FrameBudget(256 * 2 ** 10);
	readonly #origin = uniform(new Vector2());
	readonly #full = uniform(1);
	readonly #most = uniform(1);
	readonly #reach = uniform(1);
	readonly #shown = uniform(0);
	readonly #frustum = new Frustum();
	readonly #matrix = new Matrix4();
	readonly #sphere = new Sphere();
	readonly #fresh: Mesh[] = [];
	#tier: DetailTier["trees"];
	#made:
		| {
				batches: BatchMesh[];
				leaves: DataArrayTexture;
				pictures: DataTexture[];
				/** Those that only cast shadows. */
				casting: BatchMesh[];
				meshes: readonly NodeMaterial[];
				card: NodeMaterial;
				meshCaster: NodeMaterial | undefined;
				cardCaster: NodeMaterial | undefined;
				bytes: number;
		  }
		| undefined;
	#disposed = false;
	#ready = false;
	#failed = false;
	#lastError: unknown;
	#stats: TreeStats = {
		trees: 0,
		meshes: 0,
		meshDraws: 0,
		cardDraws: 0,
		triangles: 0,
		reach: 0,
		gpuBytes: 0,
	};

	constructor(options: {
		trees: ChunkLayer<TreeChunkData>;
		/** Whose roads the trees stand beside. */
		vectors: ChunkLayer<VectorChunkData>;
		jobs: JobRunner;
		terrain: TerrainRenderer;
		tier: DetailTier["trees"];
		light?: Daylight | undefined;
	}) {
		this.#light = options.light;
		this.#trees = options.trees;
		this.#vectors = options.vectors;
		this.#jobs = options.jobs;
		this.#terrain = options.terrain;
		this.#tier = options.tier;
		this.object.name = "trees";
		this.#jobs.run("tree-kit", KIT).then(
			(kit) => !this.#disposed && this.#make(kit),
			(error: unknown) => {
				this.#failed = true;
				this.#lastError = error;
			},
		);
	}

	get stats(): Readonly<TreeStats> {
		return this.#stats;
	}

	/** Whether the trees that have loaded can all be drawn, which stays so once it is. */
	get ready(): boolean {
		return this.#ready;
	}

	/** Whether the models could not be made, so that nothing will ever be drawn. */
	get failed(): boolean {
		return this.#failed;
	}

	/** Pictures of sprays of leaves, for hedges to share, once they have been made. */
	get leaves(): DataArrayTexture | undefined {
		return this.#made?.leaves;
	}

	/** Chunks that have yet to be laid out or sent to the GPU, and the models until they are made. */
	get waiting(): number {
		if (!this.#made) return this.#failed ? 0 : 1;
		let waiting = [...this.#trees.loaded].filter((chunk) => !this.#layouts.has(chunk)).length;
		for (const [chunk, entry] of this.#layouts) {
			if (!("layout" in entry) || (entry.layout && !this.#cards.has(chunk))) waiting++;
		}
		return waiting;
	}

	get lastError(): unknown {
		return this.#lastError;
	}

	/** Changes how much is drawn. Nothing is made again. */
	setTier(tier: DetailTier["trees"]): void {
		this.#tier = tier;
	}

	/**
	 * Call in every frame, after the terrain's update. Without a camera, trees
	 * near the viewer are drawn whether or not they are in view.
	 */
	update(
		eye: { easting: number; northing: number; height: number },
		seconds: number,
		camera?: PerspectiveCamera,
	): void {
		for (const mesh of this.#fresh) mesh.frustumCulled = true;
		this.#fresh.length = 0;
		this.#layOut();
		if (!this.#made) return;
		const terrain = this.#terrain;
		const { grid } = this.#trees;
		this.#origin.value.set(terrain.originEast, terrain.originNorth);
		this.#uploads.beginFrame();
		let waiting = false;
		const corner = new Vector3();
		for (const [chunk, { layout }] of this.#layouts) {
			if (!layout) continue;
			let cards = this.#cards.get(chunk);
			if (!cards) {
				if (!this.#uploads.take(bytesOf(layout))) {
					waiting = true;
					continue;
				}
				cards = this.#createCards(layout);
				this.#cards.set(chunk, cards);
			}
			const { mesh, placed } = cards;
			terrain.toScene(grid.toEasting(chunk.x, 0), grid.toNorthing(chunk.y, 0), 0, corner);
			mesh.position.copy(corner);
			cards.caster?.position.copy(corner);
			placed.x = grid.toEasting(chunk.x, 0) - eye.easting;
			placed.z = eye.northing - grid.toNorthing(chunk.y, 0);
		}
		if (!this.#ready) {
			const laidOut = [...this.#layouts.values()].every((each) => "layout" in each);
			const all = [...this.#trees.loaded].every((chunk) => this.#layouts.has(chunk));
			this.#ready = all && laidOut && !waiting && this.#layouts.size > 0;
		}
		if (this.#ready) this.#shown.value = Math.min(1, this.#shown.value + seconds / APPEARING);
		this.#select(eye, seconds, camera);
	}

	dispose(): void {
		this.#disposed = true;
		for (const [chunk, cards] of this.#cards) this.#dropCards(chunk, cards);
		this.#layouts.clear();
		if (!this.#made) return;
		const { batches, casting, leaves, pictures, meshes, card, meshCaster, cardCaster } = this.#made;
		for (const { mesh } of [...batches, ...casting]) mesh.geometry.dispose();
		for (const each of [leaves, ...pictures]) each.dispose();
		for (const each of [...meshes, card, meshCaster, cardCaster]) each?.dispose();
		this.#made = undefined;
	}

	/** Has the trees of each chunk that has loaded laid out, and lets go of others. */
	#layOut(): void {
		for (const chunk of this.#layouts.keys()) {
			if (chunk.data !== undefined) continue;
			this.#layouts.delete(chunk);
			const cards = this.#cards.get(chunk);
			if (cards) this.#dropCards(chunk, cards);
		}
		const { chunkSize } = { chunkSize: this.#trees.grid.size };
		for (const chunk of this.#trees.loaded) {
			if (this.#layouts.has(chunk)) continue;
			// The two layers have the same chunks, and the trees wait for the roads in theirs.
			const { grid } = this.#trees;
			const middle = [
				grid.toEasting(chunk.x, chunkSize * 50),
				grid.toNorthing(chunk.y, chunkSize * 50),
			] as const;
			if (!this.#vectors.settledAt(...middle)) continue;
			const cell = this.#vectors.grid.chunkAt(...middle);
			const ways = this.#vectors.chunk(cell.x, cell.y)?.data?.records.ways ?? [];
			const entry: { layout?: TreeLayout | undefined } = {};
			this.#layouts.set(chunk, entry);
			const { count, east, north, ground, height, crown, type, kind } = chunk.data!.trees;
			const input = {
				trees: { count, east, north, ground, height, crown, type, kind },
				kinds: chunk.data!.kinds,
				east: Math.round(chunk.x * chunkSize * 100),
				north: Math.round(chunk.y * chunkSize * 100),
				roads: roadPieces(ways),
			};
			this.#jobs.run("tree-layout", input).then(
				(layout) => (entry.layout = layout),
				(error: unknown) => {
					entry.layout = undefined;
					this.#lastError = error;
				},
			);
		}
	}

	#make(kit: TreeKit): void {
		const { models, leafSize, cards } = kit;
		const leaves = new DataArrayTexture(kit.leaves, leafSize, leafSize, LEAF_LAYERS);
		leaves.wrapS = leaves.wrapT = RepeatWrapping;
		const width = cards.cell * models.length;
		const height = cards.looks.length / 4 / width;
		const pictures = [cards.looks, cards.normals].map(
			(data) => new DataTexture(data, width, height),
		);
		let bytes = ((kit.leaves.byteLength + cards.looks.byteLength * 2) * 4) / 3;
		for (const each of [leaves, ...pictures]) {
			each.magFilter = LinearFilter;
			each.minFilter = LinearMipmapLinearFilter;
			each.generateMipmaps = true;
			each.anisotropy = 4;
			each.needsUpdate = true;
		}
		const uniforms = {
			origin: this.#origin,
			full: this.#full,
			most: this.#most,
			reach: this.#reach,
			shown: this.#shown,
			viewer: this.#terrain.viewer,
		};
		const light = this.#light;
		const meshCaster =
			light &&
			createTreeMeshCaster(leaves, {
				...uniforms,
				full: uniform(CASTING.full),
				most: uniform(CASTING.most),
			});
		const cardCaster = light && createTreeCardCaster(pictures[0]!, uniforms, light.towardsSun);
		const { depths, lit } = createTreeMeshMaterials(leaves, uniforms);
		const card = createTreeCardMaterial(pictures[0]!, pictures[1]!, uniforms);
		const batches: BatchMesh[] = [];
		const casting: BatchMesh[] = [];
		for (const [n, model] of models.entries()) {
			const attributes = [
				new BufferAttribute(model.centres, 3),
				new BufferAttribute(model.corners, 4),
				new BufferAttribute(model.normals, 4),
				new BufferAttribute(model.uvs, 4),
			];
			for (const { array } of attributes) bytes += array.byteLength;
			bytes += model.index.byteLength;
			const index = new BufferAttribute(model.index, 1);
			const make = (
				level: number,
				material: NodeMaterial,
				selection: TreeSelection,
				after?: NodeMaterial,
			): BatchMesh => {
				const { start, count } = model.meshes[level]!;
				const geometry = new InstancedBufferGeometry();
				for (const [k, name] of SHARED.entries()) geometry.setAttribute(name, attributes[k]!);
				geometry.setIndex(index);
				geometry.setDrawRange(start, count);
				const drawn = new Mesh(
					geometry as BufferGeometry,
					material,
				) as unknown as BatchMesh["mesh"];
				// Trees out of view are left out one by one.
				drawn.frustumCulled = false;
				drawn.visible = false;
				// Nearest first.
				drawn.renderOrder = DRAW_ORDER.nearTrees + level;
				drawn.name = "near trees";
				this.object.add(drawn);
				const lit = after && lightAfter(drawn, after);
				if (lit) lit.frustumCulled = false;
				const batch = selection.batches[n * MESH_SHARES.length + level]!;
				return { mesh: drawn, lit, batch, start, triangles: count / 3, room: 0 };
			};
			for (const level of MESH_SHARES.keys()) {
				const seen = make(level, depths, this.#selection, lit);
				seen.mesh.receiveShadow = true;
				batches.push(seen);
				if (!meshCaster) continue;
				const casts = make(level, meshCaster, this.#casting);
				onlyCasts(casts.mesh, true);
				casting.push(casts);
			}
		}
		this.object.add(...treeExamples({ depths, lit }, meshCaster, card, cardCaster));
		this.#made = {
			batches,
			casting,
			leaves,
			pictures,
			meshes: [depths, lit],
			card,
			meshCaster,
			cardCaster,
			bytes,
		};
	}

	#select(
		eye: { height: number; easting: number; northing: number },
		seconds: number,
		camera: PerspectiveCamera | undefined,
	): void {
		const { full, most, reach, count } = this.#tier;
		this.#full.value = full;
		this.#most.value = most;
		const frustum = this.#frustum;
		if (camera) {
			this.#matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
			frustum.setFromProjectionMatrix(this.#matrix, camera.coordinateSystem, camera.reversedDepth);
		}
		// The scene's origin is a lattice sample near the viewer, not the viewer.
		const offset = this.#terrain.toScene(eye.easting, eye.northing, 0, new Vector3());
		const sphere = this.#sphere;
		const around = (x: number, y: number, z: number, height: number, radius: number) => {
			sphere.center.set(x + offset.x, y + height / 2, z + offset.z);
			sphere.radius = Math.hypot(height * 0.55, radius * 1.3) + 0.5;
			return sphere;
		};
		const inView = (...tree: Parameters<typeof around>) =>
			!camera || frustum.intersectsSphere(around(...tree));
		const placed = Array.from(this.#cards.values(), (cards) => cards.placed);
		const options = { full, reach, share: most, most: count, seconds };
		this.#selection.update(placed, eye.height, options, inView);
		this.#reach.value = Math.max(1, this.#selection.reach);

		const stats = this.#stats;
		stats.meshes = stats.meshDraws = stats.triangles = 0;
		stats.reach = this.#selection.reach;
		stats.cardDraws = this.#cards.size;
		stats.gpuBytes = this.#made!.bytes;
		for (const { bytes } of this.#cards.values()) stats.gpuBytes += bytes;
		const light = this.#light;
		const casts = light?.leavesReach ?? 0;
		if (light && casts > 0) {
			const options = {
				...CASTING,
				reach: casts,
				share: CASTING.most,
				most: count,
				seconds: Infinity,
			};
			this.#casting.update(placed, eye.height, options, (...tree) =>
				light.wantsLeaves(around(...tree)),
			);
		} else {
			for (const batch of this.#casting.batches) batch.count = 0;
		}
		for (const drawn of this.#made!.batches) {
			stats.gpuBytes += this.#show(drawn, offset);
			const { batch, triangles } = drawn;
			if (batch.count === 0) continue;
			stats.meshes += batch.count;
			stats.meshDraws++;
			stats.triangles += batch.count * triangles;
		}
		for (const drawn of this.#made!.casting) stats.gpuBytes += this.#show(drawn, offset);
	}

	/** Gives a mesh the trees that were chosen for it. Returns the bytes that it takes up. */
	#show(drawn: BatchMesh, offset: Vector3): number {
		const { mesh, batch } = drawn;
		mesh.visible = batch.count > 0;
		mesh.position.set(offset.x, 0, offset.z);
		if (drawn.room < batch.feet.length / 4) this.#makeRoom(drawn);
		if (batch.count > 0) {
			mesh.geometry.instanceCount = batch.count;
			for (const name of NAMES) {
				const attribute = mesh.geometry.getAttribute(name) as InstancedBufferAttribute;
				attribute.clearUpdateRanges();
				attribute.addUpdateRange(0, batch.count * 4);
				attribute.needsUpdate = true;
			}
		}
		return drawn.room * 40;
	}

	/** Gives a mesh new buffers, as those on the GPU cannot grow. */
	#makeRoom(drawn: BatchMesh): void {
		const { mesh, batch } = drawn;
		const old = mesh.geometry;
		const geometry = new InstancedBufferGeometry();
		for (const name of SHARED) geometry.setAttribute(name, old.getAttribute(name));
		geometry.setIndex(old.index);
		geometry.setDrawRange(drawn.start, drawn.triangles * 3);
		const arrays = [batch.feet, batch.shapes, batch.looks, batch.woods];
		for (const [n, name] of NAMES.entries()) {
			const attribute = new InstancedBufferAttribute(arrays[n]!, 4, n >= 2);
			attribute.setUsage(DynamicDrawUsage);
			geometry.setAttribute(name, attribute);
		}
		mesh.geometry = geometry;
		if (drawn.lit) drawn.lit.geometry = geometry;
		drawn.room = batch.feet.length / 4;
		// Disposing a geometry destroys its buffers, so detach those that are shared.
		for (const name of SHARED) old.deleteAttribute(name);
		old.setIndex(null);
		old.dispose();
	}

	#createCards(layout: TreeLayout): Cards {
		const geometry = new InstancedBufferGeometry();
		const corners = [-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0];
		geometry.setAttribute("position", new BufferAttribute(new Float32Array(corners), 3));
		geometry.setIndex([0, 1, 2, 2, 1, 3]);
		geometry.setAttribute("treeFoot", new InstancedBufferAttribute(layout.feet, 4));
		geometry.setAttribute("treeShape", new InstancedBufferAttribute(layout.shapes, 4));
		geometry.setAttribute("treeLook", new InstancedBufferAttribute(layout.looks, 4, true));
		geometry.setAttribute("treeWood", new InstancedBufferAttribute(layout.woods, 4, true));
		geometry.instanceCount = layout.count;
		const [x, y, z, radius] = layout.sphere;
		geometry.boundingSphere = new Sphere(new Vector3(x, y, z), radius);
		const mesh = new Mesh(geometry as BufferGeometry, this.#made!.card);
		// Sent to the GPU now, in view or not.
		mesh.frustumCulled = false;
		mesh.renderOrder = DRAW_ORDER.farTrees;
		mesh.name = "far trees";
		mesh.receiveShadow = true;
		this.#fresh.push(mesh);
		this.object.add(mesh);
		let caster: Mesh | undefined;
		if (this.#made!.cardCaster) {
			caster = new Mesh(geometry as BufferGeometry, this.#made!.cardCaster);
			onlyCasts(caster, false);
			this.object.add(caster);
		}
		this.#stats.trees += layout.count;
		return { placed: { layout, x: 0, z: 0 }, mesh, caster, bytes: bytesOf(layout) };
	}

	#dropCards(chunk: LayerChunk<TreeChunkData>, { mesh, caster, placed }: Cards): void {
		if (caster) this.object.remove(caster);
		this.#cards.delete(chunk);
		const fresh = this.#fresh.indexOf(mesh);
		if (fresh >= 0) this.#fresh.splice(fresh, 1);
		this.object.remove(mesh);
		mesh.geometry.dispose();
		this.#stats.trees -= placed.layout.count;
	}
}

/** An example of each way that a tree is drawn. */
function treeExamples(
	near: TwoSteps,
	nearCaster: NodeMaterial | undefined,
	card: NodeMaterial,
	cardCaster: NodeMaterial | undefined,
): Mesh[] {
	const instances = {
		treeFoot: FLOATS(4),
		treeShape: FLOATS(4),
		treeLook: BYTES,
		treeWood: BYTES,
	};
	const close = {
		position: FLOATS(3),
		treeCorner: FLOATS(4),
		treeNormal: FLOATS(4),
		treePlace: FLOATS(4),
	};
	const far = { position: FLOATS(3) };
	const light = (mesh: Mesh) => (mesh.receiveShadow = true);
	return [
		example({ each: close, instances, material: near, light, order: DRAW_ORDER.nearTrees }),
		example({ each: far, instances, material: card, light, order: DRAW_ORDER.farTrees }),
		...(nearCaster
			? [
					example({
						each: close,
						instances,
						material: nearCaster,
						light: (m) => onlyCasts(m, true),
					}),
				]
			: []),
		...(cardCaster
			? [example({ each: far, instances, material: cardCaster, light: (m) => onlyCasts(m, false) })]
			: []),
	];
}

function bytesOf({ feet, shapes, looks, woods }: TreeLayout): number {
	return feet.byteLength + shapes.byteLength + looks.byteLength + woods.byteLength;
}
