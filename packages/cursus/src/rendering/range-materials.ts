import { DoubleSide, MeshLambertNodeMaterial, type Node } from "three/webgpu";
import {
	abs,
	attribute,
	cross,
	float,
	mix,
	mx_noise_float,
	positionGeometry,
	positionWorld,
	select,
	sin,
	smoothstep,
	time,
	transformNormalToView,
	varying,
	vec3,
	vec4,
} from "three/tsl";
import { placeThing, type ThingUniforms } from "./thing-materials.ts";
import { FINISH, type Finish } from "./things/shape.ts";
import { gustAt, gustFront } from "./wind.ts";

type Float = Node<"float">;
type Colour = Node<"vec3">;

const noise = (of: Node<"vec3">): Float => mx_noise_float(of).mul(0.5).add(0.5);

/**
 * A material for things, still without its colours, and what those can go by. WebGPU lets
 * only 16 values go from the corners of a triangle to its pixels, and light and shadows need most
 * of them, so these are packed.
 */
function startThing(uniforms: ThingUniforms) {
	const placed = placeThing(uniforms);
	const surface = attribute<"vec4">("thingSurface", "vec4");
	const look = attribute<"vec4">("thingLook", "vec4");
	const tinted = varying(vec4(look.xyz.mul(look.xyz), surface.w.mul(127)));
	const place = varying(vec4(placed.local, placed.own.mul(61)));
	const facing = varying(vec4(placed.normal, placed.distance));
	const material = new MeshLambertNodeMaterial({ side: DoubleSide });
	material.positionNode = placed.position;
	material.normalNode = transformNormalToView(facing.xyz).normalize();
	material.receivedShadowPositionNode = positionWorld.add(facing.xyz.mul(0.02));
	return {
		material,
		placed,
		isA: (name: Finish) => tinted.w.sub(FINISH[name]).abs().lessThan(4),
		tint: tinted.xyz as Colour,
		normal: facing.xyz as Node<"vec3">,
		distance: facing.w as Float,
		at: place.xyz as Node<"vec3">,
		own: place.w as Float,
	};
}

/** Share of the light that these give back of what their colours say, as houses have it. */
const WEATHERED = 0.6;

const LICHEN = vec3(0.4, 0.4, 0.3);
const GREEN = vec3(0.1, 0.12, 0.05);

/** Concrete that has stood out for long: speckled, with lichen on it, and green where it is damp. */
function concrete(tint: Colour, at: Node<"vec3">, own: Float, close: Float): Colour {
	const blotch = noise(at.mul(2.6).add(own));
	const speck = mix(float(0.5), noise(at.mul(38).add(own)), close);
	const crusted = smoothstep(0.6, 0.68, speck.mul(0.35).add(blotch.mul(0.65)));
	const worn = tint.mul(speck.mul(0.4).add(0.8)).mul(blotch.mul(0.4).add(0.8));
	const damp = smoothstep(0.5, 0, at.y).mul(blotch).mul(0.6);
	return mix(mix(worn, LICHEN, crusted.mul(0.4)), GREEN, damp);
}

const ORANGE = vec3(0.235, 0.11, 0.05);
const SCALE = vec3(0.07, 0.04, 0.028);
const BARE = vec3(0.16, 0.084, 0.047);
const BLEACHED = vec3(0.25, 0.215, 0.155);
const MUD = vec3(0.2, 0.175, 0.125);

/** Plate that has stood out for decades: rust of every age, with the last of the paint on it. */
export function createHulkMaterial(uniforms: ThingUniforms): MeshLambertNodeMaterial {
	const { material, isA, tint, normal, own, at, distance } = startThing(uniforms);
	const close = smoothstep(60, 12, distance);
	const up = smoothstep(0.3, 0.95, normal.y);
	const place = at.add(own);
	const broad = noise(place.mul(0.85));
	const blotch = noise(place.mul(3.1));
	const speck = mix(float(0.5), noise(place.mul(26)), close);
	const grit = speck.mul(0.7).add(0.65);
	// Rain runs down what is upright, and leaves streaks of fresh rust.
	const runs = noise(vec3(place.x.mul(9), place.y.mul(0.9), place.z.mul(9)));
	const fresh = smoothstep(0.52, 0.78, runs.mul(0.6).add(blotch.mul(0.4))).mul(up.oneMinus());

	const aged = mix(SCALE, tint, smoothstep(0.25, 0.62, blotch.mul(0.65).add(broad.mul(0.35))));
	const rust = mix(aged, ORANGE, fresh.mul(0.75)).mul(grit);
	// Paint is left in broad patches, paler on top where the sun gets it.
	const faded = mix(tint, BLEACHED, up.mul(0.45).add(broad.mul(0.25)));
	const left = smoothstep(0.47, 0.56, broad.mul(0.55).add(blotch.mul(0.33)).add(speck.mul(0.12)));
	const bare = mix(BARE, SCALE, smoothstep(0.35, 0.7, blotch));
	const painted = mix(
		mix(bare, ORANGE, fresh.mul(0.7)).mul(grit),
		faded.mul(speck.mul(0.24).add(0.86)),
		left.mul(0.85),
	);
	const crust = smoothstep(0.66, 0.73, speck.mul(0.35).add(blotch.mul(0.65))).mul(up);
	const grown = mix(select(isA("paint"), painted, rust), LICHEN, crust.mul(0.45));
	const splashed = mix(grown, MUD, smoothstep(0.75, 0.1, at.y).mul(blotch.mul(0.5).add(0.25)));
	material.colorNode = select(isA("plain"), tint, splashed.mul(WEATHERED));
	return material;
}

/** Concrete for what is metres across, on which the marks of a post would be far too small. */
export function createConcreteMaterial(uniforms: ThingUniforms): MeshLambertNodeMaterial {
	const { material, tint, own, at, distance } = startThing(uniforms);
	const close = smoothstep(60, 12, distance);
	// Streaks down its sides, and the broad stains of years.
	const streaks = noise(vec3(at.x.mul(5), at.y.mul(0.6), at.z.mul(5)).add(own));
	const stains = noise(at.mul(0.7).add(own));
	material.colorNode = concrete(tint, at.mul(0.55), own, close)
		.mul(streaks.mul(0.3).add(0.82))
		.mul(stains.mul(0.35).add(0.8));
	return material;
}

/** Metres from one wave along a flag to the next, and waves a second. */
const WAVE = { long: 1.05, rate: 1.35 } as const;

/** A pole, and the cloth that flies from it. */
export function createFlagMaterial(uniforms: ThingUniforms): MeshLambertNodeMaterial {
	const { material, placed, isA, tint, own, at, distance } = startThing(uniforms);
	const surface = attribute<"vec4">("thingSurface", "vec4");
	const cloth = select(abs(surface.w.mul(127).sub(FINISH.cloth)).lessThan(4), float(1), float(0));
	const out = positionGeometry.x.max(0);
	const wind = gustFront(placed.position, uniforms.origin)
		.mul(0.35)
		.add(gustAt(placed.position, uniforms.origin, placed.own.mul(6)).mul(0.15))
		.add(0.7);
	const phase = out
		.div(WAVE.long)
		.sub(time.mul(WAVE.rate))
		.add(positionGeometry.y.mul(0.16))
		.add(placed.own)
		.mul(2 * Math.PI);
	// It is held along the pole, and swings further the further out it is.
	const swing = smoothstep(0, 1.2, out).mul(0.19).mul(wind);
	const wave = sin(phase)
		.add(sin(phase.mul(1.83).add(1.3)).mul(0.35))
		.mul(swing);
	const slope = sin(phase.add(Math.PI / 2))
		.mul(swing)
		.mul((2 * Math.PI) / WAVE.long);
	// And its end hangs, the more so the less the wind blows.
	const droop = out.mul(out).mul(wind.oneMinus().max(0).mul(0.34).add(0.045));
	const up = vec3(0, 1, 0);
	const along = cross(up, placed.normal);
	material.positionNode = placed.position.add(
		placed.normal.mul(wave).sub(up.mul(droop)).mul(cloth),
	);
	const bent = varying(placed.normal.sub(along.mul(slope).mul(cloth)).normalize());
	material.normalNode = transformNormalToView(bent).normalize();
	material.receivedShadowPositionNode = positionWorld.add(bent.mul(0.03));
	const close = smoothstep(40, 8, distance);
	const weave = noise(at.mul(vec3(3, 9, 3)))
		.mul(0.16)
		.add(0.9);
	const zinc = tint.mul(noise(at.mul(7).add(own)).mul(0.3).add(0.8));
	material.colorNode = select(
		isA("cloth"),
		tint.mul(weave),
		select(isA("galvanised"), zinc, select(isA("concrete"), concrete(tint, at, own, close), tint)),
	);
	return material;
}
