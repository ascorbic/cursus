import {
	CustomBlending,
	DataArrayTexture,
	DataTexture,
	DoubleSide,
	FloatType,
	LinearFilter,
	LinearMipmapLinearFilter,
	type Mesh,
	MeshLambertNodeMaterial,
	NearestFilter,
	type Node,
	OneFactor,
	RGBAFormat,
	SRGBColorSpace,
	ZeroFactor,
} from "three/webgpu";
import {
	attribute,
	cos,
	float,
	int,
	ivec2,
	mix,
	modelWorldMatrix,
	positionGeometry,
	sin,
	smoothstep,
	sqrt,
	texture,
	textureLoad,
	transformNormalToView,
	uniform,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import { PICTURED, type Pictured } from "../streaming/cover-rules.ts";
import { FADE_START } from "../streaming/ground-cover.ts";
import { PARSLEY_HEADS, PLANT_PICTURES, type PlantPicture } from "../streaming/plant-pictures.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { groundShade } from "./material.ts";
import { inTwoSteps, type TwoSteps } from "./two-steps.ts";
import { gustAt, gustFront } from "./wind.ts";

/** Every plant is this many cards. Further off only the first half of them are drawn. */
export const CARDS = 8;
/** Pixels for each corner of a card in the texture of models. */
const CORNER_PIXELS = 2;

type Vector = readonly [x: number, y: number, z: number];

/** A flat picture in space, for a plant that is one unit high. */
export interface Card {
	picture: PlantPicture;
	middle: Vector;
	/** From the middle to the right-hand edge of the picture, and to the top one. */
	right: Vector;
	up: Vector;
}

/** One that stands up from the ground, turned by an angle. */
function upright(picture: PlantPicture, half: number, turn: number, aside = 0): Card {
	const [x, z] = [Math.cos(turn), Math.sin(turn)];
	return {
		picture,
		middle: [-z * aside, 0.5, x * aside],
		right: [x * half, 0, z * half],
		up: [0, 0.5, 0],
	};
}

/** One that lies nearly level, tilted by `tilt` radians towards an angle. */
function level(
	picture: PlantPicture,
	half: number,
	middle: Vector,
	turn: number,
	tilt: number,
): Card {
	const [x, z] = [Math.cos(turn), Math.sin(turn)];
	return {
		picture,
		middle,
		right: [-z * half, 0, x * half],
		up: [x * half * Math.cos(tilt), half * Math.sin(tilt), z * half * Math.cos(tilt)],
	};
}

const THIRD = (2 * Math.PI) / 3;

export const PICTURED_MODELS: Readonly<Record<Pictured, () => Card[]>> = {
	/** Some plants of a dense crop: a few cards from the side, and others over them that are seen from above. */
	rape: () => [
		upright("rapeSide", 0.33, 0.2, 0.04),
		level("rapeTop", 0.3, [0.1, 0.84, 0.06], 0.6, 0.3),
		upright("rapeSide", 0.33, 0.2 + Math.PI / 2, 0.05),
		level("rapeTop", 0.3, [-0.17, 0.8, -0.12], 3.4, 0.35),
		upright("rapeSide", 0.31, 0.2 + Math.PI / 4, -0.12),
		level("rapeTop", 0.24, [0.14, 0.79, -0.2], 5.2, 0.4),
		upright("rapeSide", 0.31, 0.2 + 0.75 * Math.PI, 0.14),
		level("rapeTop", 0.24, [-0.16, 0.85, 0.2], 2.1, 0.25),
	],
	/** One plant, seen from two sides, and its heads from above. */
	parsley: () => {
		const half = 0.5;
		const heads = PARSLEY_HEADS.slice(0, 5).map(([x, y, wide], n) =>
			level("umbel", wide * 1.15, [(x - 0.5) * 2 * half, y - 0.006, 0], n * THIRD, 0.12),
		);
		return [
			upright("parsleySide", half, 0),
			heads[0]!,
			heads[1]!,
			upright("parsleySide", half, Math.PI / 2),
			heads[2]!,
			heads[3]!,
			heads[4]!,
			level("parsleySide", 0.3, [0.05, 0.16, 0.1], 1, 0.25),
		];
	},
};

/** How far each takes on the colour of the ground at a distance: a crop is what the ground there is coloured as. */
const SPREADS: Readonly<Record<Pictured, number>> = { rape: 1, parsley: 0 };

/** The models as a texture, a row for each of `PICTURED`. Each corner has its place and its picture, then where in that it is. */
export function createPicturedModels(): DataTexture {
	const width = CARDS * 4 * CORNER_PIXELS;
	const pixels = new Float32Array(width * PICTURED.length * 4);
	for (const [row, plant] of PICTURED.entries()) {
		for (const [k, { picture, middle, right, up }] of PICTURED_MODELS[plant]().entries()) {
			for (const [corner, [a, b]] of (
				[
					[-1, -1],
					[1, -1],
					[-1, 1],
					[1, 1],
				] as const
			).entries()) {
				const at = (row * width + (k * 4 + corner) * CORNER_PIXELS) * 4;
				const place = middle.map((each, n) => each + right[n]! * a + up[n]! * b);
				pixels.set([...place, PLANT_PICTURES.indexOf(picture)], at);
				pixels.set([(a + 1) / 2, (b + 1) / 2, SPREADS[plant], 0], at + 4);
			}
		}
	}
	const texture = new DataTexture(pixels, width, PICTURED.length, RGBAFormat, FloatType);
	texture.minFilter = texture.magFilter = NearestFilter;
	texture.needsUpdate = true;
	return texture;
}

/** Somewhere for what `buildPlantPictures` makes, of its full size from the start. Until then nothing shows. */
export function createPictures(size: number): DataArrayTexture {
	const layers = PLANT_PICTURES.length;
	const made = new DataArrayTexture(new Uint8Array(size * size * 4 * layers), size, size, layers);
	made.colorSpace = SRGBColorSpace;
	made.magFilter = LinearFilter;
	made.minFilter = LinearMipmapLinearFilter;
	made.generateMipmaps = true;
	made.anisotropy = 4;
	made.needsUpdate = true;
	return made;
}

/** Shares of the reach over which the last half of the cards go. */
export const CARD_HALVES = { from: 0.1, to: 0.2 } as const;
/** Share of the light on them that plants give back of what their pictures show, which is how they look in it. */
const GIVEN_BACK = 0.72;

/** Materials for what `createPicturedModels` makes, placed by the same attributes as the rest of the plants. */
export function createPicturedMaterials(
	...options: Parameters<typeof createPicturedMaterial>
): TwoSteps {
	return inTwoSteps(() => createPicturedMaterial(...options));
}

function createPicturedMaterial(
	models: DataTexture,
	pictures: DataArrayTexture,
	origin: Node<"vec2">,
	reach: number,
	viewer: Node<"vec3">,
	surfaces: DetailSurfaces,
): MeshLambertNodeMaterial {
	const foot = attribute<"vec4">("coverFoot", "vec4");
	const ground = attribute<"vec4">("coverGround", "vec4");
	const kind = attribute<"vec4">("coverKind", "vec4");
	const slope = attribute<"vec4">("coverSlope", "vec4");
	const grown = uniform(0).onObjectUpdate((frame, self) => {
		self.value = ((frame.object as Mesh).userData as { grown: number }).grown;
	});
	const column = int(positionGeometry.x.add(0.5)).mul(CORNER_PIXELS);
	const row = int(kind.z.mul(255).add(0.5));
	const pixel = (n: number) => textureLoad(models, ivec2(column.add(n), row)) as Node<"vec4">;
	const spot = pixel(0);
	const where = pixel(1);

	const root = modelWorldMatrix.mul(vec4(foot.xyz, 1)).xyz;
	const distance = root.distance(viewer);
	const far = distance.div(reach);
	const end = kind.y.max(0.004);
	const seen = smoothstep(0, 1, end.sub(far).div(end.mul(1 - FADE_START)));
	// They sink into the rest as they go, so that none stands alone at half its height.
	const size = foot.w.mul(grown);
	const gone = smoothstep(CARD_HALVES.from, CARD_HALVES.to, far);
	const there = positionGeometry.x
		.lessThan((CARDS / 2) * 4 - 0.5)
		.select(float(1), gone.oneMinus())
		.mul(seen)
		// In the viewer's face they would hide everything.
		.mul(smoothstep(0.35, 0.9, distance));
	const turn = kind.x.mul(2 * Math.PI);
	const wide = distance.mul(0.006).add(1).mul(there).mul(size);
	const x0 = spot.x.mul(cos(turn)).sub(spot.z.mul(sin(turn)));
	const z0 = spot.x.mul(sin(turn)).add(spot.z.mul(cos(turn)));
	const y = spot.y.mul(size).mul(seen.mul(0.3).add(0.7));
	const gust = gustAt(root, origin, slope.w.mul(1.5));
	const front = gustFront(root, origin);
	const bends = spot.y.mul(spot.y).mul(size);
	const sway = bends.mul(gust.mul(0.03).add(0.02).add(front.mul(0.07)));
	const x = x0
		.mul(wide)
		.add(sway)
		.add(bends.mul(slope.z.sub(0.5)).mul(0.16));
	const z = z0
		.mul(wide)
		.add(sway.mul(0.5))
		.add(bends.mul(slope.w.sub(0.5)).mul(0.16));
	const up = sqrt(float(1).sub(slope.xy.dot(slope.xy)).max(0.05));
	const downhill = x.mul(slope.x).add(z.mul(slope.y)).div(up);

	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	// As hedges have it: soft edges, and a page that does not show through.
	material.alphaToCoverage = true;
	material.blending = CustomBlending;
	material.blendSrc = OneFactor;
	material.blendDst = ZeroFactor;
	material.blendSrcAlpha = ZeroFactor;
	material.blendDstAlpha = OneFactor;
	material.positionNode = foot.xyz.add(vec3(x, y.sub(downhill), z));
	const normal = vec3(slope.x, up, slope.y);
	material.normalNode = transformNormalToView(varying(normal)).normalize();

	const place = vec2(root.x.add(origin.x), origin.y.sub(root.z));
	const earth = groundShade(
		ground.xyz.mul(ground.xyz),
		ground.w,
		place,
		normal.y,
		surfaces.groundNoise(place),
	);
	const at = varying(vec3(where.xy, spot.w));
	// Far off the whole of a crop is the colour that the ground is given for it.
	const turned = smoothstep(0.1, 0.7, far).mul(where.z);
	const tint = varying(vec4(earth, turned));
	const own = varying(vec2(slope.z.mul(0.24).add(0.88).mul(GIVEN_BACK), distance));
	const picture = texture(pictures, at.xy).depth(int(at.z.add(0.5))) as unknown as Node<"vec4">;
	material.colorNode = mix(picture.rgb.mul(own.x), tint.xyz, tint.w);
	// Smaller copies of thin stems and petals are mostly gaps.
	material.opacityNode = picture.a;
	material.alphaTestNode = mix(float(0.42), float(0.16), own.y.div(40).clamp());
	surfaces.lightUnder(material, root, {
		open: mix(float(0.6), float(1), spot.y.clamp().max(turned)),
	});
	return material;
}
