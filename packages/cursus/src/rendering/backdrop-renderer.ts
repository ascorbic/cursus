import {
	BufferAttribute,
	BufferGeometry,
	Color,
	type ColorRepresentation,
	DataTexture,
	Group,
	Mesh,
	MeshLambertNodeMaterial,
	type Node,
	SRGBColorSpace,
	Vector2,
} from "three/webgpu";
import {
	attribute,
	color,
	float,
	Fn,
	luminance,
	mix,
	modelPosition,
	output,
	positionGeometry,
	positionWorld,
	smoothstep,
	texture,
	transformNormalToView,
	uniform,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import { backdropLayout } from "../data/backdrop.ts";
import { fullManifest } from "../data/chunks.ts";
import type { BeyondData, CoverGrid } from "../data/land-beyond.ts";
import type { World } from "../data/world.ts";
import type { BackdropMeshData } from "../streaming/backdrop-mesh.ts";
import { type BeyondPictureInput, cutGrid } from "../streaming/beyond-picture.ts";
import type { GroundPalette } from "../streaming/ground-colours.ts";
import { PALETTE_FLOATS } from "../streaming/ground-colours.ts";
import type { JobRunner } from "../streaming/job-runner.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { groundShade, mottled, smoothPicture } from "./material.ts";
import { groundPalette } from "./palette.ts";
import { Sky } from "./sky.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

export interface BackdropRendererOptions {
	world: World;
	/** What `loadBackdrop` gives. */
	data: BackdropMeshData & { beyond?: BeyondData };
	/** Draws the same world, and decides where the scene's origin is. */
	terrain: TerrainRenderer;
	/** Makes the pictures of what is on the land. Without it, the land is all one colour. */
	jobs?: JobRunner;
	/** What the land fades into before it ends: a colour, or the sky, which has one for each direction. */
	sky: ColorRepresentation | Sky;
	/** Colour of the land, where it is not known what is on it. The default goes with the world's own ground. */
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
 * The finer picture of the land, which is of a square around the viewer: pixels
 * along a side, how many it moves by, and metres over which it gives way to the coarse one.
 */
const NEAR = { size: 1024, move: 128, fade: 300 } as const;
/** How much nearer to the viewer roads are drawn than they are, as a share of their distance, as decks are. */
const NEARER = 0.0015;

/** Where the land is, as a material needs it. */
interface Shape {
	/** Lattice position in metres. */
	place: Node<"vec2">;
	/** Its normal, and how far it is from the edge as a share of the furthest. */
	normal: Node<"vec3">;
	away: Node<"float">;
}

/**
 * Draws the land beyond the edge of the world: one mesh for each side, which
 * never changes, and one of the roads on it. By the edge it is drawn as the
 * terrain is, close-up detail and all, so that the two are one. Add `object` to
 * the scene, and call `update` once before each render, after that of the terrain.
 */
export class BackdropRenderer {
	readonly object = new Group();
	/** Triangles in all the meshes. Those out of view are not drawn. */
	readonly triangles: number;
	readonly #terrain: TerrainRenderer;
	readonly #jobs: JobRunner | undefined;
	readonly #beyond: BeyondData | undefined;
	readonly #palette: GroundPalette | undefined;
	readonly #land: Mesh[] = [];
	readonly #lines: Mesh | undefined;
	readonly #far: DataTexture | undefined;
	readonly #near: DataTexture | undefined;
	/** From the world's first sample to the near picture's, in metres, and whether there is one yet. */
	readonly #corner = uniform(new Vector2());
	readonly #there = uniform(0);
	readonly #east: number;
	readonly #north: number;
	/** Metres from the lattice's first sample to the middle of the world, which meshes are from. */
	readonly #middle: readonly [number, number];
	readonly #colour: Color;
	readonly #sky: ColorRepresentation | Sky;
	#at: { a: number; b: number } | undefined;
	#busy = false;
	#disposed = false;
	#detail: DetailSurfaces | undefined;

	constructor({ world, data, terrain, jobs, sky, ground }: BackdropRendererOptions) {
		const { grid, manifest } = world;
		const { west, south, width, height } = backdropLayout(manifest) ?? {
			west: 0,
			south: 0,
			width: (grid.width - 1) * grid.spacing,
			height: (grid.height - 1) * grid.spacing,
		};
		this.#terrain = terrain;
		this.#middle = [west + width / 2, south + height / 2];
		this.#east = grid.originE + this.#middle[0];
		this.#north = grid.originN + this.#middle[1];
		this.#colour = new Color(ground ?? (manifest.version === 0 ? GRASS : FARMLAND));
		this.#sky = sky;
		const table = fullManifest(world)?.classes.table;
		const { beyond } = data;
		if (jobs && table && beyond?.near && beyond.far) {
			this.#jobs = jobs;
			this.#beyond = beyond;
			// The water on it has no surface of its own.
			this.#palette = groundPalette(
				Object.fromEntries(
					Object.entries(table).map(([code, entry]) => [code, { ...entry, surface: false }]),
				),
			);
			this.#far = picture(beyond.far.columns, beyond.far.rows);
			this.#near = picture(NEAR.size, NEAR.size);
			this.#paint(beyond.far, west, south).then(
				(pixels) => show(this.#far!, pixels),
				(error: unknown) => console.error("Could not colour the land beyond the edge", error),
			);
		}
		this.object.name = "backdrop";
		const material = new MeshLambertNodeMaterial();
		let triangles = 0;
		const add = (geometry: BufferGeometry, order: number) => {
			const mesh = new Mesh(geometry, material);
			// After the terrain, which hides much of it.
			mesh.renderOrder = order;
			mesh.receiveShadow = true;
			this.object.add(mesh);
			triangles += geometry.index!.count / 3;
			return mesh;
		};
		for (const { positions, normals, index } of data.sides) {
			this.#land.push(add(geometryOf(positions, normals, index), 1e6));
		}
		if (data.lines && this.#palette) {
			const { positions, normals, index, grounds } = data.lines;
			const geometry = geometryOf(positions, normals, index);
			geometry.setAttribute("lineGround", new BufferAttribute(this.#coloursOf(grounds), 4));
			this.#lines = add(geometry, 1e6 + 1);
		}
		this.triangles = triangles;
		this.setDetail(undefined);
		material.dispose();
	}

	/** Gives the land the ground's close-up detail near the viewer, or takes it away; see `CloseDetail`. */
	setDetail(detail: DetailSurfaces | undefined): void {
		this.#detail = detail;
		const land = this.#createMaterial((shape, offset) => this.#cover(shape.place, offset));
		for (const mesh of this.#land) replace(mesh, land);
		if (!this.#lines) return;
		const line = varying(attribute<"vec4">("lineGround", "vec4"));
		const material = this.#createMaterial(() => line);
		material.positionNode = mix(positionGeometry, this.#terrain.viewer.sub(modelPosition), NEARER);
		replace(this.#lines, material);
	}

	get detail(): DetailSurfaces | undefined {
		return this.#detail;
	}

	/** Follows the scene's origin, and the viewer if given one. */
	update(viewer?: { easting: number; northing: number }): void {
		this.#terrain.toScene(this.#east, this.#north, 0, this.object.position);
		if (viewer) this.#follow(viewer.easting - this.#east, viewer.northing - this.#north);
	}

	dispose(): void {
		this.#disposed = true;
		for (const mesh of this.object.children as Mesh[]) {
			(mesh.material as MeshLambertNodeMaterial).dispose();
			mesh.geometry.dispose();
		}
		this.#far?.dispose();
		this.#near?.dispose();
		this.object.clear();
	}

	/** Colour and variation of each vertex of the lines. */
	#coloursOf(grounds: Uint8Array): Float32Array {
		const colours = new Float32Array(grounds.length * 4);
		for (const [k, code] of grounds.entries()) {
			const from = code * PALETTE_FLOATS;
			colours.set(this.#palette!.subarray(from, from + 4), k * 4);
		}
		return colours;
	}

	#paint(grid: CoverGrid, west: number, south: number): Promise<Uint8Array<ArrayBuffer>> {
		const input: BeyondPictureInput = { grid, palette: this.#palette!, west, south };
		return this.#jobs!.run("beyond-picture", input);
	}

	/** Keeps the finer picture around the viewer, whose position is from the middle of the world. */
	#follow(east: number, north: number): void {
		const near = this.#beyond?.near;
		const layout = this.#beyond?.backdrop.layout;
		if (!near || !layout || this.#busy) return;
		const snap = (at: number, length: number) =>
			Math.round(((at + length / 2 - near.start) / near.spacing - NEAR.size / 2) / NEAR.move) *
			NEAR.move;
		const [a, b] = [snap(east, layout.width), snap(north, layout.height)];
		if (this.#at?.a === a && this.#at.b === b) return;
		this.#busy = true;
		const [x, y] = [a * near.spacing, b * near.spacing];
		this.#paint(cutGrid(near, a, b, NEAR.size), layout.west + x, layout.south + y)
			.then(
				(pixels) => {
					if (this.#disposed) return;
					show(this.#near!, pixels);
					this.#corner.value.set(near.start + x, near.start + y);
					this.#there.value = 1;
				},
				(error: unknown) => console.error("Could not colour the land by the edge", error),
			)
			.finally(() => {
				this.#at = { a, b };
				this.#busy = false;
			});
	}

	/** What is on the land at a lattice position: its colour, and how much that varies. */
	#cover(place: Node<"vec2">, offset?: Node<"vec2">): Node<"vec4"> {
		const plain = vec4(color(this.#colour), 1);
		const { near, far, backdrop } = this.#beyond ?? {};
		if (!near || !far || !backdrop) return plain;
		const at = place.sub(vec2(backdrop.layout.west, backdrop.layout.south));
		const from = offset ? at.add(offset) : at;
		const coarse = texture(
			this.#far!,
			from.sub(far.start).div(far.spacing).add(0.5).div(vec2(far.columns, far.rows)),
		) as unknown as Node<"vec4">;
		const across = NEAR.size * near.spacing;
		const local = from.sub(this.#corner);
		const fine = texture(
			this.#near!,
			local.div(near.spacing).add(0.5).div(NEAR.size),
		) as unknown as Node<"vec4">;
		// It gives way at its own edges, and at those of the grid that it is from.
		const within = (low: Node<"float">, high: Node<"float">) =>
			smoothstep(0, NEAR.fade, low).mul(smoothstep(0, NEAR.fade, high));
		const end = (count: number) => near.start + (count - 1) * near.spacing;
		const much = within(local.x, float(across).sub(local.x))
			.mul(within(local.y, float(across).sub(local.y)))
			.mul(within(from.x.sub(near.start), float(end(near.columns)).sub(from.x)))
			.mul(within(from.y.sub(near.start), float(end(near.rows)).sub(from.y)))
			.mul(this.#there);
		return mix(coarse, fine, much);
	}

	#createMaterial(
		cover: (shape: Shape, offset?: Node<"vec2">) => Node<"vec4">,
	): MeshLambertNodeMaterial {
		const material = new MeshLambertNodeMaterial();
		const packed = varying(attribute<"vec4">("backdropNormal", "vec4"));
		const from = varying(positionGeometry);
		const shape: Shape = {
			place: vec2(from.x.add(this.#middle[0]), float(this.#middle[1]).sub(from.z)),
			normal: packed.xyz.normalize(),
			away: packed.w,
		};
		const { place, normal, away } = shape;
		const detail = this.#detail;
		if (this.#beyond && detail) {
			detail
				.ground((offset, separate, noise) => {
					const ground = cover(shape, offset).toVar();
					return groundShade(
						separate(ground.rgb, ground.a),
						ground.a,
						place,
						normal.y,
						noise ?? true,
					);
				}, normal)
				.light(material);
		} else {
			material.normalNode = transformNormalToView(normal);
			material.colorNode = Fn(() => {
				if (this.#beyond) {
					const ground = cover(shape).toVar();
					return groundShade(ground.rgb, ground.a, place, normal.y, false);
				}
				// Paler where steep, as the terrain is, and greyer further out, as far land looks.
				const steep = float(1).sub(normal.y).mul(5).clamp();
				const near = mix(color(this.#colour), vec3(0.22, 0.21, 0.115), steep.mul(0.7));
				const grey = vec3(luminance(near));
				const muted = mix(near, grey, away.smoothstep(...MUTED).mul(0.3));
				return muted.mul(mottled(place).add(1));
			})();
		}
		// After the scene's own fog, so that the end is hidden whatever that is.
		material.outputNode = vec4(
			mix(output.rgb, fadesInto(this.#sky, this.#terrain), away.smoothstep(...FADING)),
			output.a,
		);
		return material;
	}
}

function fadesInto(sky: ColorRepresentation | Sky, terrain: TerrainRenderer): Node<"vec3"> {
	if (sky instanceof Sky) return sky.horizon(positionWorld.sub(terrain.viewer));
	const { r, g, b } = new Color(sky);
	return vec3(r, g, b);
}

function geometryOf(
	positions: Float32Array,
	normals: Int16Array,
	index: Uint32Array,
): BufferGeometry {
	const geometry = new BufferGeometry();
	geometry.setAttribute("position", new BufferAttribute(positions, 3));
	geometry.setAttribute("backdropNormal", new BufferAttribute(normals, 4, true));
	geometry.setIndex(new BufferAttribute(index, 1));
	return geometry;
}

function replace(mesh: Mesh, material: MeshLambertNodeMaterial): void {
	const before = mesh.material as MeshLambertNodeMaterial;
	mesh.material = material;
	if (before !== material) before.dispose();
}

/** A picture of ground, clear until it is painted. */
function picture(columns: number, rows: number): DataTexture {
	const made = new DataTexture(new Uint8Array(columns * rows * 4), columns, rows);
	made.colorSpace = SRGBColorSpace;
	smoothPicture(made);
	made.needsUpdate = true;
	return made;
}

function show(made: DataTexture, pixels: Uint8Array<ArrayBuffer>): void {
	(made.image as { data: Uint8Array }).data = pixels;
	made.needsUpdate = true;
}
