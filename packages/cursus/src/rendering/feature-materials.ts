import {
	BufferAttribute,
	BufferGeometry,
	Color,
	DoubleSide,
	IcosahedronGeometry,
	MeshLambertNodeMaterial,
} from "three/webgpu";
import {
	attribute,
	cos,
	sin,
	float,
	mix,
	positionGeometry,
	select,
	transformNormalToView,
	varying,
	vec3,
	vec4,
} from "three/tsl";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { SURFACE } from "../streaming/solid-mesh.ts";

/** A colour as a constant, in the linear light that lighting works in. */
function colour(css: string) {
	const { r, g, b } = new Color(css);
	return vec3(r, g, b);
}

const WALL = colour("#8b8273");
const ROOF = colour("#6b5247");
const STONE = colour("#7e7c76");
const SARSEN = colour("#86837a");
const BLUESTONE = colour("#6c7572");
const SANDSTONE = colour("#737c6c");
const TRUNK = colour("#6b5b49");
const LEAVES = colour("#4e6334");
const YELLOWER_LEAVES = colour("#65753c");
const NEEDLES = colour("#2f4a34");

/** Material for the meshes that `buildSolidMesh` lays out, with textured stones if given `detail`. */
export function createSolidMaterial(detail?: DetailSurfaces): MeshLambertNodeMaterial {
	const surface = attribute<"vec4">("solidSurface", "vec4");
	const material = new MeshLambertNodeMaterial();
	if (detail) {
		const at = varying(positionGeometry);
		const kind = varying(surface.w).mul(127);
		const stone = detail.stone(at, varying(surface.xyz).normalize(), kind, WALL);
		stone.light(material);
		return material;
	}
	material.normalNode = transformNormalToView(varying(surface.xyz)).normalize();
	// It is the same all over a solid, so what it is above half way to settles it.
	const at = varying(surface.w).mul(127);
	const upTo = (low: number, high: number) => at.lessThan((low + high) / 2);
	material.colorNode = select(
		upTo(SURFACE.roof, SURFACE.sarsen),
		select(upTo(SURFACE.wall, SURFACE.roof), WALL, ROOF),
		select(
			upTo(SURFACE.sarsen, SURFACE.bluestone),
			SARSEN,
			select(
				upTo(SURFACE.bluestone, SURFACE.sandstone),
				BLUESTONE,
				select(upTo(SURFACE.sandstone, SURFACE.stone), SANDSTONE, STONE),
			),
		),
	);
	return material;
}

/** Material for the stones that `buildSoftStones` lays out. */
export function createStoneMaterial(detail: DetailSurfaces): MeshLambertNodeMaterial {
	const surface = attribute<"vec4">("solidSurface", "vec4");
	const place = varying(attribute<"vec3">("solidPlace", "vec3"));
	const kind = varying(surface.w).mul(127);
	const material = new MeshLambertNodeMaterial();
	// From the back alone, light would get in under a stone with rounded feet.
	material.shadowSide = DoubleSide;
	const stone = detail.stone(place, varying(surface.xyz).normalize(), kind, WALL, true);
	stone.light(material);
	return material;
}

/** Sides of a trunk. */
const SIDES = 5;

/**
 * One tree, of 90 triangles, for the material to stretch to fit: a trunk, with
 * y from 0 to 1 and a radius of 1, and a crown, which is a ball of radius 1
 * around the origin. The `treeCrown` attribute is 1 for the crown.
 */
export function createTreeGeometry(): BufferGeometry {
	const positions: number[] = [];
	for (let side = 0; side < SIDES; side++) {
		const at = (k: number, y: number) => {
			const angle = (k / SIDES) * 2 * Math.PI;
			return [Math.cos(angle), y, -Math.sin(angle)];
		};
		positions.push(...at(side, 0), ...at(side + 1, 0), ...at(side + 1, 1));
		positions.push(...at(side, 0), ...at(side + 1, 1), ...at(side, 1));
	}
	const trunk = positions.length / 3;
	const ball = new IcosahedronGeometry(1, 1).getAttribute("position");
	for (let k = 0; k < ball.count; k++) {
		const [x, y, z] = [ball.getX(k), ball.getY(k), ball.getZ(k)];
		// A few large lumps, in and out, by where it is, so that corners that meet stay together.
		const out =
			1 +
			0.2 * Math.sin(x * 4.1 + y * 2.3 + 1) * Math.cos(z * 3.7 - y * 1.9) +
			0.09 * Math.sin(y * 7 + x * 5);
		positions.push(x * out, y * out, z * out);
	}
	const crown = new Float32Array(positions.length / 3).fill(1, trunk);
	const geometry = new BufferGeometry();
	geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
	geometry.setAttribute("treeCrown", new BufferAttribute(crown, 1));
	return geometry;
}

/** Material for the trees that `buildTreeInstances` lays out. */
export function createTreeMaterial(): MeshLambertNodeMaterial {
	const foot = attribute<"vec4">("treeFoot", "vec4");
	const shape = attribute<"vec4">("treeShape", "vec4");
	const isCrown = attribute<"float">("treeCrown", "float").greaterThan(0.5);
	// Each is turned its own way, and so has an outline of its own.
	const turn = shape.w.fract().mul(2 * Math.PI);
	const [cosine, sine] = [cos(turn), sin(turn)];
	const { x: u, y: v, z: w } = positionGeometry;
	const corner = vec3(u.mul(cosine).sub(w.mul(sine)), v, u.mul(sine).add(w.mul(cosine)));
	const height = foot.w;
	const middle = height.add(shape.z).div(2);
	const half = height.sub(shape.z).div(2);
	const conifer = shape.w.greaterThanEqual(1);
	// A conifer's crown narrows towards the top, and a broadleaved one is an egg shape.
	const width = shape.x.mul(select(conifer, float(0.55).sub(corner.y.mul(0.45)), float(1)));
	const crown = vec3(corner.x.mul(width), corner.y.mul(half).add(middle), corner.z.mul(width));
	const trunk = vec3(corner.x.mul(shape.y), corner.y.mul(middle), corner.z.mul(shape.y));

	const material = new MeshLambertNodeMaterial();
	material.positionNode = foot.xyz.add(select(isCrown, crown, trunk));
	// Stretching a ball tilts its surface by the inverse of the stretch.
	const normal = select(
		isCrown,
		vec3(corner.x.div(shape.x), corner.y.div(half), corner.z.div(shape.x)),
		vec3(corner.x, 0, corner.z),
	).normalize();
	material.normalNode = transformNormalToView(varying(normal)).normalize();
	const leaves = select(conifer, NEEDLES, mix(LEAVES, YELLOWER_LEAVES, shape.w.fract()));
	// Darker underneath, and in the hollows between lumps, where less of the sky reaches.
	const shade = corner.y.mul(0.3).add(corner.length().sub(1).mul(1.5)).add(0.82).clamp(0.3, 1.3);
	// Clumps of leaves, lighter and darker, from waves that bend each other.
	const at = varying(corner.mul(vec3(shape.x, half, shape.x)).add(shape.w.mul(9)));
	const clumps = (size: number) =>
		sin(at.x.mul(size).add(sin(at.y.mul(size * 0.8)).mul(1.9)))
			.mul(sin(at.z.mul(size * 1.1).add(sin(at.x.mul(size * 0.6)).mul(2.2))))
			.mul(
				sin(at.y.mul(size * 1.2).add(1))
					.mul(0.5)
					.add(0.7),
			);
	const leafy = clumps(1.9).mul(0.34).add(clumps(5.3).mul(0.26)).add(1);
	const tint = varying(vec4(select(isCrown, leaves.mul(shade), TRUNK), select(isCrown, 1, 0)));
	material.colorNode = tint.xyz.mul(mix(float(1), leafy, tint.w));
	return material;
}
