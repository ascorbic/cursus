import { type Mesh, MeshLambertNodeMaterial, Vector4 } from "three/webgpu";
import {
	attribute,
	Fn,
	float,
	mix,
	mx_noise_float,
	normalWorld,
	positionGeometry,
	positionView,
	positionWorld,
	select,
	sqrt,
	transformNormalToView,
	uniform,
	varying,
	vec2,
	vec3,
} from "three/tsl";
import { NO_MORPH } from "../streaming/terrain-mesh.ts";

/** Per-tile values read by the terrain material, kept in a mesh's `userData`. */
export interface TerrainMeshUserData {
	/** Scene x and z of the tile's south-west sample, metres between samples, interior morph. */
	placement: Vector4;
	/** Morph of the west, east, south and north edges. */
	edgeMorph: Vector4;
}

export interface TerrainMaterial {
	material: MeshLambertNodeMaterial;
	/** Lattice position of the scene's origin, in metres east and north of the lattice's. */
	setOrigin(east: number, north: number): void;
}

/**
 * Material for all terrain tiles. Vertices are placed in the vertex shader
 * from whole-number offsets, so that vertices shared by two tiles come out
 * bit for bit the same and no pixels show between tiles.
 */
export function createTerrainMaterial(intervals: number): TerrainMaterial {
	const data = (object: unknown) => (object as Mesh).userData as TerrainMeshUserData;
	const placement = uniform(new Vector4()).onObjectUpdate((frame, self) => {
		self.value.copy(data(frame.object).placement);
	});
	const edgeMorph = uniform(new Vector4()).onObjectUpdate((frame, self) => {
		self.value.copy(data(frame.object).edgeMorph);
	});
	const originEast = uniform(0);
	const originNorth = uniform(0);

	const heights = attribute<"vec2">("terrainHeights", "vec2");
	const normals = attribute<"vec4">("terrainNormals", "vec4");
	const a = positionGeometry.x;
	const b = positionGeometry.y;
	const last = float(intervals);
	// Corners are on every level's lattice, so which edge they use is no matter.
	const sideMorph = select(
		a.lessThan(0.5),
		edgeMorph.x,
		select(
			a.greaterThan(last.sub(0.5)),
			edgeMorph.y,
			select(
				b.lessThan(0.5),
				edgeMorph.z,
				select(b.greaterThan(last.sub(0.5)), edgeMorph.w, placement.w),
			),
		),
	);
	const morph = select(heights.y.lessThan(NO_MORPH / 2), float(0), sideMorph);

	const material = new MeshLambertNodeMaterial();
	material.positionNode = Fn(() => {
		const grid = vec2(a, b);
		const odd = grid.sub(grid.mul(0.5).floor().mul(2));
		const at = grid.sub(odd.mul(morph)).mul(placement.z);
		return vec3(placement.x.add(at.x), mix(heights.x, heights.y, morph), placement.y.sub(at.y));
	})();

	const slope = varying(mix(normals.xy, normals.zw, morph));
	material.normalNode = transformNormalToView(
		vec3(slope.x, sqrt(float(1).sub(slope.dot(slope)).max(0.0001)), slope.y).normalize(),
	);

	// Plain chalk grassland: greener in hollows and on the flat, paler where
	// steep, with faint mottling near the viewer to give a sense of movement.
	material.colorNode = Fn(() => {
		const ground = vec2(positionWorld.x.add(originEast), originNorth.sub(positionWorld.z));
		const distance = positionView.length();
		const near = distance.div(60).oneMinus().clamp();
		const middle = distance.div(900).oneMinus().clamp();
		const fine = mx_noise_float(ground.mul(1.7)).mul(near);
		const broad = mx_noise_float(ground.mul(0.06)).mul(middle);
		const steep = normalWorld.y.oneMinus().mul(5).clamp();
		const grass = mix(vec3(0.16, 0.22, 0.075), vec3(0.42, 0.4, 0.25), steep);
		return grass.mul(fine.mul(0.3).add(broad.mul(0.18)).add(1));
	})();

	return {
		material,
		setOrigin(east, north) {
			originEast.value = east;
			originNorth.value = north;
		},
	};
}
