import { Vector3 } from "three/webgpu";

/**
 * Fitting shadow maps to what a viewer sees. Each covers a ball around a slice of
 * the view, so that its size stays the same however the viewer turns, and moves
 * only by whole pixels of the map over the ground, so that the edges of shadows
 * do not crawl as the viewer moves.
 */

/** Axes of the light, in the scene's: two across its rays, and one towards it. */
export interface LightAxes {
	right: Vector3;
	up: Vector3;
	towards: Vector3;
}

export interface ViewShape {
	/** Where the eye is in the scene, and which way it looks, as a unit vector. */
	eye: Vector3;
	forward: Vector3;
	/** Tangent of half the angle from one corner of the view to the opposite one. */
	slope: number;
}

/** A ball, by its middle along the light's axes, from the scene's origin. */
export interface CascadeFit {
	x: number;
	y: number;
	z: number;
	radius: number;
}

export function lightAxes(towards: Vector3): LightAxes {
	const axis = towards.clone().normalize();
	const over = Math.abs(axis.y) > 0.99 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
	const right = over.cross(axis).normalize();
	return { right, up: new Vector3().crossVectors(axis, right), towards: axis };
}

/** The smallest ball around the part of a view between two depths: how deep its middle is, and its radius. */
export function sliceBall(
	slope: number,
	from: number,
	to: number,
): { depth: number; radius: number } {
	const squared = slope * slope;
	const depth = Math.min(to, ((from + to) / 2) * (1 + squared));
	return { depth, radius: Math.hypot(to - depth, to * slope) };
}

/**
 * Fits a shadow map of `pixels` a side to a slice of a view. The scene's origin
 * moves along with the viewer, so the pixels are kept in step with the lattice:
 * `origin` is where the scene's origin is on that, in metres east and north. `spare`
 * is how many times wider than it has to be the map is.
 */
export function fitCascade(
	view: ViewShape,
	from: number,
	to: number,
	{ right, up, towards }: LightAxes,
	origin: { east: number; north: number },
	pixels: number,
	spare = 1,
): CascadeFit {
	const ball = sliceBall(view.slope, from, to);
	// Moving it by half a pixel must not leave out a corner of the view.
	const radius = (ball.radius * spare) / (1 - 1 / pixels);
	const middle = view.eye.clone().addScaledVector(view.forward, ball.depth);
	const pixel = (2 * radius) / pixels;
	const along = (axis: Vector3) => {
		const shift = axis.x * origin.east - axis.z * origin.north;
		return Math.round((middle.dot(axis) + shift) / pixel) * pixel - shift;
	};
	return { x: along(right), y: along(up), z: middle.dot(towards), radius };
}
