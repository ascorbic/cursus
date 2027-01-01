import { Color, DirectionalLight, HemisphereLight, type Scene, Vector3 } from "three/webgpu";
import { color, densityFogFactor, fog, mix, normalWorldGeometry, uniform } from "three/tsl";

/** Colour of the sky at the horizon, and of haze. */
export const HORIZON = new Color(0xc3cfd6);
const ZENITH = new Color(0x4f86bd);
const SUN = new Color(0xfff0d8);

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
 * Adds a sky, a low sun that brings out relief, and haze. Haze and the sky
 * below the horizon are one colour, so the far edge of the terrain fades into it.
 * Call the function returned with the height of the viewer before each render.
 */
export function addSky(scene: Scene, fogDensity: number): (height: number) => void {
	// Early evening: bearing 245 degrees, 17 degrees above the horizon.
	const bearing = (245 * Math.PI) / 180;
	const elevation = (17 * Math.PI) / 180;
	const towardsSun = new Vector3(
		Math.sin(bearing) * Math.cos(elevation),
		Math.sin(elevation),
		-Math.cos(bearing) * Math.cos(elevation),
	);

	const direction = normalWorldGeometry.normalize();
	const height = direction.y.max(0).pow(0.55);
	const facingSun = direction.dot(uniform(towardsSun)).max(0);
	const glow = facingSun.pow(12).mul(0.25).add(facingSun.pow(2500).mul(3));
	scene.backgroundNode = mix(color(HORIZON), color(ZENITH), height).add(
		color(SUN).mul(glow).mul(direction.y.smoothstep(-0.02, 0.05)),
	);
	const density = uniform(fogDensity);
	if (fogDensity > 0) scene.fogNode = fog(color(HORIZON), densityFogFactor(density));

	const sun = new DirectionalLight(SUN, 6);
	sun.position.copy(towardsSun);
	scene.add(sun, new HemisphereLight(0xbdd3ea, 0x6b6a4a, 1.1));
	return (viewerHeight) => (density.value = hazeDensity(fogDensity, viewerHeight));
}
