import {
	DataTexture,
	FloatType,
	HalfFloatType,
	LinearFilter,
	LinearMipmapLinearFilter,
	type Mesh,
	MeshLambertNodeMaterial,
	NearestFilter,
	type Node,
	RGBAFormat,
	RGFormat,
	SRGBColorSpace,
	type Texture,
	Vector4,
} from "three/webgpu";
import {
	attribute,
	Fn,
	float,
	ivec2,
	mix,
	mx_noise_float,
	normalWorld,
	positionGeometry,
	positionView,
	positionWorld,
	select,
	sin,
	sqrt,
	texture,
	textureLoad,
	transformNormalToView,
	uniform,
	varying,
	vec2,
	vec3,
} from "three/tsl";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { blockCells } from "../streaming/terrain-blocks.ts";
import { NO_MORPH } from "../streaming/terrain-mesh.ts";
import { EAST, NORTH, SOUTH, WEST } from "./lod.ts";
import { EDGE_BASE } from "./terrain-blocks.ts";

/** Per-tile values read by the terrain material, kept in a mesh's `userData`. */
export interface TerrainMeshUserData {
	/** Scene x and z of the tile's south-west sample, metres between samples, interior morph. */
	placement: Vector4;
	/** Morph of the west, east, south and north edges. */
	edgeMorph: Vector4;
	/** Each sample's height and the height that it morphs to, and its normal and the one that that morphs to. */
	heights: Texture;
	normals: Texture;
	/** The tile's ground colours, if the material was made to draw them. */
	ground?: Texture;
}

/** A texture node, whose texture is that of whatever is being drawn. */
type Loaded = Node<"vec4"> & {
	value: Texture;
	onObjectUpdate(update: (frame: { object: unknown }) => void): Node<"vec4">;
};

export interface TerrainMaterial {
	material: MeshLambertNodeMaterial;
	/** Lattice position of the scene's origin, in metres east and north of the lattice's. */
	setOrigin(east: number, north: number): void;
	/** Adds close-up detail, or takes it away. The material is compiled again. */
	setDetail(detail: DetailSurfaces | undefined): void;
}

/**
 * How much lighter or darker the ground is at a place, in metres east and north
 * on the lattice. It fades out away from the viewer.
 */
export function mottled(place: Node<"vec2">): Node<"float"> {
	const near = positionView.length().div(60).oneMinus().clamp();
	const fine = mx_noise_float(place.mul(1.7)).mul(near);
	const grain = grainOf(place).mul(positionView.length().div(22).oneMinus().clamp());
	return fine.mul(0.3).add(grain.mul(0.17)).add(broadlyMottled(place).mul(0.18));
}

/**
 * An uneven grain about 0, some centimetres across, for where there is no texture: without it the
 * ground at one's feet is a blur. It is a few waves that bend each other, as noise would cost far more.
 */
function grainOf(place: Node<"vec2">): Node<"float"> {
	// Small enough for the GPU's sines to be exact, and a repeat that nobody could see.
	const at = place.mod(64).toVar();
	const waves = (x: Node<"float">, y: Node<"float">, size: number) =>
		sin(x.mul(size).add(sin(y.mul(size * 0.61)).mul(2.1))).mul(
			sin(y.mul(size * 1.13).add(sin(x.mul(size * 0.47)).mul(2.3))),
		);
	return waves(at.x, at.y, 19)
		.mul(0.6)
		.add(waves(at.y, at.x, 47).mul(0.5));
}

/** The part of it that is broad, before it is scaled. */
function broadlyMottled(place: Node<"vec2">): Node<"float"> {
	const middle = positionView.length().div(900).oneMinus().clamp();
	return mx_noise_float(place.mul(0.06)).mul(middle);
}

/** Has a picture of the ground blended between its pixels and, from a distance, averaged. */
export function smoothPicture(picture: Texture): void {
	picture.magFilter = LinearFilter;
	picture.minFilter = LinearMipmapLinearFilter;
	picture.generateMipmaps = true;
	// The ground is mostly seen at a slant.
	picture.anisotropy = 8;
}

/** How much paler steep ground is, with close-up detail and without. */
const PALE_BANKS = { close: 0.15, plain: 0.7 } as const;

/** Two sizes of broad noise about 0, as `broadlyMottled` and the patches of gold are. */
export interface GroundNoise {
	broad: Node<"float">;
	gold: Node<"float">;
}

/**
 * Colour of ground that has classes: paler where steep, and mottled, as much as
 * its class varies. `up` is the upward part of its normal. With `patchy`, it also
 * shifts from green to gold in patches, as turf does; this is part of close-up
 * detail but reaches far, so that there is no line where it ends. Noise that is
 * there already can be given for that, in place of `true`.
 */
export function groundShade(
	ground: Node<"vec3">,
	varies: Node<"float">,
	place: Node<"vec2">,
	up: Node<"float">,
	patchy: boolean | GroundNoise,
): Node<"vec3"> {
	const steep = up.oneMinus().mul(5).clamp();
	// Where plants are drawn, those that grow on banks say what colour they are.
	const colour = mix(
		ground,
		vec3(0.22, 0.21, 0.115),
		steep.mul(varies).mul(patchy ? PALE_BANKS.close : PALE_BANKS.plain),
	);
	const much = varies.mul(0.75).add(0.25);
	if (!patchy) return colour.mul(mottled(place).mul(much).add(1));
	// Close up, texture and plants do what the fine mottling is for.
	const noise = patchy === true ? undefined : patchy;
	const middle = positionView.length().div(900).oneMinus().clamp();
	const broad = (noise ? noise.broad.mul(middle) : broadlyMottled(place)).toVar();
	const reach = positionView.length().div(1500).oneMinus().clamp();
	const gold = (noise?.gold ?? mx_noise_float(place.mul(0.031)))
		.mul(reach)
		.add(broad.mul(0.6))
		.mul(varies);
	return colour
		.mul(broad.mul(0.18).mul(much).add(1))
		.mul(vec3(0.08, 0.045, -0.03).mul(gold).add(1));
}

/** A picture of something at each sample of a tile: metres, or the slopes of normals that can be blended. */
export function samplePicture(
	data: Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>,
	size: number,
): DataTexture {
	const isMetres = data instanceof Float32Array;
	const picture = new DataTexture(
		data,
		size,
		size,
		isMetres ? RGFormat : RGBAFormat,
		isMetres ? FloatType : HalfFloatType,
	);
	picture.magFilter = picture.minFilter = isMetres ? NearestFilter : LinearFilter;
	picture.needsUpdate = true;
	return picture;
}

/**
 * Material for all terrain tiles, which are drawn in blocks; see `TileBlocks`. Vertices are placed
 * in the vertex shader from whole-number offsets, so that vertices shared by two tiles come out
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

	/** Picks one of four numbers that are packed into one. */
	const digit = (n: number) =>
		block.w
			.div(EDGE_BASE ** n)
			.floor()
			.mod(EDGE_BASE)
			.max(1);
	const block = attribute<"vec4">("terrainBlock", "vec4");
	const cells = float(blockCells(intervals));
	const corner = positionGeometry.xy;
	// Along an edge with coarser ground beside it, only the samples that that has.
	const ratio = vec2(
		select(
			corner.y.lessThan(0.5),
			digit(SOUTH),
			select(corner.y.greaterThan(cells.sub(0.5)), digit(NORTH), float(1)),
		),
		select(
			corner.x.lessThan(0.5),
			digit(WEST),
			select(corner.x.greaterThan(cells.sub(0.5)), digit(EAST), float(1)),
		),
	);
	const grid = block.xy.add(corner.div(ratio).floor().mul(ratio).mul(block.z));
	const a = grid.x;
	const b = grid.y;
	const last = float(intervals);
	const ofTile = (name: "heights" | "normals", placeholder: DataTexture, at: Node<"vec2">) => {
		const found = textureLoad(placeholder, ivec2(at.add(0.5))) as unknown as Loaded;
		return found.onObjectUpdate((frame) => {
			found.value = data(frame.object)[name];
		});
	};
	const noHeights = samplePicture(new Float32Array(2), 1);
	const noNormals = samplePicture(new Uint16Array(4), 1);
	const heights = ofTile("heights", noHeights, grid);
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
	const odd = grid.sub(grid.mul(0.5).floor().mul(2));
	const sample = grid.sub(odd.mul(morph));
	material.positionNode = Fn(() => {
		const at = sample.mul(placement.z);
		return vec3(placement.x.add(at.x), mix(heights.x, heights.y, morph), placement.y.sub(at.y));
	})();

	const upright = (slope: Node<"vec2">) =>
		vec3(slope.x, sqrt(float(1).sub(slope.dot(slope)).max(0.0001)), slope.y).normalize();
	/** With every sample drawn, as it is without close-up detail, corners have all there is to know. */
	const cornerNormal = () =>
		upright(
			varying(
				mix(
					ofTile("normals", noNormals, grid).xy,
					ofTile("normals", noNormals, grid.sub(odd)).zw,
					morph,
				),
			),
		);
	/** Blocks leave out samples that the eye cannot tell are missing, but would miss in the light. */
	const pixelNormal = () => {
		const seen = texture(
			noNormals,
			varying(sample.add(0.5).div(intervals + 1)),
		) as unknown as Loaded;
		const both = seen.onObjectUpdate((frame) => {
			seen.value = data(frame.object).normals;
		});
		return upright(mix(both.xy, both.zw, varying(morph)));
	};

	// Pixels are centred on samples, and stay where they are as the vertices blend between levels.
	const apron = groundApron ?? 0;
	const across = intervals + 1 + 2 * apron;
	const at = varying(sample.add(apron + 0.5).div(across));
	const placeholder = new DataTexture(new Uint8Array(4), 1, 1);
	placeholder.colorSpace = SRGBColorSpace;
	// WebGPU goes on sampling as this texture asks when a tile's own takes its place.
	smoothPicture(placeholder);
	// The mean of four places half a pixel away rounds off the corners that are left in an edge
	// when the GPU blends between pixels, which would show as steps close to the viewer.
	const picture = (offset?: Node<"vec2">) => {
		// The offset is in metres, and a tile's pixels are `placement.z` metres apart.
		const from = offset ? at.add(offset.div(placement.z).div(across)) : at;
		const [first, ...others] = [-0.5, 0.5].flatMap((x) =>
			[-0.5, 0.5].map((y) => {
				const ground = texture(placeholder, from.add(vec2(x, y).div(across)));
				return ground.onObjectUpdate((frame) => {
					ground.value = data(frame.object).ground ?? placeholder;
				});
			}),
		);
		return others.reduce<Node<"vec4">>((sum, each) => sum.add(each), first!).div(4);
	};
	const place = () => vec2(positionWorld.x.add(originEast), originNorth.sub(positionWorld.z));

	function setDetail(detail: DetailSurfaces | undefined): void {
		material.needsUpdate = true;
		if (detail && groundApron !== undefined) {
			const normal = pixelNormal();
			const surface = detail.ground((offset, separate, noise) => {
				const ground = picture(offset).toVar();
				return groundShade(
					separate(ground.rgb, ground.a),
					ground.a,
					place(),
					normal.y,
					noise ?? true,
				);
			}, normal);
			surface.light(material);
			return;
		}
		material.aoNode = material.emissiveNode = material.receivedShadowNode = null;
		material.normalNode = transformNormalToView(cornerNormal());
		// Plain chalk grassland: greener in hollows and on the flat, paler where
		// steep, with faint mottling near the viewer to give a sense of movement.
		material.colorNode = Fn(() => {
			if (groundApron !== undefined) {
				const ground = picture();
				return groundShade(ground.rgb, ground.a, place(), normalWorld.y, false);
			}
			const steep = normalWorld.y.oneMinus().mul(5).clamp();
			const grass = mix(vec3(0.1, 0.13, 0.042), vec3(0.22, 0.21, 0.115), steep);
			return grass.mul(mottled(place()).add(1));
		})();
	}
	setDetail(undefined);

	return {
		material,
		setDetail,
		setOrigin(east, north) {
			originEast.value = east;
			originNorth.value = north;
		},
	};
}
