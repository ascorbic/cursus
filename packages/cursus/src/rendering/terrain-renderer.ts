import {
	BufferAttribute,
	BufferGeometry,
	DataTexture,
	DynamicDrawUsage,
	Frustum,
	Group,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	Matrix4,
	Mesh,
	type PerspectiveCamera,
	Sphere,
	SRGBColorSpace,
	Vector3,
	Vector4,
} from "three/webgpu";
import { uniform } from "three/tsl";
import { fullManifest } from "../data/chunks.ts";
import type { TerrainGrid } from "../data/grid.ts";
import { tileLayout } from "../data/tile.ts";
import { FrameBudget } from "../streaming/frame-budget.ts";
import type { GroundPalette } from "../streaming/ground-colours.ts";
import type { JobRunner } from "../streaming/job-runner.ts";
import { MemoryPool } from "../streaming/memory-pool.ts";
import { RequestQueue } from "../streaming/request-queue.ts";
import { blockCells } from "../streaming/terrain-blocks.ts";
import {
	gridIndex,
	type TerrainMeshData,
	type TerrainMeshInput,
} from "../streaming/terrain-mesh.ts";
import type { TileStreamer } from "../streaming/tile-streamer.ts";
import { CASTS, type Daylight } from "./daylight.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { type LodNode, type LodOptions, type LodView, TerrainLod } from "./lod.ts";
import {
	createTerrainMaterial,
	samplePicture,
	smoothPicture,
	type TerrainMaterial,
	type TerrainMeshUserData,
} from "./material.ts";
import { groundPalette } from "./palette.ts";
import {
	type BlockView,
	type BlockWanted,
	doublingsBeside,
	TileBlocks,
	type TileFrame,
	holesBeside,
} from "./terrain-blocks.ts";

export interface TerrainRendererOptions {
	streamer: TileStreamer;
	jobs: JobRunner;
	lod?: LodOptions;
	/** What lights the scene, if the ground is to cast shadows. */
	light?: Daylight;
	/**
	 * Data sent to the GPU per frame, in bytes. The default is about two tiles:
	 * 2.25 MiB, or 3 MiB for a world with ground classes.
	 */
	uploadBudget?: number;
	/**
	 * Budget for GPU memory, in bytes. The default is about 180 tiles: 192 MiB,
	 * or 256 MiB for a world with ground classes.
	 */
	memoryBudget?: number;
	/** Mesh building jobs running at once. Default 4. */
	meshConcurrency?: number;
}

export interface TerrainViewer {
	/** British National Grid position of the eye; height in metres above datum. */
	easting: number;
	northing: number;
	height: number;
	/** Height of the drawing area in pixels. */
	viewportHeight: number;
	/** Seconds since the last frame. */
	seconds: number;
	/** Skips blending between levels; see `TerrainLod.update`. */
	immediate?: boolean;
}

export interface TerrainStats {
	/** Tiles in the current selection, and those of them inside the view. */
	shown: number;
	visible: number;
	/** Meshes in GPU memory, and waiting to be built or uploaded. */
	meshes: number;
	waiting: number;
	/** Triangles submitted this frame. */
	triangles: number;
	gpuBytes: number;
}

type TileMesh = Mesh<InstancedBufferGeometry, TerrainMaterial["material"]> & {
	userData: TerrainMeshUserData;
};

interface TileState {
	readonly node: LodNode;
	data: TerrainMeshData | undefined;
	mesh: TileMesh | undefined;
	/** The parts of it that are drawn. */
	blocks: TileBlocks | undefined;
	readonly frame: TileFrame;
	/** Whether it is in view. */
	inView: boolean;
	/** Frame in which the mesh was given to the renderer to upload. */
	uploadFrame: number;
	/** In each of its blocks. */
	triangles: number;
	/** Upward part of the normal where it is steepest. */
	steepest: number;
	failedFrame: number;
}

const NO_PIXELS = new Uint8Array(0);
const RETRY_FRAMES = 300;
/**
 * Most pixels that the ground may be off by for having fewer samples drawn, where its light is worked
 * out at each pixel. Without close-up detail it is worked out at the samples, so none can be left out.
 */
const TOLERANCE = 0.5;

/**
 * Draws the terrain around a viewer. Add `object` to a scene, and call
 * `update` once before each render, between the streamer's `beginFrame` and
 * `endFrame`.
 *
 * The scene is relative to an origin at a lattice sample near the viewer,
 * with x east, y up (metres above datum) and z south. `update` moves that
 * origin along with the viewer, so place other things with `toScene` in every
 * frame rather than once.
 */
export class TerrainRenderer {
	readonly object = new Group();
	readonly lod: TerrainLod;
	/**
	 * Where the viewer is in the scene. Materials must measure distances from this, and
	 * never from three.js's `cameraPosition`, which is the sun's while shadows are drawn.
	 */
	readonly viewer = uniform(new Vector3());
	readonly #light: Daylight | undefined;
	readonly #grid: TerrainGrid;
	readonly #streamer: TileStreamer;
	readonly #jobs: JobRunner;
	readonly #material: TerrainMaterial;
	/** Colours of the ground classes, if the world has any. */
	readonly #palette: GroundPalette | undefined;
	/** Corners of a block, and its triangles. */
	readonly #corners: BufferAttribute;
	readonly #index: BufferAttribute;
	/** The same for a whole tile, for parts of tiles that have an index of their own. */
	#positions: BufferAttribute | undefined;
	#tolerance = 0;
	readonly #states = new Map<LodNode, TileState>();
	readonly #queue: RequestQueue<TileState>;
	readonly #pool: MemoryPool<TileState>;
	readonly #uploads: FrameBudget;
	readonly #built: TileState[] = [];
	readonly #uploading: TileState[] = [];
	readonly #shown: TileState[] = [];
	readonly #frustum = new Frustum();
	readonly #matrix = new Matrix4();
	readonly #sphere = new Sphere();
	readonly #keep: (state: TileState) => boolean;
	readonly #blocksOf = (node: LodNode) => this.#states.get(node)?.blocks;
	readonly #hasHoles = (node: LodNode) => this.#states.get(node)?.blocks?.holes ?? false;
	readonly #beside = [false, false, false, false];
	readonly #view: LodView = { easting: 0, northing: 0, height: 0, pixelScale: 1 };
	readonly #stats: TerrainStats = {
		shown: 0,
		visible: 0,
		meshes: 0,
		waiting: 0,
		triangles: 0,
		gpuBytes: 0,
	};
	#originI = 0;
	#originJ = 0;
	#lastError: unknown;

	constructor(options: TerrainRendererOptions) {
		const { streamer, jobs } = options;
		this.#streamer = streamer;
		this.#light = options.light;
		this.#jobs = jobs;
		this.#grid = streamer.grid;
		const { intervals } = this.#grid;
		this.lod = new TerrainLod(this.#grid, streamer.world.tiles, options.lod);
		for (const node of this.lod.nodes) {
			this.#states.set(node, {
				node,
				data: undefined,
				mesh: undefined,
				blocks: undefined,
				frame: { x: 0, z: 0, step: 1 },
				inView: false,
				uploadFrame: -1,
				triangles: 0,
				steepest: 1,
				failedFrame: -RETRY_FRAMES,
			});
		}

		const classes = fullManifest(streamer.world)?.classes;
		this.#palette = classes && groundPalette(classes.table);
		this.#material = createTerrainMaterial(intervals, classes && this.#grid.apron);
		const cells = blockCells(intervals);
		this.#corners = cornersOf(cells);
		this.#index = new BufferAttribute(gridIndex(cells), 1);

		this.#uploads = new FrameBudget(options.uploadBudget ?? (classes ? 3 : 2.25) * 2 ** 20);
		this.#pool = new MemoryPool<TileState>({
			budget: options.memoryBudget ?? (classes ? 256 : 192) * 2 ** 20,
			evict: (state) => this.#drop(state),
		});
		this.#keep = (state) => state.node.requiredFrame === this.lod.frame;
		this.#queue = new RequestQueue<TileState>({
			concurrency: options.meshConcurrency ?? 4,
			maxPending: 128,
			run: (state, signal) => this.#build(state, signal),
			onError: (state, error) => {
				state.failedFrame = this.lod.frame;
				this.#lastError = error;
			},
		});
		this.object.name = "terrain";
	}

	get stats(): Readonly<TerrainStats> {
		return this.#stats;
	}

	/** The most recent failure to build a mesh. */
	get lastError(): unknown {
		return this.#lastError;
	}

	/** Metres between lattice samples. */
	get spacing(): number {
		return this.#grid.spacing;
	}

	/** Lattice position of the scene's origin, in metres east and north of the lattice's. */
	get originEast(): number {
		return this.#originI * this.#grid.spacing;
	}

	get originNorth(): number {
		return this.#originJ * this.#grid.spacing;
	}

	/** Gives the ground close-up detail, or takes it away; see `CloseDetail`. */
	setDetail(detail: DetailSurfaces | undefined): void {
		this.#material.setDetail(detail);
		this.#tolerance = detail ? TOLERANCE : 0;
	}

	/** Converts a world position to this frame's scene coordinates. */
	toScene(easting: number, northing: number, height: number, target: Vector3): Vector3 {
		const { spacing } = this.#grid;
		return target.set(
			(this.#grid.toI(easting) - this.#originI) * spacing,
			height,
			-(this.#grid.toJ(northing) - this.#originJ) * spacing,
		);
	}

	/**
	 * Selects and requests tiles, and positions `camera` at the viewer. Set the
	 * camera's rotation and projection first.
	 */
	update(camera: PerspectiveCamera, viewer: TerrainViewer): void {
		const grid = this.#grid;
		const frame = this.lod.frame + 1;
		this.#finishUploads(frame);

		const view = this.#view;
		view.easting = viewer.easting;
		view.northing = viewer.northing;
		view.height = viewer.height;
		view.pixelScale = (viewer.viewportHeight * camera.projectionMatrix.elements[5]!) / 2;
		this.lod.update(view, viewer.seconds, viewer.immediate);

		this.#requestTiles();
		this.#startUploads(frame);

		this.#originI = Math.round(grid.toI(viewer.easting));
		this.#originJ = Math.round(grid.toJ(viewer.northing));
		this.#material.setOrigin(this.#originI * grid.spacing, this.#originJ * grid.spacing);
		this.toScene(viewer.easting, viewer.northing, viewer.height, camera.position);
		camera.updateMatrixWorld();
		this.viewer.value.copy(camera.position);
		this.#place(camera);

		this.#pool.trim(frame, 4);
		this.#stats.meshes = this.#pool.count;
		this.#stats.gpuBytes = this.#pool.bytes;
		this.#stats.waiting =
			this.#queue.pendingCount +
			this.#queue.activeCount +
			this.#built.length +
			this.#uploading.length;
	}

	dispose(): void {
		this.#queue.cancelUnless(() => false);
		this.#pool.clear();
		this.#material.material.dispose();
	}

	/** Meshes rendered once since `#startUploads` are now in GPU memory. */
	#finishUploads(frame: number): void {
		for (let k = this.#uploading.length - 1; k >= 0; k--) {
			const state = this.#uploading[k]!;
			if (state.uploadFrame >= frame) continue;
			const { mesh, node } = state;
			this.#uploading[k] = this.#uploading[this.#uploading.length - 1]!;
			this.#uploading.pop();
			if (!mesh) continue;
			mesh.visible = false;
			mesh.geometry.setDrawRange(0, Infinity);
			// The GPU has the data now, so do not keep another copy of it.
			const { ground, heights, normals } = mesh.userData;
			for (const each of [ground, heights, normals]) {
				if (each) (each.image as { data: Uint8Array }).data = NO_PIXELS;
			}
			node.ready = true;
		}
	}

	#requestTiles(): void {
		const { lod } = this;
		for (let k = 0; k < lod.requiredCount; k++) {
			const node = lod.required[k]!;
			if (!node.published) continue;
			const state = this.#states.get(node)!;
			if (state.mesh) {
				this.#pool.touch(state, lod.frame);
				continue;
			}
			if (state.data || this.#queue.isActive(state)) continue;
			if (lod.frame - state.failedFrame < RETRY_FRAMES) continue;
			const size = this.#grid.span(node.level) * this.#grid.spacing;
			// Coarser tiles come first at the same distance: finer ones depend on them.
			const priority = node.distance / size - node.level * 0.01;
			const entry = this.#streamer.entry(node.level, node.x, node.y)!;
			const tile = this.#streamer.want(entry, priority);
			if (tile && node.error < 0) {
				node.min = tile.min;
				node.max = tile.max;
			}
			let parentReady = true;
			const { parent } = node;
			if (parent?.published) {
				const parentEntry = this.#streamer.entry(parent.level, parent.x, parent.y)!;
				parentReady = this.#streamer.want(parentEntry, priority) !== undefined;
			}
			if (tile && parentReady) this.#queue.request(state, priority);
		}
		this.#queue.cancelUnless(this.#keep);
		this.#queue.pump();
	}

	async #build(state: TileState, signal: AbortSignal): Promise<void> {
		const { node } = state;
		const tile = this.#streamer.getTile(node.level, node.x, node.y);
		const { parent } = node;
		const parentTile =
			parent?.published && this.#streamer.getTile(parent.level, parent.x, parent.y);
		if (!tile || (parent?.published && !parentTile)) return;
		const { classes } = this.#streamer.entry(node.level, node.x, node.y)!;
		const input: TerrainMeshInput = {
			layout: tileLayout(this.#grid),
			spacing: this.#grid.step(node.level) * this.#grid.spacing,
			samples: tile.samples,
			...(parentTile && {
				parent: {
					samples: parentTile.samples,
					east: node.x % 2 === 0 ? 0 : 1,
					north: node.y % 2 === 0 ? 0 : 1,
				},
			}),
			...(this.#palette && {
				ground: {
					// Without a class tile, nothing is known of the ground.
					codes: classes?.codes ?? new Uint8Array(this.#grid.stride ** 2),
					palette: this.#palette,
					i: node.x * this.#grid.span(node.level),
					j: node.y * this.#grid.span(node.level),
					step: this.#grid.step(node.level),
				},
			}),
		};
		const data = await this.#jobs.run("mesh", input);
		if (signal.aborted) return;
		node.error = data.error;
		state.data = data;
		this.#built.push(state);
	}

	#startUploads(frame: number): void {
		this.#uploads.beginFrame();
		// Drop what is no longer needed instead of spending the budget on it.
		for (let k = this.#built.length - 1; k >= 0; k--) {
			const state = this.#built[k]!;
			if (state.node.requiredFrame === frame) continue;
			state.data = undefined;
			this.#removeBuilt(k);
		}
		while (this.#built.length > 0) {
			let best = 0;
			for (let k = 1; k < this.#built.length; k++) {
				if (this.#built[k]!.node.distance < this.#built[best]!.node.distance) best = k;
			}
			const state = this.#built[best]!;
			const data = state.data!;
			const bytes =
				data.heights.byteLength +
				data.normals.byteLength +
				(data.index?.byteLength ?? 0) +
				// The smaller copies for drawing from a distance add a third.
				Math.ceil(((data.ground?.byteLength ?? 0) * 4) / 3);
			if (!this.#uploads.take(bytes)) return;
			this.#removeBuilt(best);
			state.data = undefined;
			state.uploadFrame = frame;
			state.blocks = new TileBlocks(this.#grid.intervals, data.blocks, data.index !== undefined);
			state.mesh = this.#createMesh(data, state.blocks);
			state.steepest = data.steepest;
			state.triangles = this.#index.count / 3;
			this.#pool.add(state, bytes, frame);
			this.object.add(state.mesh);
			this.#uploading.push(state);
		}
	}

	#removeBuilt(index: number): void {
		this.#built[index] = this.#built[this.#built.length - 1]!;
		this.#built.pop();
	}

	#createMesh(data: TerrainMeshData, blocks: TileBlocks): TileMesh {
		const { intervals } = this.#grid;
		const geometry = new InstancedBufferGeometry();
		geometry.setAttribute("position", this.#corners);
		const values = new InstancedBufferAttribute(blocks.values, 4);
		values.setUsage(DynamicDrawUsage);
		geometry.setAttribute("terrainBlock", values);
		geometry.instanceCount = 1;
		geometry.setIndex(this.#index);
		// Rendered once as a single triangle squashed to nothing by the zero
		// placement below, which uploads the buffers ahead of their use.
		geometry.setDrawRange(0, 3);
		const mesh = new Mesh(
			geometry as BufferGeometry,
			this.#material.material,
		) as unknown as TileMesh;
		mesh.userData = {
			placement: new Vector4(),
			edgeMorph: new Vector4(),
			heights: samplePicture(data.heights, intervals + 1),
			normals: samplePicture(data.normals, intervals + 1),
		};
		if (data.ground) mesh.userData.ground = this.#createPicture(data.ground);
		if (data.index && data.index.length > 0) mesh.add(this.#createHoled(mesh, data.index));
		mesh.receiveShadow = true;
		mesh.frustumCulled = false;
		mesh.matrixAutoUpdate = false;
		return mesh;
	}

	/** What draws the blocks of a tile that have holes, which are not like any others. */
	#createHoled({ userData }: TileMesh, index: Uint32Array<ArrayBuffer>): Mesh {
		const geometry = new InstancedBufferGeometry();
		this.#positions ??= cornersOf(this.#grid.intervals);
		geometry.setAttribute("position", this.#positions);
		geometry.setAttribute(
			"terrainBlock",
			new InstancedBufferAttribute(new Float32Array([0, 0, 1, 0]), 4),
		);
		geometry.instanceCount = 1;
		geometry.setIndex(new BufferAttribute(index, 1));
		const mesh = new Mesh(geometry as BufferGeometry, this.#material.material);
		// Where the tile is, which is the same for both.
		mesh.userData = userData;
		mesh.receiveShadow = true;
		mesh.frustumCulled = false;
		mesh.matrixAutoUpdate = false;
		return mesh;
	}

	#createPicture(pixels: Uint8Array<ArrayBuffer>): DataTexture {
		const size = this.#grid.stride;
		const picture = new DataTexture(pixels, size, size);
		picture.colorSpace = SRGBColorSpace;
		smoothPicture(picture);
		picture.needsUpdate = true;
		return picture;
	}

	#drop(state: TileState): void {
		const { mesh, node } = state;
		if (!mesh) return;
		this.object.remove(mesh);
		mesh.dispose();
		const { ground, heights, normals } = mesh.userData;
		for (const each of [ground, heights, normals]) each?.dispose();
		// Disposing a geometry destroys all its buffers, so detach the shared ones.
		for (const each of [mesh, ...(mesh.children as Mesh[])]) {
			each.geometry.deleteAttribute("position");
			if (each.geometry.index === this.#index) each.geometry.setIndex(null);
			each.geometry.dispose();
		}
		state.mesh = state.blocks = undefined;
		node.ready = false;
	}

	#place(camera: PerspectiveCamera): void {
		const { lod } = this;
		const grid = this.#grid;
		for (let k = 0; k < this.#shown.length; k++) {
			const { mesh, blocks, uploadFrame } = this.#shown[k]!;
			blocks?.clear();
			if (mesh && uploadFrame !== lod.frame) mesh.visible = false;
		}
		this.#shown.length = 0;
		this.#matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
		this.#frustum.setFromProjectionMatrix(
			this.#matrix,
			camera.coordinateSystem,
			camera.reversedDepth,
		);
		const stats = this.#stats;
		stats.shown = lod.shownCount;
		stats.visible = 0;
		stats.triangles = 0;
		const { x: eyeX, y: eyeY, z: eyeZ } = camera.position;
		const view: BlockView = {
			x: eyeX,
			y: eyeY,
			z: eyeZ,
			pixelScale: this.#view.pixelScale,
			tolerance: this.#tolerance,
		};
		const sees = (x: number, y: number, z: number, radius: number) => {
			this.#sphere.center.set(x, y, z);
			// What is at the very edge of the view can be a little out of place.
			this.#sphere.radius = radius + 1;
			return this.#frustum.intersectsSphere(this.#sphere);
		};
		const light = this.#light;
		const reach = light?.reach ?? 0;
		const seesOrCasts = (...[x, y, z, radius, distance]: Parameters<BlockWanted>) =>
			distance < reach || sees(x, y, z, radius);
		for (let k = 0; k < lod.shownCount; k++) {
			const node = lod.shown[k]!;
			const state = this.#states.get(node)!;
			const { mesh, blocks, frame } = state;
			if (!mesh || !blocks || !node.ready || state.triangles === 0) continue;
			const span = grid.span(node.level);
			const size = span * grid.spacing;
			frame.x = (node.x * span - this.#originI) * grid.spacing;
			frame.z = -(node.y * span - this.#originJ) * grid.spacing;
			frame.step = grid.step(node.level) * grid.spacing;
			const radius = Math.hypot(size, size, node.max - node.min) / 2;
			const middle = (node.min + node.max) / 2;
			state.inView = sees(frame.x + size / 2, middle, frame.z - size / 2, radius);
			// Ground that is nowhere steeper than the sun's rays is never in its own shadow.
			const casts = light !== undefined && node.distance < reach && state.steepest < light.grazing;
			if (!state.inView && !casts) continue;
			mesh.castShadow = casts;
			mesh.layers.mask = (state.inView ? 1 : 0) | (casts ? CASTS : 0);
			mesh.userData.placement.set(frame.x, frame.z, frame.step, node.morph);
			mesh.userData.edgeMorph.fromArray(node.edgeMorph);
			// Nearest first, so that hidden terrain is rejected by the depth test.
			mesh.renderOrder = Math.round(node.distance);
			blocks.select(
				frame,
				view,
				holesBeside(node, this.#hasHoles, this.#beside),
				casts ? seesOrCasts : sees,
			);
			this.#shown.push(state);
		}
		for (const { node, mesh, blocks, inView, triangles } of this.#shown) {
			const [holed] = mesh!.children as Mesh[];
			if (holed) {
				holed.visible = blocks!.holesShown;
				holed.castShadow = mesh!.castShadow;
				holed.layers.mask = mesh!.layers.mask;
				holed.renderOrder = mesh!.renderOrder;
			}
			const across = grid.intervals / blockCells(grid.intervals);
			blocks!.stitch((side, along) => doublingsBeside(node, side, along, across, this.#blocksOf));
			const { geometry } = mesh!;
			if (blocks!.changed) {
				const values = geometry.getAttribute("terrainBlock") as InstancedBufferAttribute;
				values.clearUpdateRanges();
				values.addUpdateRange(0, blocks!.count * 4);
				values.needsUpdate = true;
				blocks!.changed = false;
			}
			geometry.instanceCount = blocks!.count;
			mesh!.visible = blocks!.count > 0 || blocks!.holesShown;
			if (!inView) continue;
			stats.visible++;
			stats.triangles += triangles * blocks!.count;
			if (holed?.visible) stats.triangles += holed.geometry.index!.count / 3;
		}
	}
}

/** Vertices of a grid, as how many cells each is east and north. */
function cornersOf(cells: number): BufferAttribute {
	const row = cells + 1;
	const positions = new Float32Array(row * row * 3);
	for (let vertex = 0; vertex < row * row; vertex++) {
		positions[vertex * 3] = vertex % row;
		positions[vertex * 3 + 1] = Math.floor(vertex / row);
	}
	return new BufferAttribute(positions, 3);
}
