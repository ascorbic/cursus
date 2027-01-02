import {
	BufferAttribute,
	BufferGeometry,
	DataArrayTexture,
	Group,
	LinearFilter,
	LinearMipmapLinearFilter,
	Mesh,
	type MeshLambertNodeMaterial,
	RepeatWrapping,
	Sphere,
	Vector3,
} from "three/webgpu";
import type { LayerChunk } from "../streaming/chunk-layer.ts";
import type { HouseMeshData } from "../streaming/house-mesh.ts";
import { HOUSE_LAYERS } from "../streaming/house-textures.ts";
import type { JobRunner } from "../streaming/job-runner.ts";
import type { VectorChunkData } from "../streaming/jobs.ts";
import { inSunlight } from "./daylight.ts";
import type { DetailTier } from "./detail-tiers.ts";
import type { FeatureRenderer } from "./feature-renderer.ts";
import { BYTES, example, FLOATS, SIGNED_BYTES } from "./examples.ts";
import { createHouseMaterial } from "./house-materials.ts";
import { releaseValues } from "./release.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

export interface HouseRendererOptions {
	features: FeatureRenderer;
	terrain: TerrainRenderer;
	jobs: JobRunner;
	tier: DetailTier["houses"];
}

type Chunk = LayerChunk<VectorChunkData>;

interface Houses {
	mesh: Mesh<BufferGeometry, MeshLambertNodeMaterial> | undefined;
	triangles: number;
	bytes: number;
	/** Buffers to let go of once the GPU has a copy. */
	fresh: BufferAttribute[];
}

/** Chunks being made at once. */
const AT_ONCE = 2;

/**
 * Draws buildings with roofs, windows and doors, in place of the plain solids that the
 * feature renderer draws of them. All that are loaded have them, as they are not many
 * triangles and a roof shows from far away.
 */
export class HouseRenderer {
	readonly object = new Group();
	readonly #options: HouseRendererOptions;
	readonly #textures: DataArrayTexture;
	readonly #material: MeshLambertNodeMaterial;
	readonly #chunks = new Map<Chunk, Houses>();
	#making = 0;
	#textured = false;
	#disposed = false;
	lastError: unknown;

	constructor(options: HouseRendererOptions) {
		this.#options = options;
		const { textureSize: size, bumps } = options.tier;
		// Nothing about the middle, until the real ones are made.
		const pixels = new Uint8Array(size * size * 4 * HOUSE_LAYERS.length);
		for (let p = 0; p < pixels.length; p += 4) pixels.fill(128, p, p + 3);
		this.#textures = new DataArrayTexture(pixels, size, size, HOUSE_LAYERS.length);
		this.#textures.wrapS = this.#textures.wrapT = RepeatWrapping;
		this.#textures.magFilter = LinearFilter;
		this.#textures.minFilter = LinearMipmapLinearFilter;
		this.#textures.generateMipmaps = true;
		this.#textures.anisotropy = 8;
		this.#textures.needsUpdate = true;
		this.#material = createHouseMaterial(this.#textures, bumps, options.terrain.viewer);
		this.object.name = "houses";
		this.object.add(
			example({
				each: {
					position: FLOATS(3),
					houseNormal: SIGNED_BYTES,
					housePlace: FLOATS(4),
					houseFabric: BYTES,
					houseOpening: BYTES,
				},
				material: this.#material,
				light: inSunlight,
			}),
		);
		options.jobs
			.run("house-textures", { size })
			.then(
				(made) => {
					if (this.#disposed) return;
					this.#textures.image.data = made;
					this.#textures.needsUpdate = true;
				},
				(error: unknown) => (this.lastError = error),
			)
			.finally(() => (this.#textured = true));
	}

	/** Triangles in GPU memory, in view or not, and bytes of them and of the textures. */
	get stats(): { triangles: number; bytes: number; textureBytes: number } {
		let [triangles, bytes] = [0, 0];
		for (const houses of this.#chunks.values()) {
			triangles += houses.triangles;
			bytes += houses.bytes;
		}
		const { width, height, depth } = this.#textures.image;
		return { triangles, bytes, textureBytes: Math.ceil((width * height * depth * 4 * 4) / 3) };
	}

	/** Whether anything is still being made. */
	get busy(): boolean {
		return this.#making > 0 || !this.#textured;
	}

	/** Call in every frame, after the terrain's and the features' updates. */
	update(eye: { easting: number; northing: number }): void {
		const { features, terrain } = this.#options;
		const { loaded, grid } = features.features.vectors;
		for (const [chunk, houses] of this.#chunks) {
			if (houses.fresh.length > 0) {
				for (const buffer of houses.fresh) releaseValues(buffer);
				houses.fresh.length = 0;
				houses.mesh!.frustumCulled = true;
			}
			if (loaded.has(chunk)) continue;
			this.#drop(houses);
			this.#chunks.delete(chunk);
		}
		if (this.#making < AT_ONCE) {
			let next: Chunk | undefined;
			let nearest = Infinity;
			for (const chunk of loaded) {
				if (this.#chunks.has(chunk) || chunk.data!.records.buildings.length === 0) continue;
				const middle = (grid.size * 100) / 2;
				const away = Math.hypot(
					grid.toEasting(chunk.x, middle) - eye.easting,
					grid.toNorthing(chunk.y, middle) - eye.northing,
				);
				if (away < nearest) [nearest, next] = [away, chunk];
			}
			if (next) void this.#build(next);
		}
		for (const [chunk, { mesh }] of this.#chunks) {
			if (!mesh) continue;
			// The plain ones go only once there is something to put in their place.
			mesh.visible = features.setBuildingsShown(chunk, false);
			terrain.toScene(grid.toEasting(chunk.x, 0), grid.toNorthing(chunk.y, 0), 0, mesh.position);
		}
	}

	dispose(): void {
		this.#disposed = true;
		for (const [chunk, houses] of this.#chunks) {
			if (houses.mesh) this.#options.features.setBuildingsShown(chunk, true);
			this.#drop(houses);
		}
		this.#chunks.clear();
		this.#material.dispose();
		this.#textures.dispose();
	}

	async #build(chunk: Chunk): Promise<void> {
		const { jobs, features } = this.#options;
		const { buildings, ways } = chunk.data!.records;
		const chunkSize = features.features.vectors.grid.size;
		const houses: Houses = { mesh: undefined, triangles: 0, bytes: 0, fresh: [] };
		this.#chunks.set(chunk, houses);
		this.#making++;
		try {
			const made = await jobs.run("houses", { buildings, ways, chunkSize });
			if (made && !this.#disposed && this.#chunks.get(chunk) === houses) this.#add(houses, made);
		} catch (error) {
			// It is not tried again. The plain ones go on being drawn.
			this.lastError = error;
		} finally {
			this.#making--;
		}
	}

	#add(houses: Houses, made: HouseMeshData): void {
		const geometry = new BufferGeometry();
		const buffers = {
			position: new BufferAttribute(made.positions, 3),
			houseNormal: new BufferAttribute(made.normals, 4, true),
			housePlace: new BufferAttribute(made.places, 4),
			houseFabric: new BufferAttribute(made.fabrics, 4, true),
			houseOpening: new BufferAttribute(made.openings, 4, true),
		};
		for (const [name, buffer] of Object.entries(buffers)) geometry.setAttribute(name, buffer);
		geometry.setIndex(new BufferAttribute(made.index, 1));
		const [x, y, z, radius] = made.sphere;
		geometry.boundingSphere = new Sphere(new Vector3(x, y, z), radius);
		const mesh = new Mesh(geometry, this.#material);
		inSunlight(mesh);
		// After the terrain, and sent to the GPU now, as the feature renderer's are.
		mesh.renderOrder = 1e6;
		mesh.frustumCulled = false;
		mesh.visible = false;
		this.object.add(mesh);
		houses.mesh = mesh;
		houses.triangles = made.index.length / 3;
		houses.bytes = [...Object.values(buffers).map(({ array }) => array), made.index].reduce(
			(sum, each) => sum + each.byteLength,
			0,
		);
	}

	#drop({ mesh }: Houses): void {
		if (!mesh) return;
		this.object.remove(mesh);
		mesh.geometry.dispose();
	}
}
