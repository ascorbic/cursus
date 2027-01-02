import {
	BufferAttribute,
	BufferGeometry,
	Color,
	type ColorRepresentation,
	Group,
	Mesh,
	MeshLambertNodeMaterial,
	type Node,
} from "three/webgpu";
import {
	attribute,
	color,
	float,
	luminance,
	mix,
	output,
	positionGeometry,
	positionWorld,
	transformNormalToView,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import type { World } from "../data/world.ts";
import type { BackdropMeshData } from "../streaming/backdrop-mesh.ts";
import { mottled } from "./material.ts";
import { Sky } from "./sky.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

export interface BackdropRendererOptions {
	world: World;
	/** What `loadBackdrop` gives. */
	data: BackdropMeshData;
	/** Draws the same world, and decides where the scene's origin is. */
	terrain: TerrainRenderer;
	/** What the land fades into before it ends: a colour, or the sky, which has one for each direction. */
	sky: ColorRepresentation | Sky;
	/** Colour of the land. The default goes with the world's own ground. */
	ground?: ColorRepresentation;
}

/** Plain chalk grassland, as the terrain is drawn without ground classes. */
const GRASS = new Color(0.1, 0.13, 0.042);
/** A mixture of the colours of grassland, crops and woods in `GROUND_COLOURS`. */
const FARMLAND = new Color("#535e36");
/** Shares of the way out at which the land starts and ends losing colour, and fading away. */
const MUTED = [0, 0.1] as const;
const FADING = [0.65, 1] as const;

/**
 * Draws the land beyond the edge of the world: one mesh for each side, which
 * never changes. It is only for the view. Add `object` to the scene, and call
 * `update` once before each render, after that of the terrain.
 */
export class BackdropRenderer {
	readonly object = new Group();
	/** Triangles in all four meshes. Those out of view are not drawn. */
	readonly triangles: number;
	readonly #terrain: TerrainRenderer;
	readonly #material: MeshLambertNodeMaterial;
	readonly #east: number;
	readonly #north: number;

	constructor({ world, data, terrain, sky, ground }: BackdropRendererOptions) {
		const { grid, manifest } = world;
		this.#terrain = terrain;
		this.#east = grid.toEasting((grid.width - 1) / 2);
		this.#north = grid.toNorthing((grid.height - 1) / 2);
		const colour = ground ?? (manifest.version === 0 ? GRASS : FARMLAND);
		const { spacing } = grid;
		const middle = [((grid.width - 1) * spacing) / 2, ((grid.height - 1) * spacing) / 2] as const;
		this.#material = backdropMaterial(new Color(colour), fadesInto(sky, terrain), middle);
		this.object.name = "backdrop";
		let triangles = 0;
		for (const { positions, normals, index } of data.sides) {
			const geometry = new BufferGeometry();
			geometry.setAttribute("position", new BufferAttribute(positions, 3));
			geometry.setAttribute("backdropNormal", new BufferAttribute(normals, 4, true));
			geometry.setIndex(new BufferAttribute(index, 1));
			const mesh = new Mesh(geometry, this.#material);
			// After the terrain, which hides much of it.
			mesh.renderOrder = 1e6;
			this.object.add(mesh);
			triangles += index.length / 3;
		}
		this.triangles = triangles;
	}

	/** Follows the scene's origin. */
	update(): void {
		this.#terrain.toScene(this.#east, this.#north, 0, this.object.position);
	}

	dispose(): void {
		this.#material.dispose();
		for (const mesh of this.object.children) (mesh as Mesh).geometry.dispose();
		this.object.clear();
	}
}

function fadesInto(sky: ColorRepresentation | Sky, terrain: TerrainRenderer): Node<"vec3"> {
	if (sky instanceof Sky) return sky.horizon(positionWorld.sub(terrain.viewer));
	const { r, g, b } = new Color(sky);
	return vec3(r, g, b);
}

/** `middle` is what the mesh's positions are from, in metres east and north on the lattice. */
function backdropMaterial(
	ground: Color,
	sky: Node<"vec3">,
	middle: readonly [number, number],
): MeshLambertNodeMaterial {
	const material = new MeshLambertNodeMaterial();
	const shape = varying(attribute<"vec4">("backdropNormal", "vec4"));
	const away = shape.w;
	material.normalNode = transformNormalToView(shape.xyz.normalize());

	// Paler where steep, as the terrain is, and greyer further out, as far land looks.
	const steep = float(1).sub(shape.xyz.normalize().y).mul(5).clamp();
	const near = mix(color(ground), vec3(0.22, 0.21, 0.115), steep.mul(0.7));
	const grey = vec3(luminance(near));
	// The terrain's own mottling carries on over the edge, so that the join does not show by it.
	const from = varying(positionGeometry);
	const place = vec2(from.x.add(middle[0]), float(middle[1]).sub(from.z));
	const colour = mix(near, grey, away.smoothstep(...MUTED).mul(0.3));
	material.colorNode = colour.mul(mottled(place).add(1));
	// After the scene's own fog, so that the end is hidden whatever that is.
	material.outputNode = vec4(mix(output.rgb, sky, away.smoothstep(...FADING)), output.a);
	return material;
}
