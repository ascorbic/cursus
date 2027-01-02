import {
	Color,
	CustomBlending,
	DataArrayTexture,
	DoubleSide,
	MeshLambertNodeMaterial,
	type Node,
	OneFactor,
	RepeatWrapping,
	type Texture,
	ZeroFactor,
} from "three/webgpu";
import {
	abs,
	attribute,
	cos,
	cross,
	dFdx,
	dFdy,
	dot,
	float,
	floor,
	fract,
	int,
	mix,
	mx_noise_float,
	modelWorldMatrix,
	normalGeometry,
	positionGeometry,
	positionWorld,
	select,
	sin,
	smoothstep,
	texture,
	time,
	transformNormalToView,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import { BARRIER_SURFACE, HEDGE_PICTURES, ORDINARY } from "../streaming/barrier-mesh.ts";
import { BARK_PATTERNS } from "../streaming/tree-barks.ts";
import {
	BARK_LAYER,
	IVY_SPRAY_LAYER,
	LEAF_PICTURES,
	THICKET_LAYER,
} from "../streaming/tree-models.ts";
import { LEAF_LAYERS } from "../streaming/tree-textures.ts";
import { FoliageMaterial } from "./foliage-light.ts";
import { leafColour } from "./tree-materials.ts";
import { inTwoSteps, type TwoSteps } from "./two-steps.ts";
import { gustAt } from "./wind.ts";

export interface BarrierUniforms {
	/** Lattice position of the scene's origin. */
	origin: Node<"vec2">;
	/** Metres to which hedges have sprays of leaves, and 0 while they have none. */
	reach: Node<"float">;
	/** Where the viewer is in the scene, whatever is being drawn. */
	viewer: Node<"vec3">;
}

function colour(css: string) {
	const { r, g, b } = new Color(css);
	return vec3(r, g, b);
}

const BLOSSOM = colour("#cfccba");
const BLOSSOM_SHADE = colour("#78865b");
const MORTAR = colour("#827b6e");

/** The brick of a wall of brick and flint, how far apart its bands are, and the share that is brick. */
const BRICK = colour("#8f5743").mul(0.62);
const BAND = { every: 0.55, brick: 0.4 } as const;
/** What is below this is a hedge. */
const HEDGES_TO = BARRIER_SURFACE.banded / 2;

/** Share of the light that walls and fences give back of what their colours say, as houses have it. */
const BUILT = 0.62;

/**
 * Near the viewer the body of a hedge is only what is seen between its sprays of leaves: more leaves
 * and twigs, this many metres further in, as a picture that is so many metres across.
 */
const INSIDE = { in: 0.27, across: 1.05, twig: colour("#6b5c48"), leaf: 0.95 } as const;

/** Metres to which a patch has all of its `ORDINARY` instances, as a share of the reach. */
const FULL = 0.14;
/** Metres from the viewer at which what is only there close to starts to come, and is all there. */
const CLOSE = { from: 13, to: 8 } as const;

/** The highest rank that shows at a distance. The materials do the same. */
export function keptRank(distance: number, reach: number): number {
	if (distance >= reach) return 0;
	return Math.min(1, (FULL * ORDINARY * reach) / Math.max(distance, 0.01)) * fade(distance / reach);
}

/** 1 until near the end of the reach, and 0 there. */
function fade(share: number): number {
	return Math.min(1, Math.max(0, (1 - share) / 0.25));
}

/** The same as `keptRank`, for a shader. */
function kept(distance: Node<"float">, reach: Node<"float">): Node<"float"> {
	const near = reach
		.mul(FULL * ORDINARY)
		.div(distance.max(0.01))
		.min(1);
	return near.mul(distance.div(reach.max(0.01)).oneMinus().div(0.25).clamp());
}

/** A number from 0 to 1 for each cell of a grid in space. */
function cellNoise(at: Node<"vec3">): Node<"float"> {
	return fract(sin(dot(floor(at), vec3(12.9898, 78.233, 37.719))).mul(43758.5453));
}

/** Material for the hedges and walls of a whole chunk, for what `buildBarrierMesh` makes. */
export function createBarrierMaterial({
	origin,
	reach,
	viewer,
}: BarrierUniforms): MeshLambertNodeMaterial & { thicket: { value: Texture } } {
	const surface = attribute<"vec4">("barrierSurface", "vec4");
	const look = varying(attribute<"vec4">("barrierLook", "vec4"));
	const normal = varying(surface.xyz);
	const kind = varying(surface.w).mul(127);
	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	material.normalNode = transformNormalToView(normal).normalize();
	// The trees' pictures take its place once they are made.
	const none = new DataArrayTexture(new Uint8Array(4 * LEAF_LAYERS).fill(60), 1, 1, LEAF_LAYERS);
	none.wrapS = none.wrapT = RepeatWrapping;
	none.needsUpdate = true;

	// Whole metres only, so that it does not swim as the origin moves.
	const at = vec3(
		positionWorld.x.add(origin.x.mod(1000)),
		positionWorld.y,
		positionWorld.z.sub(origin.y.mod(1000)),
	);
	const distance = positionWorld.distance(viewer);
	const tint = select(
		kind.lessThan(HEDGES_TO),
		leafColour(look.xyz),
		look.xyz.mul(look.xyz).mul(BUILT),
	);

	// Clumps of leaves with shade between them, which run together far off.
	const coarse = mx_noise_float(at.mul(1.9)).mul(0.5).add(0.5);
	const fine = mx_noise_float(at.mul(7.3)).mul(0.5).add(0.5);
	const close = smoothstep(450, 40, distance);
	const mottled = mix(float(0.92), coarse.mul(0.7).add(fine.mul(0.75)).add(0.2), close);
	// Inside the sprays it is dark. Where they thin out it takes over from them.
	const covered = select(
		reach.greaterThan(0),
		smoothstep(reach.mul(0.35), reach.mul(0.9), distance),
		float(1),
	);
	// It is laid on from the side, or from above.
	const flat = abs(normal.y).greaterThan(0.75);
	const side = abs(normal.x).greaterThan(abs(normal.z));
	const onto = (of: Node<"vec3">) =>
		select(flat, of.xz, vec2(select(side, of.z, of.x), of.y)).div(INSIDE.across);
	const thicketNode = texture(none, onto(at)) as unknown as TextureNode;
	const inner = thicketNode
		.depth(int(THICKET_LAYER))
		.grad(onto(dFdx(at)), onto(dFdy(at))) as unknown as Node<"vec4">;
	const thicket = mix(tint.mul(INSIDE.leaf), INSIDE.twig, inner.z.mul(0.9))
		.mul(inner.x.mul(2))
		.mul(coarse.mul(0.5).add(0.75));
	const white = look.w.mul(mix(float(0.55), smoothstep(0.5, 0.62, coarse.add(fine).div(2)), close));
	const leaves = mix(
		thicket,
		mix(tint, mix(BLOSSOM_SHADE, BLOSSOM, float(0.6)), white.mul(covered)).mul(mottled),
		covered,
	);

	// Courses of brick or stone, which fade out before they are too fine to draw.
	const along = select(abs(normal.x).greaterThan(abs(normal.z)), at.z, at.x);
	const row = floor(at.y.div(0.11));
	const block = vec2(fract(along.div(0.3).add(row.mul(0.5))), fract(at.y.div(0.11)));
	const joint = select(block.x.lessThan(0.05).or(block.y.lessThan(0.13)), float(1), float(0));
	const each = cellNoise(vec3(along.div(0.3).add(row.mul(0.5)), row, 3))
		.mul(0.5)
		.add(0.75);
	const courses = smoothstep(45, 12, distance);
	const laid = mix(tint.mul(mix(float(1), each, courses)), MORTAR, joint.mul(0.6).mul(courses));
	// Three courses of brick and then a band of flints in mortar, over and over.
	const band = select(fract(at.y.div(BAND.every)).lessThan(BAND.brick), float(1), float(0));
	const knapped = cellNoise(vec3(at.x.mul(15), at.y.mul(17), at.z.mul(15)));
	const flints = mix(MORTAR, tint, smoothstep(0.22, 0.4, knapped)).mul(knapped.mul(0.5).add(0.7));
	const banded = mix(
		mix(tint.mul(1.1), flints, courses),
		mix(BRICK, mix(BRICK.mul(each), MORTAR, joint.mul(0.6)), courses),
		band,
	);
	// What is rendered is streaked below its top, and green at its foot.
	const plain = tint.mul(mix(float(1), coarse.mul(0.16).add(fine.mul(0.1)).add(0.86), close));
	const wall = select(
		kind.lessThan((BARRIER_SURFACE.banded + BARRIER_SURFACE.wall) / 2),
		banded,
		select(kind.lessThan((BARRIER_SURFACE.wall + BARRIER_SURFACE.plain) / 2), laid, plain),
	);
	// Upright boards, edge to edge.
	const gap = select(fract(along.div(0.15)).lessThan(0.07), float(0.5), float(1));
	const plank = cellNoise(vec3(along.div(0.15), 1, 7))
		.mul(0.3)
		.add(0.85);
	const boards = tint.mul(mix(float(1), gap.mul(plank), courses));

	// As `covered` has it, for each corner.
	const root = modelWorldMatrix.mul(vec4(positionGeometry, 1)).xyz.distance(viewer);
	const bare = select(
		reach.greaterThan(0).and(surface.w.mul(127).lessThan(HEDGES_TO)),
		smoothstep(reach.mul(0.9), reach.mul(0.35), root),
		float(0),
	);
	material.positionNode = positionGeometry.sub(surface.xyz.mul(bare).mul(INSIDE.in));

	const middle = (BARRIER_SURFACE.plain + BARRIER_SURFACE.boards) / 2;
	const hedge = kind.lessThan(HEDGES_TO);
	material.colorNode = select(hedge, leaves, select(kind.lessThan(middle), wall, boards));
	// Leaves are not in the shade of those right beside them, as trees' are not.
	material.receivedShadowPositionNode = positionWorld.add(
		normal.mul(select(hedge, float(0.3), float(0.06))),
	);
	return Object.assign(material, { thicket: thicketNode });
}

/** A texture node, and the chained calls of one that its type leaves out. */
interface TextureNode {
	value: Texture;
	depth(layer: Node<"int">): TextureNode;
	grad(right: Node<"vec2">, up: Node<"vec2">): TextureNode;
}

const first = attribute<"vec4">("barrierFirst", "vec4");
const second = attribute<"vec4">("barrierSecond", "vec4");
const own = attribute<"vec4">("barrierLook", "vec4");

/**
 * Material for the sprays of leaves on hedges, with the same pictures as the
 * trees'. They go one by one with distance, and those that are left grow. `light` lights
 * it for where it is, for leaves beneath trees.
 */
export function createHedgeLeafMaterials(
	...options: Parameters<typeof createHedgeLeafMaterial>
): TwoSteps {
	return inTwoSteps(() => createHedgeLeafMaterial(...options));
}

function createHedgeLeafMaterial(
	leaves: DataArrayTexture,
	{ origin, reach, viewer }: BarrierUniforms,
	light?: (material: MeshLambertNodeMaterial, at: Node<"vec3">) => void,
): MeshLambertNodeMaterial {
	const root = modelWorldMatrix.mul(vec4(first.xyz, 1)).xyz;
	const distance = root.distance(viewer);
	const share = kept(distance, reach);
	// Instances are in order of rank, so this is the rank that `barriersWithin` goes by.
	const random = fract(second.w);
	const near = reach.mul(FULL).div(distance.max(0.01)).min(1);
	const ending = distance.div(reach.max(0.01)).oneMinus().div(0.25).clamp();
	const size = abs(first.w)
		.mul(select(first.w.lessThan(0), smoothstep(CLOSE.from, CLOSE.to, distance), float(1)))
		.mul(near.pow(-0.42))
		.mul(smoothstep(0, 0.35, ending))
		// Leaves in the viewer's face would hide everything.
		.mul(smoothstep(0.12, 0.55, distance))
		.mul(smoothstep(0, 0.05 * ORDINARY, share));

	// It lies roughly along the surface, turned a way of its own, and tilted.
	const out = second.xyz;
	const turn = random.mul(2 * Math.PI);
	const side = cross(out, vec3(0.13, 0.31, 0.94)).normalize();
	const up = cross(out, side);
	const across = side.mul(cos(turn)).add(up.mul(sin(turn)));
	const along = cross(out, across);
	const corner = positionGeometry;
	const tilt = fract(random.mul(57)).sub(0.5).mul(1.1);
	const gust = gustAt(root, origin, random.mul(1.5));
	const flutter = gust.mul(0.016).add(0.02).mul(corner.y.add(1));
	const shake = random.mul(400);
	const moved = vec3(
		sin(time.mul(3.7).add(shake)),
		sin(time.mul(4.9).add(shake.mul(1.7))).mul(0.5),
		cos(time.mul(3.1).add(shake.mul(1.3))),
	).mul(flutter);

	const material = new FoliageMaterial({ side: DoubleSide });
	// As the trees' materials do: soft edges, and a page that does not show through.
	material.alphaToCoverage = true;
	material.blending = CustomBlending;
	material.blendSrc = OneFactor;
	material.blendDst = ZeroFactor;
	material.blendSrcAlpha = ZeroFactor;
	material.blendDstAlpha = OneFactor;
	material.positionNode = first.xyz
		.add(across.mul(corner.x).mul(size))
		.add(along.mul(corner.y).mul(size))
		.add(out.mul(corner.y).mul(size).mul(tilt))
		.add(moved.mul(smoothstep(0, 0.1, size)));
	// Rounder than it is, as light comes through leaves.
	material.normalNode = transformNormalToView(varying(out.add(vec3(0, 0.25, 0)))).normalize();

	const place = varying(corner.xy.mul(0.5).add(0.5));
	// Each says which picture it has with the whole part of its number.
	const layers = HEDGE_PICTURES.map((name) =>
		float(name === "ivy" ? IVY_SPRAY_LAYER : LEAF_PICTURES.indexOf(name)),
	);
	const layer = varying(
		layers
			.slice(0, -1)
			.reduceRight<Node<"float">>(
				(rest, each, k) => select(second.w.lessThan(k + 1), each, rest),
				layers.at(-1)!,
			),
	);
	const seen = texture(leaves, place).depth(int(layer.add(0.5))) as unknown as Node<"vec4">;
	const tint = varying(leafColour(own.xyz));
	// Some sprays are in flower and others are not.
	const flowers = varying(smoothstep(0, 0.25, own.w.mul(1.35).sub(fract(random.mul(911)))));
	const petals = mix(BLOSSOM_SHADE, BLOSSOM, smoothstep(0.3, 0.5, seen.x));
	const shown = mix(tint, petals, seen.y.mul(flowers)).mul(seen.x.mul(2));
	material.colorNode = mix(shown, colour("#3f372e").mul(seen.x.mul(2)), seen.z.mul(0.8));
	material.receivedShadowPositionNode = positionWorld.add(varying(out).mul(0.3));
	light?.(material, root);
	material.maskShadowNode = seen.w.greaterThan(0.4);
	material.opacityNode = seen.w;
	material.alphaTestNode = mix(float(0.4), float(0.2), varying(distance).div(70).clamp());
	return material;
}

/**
 * Material for stems and twigs: each is round, goes from one place to another, and gets thinner by the
 * share that the last of its `look` says. `leaves` has the trees' bark. `light` is as for leaves.
 */
export function createStemMaterial(
	leaves: DataArrayTexture,
	{ reach, viewer }: Pick<BarrierUniforms, "reach" | "viewer">,
	light?: (material: MeshLambertNodeMaterial, at: Node<"vec3">) => void,
): MeshLambertNodeMaterial {
	const corner = positionGeometry;
	const way = second.xyz.sub(first.xyz);
	const length = way.length().max(0.001);
	const along = way.div(length);
	const side = cross(along, vec3(0.31, 0.17, 0.93)).normalize();
	const up = cross(side, along);
	const middle = mix(first.xyz, second.xyz, corner.y);
	const root = modelWorldMatrix.mul(vec4(middle, 1)).xyz;
	const distance = root.distance(viewer);
	const thick = first.w.mul(own.w.mul(corner.y).oneMinus()).max(distance.mul(0.00035));
	const shown = select(second.w.lessThan(kept(distance, reach)), float(1), float(0));
	const round = side.mul(corner.x).add(up.mul(corner.z));
	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	material.positionNode = mix(first.xyz, middle.add(round.mul(thick)), shown);
	material.normalNode = transformNormalToView(varying(round)).normalize();
	// Metres around it and along it, over the size of the pattern.
	const at = varying(
		vec2(corner.x.atan(corner.z).mul(first.w), corner.y.mul(length)).div(STEM_BARK).add(second.xz),
	);
	const bark = texture(leaves, at).depth(int(BARK_LAYER + BARK_PATTERNS.indexOf("smooth")))
		.x as unknown as Node<"float">;
	material.colorNode = varying(own.xyz.mul(own.xyz)).mul(bark.mul(2.4).sub(0.2).clamp(0.3, 1.8));
	light?.(material, root);
	return material;
}

/** Metres across the picture of bark on a stem. */
const STEM_BARK = 0.34;

/** Material for the posts, rails and wires of fences: each a box from one place to another. */
export function createPieceMaterial({ reach, viewer }: BarrierUniforms): MeshLambertNodeMaterial {
	const corner = positionGeometry;
	const way = second.xyz.sub(first.xyz);
	const length = way.length().max(0.001);
	const along = way.div(length);
	// Any way that is not along it will do to start from.
	const other = select(abs(along.y).greaterThan(0.8), vec3(0, 0, 1), vec3(0, 1, 0));
	const side = cross(along, other).normalize();
	const up = cross(side, along);
	const middle = mix(first.xyz, second.xyz, corner.y);
	const root = modelWorldMatrix.mul(vec4(middle, 1)).xyz;
	const distance = root.distance(viewer);
	// Never so thin that it breaks up into dots, but then paler.
	const least = distance.mul(0.00045);
	const thick = first.w.max(least);
	const shown = select(
		second.w.lessThan(kept(distance, reach).max(0.02 * ORDINARY)),
		float(1),
		float(0),
	);
	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	material.positionNode = middle
		.add(side.mul(corner.x).add(up.mul(corner.z)).mul(thick))
		.mul(shown)
		.add(first.xyz.mul(shown.oneMinus()));
	const normal = side
		.mul(normalGeometry.x)
		.add(along.mul(normalGeometry.y))
		.add(up.mul(normalGeometry.z));
	material.normalNode = transformNormalToView(varying(normal)).normalize();
	material.colorNode = varying(own.xyz.mul(own.xyz).mul(BUILT));
	return material;
}
