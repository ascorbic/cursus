/**
 * Colours of a clear sky, worked out from how air, haze and ozone scatter and take up
 * sunlight, for a sun at any height. They are in the same units as `DAYLIGHT`.
 */

/** Columns go round from the sun, and rows up from the horizon; see `skyPlace`. */
export const SKY_TABLE = { around: 48, up: 64 } as const;

type Colour = [number, number, number];

/** A metre's scattering by air and by haze at sea level, and what ozone takes at its thickest. */
const AIR: Colour = [5.8e-6, 13.56e-6, 33.1e-6];
const HAZE: Colour = [6.2e-6, 6.6e-6, 7e-6];
const OZONE: Colour = [0.65e-6, 1.88e-6, 0.085e-6];
/** Metres in which air and haze thin to about a third. */
const THINS = { air: 8000, haze: 1200 } as const;
const PLANET = 6.36e6;
const TOP = 60_000;
/** How much more strongly haze throws light on than back. */
const FORWARD = 0.7;
/** Light of the sun outside the air, and the share of scattered light that is scattered
 * again: most in blue. */
const SUNLIGHT = 12;
const AGAIN: Colour = [0.45, 0.65, 1.15];

/** What a metre of the air does to light at a height. */
function airAt(height: number): { air: number; haze: number; ozone: number } {
	return {
		air: Math.exp(-height / THINS.air),
		haze: Math.exp(-height / THINS.haze),
		ozone: Math.max(0, 1 - Math.abs(height - 25_000) / 15_000),
	};
}

/** What is left of the sun's light at a height, for a sun at the sine of an elevation. */
export function sunThrough(height: number, sine: number): Colour {
	const depth = { air: 0, haze: 0, ozone: 0 };
	const from = PLANET + height;
	const up = Math.max(-0.02, sine);
	const far = -from * up + Math.sqrt((from * up) ** 2 + (PLANET + TOP) ** 2 - from ** 2);
	const steps = 40;
	let before = 0;
	for (let n = 1; n <= steps; n++) {
		// Shorter ones first, where the air is thick.
		const to = far * (n / steps) ** 2;
		const middle = (before + to) / 2;
		const above = Math.sqrt(from ** 2 + middle ** 2 + 2 * from * middle * up) - PLANET;
		const here = airAt(Math.max(0, above));
		for (const part of ["air", "haze", "ozone"] as const) depth[part] += here[part] * (to - before);
		before = to;
	}
	return [0, 1, 2].map((n) =>
		Math.exp(-(AIR[n]! * depth.air + 1.1 * HAZE[n]! * depth.haze + OZONE[n]! * depth.ozone)),
	) as Colour;
}

/** Colour of a clear sky at the sine of an elevation and an angle round from the sun, in radians. */
function skyColour(
	up: number,
	around: number,
	sunUp: number,
	sunlight: (height: number) => Colour,
): Colour {
	const level = Math.sqrt(1 - up * up) * Math.sqrt(Math.max(0, 1 - sunUp * sunUp));
	const facing = up * sunUp + level * Math.cos(around);
	const byAir = (3 / (16 * Math.PI)) * (1 + facing * facing);
	const g = FORWARD;
	const byHaze = (1 - g * g) / (4 * Math.PI * (1 + g * g - 2 * g * facing) ** 1.5);
	const far = -PLANET * up + Math.sqrt((PLANET * up) ** 2 + (PLANET + TOP) ** 2 - PLANET ** 2);
	const colour: Colour = [0, 0, 0];
	const depth: Colour = [0, 0, 0];
	const steps = 32;
	let before = 0;
	for (let step = 1; step <= steps; step++) {
		const to = far * (step / steps) ** 2;
		const middle = (before + to) / 2;
		const height = Math.sqrt(PLANET ** 2 + middle ** 2 + 2 * PLANET * middle * up) - PLANET;
		const here = airAt(height);
		const sun = sunlight(height);
		for (let n = 0; n < 3; n++) {
			const air = AIR[n]! * here.air;
			const haze = HAZE[n]! * here.haze;
			const lost = air + 1.1 * haze + OZONE[n]! * here.ozone;
			const through = Math.exp(-(depth[n]! + (lost * (to - before)) / 2));
			// Light that has been scattered before comes from everywhere alike.
			const turned = air * byAir + haze * byHaze + ((air + haze) * AGAIN[n]!) / (4 * Math.PI);
			colour[n]! += SUNLIGHT * sun[n]! * turned * through * (to - before);
			depth[n]! += lost * (to - before);
		}
		before = to;
	}
	return colour;
}

/** Where in the table, 0 to 1 each way, the sine of an elevation and the cosine of the angle round from the sun are. */
export function skyPlace(up: number, cosine: number): [around: number, up: number] {
	return [Math.sqrt(Math.max(0, (1 - cosine) / 2)), Math.sqrt(Math.max(0, up))];
}

/** The table, as rows of red, green, blue and 1, for the sine of the sun's elevation. */
export function buildSkyTable(sunUp: number): Float32Array {
	const { around, up } = SKY_TABLE;
	const layers = Array.from({ length: 61 }, (_, n) => sunThrough((n * TOP) / 60, sunUp));
	const sunlight = (height: number): Colour => {
		const at = Math.min(59.999, Math.max(0, (height / TOP) * 60));
		const [low, high] = [layers[Math.floor(at)]!, layers[Math.floor(at) + 1]!];
		const part = at - Math.floor(at);
		return [0, 1, 2].map((n) => low[n]! * (1 - part) + high[n]! * part) as Colour;
	};
	const table = new Float32Array(around * up * 4);
	for (let row = 0; row < up; row++) {
		const sine = Math.min(1, (row / (up - 1)) ** 2);
		for (let column = 0; column < around; column++) {
			const angle = 2 * Math.asin(column / (around - 1));
			table.set([...skyColour(sine, angle, sunUp, sunlight), 1], (row * around + column) * 4);
		}
	}
	return table;
}
