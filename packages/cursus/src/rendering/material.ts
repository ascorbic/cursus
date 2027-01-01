import {
	DataTexture,
	type Mesh,
	MeshLambertNodeMaterial,
	type Node,
	SRGBColorSpace,
	type Texture,
	Vector4,
} from "three/webgpu";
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
	texture,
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
	/** The tile's ground colours, if the material was made to draw them. */
	ground?: Texture;
}

export interface TerrainMaterial {
	material: MeshLambertNodeMaterial;
	/** Lattice position of the scene's origin, in metres east and north of the lattice's. */
	setOrigin(east: number, north: number): void;
}

/**
 * How much lighter or darker the ground is at a place, in metres east and north
 * on the lattice. It fades out away from the viewer.
 */
export function mottled(place: Node<"vec2">): Node<"float"> {
	const distance = positionView.length();
	const near = distance.div(60).oneMinus().clamp();
	const middle = distance.div(900).oneMinus().clamp();
	const fine = mx_noise_float(place.mul(1.7)).mul(near);
	const broad = mx_noise_float(place.mul(0.06)).mul(middle);
	return fine.mul(0.3).add(broad.mul(0.18));
}

/**
 * Material for all terrain tiles. Vertices are placed in the vertex shader
 * from whole-number offsets, so that vertices shared by two tiles come out
 * bit for bit the same and no pixels show between tiles.
 *
 * With `groundApron`, each mesh needs a `ground` texture of what
 * `buildGroundColours` makes, with that many pixels around the edge. Otherwise all the ground is plain grassland.
 */
export function createTerrainMaterial(intervals: number, groundApron?: number): TerrainMaterial {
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
	const grid = vec2(a, b);
	const odd = grid.sub(grid.mul(0.5).floor().mul(2));
	const sample = grid.sub(odd.mul(morph));
	material.positionNode = Fn(() => {
		const at = sample.mul(placement.z);
		return vec3(placement.x.add(at.x), mix(heights.x, heights.y, morph), placement.y.sub(at.y));
	})();

	const slope = varying(mix(normals.xy, normals.zw, morph));
	material.normalNode = transformNormalToView(
		vec3(slope.x, sqrt(float(1).sub(slope.dot(slope)).max(0.0001)), slope.y).normalize(),
	);

	// Pixels are centred on samples, and stay where they are as the vertices blend between levels.
	const apron = groundApron ?? 0;
	const across = intervals + 1 + 2 * apron;
	const at = varying(sample.add(apron + 0.5).div(across));
	const placeholder = new DataTexture(new Uint8Array(4), 1, 1);
	placeholder.colorSpace = SRGBColorSpace;
	// The mean of four places half a pixel away rounds off the corners that are left in an edge
	// when the GPU blends between pixels, which would show as steps close to the viewer.
	const blend = [-0.5, 0.5].flatMap((x) =>
		[-0.5, 0.5].map((y) => {
			const ground = texture(placeholder, at.add(vec2(x, y).div(across)));
			return ground.onObjectUpdate((frame) => {
				ground.value = data(frame.object).ground ?? placeholder;
			});
		}),
	);

	// Plain chalk grassland: greener in hollows and on the flat, paler where
	// steep, with faint mottling near the viewer to give a sense of movement.
	material.colorNode = Fn(() => {
		const place = vec2(positionWorld.x.add(originEast), originNorth.sub(positionWorld.z));
		const mottling = mottled(place);
		const steep = normalWorld.y.oneMinus().mul(5).clamp();
		if (groundApron !== undefined) {
			const ground = blend[0]!.add(blend[1]!).add(blend[2]!).add(blend[3]!).div(4);
			// The same, but only as much as each class of ground varies.
			const varies = ground.a;
			const colour = mix(ground.rgb, vec3(0.45, 0.44, 0.26), steep.mul(varies).mul(0.7));
			return colour.mul(mottling.mul(varies.mul(0.75).add(0.25)).add(1));
		}
		const grass = mix(vec3(0.16, 0.22, 0.075), vec3(0.42, 0.4, 0.25), steep);
		return grass.mul(mottling.add(1));
	})();

	return {
		material,
		setOrigin(east, north) {
			originEast.value = east;
			originNorth.value = north;
		},
	};
}
