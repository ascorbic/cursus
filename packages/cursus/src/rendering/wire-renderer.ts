import {
	Box3,
	BufferAttribute,
	BufferGeometry,
	CustomBlending,
	DoubleSide,
	Group,
	Mesh,
	MeshLambertNodeMaterial,
	type Node,
	OneMinusSrcAlphaFactor,
	OneFactor,
	Sphere,
	SrcAlphaFactor,
	Vector3,
	ZeroFactor,
} from "three/webgpu";
import {
	attribute,
	cross,
	max,
	modelWorldMatrix,
	positionGeometry,
	select,
	transformNormalToView,
	varying,
	vec3,
	vec4,
} from "three/tsl";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import { buildWireMesh, WIRE_KINDS, WIRE_STEP } from "../streaming/wire-mesh.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

export interface WireStats {
	/** Chunks with wires, and the triangles of them all, in view or not. */
	chunks: number;
	triangles: number;
	gpuBytes: number;
}

interface Drawn {
	readonly x: number;
	readonly y: number;
	readonly mesh: Mesh<BufferGeometry, MeshLambertNodeMaterial> | undefined;
	readonly triangles: number;
	readonly bytes: number;
}

/** Radians across to each side that no wire is drawn thinner than. What it gains in width it loses in strength. */
const LEAST = 0.00042;
/**
 * A wire is drawn a little stronger than its share of a pixel, as an eye picks out a line against
 * the sky that is thinner than anything else that it could see.
 */
const PICKED_OUT = 0.62;
/** Nothing fainter than this is worth drawing. */
const FAINTEST = 0.02;

/** What is thinner than a pixel is drawn as wide as one, and as see-through as it is thin. */
export function seeThrough(material: MeshLambertNodeMaterial, strength: Node<"float">): void {
	material.transparent = true;
	material.forceSinglePass = true;
	material.opacityNode = strength;
	material.blending = CustomBlending;
	material.blendSrc = SrcAlphaFactor;
	material.blendDst = OneMinusSrcAlphaFactor;
	// The picture stays solid: see DRAW_ORDER.
	material.blendSrcAlpha = ZeroFactor;
	material.blendDstAlpha = OneFactor;
}

function createWireMaterial(viewer: Node<"vec3">): MeshLambertNodeMaterial {
	const along = attribute<"vec4">("wireAlong", "vec4");
	const size = attribute<"vec4">("wireSize", "vec4").mul(255);
	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	const world = modelWorldMatrix.mul(vec4(positionGeometry, 1)).xyz;
	const towards = viewer.sub(world);
	const half = size.x.mul(WIRE_STEP);
	const wide = max(towards.length().mul(LEAST), half);
	// Chunks are never turned, so a way in the scene is a way in the mesh.
	const aside = cross(along.xyz, towards).normalize();
	material.positionNode = positionGeometry.add(aside.mul(along.w).mul(wide));
	// It is round, so what is lit is mostly the side towards the sky.
	const up = vec3(0, 1, 0);
	material.normalNode = transformNormalToView(
		varying(towards.normalize().mul(0.6).add(up).normalize()),
	).normalize();
	const kind = varying(size.y);
	material.colorNode = select(
		kind.lessThan((WIRE_KINDS.metal + WIRE_KINDS.cable) / 2),
		vec3(0.2, 0.205, 0.21),
		select(
			kind.lessThan((WIRE_KINDS.cable + WIRE_KINDS.insulator) / 2),
			vec3(0.018, 0.018, 0.02),
			vec3(0.1, 0.13, 0.115),
		),
	);
	const share = varying(half.div(wide));
	seeThrough(material, share.pow(PICKED_OUT));
	material.alphaTest = FAINTEST;
	material.depthWrite = false;
	return material;
}

/** Draws the overhead wires of the chunks that are loaded. They stop nothing and cast no shadow. */
export class WireRenderer {
	readonly object = new Group();
	readonly #features: FeatureStreamer;
	readonly #terrain: TerrainRenderer;
	readonly #material: MeshLambertNodeMaterial;
	readonly #drawn = new Map<string, Drawn>();
	#changes = -1;
	#stats: WireStats = { chunks: 0, triangles: 0, gpuBytes: 0 };

	constructor(options: { features: FeatureStreamer; terrain: TerrainRenderer }) {
		this.#features = options.features;
		this.#terrain = options.terrain;
		this.#material = createWireMaterial(options.terrain.viewer);
		this.object.name = "wires";
	}

	get stats(): Readonly<WireStats> {
		return this.#stats;
	}

	/** Call in every frame, after the terrain's update. */
	update(): void {
		const { loaded, grid, changes } = this.#features.vectors;
		if (changes !== this.#changes) {
			this.#changes = changes;
			const wanted = new Set<string>();
			for (const { x, y, data } of loaded) {
				const key = `${x}/${y}`;
				wanted.add(key);
				if (!this.#drawn.has(key)) this.#drawn.set(key, this.#build(x, y, data!.records.wires));
			}
			for (const [key, drawn] of this.#drawn) {
				if (wanted.has(key)) continue;
				this.#drop(drawn);
				this.#drawn.delete(key);
			}
			this.#count();
		}
		for (const { x, y, mesh } of this.#drawn.values()) {
			if (mesh) this.#terrain.toScene(grid.toEasting(x, 0), grid.toNorthing(y, 0), 0, mesh.position);
		}
	}

	dispose(): void {
		for (const drawn of this.#drawn.values()) this.#drop(drawn);
		this.#drawn.clear();
		this.#material.dispose();
	}

	#build(x: number, y: number, records: Parameters<typeof buildWireMesh>[0]): Drawn {
		const data = buildWireMesh(records);
		if (!data) return { x, y, mesh: undefined, triangles: 0, bytes: 0 };
		const geometry = new BufferGeometry();
		geometry.setAttribute("position", new BufferAttribute(data.positions, 3));
		geometry.setAttribute("wireAlong", new BufferAttribute(data.alongs, 4, true));
		geometry.setAttribute("wireSize", new BufferAttribute(data.sizes, 4, true));
		geometry.setIndex(new BufferAttribute(data.index, 1));
		geometry.boundingBox = new Box3(new Vector3(...data.bounds.min), new Vector3(...data.bounds.max));
		geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new Sphere());
		const mesh = new Mesh(geometry, this.#material);
		mesh.castShadow = mesh.receiveShadow = false;
		this.object.add(mesh);
		const arrays = [data.positions, data.alongs, data.sizes, data.index];
		return {
			x,
			y,
			mesh,
			triangles: data.index.length / 3,
			bytes: arrays.reduce((sum, each) => sum + each.byteLength, 0),
		};
	}

	#drop({ mesh }: Drawn): void {
		if (!mesh) return;
		this.object.remove(mesh);
		mesh.geometry.dispose();
	}

	#count(): void {
		const drawn = [...this.#drawn.values()].filter(({ mesh }) => mesh);
		this.#stats = {
			chunks: drawn.length,
			triangles: drawn.reduce((sum, each) => sum + each.triangles, 0),
			gpuBytes: drawn.reduce((sum, each) => sum + each.bytes, 0),
		};
	}
}
