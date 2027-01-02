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
	abs,
	attribute,
	float,
	Fn,
	fwidth,
	hash,
	mix,
	modelPosition,
	positionGeometry,
	positionWorld,
	select,
	smoothstep,
	transformNormalToView,
	varying,
	vec2,
	vec3,
} from "three/tsl";
import { ROAD_PART, type RoadMeshData } from "../streaming/road-mesh.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { example, FLOATS } from "./examples.ts";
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
const PAVEMENT = colour("#6f6c68");
const SLABS = colour("#8b877f");
const BACK = colour("#565a35");
const IRON = colour("#46433f");
const MOSS = colour("#5a5b38");
const PAINT = colour("#bdbcb3");
const grade = (name: "tarmac" | "dark_tarmac" | "worn_tarmac") =>
	colour(GROUND_COLOURS[name]!.colour);

/** Metres across the top of a kerb stone, and along one. */
const KERB_TOP = 0.13;
const KERB_STONE = 0.915;
/** Paving slabs, along a pavement and across it, and the share of ways that have them and not tarmac. */
const SLAB = { along: 0.9, across: 0.6, share: 0.25 } as const;
/** Metres along a pavement for each place where it may have been dug up, or may have a cover in it. */
const DUG = 11;
const COVERS = 17;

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
		this.object.add(
			example({
				each: { position: FLOATS(3), normal: FLOATS(3), roadLook: FLOATS(4) },
				material: this.#material,
				light: (mesh) => (mesh.receiveShadow = true),
			}),
		);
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
		geometry.setAttribute("roadLook", new BufferAttribute(data.looks, 4));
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

/**
 * Most pavements are tarmac, with strips where pipes were laid and iron covers, and
 * some are slabs. All are behind kerb stones with joints between them.
 */
function pavementMaterial(surfaces: DetailSurfaces): MeshLambertNodeMaterial {
	const material = new MeshLambertNodeMaterial();
	const look = attribute<"vec4">("roadLook", "vec4");
	const [away, part, along, which] = [
		varying(look.x),
		varying(look.y),
		varying(look.z),
		varying(look.w),
	];
	const colourOf = Fn(() => {
		const { light, broad } = surfaces.worked(positionWorld);
		/** Metres that a pixel covers along the pavement, and across it. */
		const long = fwidth(along).clamp(0.002, 4).toVar();
		const wide = fwidth(away).clamp(0.002, 4).toVar();
		const seed = which.mul(997).add(0.5).floor().toVar();
		const some = (of: Node<"float">, salt: number) => hash(of.add(seed.mul(61)).add(salt * 8192));
		/** How much of a pixel is a joint some metres across, `from` being metres to its middle. */
		const joint = (from: Node<"float">, size: number, blur: Node<"float">) =>
			smoothstep(blur.add(size), 0, abs(from)).mul(
				float(size * 2)
					.div(blur.add(size))
					.min(1),
			);
		const between = (at: Node<"float">, apart: number) =>
			at.div(apart).fract().sub(0.5).abs().sub(0.5).mul(apart);

		const stone = along.div(KERB_STONE).floor();
		const kerbs = KERB.mul(some(stone, 1).sub(0.5).mul(0.13).add(1)).mul(
			joint(between(along, KERB_STONE), 0.006, long).mul(0.5).oneMinus(),
		);

		const inside = away.sub(KERB_TOP).toVar();
		const row = inside.div(SLAB.across).floor();
		const shifted = along.add(row.mod(2).mul(SLAB.along / 2)).toVar();
		const slab = shifted.div(SLAB.along).floor().add(row.mul(2048));
		const slabs = SLABS.mul(some(slab, 2).sub(0.5).mul(0.16).add(1)).mul(
			joint(between(shifted, SLAB.along), 0.006, long)
				.max(joint(between(inside, SLAB.across), 0.006, wide))
				.mul(0.42)
				.oneMinus(),
		);

		const place = along.div(DUG).floor().toVar();
		const middle = some(place, 3).mul(0.7).add(0.15).mul(DUG);
		const half = some(place, 4).mul(0.22).add(0.16);
		const from = abs(along.sub(place.mul(DUG)).sub(middle))
			.sub(half)
			.toVar();
		const isDug = some(place, 5).lessThan(0.45).select(float(1), float(0)).toVar();
		const mend = smoothstep(long, long.negate(), from).mul(isDug);
		const sawn = joint(from, 0.008, long).mul(isDug);
		// Longer stretches have been laid at different times.
		const age = some(along.div(37).floor(), 6).sub(0.5).mul(0.1);
		const tarmac = PAVEMENT.mul(broad.mul(0.16).add(1).add(age))
			.mul(mend.mul(some(place, 7).sub(0.62).mul(0.3)).add(1))
			.mul(sawn.mul(0.3).oneMinus());

		const spot = along.div(COVERS).floor().toVar();
		const beside = vec2(
			along.sub(spot.mul(COVERS)).sub(some(spot, 8).mul(0.8).add(0.1).mul(COVERS)),
			inside.sub(some(spot, 9).mul(0.5).add(0.45)),
		);
		const rim = abs(beside).sub(vec2(0.3, 0.2)).toVar();
		const out = rim.x.max(rim.y).toVar();
		const blur = long.max(wide).toVar();
		const isThere = some(spot, 10).lessThan(0.5).select(float(1), float(0));
		const cover = smoothstep(blur, blur.negate(), out).mul(isThere);
		const frame = joint(out.add(0.02), 0.01, blur);

		const laid = mix(tarmac, slabs, select(which.lessThan(SLAB.share), float(1), float(0)));
		const fitted = mix(laid, IRON.mul(frame.mul(0.5).add(1)), cover);
		// Moss and soil come in from the back, and along the joint behind the kerb.
		const creeping = smoothstep(1.25, 1.62, inside.add(broad.mul(0.3)).add(light.mul(0.25)))
			.mul(0.55)
			.add(
				joint(inside, 0.02, wide)
					.mul(smoothstep(-0.2, 0.3, broad))
					.mul(0.4),
			);
		const walked = mix(fitted, MOSS, creeping.clamp());
		const top = mix(kerbs, walked, smoothstep(wide.negate(), wide, inside));
		const face = kerbs.mul(mix(0.95, 0.6, away));
		const bank = BACK.mul(broad.mul(0.3).add(1)).mul(light.mul(0.7).add(0.9));
		const is = (each: number) => part.greaterThan(each - 0.5);
		// The texture is laid from above, and would be drawn out down a face.
		return select(
			is(ROAD_PART.back),
			bank,
			select(is(ROAD_PART.kerb), face, top.mul(light.mul(0.4).add(1))),
		);
	});
	material.colorNode = colourOf();
	surfaces.lightUnder(material, positionWorld);
	return material;
}

function plainMaterial(viewer: Node<"vec3">): MeshLambertNodeMaterial {
	const material = new MeshLambertNodeMaterial();
	material.positionNode = mix(positionGeometry, viewer.sub(modelPosition), NEARER);
	material.normalNode = transformNormalToView(vec3(0, 1, 0));
	const part = varying(attribute<"vec4">("roadLook", "vec4").y);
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
