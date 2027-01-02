import { DoubleSide, MeshLambertNodeMaterial, type Node } from "three/webgpu";
import {
	attribute,
	cos,
	float,
	fract,
	max,
	mix,
	modelWorldMatrix,
	mx_noise_float,
	positionGeometry,
	positionWorld,
	select,
	sin,
	smoothstep,
	transformNormalToView,
	varying,
	vec3,
	vec4,
} from "three/tsl";
import {
	createConcreteMaterial,
	createFlagMaterial,
	createHulkMaterial,
} from "./range-materials.ts";
import { seeThrough } from "./see-through.ts";
import { FINISH, type Finish, THICKNESS } from "./things/shape.ts";

export interface ThingUniforms {
	/** Lattice position of the scene's origin. */
	origin: Node<"vec2">;
	/** Where the viewer is in the scene, whatever is being drawn. */
	viewer: Node<"vec3">;
}

/** What a material for things has to draw, out of what `ThingRenderer` gives each. */
export interface PlacedThing {
	/** Where a corner of the model is, from the middle of its mesh. */
	position: Node<"vec3">;
	normal: Node<"vec3">;
	/** The same corner in the axes of the model, in metres. */
	local: Node<"vec3">;
	/** A number of its own from 0 to 1. */
	own: Node<"float">;
	/** Metres from the viewer to where it stands. */
	distance: Node<"float">;
}

/** Half a thickness in metres from which a piece is as good as solid at any distance. */
const THICKEST = 254 * THICKNESS;
/** Radians across that no piece is drawn thinner than. */
const LEAST = 0.00042;

/** Where each corner goes. Materials for forms with one of their own start from this too. */
export function placeThing({ viewer }: ThingUniforms): PlacedThing {
	const place = attribute<"vec4">("thingPlace", "vec4");
	const stance = attribute<"vec4">("thingStance", "vec4");
	const surface = attribute<"vec4">("thingSurface", "vec4");
	const look = attribute<"vec4">("thingLook", "vec4");
	const distance = modelWorldMatrix.mul(vec4(place.xyz, 1)).xyz.distance(viewer);
	const half = look.w.mul(255 * THICKNESS);
	const more = select(half.greaterThan(0), max(distance.mul(LEAST).sub(half), 0), float(0));
	const at = positionGeometry.add(surface.xyz.mul(more));
	const tall = vec3(at.x, at.y.mul(stance.w), at.z);
	const leant = vec3(tall.x.add(stance.y.mul(tall.y)), tall.y, tall.z.add(stance.z.mul(tall.y)));
	// From x of the model, which faces `turn` clockwise from north, to east and south.
	const [sine, cosine] = [sin(place.w), cos(place.w)];
	const turned = (each: Node<"vec3">) =>
		vec3(
			each.x.mul(sine).add(each.z.mul(cosine)),
			each.y,
			each.z.mul(sine).sub(each.x.mul(cosine)),
		);
	return {
		position: place.xyz.add(turned(leant)),
		normal: turned(surface.xyz),
		local: positionGeometry,
		own: stance.x,
		distance,
	};
}

/** Green that grows on what stays damp, and the grey and ochre rings of lichen. */
const ALGAE = vec3(0.1, 0.125, 0.05);
const LICHEN = vec3(0.4, 0.41, 0.33);
const OCHRE = vec3(0.37, 0.26, 0.06);
const RUSTED = vec3(0.2, 0.082, 0.036);
const ZINC_BLOOM = vec3(0.47, 0.48, 0.47);
const DIRT = vec3(0.17, 0.145, 0.105);

/** Material for everything that is built out of `Shape`, by the finish of each of its surfaces. */
export function createThingMaterial(uniforms: ThingUniforms): MeshLambertNodeMaterial {
	const placed = placeThing(uniforms);
	const surface = attribute<"vec4">("thingSurface", "vec4");
	const look = attribute<"vec4">("thingLook", "vec4");
	const grain = varying(attribute<"vec2">("thingGrain", "vec2"));
	const kind = varying(surface.w.mul(127));
	const tint = varying(look.xyz.mul(look.xyz));
	const normal = varying(placed.normal);
	const own = varying(placed.own.mul(61));
	const at = varying(placed.local);

	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	material.positionNode = placed.position;
	material.normalNode = transformNormalToView(normal).normalize();

	const isA = (name: Finish) => kind.sub(FINISH[name]).abs().lessThan(4);
	const close = smoothstep(26, 5, varying(placed.distance));
	const noise = (of: Node<"vec3">) => mx_noise_float(of).mul(0.5).add(0.5);
	// The same sort of blotches all over, which each finish makes something of.
	const blotch = noise(at.mul(6.5).add(own));
	const speck = noise(at.mul(38).add(own));
	const up = smoothstep(0.25, 0.9, normal.y);
	const low = smoothstep(0.42, 0.02, at.y);

	// Timber is streaked along its grain, split in places, and dark and green where it stays wet.
	const streak = noise(vec3(grain.x.mul(2.2), grain.y.mul(75), own));
	const split = smoothstep(0.69, 0.76, noise(vec3(grain.x.mul(1.1), grain.y.mul(34), own.add(9))));
	const silvered = mix(float(1), streak.mul(0.62).add(0.68), close);
	const wood = tint.mul(silvered).mul(split.mul(-0.62).mul(close).add(1));
	const damp = low.mul(0.55).add(up.mul(blotch).mul(0.45));
	const grown = mix(wood, ALGAE, damp.mul(smoothstep(0.35, 0.75, blotch)).mul(0.75));
	const crusted = smoothstep(0.62, 0.7, speck.mul(0.45).add(blotch.mul(0.55)));
	const lichened = mix(
		grown,
		mix(LICHEN, OCHRE, smoothstep(0.6, 0.7, fract(blotch.mul(7)))),
		crusted.mul(0.72).mul(mix(float(0.5), float(1), close)),
	);
	// Rings around the heart of a post, paler than its sides, with cracks out from the middle.
	const from = grain.length();
	const rings = sin(from.mul(900).add(blotch.mul(5)))
		.mul(0.1)
		.mul(close)
		.add(0.92);
	const cracked = smoothstep(
		0.1,
		0.03,
		sin(grain.y.atan(grain.x.add(0.0001)).mul(2.5).add(own)).abs(),
	);
	const endGrain = mix(
		tint.mul(rings).mul(1.12).mul(cracked.mul(-0.5).mul(close).add(1)),
		mix(ALGAE, LICHEN, crusted),
		blotch.mul(0.55).mul(up),
	);

	// Zinc goes dull, with the edges of its crystals just showing, and rust comes through where it has gone.
	const spangle = noise(at.mul(95).add(own)).mul(0.16).mul(close).add(0.9);
	const dull = mix(tint.mul(spangle), ZINC_BLOOM, smoothstep(0.5, 0.85, blotch).mul(0.35));
	const worn = smoothstep(0.69, 0.78, blotch.mul(0.7).add(speck.mul(0.3)));
	const galvanised = mix(mix(dull, RUSTED, worn.mul(0.6)), DIRT, low.mul(0.4).mul(blotch));
	const rust = tint.mul(speck.mul(0.9).add(0.5)).mul(blotch.mul(0.5).add(0.72));
	// Paint goes at its edges and in chips, down to what is beneath.
	const chip = smoothstep(0.7, 0.74, speck.mul(0.5).add(blotch.mul(0.5)));
	const paint = mix(
		mix(tint.mul(blotch.mul(0.14).add(0.9)), RUSTED, chip.mul(0.85)),
		DIRT,
		low.mul(0.35).mul(blotch),
	);
	const mineral = mix(
		mix(
			tint.mul(speck.mul(0.3).add(0.84)).mul(blotch.mul(0.3).add(0.84)),
			LICHEN,
			crusted.mul(0.6),
		),
		ALGAE,
		damp.mul(0.5),
	);
	const plain = mix(tint.mul(blotch.mul(0.1).add(0.93)), DIRT, low.mul(0.3).mul(blotch));

	material.colorNode = select(
		isA("timber"),
		lichened,
		select(
			isA("galvanised"),
			galvanised,
			select(
				isA("rust"),
				rust,
				select(
					isA("paint"),
					paint,
					select(
						isA("endGrain"),
						endGrain,
						select(isA("concrete").or(isA("stone")), mineral, plain),
					),
				),
			),
		),
	);
	material.receivedShadowPositionNode = positionWorld.add(normal.mul(0.02));
	return material;
}

/**
 * The same for pylons, masts and poles, which are seen from far off against the sky. Their steel
 * is thinner than a pixel there, and drawn as wide as one it would close up into a wall: so what is
 * widened is as see-through as it is thin.
 */
function createLatticeMaterial(uniforms: ThingUniforms): MeshLambertNodeMaterial {
	const material = createThingMaterial(uniforms);
	const half = attribute<"vec4">("thingLook", "vec4").w.mul(255 * THICKNESS);
	const wide = placeThing(uniforms).distance.mul(LEAST);
	// A byte holds no more than `THICKEST`, and 0 is for what is never made wider.
	const faint = half.greaterThan(0).and(half.lessThan(THICKEST));
	seeThrough(material, varying(select(faint, half.div(max(half, wide)).max(0.02), float(1))));
	return material;
}

/**
 * The materials that draw things, by the name that a form asks for. The usual one is `solid`. A form
 * with a look that `createThingMaterial` cannot give adds its own here.
 */
export function createThingMaterials(
	uniforms: ThingUniforms,
): Readonly<Record<string, MeshLambertNodeMaterial>> {
	return {
		solid: createThingMaterial(uniforms),
		lattice: createLatticeMaterial(uniforms),
		hulk: createHulkMaterial(uniforms),
		concrete: createConcreteMaterial(uniforms),
		flag: createFlagMaterial(uniforms),
	};
}
