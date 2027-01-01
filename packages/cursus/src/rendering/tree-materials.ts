import {
	Color,
	CustomBlending,
	OneFactor,
	ZeroFactor,
	type DataArrayTexture,
	type DataTexture,
	MeshLambertNodeMaterial,
	type Node,
	DoubleSide,
	Vector4,
} from "three/webgpu";
import {
	abs,
	asin,
	attribute,
	cameraPosition,
	cos,
	cross,
	dFdx,
	dFdy,
	Discard,
	float,
	Fn,
	fract,
	If,
	int,
	mix,
	modelWorldMatrix,
	positionGeometry,
	positionView,
	screenCoordinate,
	select,
	sin,
	smoothstep,
	texture,
	time,
	transformNormalToView,
	uniformArray,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import {
	MODEL_BASE,
	MODEL_COUNT,
	modelsOf,
	TREE_FORMS,
	type TreeForm,
} from "../streaming/tree-forms.ts";
import {
	CARD_FADE,
	FOLIAGE,
	LARGEST_SPRAY,
	LEVEL_CONSTANTS,
	SPRAYS,
} from "../streaming/tree-levels.ts";
import { BARK_NAMES, BARK_PATTERNS, BARKS } from "../streaming/tree-barks.ts";
import { BARK_LAYER, IVY_LAYER, IVY_SPRAY_LAYER } from "../streaming/tree-models.ts";
import { CARD, CARD_ANGLES } from "../streaming/tree-textures.ts";
import { gustAt } from "./wind.ts";

/** What all the trees' materials read, which changes from frame to frame or with the tier. */
export interface TreeUniforms {
	/** Lattice position of the scene's origin. */
	origin: Node<"vec2">;
	/** Metres to which a tree has all its sprays, and the most of them that it ever has, 0 to 1. */
	full: Node<"float">;
	most: Node<"float">;
	/** Metres beyond which a tree is a card. */
	reach: Node<"float">;
}

function colour(css: string) {
	const { r, g, b } = new Color(css);
	return vec3(r, g, b);
}

/** Bark of each of `BARK_NAMES`: colour at the foot and metres across its texture, and colour higher up and its pattern. */
const BARK_LOW = uniformArray<"vec4">(
	BARK_NAMES.map((name) => new Vector4(...BARKS[name].low, BARKS[name].size)),
	"vec4",
);
const BARK_HIGH = uniformArray<"vec4">(
	BARK_NAMES.map((name) => {
		const { high, pattern } = BARKS[name];
		return new Vector4(...high, BARK_PATTERNS.indexOf(pattern));
	}),
	"vec4",
);
/** Ivy is dark and a little glossy, and algae are a dull yellow green. */
const IVY = vec3(0.024, 0.039, 0.0135);
const ALGAE = vec3(0.085, 0.115, 0.035);
/** Half the width of a spray of ivy, and how far ivy makes a trunk thicker, in metres. */
const IVY_SPRAY = 0.3;
const IVY_DEPTH = 0.045;
/** Share of a tree's height over which its ivy thins out. */
const IVY_EDGE = 0.07;
/** Hawthorn in flower is cream, and in the shade it takes up the green of the leaves around it. */
const BLOSSOM = colour("#f1eeda");
const BLOSSOM_SHADE = colour("#9fb17a");

const foot = attribute<"vec4">("treeFoot", "vec4");
const shape = attribute<"vec4">("treeShape", "vec4");
const look = attribute<"vec4">("treeLook", "vec4");
const wood = attribute<"vec4">("treeWood", "vec4");
const barkLow = BARK_LOW.element(int(wood.x.mul(255).add(0.5))) as unknown as Node<"vec4">;
const barkHigh = BARK_HIGH.element(int(wood.x.mul(255).add(0.5))) as unknown as Node<"vec4">;
const model = shape.w.floor();
/** Random numbers from 0 to 1, which are the tree's own. */
const own = shape.w.fract();
const second = fract(own.mul(37));
const third = fract(own.mul(911));

/** One of some values, by the tree's form. */
function byForm(values: Readonly<Record<TreeForm, Node<"vec3">>>): Node<"vec3"> {
	return TREE_FORMS.slice(0, -1).reduceRight<Node<"vec3">>((rest, form) => {
		const { first, count } = modelsOf(form);
		return select(model.lessThan(first + count - 0.5), values[form], rest);
	}, values[TREE_FORMS.at(-1)!]);
}

/**
 * How much of a place on a thorn is in flower, if `amount` of it is: some parts
 * of a bush are white and others green. `at` is in crown radii and tree heights.
 */
function flowering(at: Node<"vec3">, amount: Node<"float">): Node<"float"> {
	const waves = sin(at.x.mul(5.3).add(at.z.mul(3.1)).add(own.mul(40)))
		.add(sin(at.y.mul(9.1).sub(at.z.mul(4.7)).add(second.mul(23))))
		.add(sin(at.x.mul(-3.7).add(at.y.mul(6.1)).add(third.mul(17))))
		.div(6)
		.add(0.5);
	// The top of a bush has more than the foot of it.
	const here = waves.add(at.y.sub(0.5).mul(0.2)).clamp();
	const needed = mix(float(1.1), float(0.05), amount);
	return smoothstep(needed.sub(0.16), needed.add(0.16), here);
}

/** The colour of a tree's bark at a share of its height. */
function barkAt(rise: Node<"float">): Node<"vec3"> {
	return mix(barkLow.xyz, barkHigh.xyz, smoothstep(0.12, 0.6, rise)).mul(
		wood.w.mul(0.36).add(0.82),
	);
}

/** Different at each pixel, and even over any few that are next to each other. */
const pixelNoise = fract(
	fract(screenCoordinate.x.mul(0.06711056).add(screenCoordinate.y.mul(0.00583715))).mul(52.9829189),
);

/** How much of a tree is a mesh: 1 up close, and 0 where it is only a card. */
function meshShare(distance: Node<"float">, reach: Node<"float">): Node<"float"> {
	return reach
		.sub(distance)
		.div(reach.mul(1 - CARD_FADE))
		.clamp();
}

/** The colour from what the textures hold: light, blossom and wood. */
function treeColour(
	seen: Node<"vec3">,
	leaf: Node<"vec3">,
	blossom: Node<"float">,
	bark: Node<"vec3">,
): Node<"vec3"> {
	const petals = mix(BLOSSOM_SHADE, BLOSSOM, smoothstep(0.3, 0.5, seen.x));
	const green = mix(leaf, petals, seen.y.mul(blossom));
	return mix(green, bark, seen.z).mul(seen.x.mul(2));
}

/**
 * Light from the sky and through other leaves, which reaches all sides of a tree.
 * Without it, the side away from a low sun would be almost black.
 */
function glow(colour: Node<"vec3">): Node<"vec3"> {
	return colour.mul(vec3(0.2, 0.23, 0.2));
}

/** How thick ivy is at a share of a tree's height, 0 to 1, if it goes up to `top`, or is 0 and there is none. */
function ivied(top: Node<"float">, rise: Node<"float">, ragged: Node<"float">): Node<"float"> {
	const left = smoothstep(-IVY_EDGE, IVY_EDGE * 0.3, top.sub(rise).add(ragged));
	return select(top.greaterThan(0.01), left, float(0));
}

/**
 * The normal of bark with its ridges and furrows, from what its texture says of
 * their slopes, and that of anything else as it is.
 */
function relief(
	round: Node<"vec3">,
	isBark: Node<"bool">,
	at: Node<"vec2">,
	seen: Node<"vec4">,
): Node<"vec3"> {
	return Fn(() => {
		const normal = round.normalize().toVar();
		const [right, down] = [dFdx(positionView).toVar(), dFdy(positionView).toVar()];
		const [across, along] = [dFdx(at).toVar(), dFdy(at).toVar()];
		If(isBark, () => {
			// The ways in which the texture's two sides run, as they are seen here.
			const [a, b] = [cross(down, normal), cross(normal, right)];
			const u = a.mul(across.x).add(b.mul(along.x)).toVar();
			const v = a.mul(across.y).add(b.mul(along.y)).toVar();
			const scale = u.dot(u).max(v.dot(v)).max(1e-20).inverseSqrt();
			const slope = seen.yz.sub(0.5).mul(-2.6).mul(scale);
			normal.assign(normal.add(u.mul(slope.x)).add(v.mul(slope.y)).normalize());
		});
		return normal;
	})();
}

function createMaterial(): MeshLambertNodeMaterial {
	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	// Soft edges to leaves, from the samples that there are at every pixel anyway.
	material.alphaToCoverage = true;
	// Their alpha is only for that, and must not make the page show through the canvas.
	material.blending = CustomBlending;
	material.blendSrc = OneFactor;
	material.blendDst = ZeroFactor;
	material.blendSrcAlpha = ZeroFactor;
	material.blendDstAlpha = OneFactor;
	return material;
}

/** Material for the trees near the viewer, for what `buildTreeModel` makes. */
export function createTreeMeshMaterial(
	leaves: DataArrayTexture,
	{ origin, full, most, reach }: TreeUniforms,
): MeshLambertNodeMaterial {
	const corner = attribute<"vec4">("treeCorner", "vec4");
	const facing = attribute<"vec4">("treeNormal", "vec4");
	const place = attribute<"vec4">("treePlace", "vec4");
	const centre = positionGeometry;
	const height = foot.w;
	const radius = shape.x;
	const isWood = place.z.greaterThan(BARK_LAYER - 0.5);
	const isIvy = place.z.sub(IVY_SPRAY_LAYER).abs().lessThan(0.5);

	const root = modelWorldMatrix.mul(vec4(foot.xyz, 1)).xyz;
	const distance = root.distance(cameraPosition);
	// As `foliageOf` has it.
	const numbers = (form: TreeForm) => {
		const { proportion, spray, cover } = FOLIAGE[form];
		return vec3(proportion, spray, cover);
	};
	const foliage = byForm({
		broad: numbers("broad"),
		tall: numbers("tall"),
		conifer: numbers("conifer"),
		open: numbers("open"),
		thorn: numbers("thorn"),
	});
	const scale = radius
		.mul(radius)
		.mul(height)
		.div(foliage.x)
		.pow(1 / 3);
	const filled = foliage.z
		.mul(scale)
		.mul(scale)
		.div(4 * SPRAYS);
	const all = filled.div(foliage.y.mul(foliage.y)).min(1);
	const close = filled.div(all).sqrt().min(LARGEST_SPRAY);
	// As `kept`, `spraySize` and `sprayGrowth` have it.
	const { LEAST, GOING, POWER, GROWTH } = LEVEL_CONSTANTS;
	const left = full.div(distance.max(0.001)).min(1).pow(POWER).max(LEAST).min(most);
	const share = left.mul(all);
	const there = smoothstep(
		0,
		1,
		share
			.mul(1 + GOING)
			.sub(corner.w)
			.div(share.mul(GOING)),
	);
	const size = select(share.greaterThanEqual(1), float(1), there);

	const turn = own.mul(2 * Math.PI);
	const [cosine, sine] = [cos(turn), sin(turn)];
	const turned = (at: Node<"vec3">) =>
		vec3(at.x.mul(cosine).sub(at.z.mul(sine)), at.y, at.x.mul(sine).add(at.z.mul(cosine)));

	// The model's crown starts at one height, and each tree's at its own.
	const base = shape.z.div(height);
	const up = select(
		centre.y.lessThan(MODEL_BASE),
		centre.y.mul(base).div(MODEL_BASE),
		centre.y
			.sub(MODEL_BASE)
			.div(1 - MODEL_BASE)
			.mul(base.oneMinus())
			.add(base),
	);
	const across = turned(centre);
	// Lopsided, a different way for each tree, and more at some heights than at others.
	const way = across.xz.div(across.xz.length().max(0.05));
	const lobes = vec2(way.x.mul(way.x).sub(way.y.mul(way.y)), way.x.mul(way.y).mul(2));
	const wide = way
		.dot(vec2(second.sub(0.5), third.sub(0.5)))
		.mul(0.3)
		.add(lobes.dot(vec2(third.sub(0.5), own.sub(0.5))).mul(0.24))
		.add(sin(up.mul(9).add(second.mul(6.3))).mul(0.07))
		.add(1);
	const lean = vec2(third.sub(0.5), second.sub(0.5)).mul(height).mul(0.11).mul(up).mul(up);

	const spray = close.mul(left.pow(GROWTH));
	const gust = gustAt(root, origin, second.mul(1.5));
	const bend = up.mul(up).mul(height).mul(gust.mul(0.011).add(0.006));
	const middle = foot.xyz.add(
		vec3(
			across.x.mul(radius).mul(wide).add(lean.x).add(bend),
			up.mul(height),
			across.z.mul(radius).mul(wide).add(lean.y).add(bend.mul(0.5)),
		),
	);
	// Leaves in the viewer's face would hide everything.
	const near = modelWorldMatrix.mul(vec4(middle, 1)).xyz.distance(cameraPosition);
	const clear = select(isWood, float(1), smoothstep(0.5, 2, near));
	const outward = turned(facing.xyz);
	// A trunk is as thick as its leaves of ivy, and sprays of those stand on it where it has any.
	const climbed = ivied(wood.y, up, float(0));
	const sleeve = outward.mul(
		select(isWood, climbed.mul(IVY_DEPTH).mul(place.w.min(1)), shape.y.mul(place.w)),
	);
	const offset = turned(corner.xyz)
		.mul(select(isWood, shape.y, select(isIvy, climbed.mul(IVY_SPRAY), spray)))
		.add(select(isWood.or(isIvy), sleeve, vec3(0)))
		.mul(size)
		.mul(clear);
	// Each spray also shakes by itself, faster in a gust.
	const shake = centre.x.mul(31).add(centre.y.mul(57)).add(centre.z.mul(43)).add(third.mul(20));
	const flutter = select(isWood, 0, select(isIvy, 0.3, place.w))
		.mul(spray)
		.mul(size)
		.mul(clear)
		.mul(gust.mul(0.022).add(0.034));
	const shaken = vec3(
		sin(time.mul(3.7).add(shake)),
		sin(time.mul(4.9).add(shake.mul(1.7))).mul(0.8),
		cos(time.mul(3.1).add(shake.mul(1.3))),
	).mul(flutter);

	const material = createMaterial();
	material.positionNode = middle.add(offset).add(shaken);

	// Together, as there can be only so many values from a corner to a pixel.
	const leaf = varying(vec4(select(isIvy, IVY, look.xyz.mul(look.xyz)), flowering(centre, look.w)));
	const bark = varying(vec4(barkAt(up), facing.w));
	// The damp side is away from the sun.
	const damp = outward
		.dot(vec3(-0.5, 0.1, -0.86))
		.mul(0.5)
		.add(0.5);
	const grown = varying(
		vec4(
			meshShare(distance, reach),
			distance,
			damp.mul(wood.z),
			select(wood.y.greaterThan(0.01), wood.y.sub(up), -1),
		),
	);
	const barkSize = barkLow.w;
	// A whole number of times around, or it would not meet itself, except on what is too thin to show it.
	const times = shape.y
		.mul(place.w)
		.mul(2 * Math.PI)
		.div(barkSize);
	const fitted = select(times.greaterThan(0.75), times.add(0.5).floor(), times);
	const at = varying(
		select(
			isWood,
			vec3(
				place.x.mul(fitted).add(second),
				place.y.mul(scale).div(barkSize).add(third),
				barkHigh.w.add(BARK_LAYER),
			),
			place.xyz,
		),
	);
	const isBark = at.z.greaterThan(BARK_LAYER - 0.5);
	const seen = texture(leaves, at.xy)
		.depth(int(at.z.add(0.5)))
		.toVar() as unknown as Node<"vec4">;
	const steps = [dFdx(at.xy).toVar(), dFdy(at.xy).toVar()] as const;
	/** Another look at the textures, at a scale of its own: a pixel's neighbours may not do the same. */
	const lookAgain = (layer: Node<"int">, scale: number) =>
		texture(leaves, at.xy.mul(scale))
			.depth(layer)
			.grad(steps[0].mul(scale), steps[1].mul(scale)) as unknown as Node<"vec4">;
	material.colorNode = Fn(() => {
		Discard(pixelNoise.greaterThanEqual(grown.x));
		const colour = treeColour(seen.xyz, leaf.xyz, leaf.w, bark.xyz).toVar();
		If(isBark, () => {
			// Patches that are larger than the texture, so that it is not seen to repeat.
			const patch = lookAgain(int(at.z.add(0.5)), 0.37).w.toVar();
			// And finer grain, for when it is so near that the texture would be a blur.
			const grain = lookAgain(int(at.z.add(0.5)), 4.3)
				.x.add(0.5)
				.toVar();
			const tone = bark.xyz.mul(seen.x.mul(2)).mul(grain).mul(patch.mul(0.7).add(0.65));
			const green = smoothstep(0.42, 0.72, patch.mul(0.5).add(grown.z.mul(0.6)));
			colour.assign(mix(tone, ALGAE.mul(seen.x.mul(2)), green.mul(0.6)));
			// It thins out upwards, and where it is thin there is bark between the leaves.
			const ivy = smoothstep(-IVY_EDGE, IVY_EDGE, grown.w.add(patch.sub(0.55).mul(0.4)));
			If(ivy.greaterThan(0.01), () => {
				const leafy = lookAgain(int(IVY_LAYER), 1.3).x;
				const bare = ivy.mul(0.56).oneMinus();
				const covered = smoothstep(bare.sub(0.04), bare.add(0.04), leafy.add(0.42));
				colour.assign(mix(colour, IVY.mul(leafy.mul(2.2)).mul(patch.mul(0.9).add(0.55)), covered));
			});
		});
		return colour.mul(bark.w);
	})();
	// A spray seen from its edge would be a streak of stretched leaves.
	const flat = cross(dFdx(positionView), dFdy(positionView)).normalize();
	const turnedAway = abs(flat.dot(positionView.normalize()));
	material.opacityNode = select(isBark, 1, seen.w.mul(smoothstep(0.18, 0.5, turnedAway)));
	const round = varying(transformNormalToView(outward));
	material.normalNode = relief(round, isBark, at.xy, seen);
	material.emissiveNode = glow(material.colorNode as Node<"vec3">);
	// Averaged from further away, gaps between leaves would otherwise eat the leaves.
	material.alphaTestNode = mix(float(0.4), float(0.2), grown.y.div(70).clamp());
	return material;
}

/** Material for the cards that stand in for trees further away, for what `buildTreeCards` makes. */
export function createTreeCardMaterial(
	looks: DataTexture,
	normals: DataTexture,
	{ origin, reach }: TreeUniforms,
): MeshLambertNodeMaterial {
	const height = foot.w;
	const radius = shape.x;
	const root = modelWorldMatrix.mul(vec4(foot.xyz, 1)).xyz;
	const distance = root.distance(cameraPosition);
	const mesh = meshShare(distance, reach);

	// It faces the viewer, tilted back if that is from above.
	const towards = cameraPosition.sub(root.add(vec3(0, height.mul(0.5), 0))).toVar();
	const length = towards.length().max(0.01);
	const steepest = (CARD_ANGLES.at(-1)! * Math.PI) / 180;
	const angle = asin(towards.y.div(length).clamp(0, 1)).min(steepest).toVar();
	const [cosine, sine] = [cos(angle), sin(angle)];
	const level = towards.xz.div(towards.xz.length().max(0.001));
	const right = vec3(level.y, 0, level.x.negate());
	const upward = vec3(level.x.mul(sine).negate(), cosine, level.y.mul(sine).negate());
	const facing = vec3(level.x.mul(cosine), sine, level.y.mul(cosine));
	// As `cardSpan` has it.
	const low = radius.mul(-CARD.wide).mul(sine).sub(height.mul(CARD.below));
	const high = height.mul(cosine).add(radius.mul(cosine.mul(CARD.above).add(sine.mul(CARD.wide))));
	const corner = positionGeometry;
	const along = mix(low, high, corner.y);
	const gust = gustAt(root, origin, second.mul(1.5));
	const bend = corner.y.mul(corner.y).mul(height).mul(gust.mul(0.011).add(0.006));
	const wide = third.sub(0.5).mul(0.12).add(1);

	const material = createMaterial();
	material.positionNode = foot.xyz.add(
		right
			.mul(corner.x.mul(CARD.wide).mul(radius).mul(wide))
			.add(upward.mul(along))
			// Seen from above, its foot would otherwise be underground.
			.add(facing.mul(sine.mul(radius).mul(CARD.wide)))
			.add(vec3(bend, 0, bend.mul(0.5)))
			.mul(select(mesh.greaterThanEqual(1), float(0), float(1))),
	);

	const flip = select(second.greaterThan(0.5), float(1), float(-1));
	// Each tree changes from one picture to the next at angles of its own, and pixel by pixel.
	const degrees = angle.mul(180 / Math.PI);
	const picture = CARD_ANGLES.slice(1).reduce<Node<"float">>(
		(sum, to, k) =>
			sum.add(
				degrees
					.sub(CARD_ANGLES[k]!)
					.div(to - CARD_ANGLES[k]!)
					.clamp(),
			),
		float(0),
	);
	// Together, as there can be only so many values from a corner to a pixel.
	const which = varying(vec4(corner.x.mul(flip).mul(0.5).add(0.5), model, mesh, picture));
	const [across, column, share, wanted] = [which.x, which.y, which.z, which.w];
	const tint = varying(vec4(look.xyz.mul(look.xyz), look.w));
	const bark = varying(vec4(barkAt(float(0.2)), wood.y));
	// The height that a pixel is at, and how much of the picture's height is the tree's.
	const span = varying(
		vec4(
			along.div(height.mul(cosine)),
			mix(float(MODEL_BASE), shape.z.div(height), cosine.mul(cosine)),
			height.mul(cosine).div(high.sub(low)),
			low.negate().div(high.sub(low)),
		),
	);
	const [rise, base, whole, foots] = [span.x, span.y, span.z, span.w];

	const local = Fn(() => {
		// The model's crown starts at one height, and each tree's at its own.
		const model = select(
			rise.lessThan(base),
			rise.mul(MODEL_BASE).div(base),
			rise
				.sub(base)
				.div(base.oneMinus())
				.mul(1 - MODEL_BASE)
				.add(MODEL_BASE),
		);
		const fitted = select(rise.greaterThan(0).and(rise.lessThan(1)), model, rise);
		return vec2(across, fitted.mul(whole).add(foots)).clamp(0.004, 0.996);
	})().toVar();
	const cells = vec2(MODEL_COUNT, CARD_ANGLES.length);
	const row = wanted
		.add(fract(pixelNoise.mul(7.13).add(0.31)))
		.floor()
		.clamp(0, CARD_ANGLES.length - 1);
	const at = vec2(column.add(0.5).floor(), row).add(local).div(cells);
	const sample = (map: DataTexture) =>
		texture(map, at).grad(
			dFdx(local).div(cells),
			dFdy(local).div(cells),
		) as unknown as Node<"vec4">;
	const seen = sample(looks);
	material.colorNode = Fn(() => {
		Discard(pixelNoise.lessThan(share));
		const at = vec3(across.sub(0.5).mul(2 * CARD.wide), rise.clamp(), 0);
		const climbed = ivied(bark.w, rise, pixelNoise.sub(0.5).mul(0.05));
		const covered = mix(bark.xyz, IVY, climbed);
		return treeColour(seen.xyz, tint.xyz, flowering(at, tint.w), covered);
	})();
	material.opacityNode = seen.w;
	material.emissiveNode = glow(material.colorNode as Node<"vec3">);
	material.alphaTestNode = float(0.22);
	const bent = sample(normals).xyz.mul(2).sub(1);
	material.normalNode = transformNormalToView(
		varying(right)
			.mul(bent.x.mul(varying(flip)))
			.add(varying(upward).mul(bent.y))
			.add(varying(facing).mul(bent.z)),
	).normalize();
	return material;
}
