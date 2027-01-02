import {
	BufferAttribute,
	BufferGeometry,
	Color,
	Group,
	Mesh,
	MeshLambertNodeMaterial,
	type Node,
} from "three/webgpu";
import {
	attribute,
	mix,
	modelPosition,
	positionGeometry,
	positionWorld,
	select,
	smoothstep,
	transformNormalToView,
	varying,
	vec3,
} from "three/tsl";
import { ROAD_PART, type RoadMeshData } from "../streaming/road-mesh.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { GROUND_COLOURS } from "./palette.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

/**
 * How much nearer to the viewer plain roads are drawn than they are, as a share of their
 * distance, so that the ground does not show through them where it is drawn more coarsely.
 */
const NEARER = 0.002;

function colour(css: string) {
	const { r, g, b } = new Color(css);
	return vec3(r, g, b);
}

const KERB = colour("#908e87");
const PAVEMENT = colour("#7a7773");
const BACK = colour("#5f5b4c");
const PAINT = colour("#bdbcb3");
const grade = (name: "tarmac" | "dark_tarmac" | "worn_tarmac") =>
	colour(GROUND_COLOURS[name]!.colour);

/** Metres across the top of a kerb stone. */
const KERB_TOP = 0.13;

/** Draws the parts of roads that are shapes of their own; see `road-mesh.ts`. */
export class RoadRenderer {
	readonly object = new Group();
	readonly #terrain: TerrainRenderer;
	readonly #material: MeshLambertNodeMaterial;
	#mesh: Mesh<BufferGeometry, MeshLambertNodeMaterial> | undefined;
	#corner = { easting: 0, northing: 0 };
	#bytes = 0;

	/** With `surfaces` it is for pavements near the viewer, and otherwise for plain roads. */
	constructor(terrain: TerrainRenderer, surfaces?: DetailSurfaces) {
		this.#terrain = terrain;
		this.#material = surfaces ? pavementMaterial(surfaces) : plainMaterial(terrain.viewer);
		this.object.name = "roads";
	}

	get bytes(): number {
		return this.#bytes;
	}

	get triangles(): number {
		return (this.#mesh?.geometry.index?.count ?? 0) / 3;
	}

	/** Draws this in place of what there was. Its south-west corner is at a position on the national grid. */
	set(data: RoadMeshData | undefined, easting: number, northing: number): void {
		this.#clear();
		if (!data) return;
		this.#corner = { easting, northing };
		const geometry = new BufferGeometry();
		geometry.setAttribute("position", new BufferAttribute(data.positions, 3));
		geometry.setAttribute("normal", new BufferAttribute(data.normals, 3));
		geometry.setAttribute("roadLook", new BufferAttribute(data.looks, 2));
		geometry.setIndex(new BufferAttribute(data.index, 1));
		geometry.computeBoundingSphere();
		this.#bytes = Object.values(data).reduce((sum, { byteLength }) => sum + byteLength, 0);
		const mesh = new Mesh(geometry, this.#material);
		mesh.receiveShadow = true;
		// After the terrain, like other features.
		mesh.renderOrder = 1e6;
		this.#mesh = mesh;
		this.object.add(mesh);
	}

	/** Call in every frame after the terrain's. */
	update(): void {
		const { easting, northing } = this.#corner;
		if (this.#mesh) this.#terrain.toScene(easting, northing, 0, this.#mesh.position);
	}

	dispose(): void {
		this.#clear();
		this.#material.dispose();
	}

	#clear(): void {
		if (!this.#mesh) return;
		this.object.remove(this.#mesh);
		this.#mesh.geometry.dispose();
		this.#mesh = undefined;
		this.#bytes = 0;
	}
}

function pavementMaterial(surfaces: DetailSurfaces): MeshLambertNodeMaterial {
	const material = new MeshLambertNodeMaterial();
	const look = attribute<"vec2">("roadLook", "vec2");
	const [away, part] = [varying(look.x), varying(look.y)];
	const { light, broad } = surfaces.worked(positionWorld);
	const top = mix(
		KERB,
		PAVEMENT.mul(broad.mul(0.2).add(1)),
		smoothstep(KERB_TOP - 0.006, KERB_TOP + 0.006, away),
	);
	const kerb = KERB.mul(mix(0.95, 0.6, away));
	const is = (each: number) => part.greaterThan(each - 0.5);
	// The texture is laid from above, and would be drawn out down a face.
	const faces = select(is(ROAD_PART.back), BACK, kerb);
	material.colorNode = select(is(ROAD_PART.kerb), faces, top.mul(light.mul(0.4).add(1)));
	surfaces.lightUnder(material, positionWorld);
	return material;
}

function plainMaterial(viewer: Node<"vec3">): MeshLambertNodeMaterial {
	const material = new MeshLambertNodeMaterial();
	material.positionNode = mix(positionGeometry, viewer.sub(modelPosition), NEARER);
	material.normalNode = transformNormalToView(vec3(0, 1, 0));
	const part = varying(attribute<"vec2">("roadLook", "vec2").y);
	const is = (each: number) => part.greaterThan(each - 0.5);
	material.colorNode = select(
		is(ROAD_PART.paint),
		PAINT,
		select(
			is(ROAD_PART.worn),
			grade("worn_tarmac"),
			select(
				is(ROAD_PART.dark),
				grade("dark_tarmac"),
				select(is(ROAD_PART.good), grade("tarmac"), PAVEMENT),
			),
		),
	);
	return material;
}
