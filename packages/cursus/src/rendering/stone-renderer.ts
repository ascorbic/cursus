import {
	BufferAttribute,
	BufferGeometry,
	Group,
	Mesh,
	type MeshLambertNodeMaterial,
	Sphere,
	Vector3,
} from "three/webgpu";
import type { LayerChunk } from "../streaming/chunk-layer.ts";
import type { JobRunner } from "../streaming/job-runner.ts";
import type { VectorChunkData } from "../streaming/jobs.ts";
import type { SoftStoneData, StoneForm } from "../streaming/soft-stones.ts";
import { inSunlight } from "./daylight.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import type { StoneRanges } from "./detail-tiers.ts";
import { example, FLOATS, SIGNED_BYTES } from "./examples.ts";
import { createStoneMaterial } from "./feature-materials.ts";
import type { FeatureRenderer } from "./feature-renderer.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

export interface StoneRendererOptions {
	features: FeatureRenderer;
	terrain: TerrainRenderer;
	jobs: JobRunner;
	surfaces: DetailSurfaces;
	ranges: StoneRanges;
}

type Chunk = LayerChunk<VectorChunkData>;

interface Stones {
	/** Middle of a chunk's stones on the level, and how far they reach from there, in metres. */
	readonly easting: number;
	readonly northing: number;
	readonly radius: number;
	mesh: Mesh<BufferGeometry, MeshLambertNodeMaterial> | undefined;
	forms: SoftStoneData["forms"] | undefined;
	/** What is drawn now, or `undefined` for the plain blocks of the feature renderer. */
	form: StoneForm | undefined;
	busy: boolean;
	bytes: number;
}

/** A form is kept until this much further away than where it starts, so that it does not flicker. */
const SLACK = 1.1;

/**
 * Draws the stones near the viewer with worn edges and uneven faces, in place of
 * the plain blocks that the feature renderer draws of them. The stones of a
 * chunk change form together, by the distance to the nearest of them.
 */
export class StoneRenderer {
	readonly object = new Group();
	readonly #options: StoneRendererOptions;
	readonly #material: MeshLambertNodeMaterial;
	readonly #chunks = new Map<Chunk, Stones | undefined>();
	#disposed = false;
	lastError: unknown;

	constructor(options: StoneRendererOptions) {
		this.#options = options;
		this.#material = createStoneMaterial(options.surfaces);
		this.object.name = "stones";
		this.object.add(
			example({
				each: { position: FLOATS(3), solidSurface: SIGNED_BYTES, solidPlace: FLOATS(3) },
				material: this.#material,
				light: inSunlight,
			}),
		);
	}

	/** Triangles that are drawn if they are in view, and bytes in GPU memory. */
	get stats(): { triangles: number; bytes: number } {
		let [triangles, bytes] = [0, 0];
		for (const stones of this.#chunks.values()) {
			if (stones?.form && stones.forms) triangles += stones.forms[stones.form][1] / 3;
			bytes += stones?.bytes ?? 0;
		}
		return { triangles, bytes };
	}

	/** Call in every frame, after the terrain's and the features' updates. */
	update(eye: { easting: number; northing: number }): void {
		const { features, terrain, ranges } = this.#options;
		const { loaded, grid } = features.features.vectors;
		for (const [chunk, stones] of this.#chunks) {
			if (loaded.has(chunk)) continue;
			this.#drop(chunk, stones);
			this.#chunks.delete(chunk);
		}
		for (const chunk of loaded) {
			if (!this.#chunks.has(chunk)) this.#chunks.set(chunk, this.#find(chunk));
			const stones = this.#chunks.get(chunk);
			if (!stones) continue;
			const away =
				Math.hypot(eye.easting - stones.easting, eye.northing - stones.northing) - stones.radius;
			const within = (form: StoneForm) => away < ranges[form] * (stones.form === form ? SLACK : 1);
			const form = within("fine") ? "fine" : within("coarse") ? "coarse" : undefined;
			if (form && !stones.mesh && !stones.busy) void this.#build(chunk, stones);
			if (!form && stones.mesh && away > ranges.coarse * 2) this.#drop(chunk, stones);
			const { mesh, forms } = stones;
			// The plain blocks go only once there is something to put in their place.
			const shown = mesh && form && features.setBlocksShown(chunk, false) ? form : undefined;
			if (!shown && stones.form) features.setBlocksShown(chunk, true);
			stones.form = shown;
			if (!mesh) continue;
			mesh.visible = shown !== undefined;
			if (!shown) continue;
			mesh.geometry.setDrawRange(...forms![shown]);
			const { x, y } = chunk;
			terrain.toScene(grid.toEasting(x, 0), grid.toNorthing(y, 0), 0, mesh.position);
		}
	}

	dispose(): void {
		this.#disposed = true;
		for (const [chunk, stones] of this.#chunks) this.#drop(chunk, stones);
		this.#chunks.clear();
		this.#material.dispose();
	}

	#find({ x, y, data }: Chunk): Stones | undefined {
		const { grid } = this.#options.features.features.vectors;
		const { blocks } = data!.records;
		if (blocks.length === 0) return undefined;
		const edge = (n: 0 | 1 | 2 | 3) => blocks.map(({ bounds }) => bounds[n]);
		const [west, south] = [Math.min(...edge(0)), Math.min(...edge(1))];
		const [east, north] = [Math.max(...edge(2)), Math.max(...edge(3))];
		return {
			easting: grid.toEasting(x, (west + east) / 2),
			northing: grid.toNorthing(y, (south + north) / 2),
			radius: Math.hypot(east - west, north - south) / 200,
			mesh: undefined,
			forms: undefined,
			form: undefined,
			busy: false,
			bytes: 0,
		};
	}

	async #build(chunk: Chunk, stones: Stones): Promise<void> {
		const { jobs, features } = this.#options;
		const { blocks } = chunk.data!.records;
		const chunkSize = features.features.vectors.grid.size;
		stones.busy = true;
		try {
			const made = await jobs.run("stones", { blocks, chunkSize });
			if (!made || this.#disposed || this.#chunks.get(chunk) !== stones) return;
			const geometry = new BufferGeometry();
			geometry.setAttribute("position", new BufferAttribute(made.positions, 3));
			geometry.setAttribute("solidSurface", new BufferAttribute(made.surfaces, 4, true));
			geometry.setAttribute("solidPlace", new BufferAttribute(made.places, 3));
			geometry.setIndex(new BufferAttribute(made.index, 1));
			const [x, y, z, radius] = made.sphere;
			geometry.boundingSphere = new Sphere(new Vector3(x, y, z), radius);
			const mesh = new Mesh(geometry, this.#material);
			inSunlight(mesh);
			// After the terrain, as the feature renderer's are.
			mesh.renderOrder = 1e6;
			mesh.visible = false;
			this.object.add(mesh);
			stones.mesh = mesh;
			stones.forms = made.forms;
			stones.bytes = [made.positions, made.surfaces, made.places, made.index].reduce(
				(sum, each) => sum + each.byteLength,
				0,
			);
			stones.busy = false;
		} catch (error) {
			// Left busy, so that it is not tried again. The plain blocks go on being drawn.
			this.lastError = error;
		}
	}

	#drop(chunk: Chunk, stones: Stones | undefined): void {
		if (!stones?.mesh) return;
		if (stones.form) this.#options.features.setBlocksShown(chunk, true);
		this.object.remove(stones.mesh);
		stones.mesh.geometry.dispose();
		stones.mesh = stones.form = stones.forms = undefined;
		stones.bytes = 0;
	}
}
