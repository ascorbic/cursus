import type { Daylight } from "@ascorbic/cursus/rendering";
import { Color, type Scene } from "three/webgpu";
import { color, densityFogFactor, fog, mix, normalWorldGeometry, uniform } from "three/tsl";

/**
 * Colour of the sky at the horizon, and of haze, in linear light: how bright it is beside
 * what `DAYLIGHT` lights, before the exposure.
 */
export const HORIZON = new Color(0.5, 0.74, 1);
const ZENITH = new Color(0.02, 0.18, 0.56);
const SUN = new Color(1, 0.86, 0.62);

/** Height in metres, above all the ground, up to which haze is at its thickest. */
const HAZE_TOP = 300;

/**
 * Density of haze for a viewer at a height in metres. It thins with height, so
 * that from high up, where everything is far away, the ground can still be seen.
 */
export function hazeDensity(groundDensity: number, height: number): number {
	return groundDensity / (1 + Math.max(0, height - HAZE_TOP) / 1000);
}

/**
 * Adds a sky with the sun where the light has it, and haze. Haze and the sky
 * below the horizon are one colour, so the far edge of the terrain fades into it.
 * Call the function returned with the height of the viewer before each render.
 */
export function addSky(
	scene: Scene,
	daylight: Daylight,
	fogDensity: number,
): (height: number) => void {
	const direction = normalWorldGeometry.normalize();
	const height = direction.y.max(0).pow(0.45);
	const facingSun = direction.dot(daylight.towardsSun).max(0);
	const glow = facingSun.pow(8).mul(0.3).add(facingSun.pow(3000).mul(30));
	scene.backgroundNode = mix(color(HORIZON), color(ZENITH), height).add(
		color(SUN).mul(glow).mul(direction.y.smoothstep(-0.02, 0.05)),
	);
	const density = uniform(fogDensity);
	if (fogDensity > 0) scene.fogNode = fog(color(HORIZON), densityFogFactor(density));

	return (viewerHeight) => (density.value = hazeDensity(fogDensity, viewerHeight));
}
