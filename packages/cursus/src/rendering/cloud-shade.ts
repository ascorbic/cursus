import {
	Data3DTexture,
	DataTexture,
	LinearFilter,
	type Node,
	RedFormat,
	RepeatWrapping,
	RGFormat,
	type Texture,
	Vector2,
	type Vector3,
} from "three/webgpu";
import { float, mix, texture, uniform, vec2, vec3 } from "three/tsl";
import {
	buildCloudField,
	buildCloudShade,
	buildSunGrid,
	CLOUD_LAYER,
	type CloudCover,
	sampleField,
	slantOf,
	SUN_GRID,
} from "./cloud-field.ts";
import { WIND } from "./wind.ts";

/** Share of the sun's light that comes through the thickest cloud, and from around it. */
const LEFT = 0.13;
/**
 * What a cloud throws down in place of the sunlight that it takes, in the units of `DAYLIGHT`'s sun: light
 * of its own pale underside, and from the bright sides of those around it. It is as if it came from where
 * the sun is, which is near enough, and is cooler than the sun.
 */
const FROM_CLOUDS = [1.75, 1.95, 2.35] as const;
/** How far the sun can move, as a distance between unit vectors, before its shadows are worked out again. */
const MOVED = 0.01;

/** Metres east and north that the wind has carried the clouds after some seconds. */
export function driftAfter(seconds: number): [east: number, north: number] {
	return [WIND.east * WIND.speed * seconds, WIND.north * WIND.speed * seconds];
}

const turns = (metres: number) => {
	const part = (metres / CLOUD_LAYER.across) % 1;
	return part < 0 ? part + 1 : part;
};

/**
 * The clouds, as a picture that anything can look them up in: how thick they are, and how
 * much of the sun they take from a ray that enters their bases at a place. The sunlight
 * of `Daylight` reads it, so that they shade everything.
 */
export class CloudShade {
	/** Red is the thickness, and green what is lost of the sun. */
	readonly texture: Texture;
	/** How much sun gets to each place among them, as `buildSunGrid` has it. */
	readonly sunGrid: Data3DTexture;
	/** Shares of the field by which the scene's origin is from the field's: see `place`. */
	readonly #shift = uniform(new Vector2());
	readonly #slant = uniform(new Vector2());
	readonly #data: Uint8Array<ArrayBuffer>;
	readonly #sun = { x: 0, y: 0, z: 0 };
	#field = new Float32Array(CLOUD_LAYER.samples ** 2);
	#any = false;
	#cover: CloudCover = "clear";

	constructor() {
		const { samples } = CLOUD_LAYER;
		this.#data = new Uint8Array(samples * samples * 2);
		const made = new DataTexture(this.#data, samples, samples, RGFormat);
		made.wrapS = made.wrapT = RepeatWrapping;
		made.minFilter = made.magFilter = LinearFilter;
		made.needsUpdate = true;
		made.name = "clouds";
		this.texture = made;
		const { along, up } = SUN_GRID;
		const grid = new Data3DTexture(new Uint8Array(along * along * up), along, along, up);
		grid.format = RedFormat;
		grid.wrapS = grid.wrapT = RepeatWrapping;
		grid.minFilter = grid.magFilter = LinearFilter;
		grid.unpackAlignment = 1;
		grid.needsUpdate = true;
		this.sunGrid = grid;
	}

	get cover(): CloudCover {
		return this.#cover;
	}

	/** There are no clouds until this is called. */
	set cover(cover: CloudCover) {
		if (cover === this.#cover) return;
		this.#cover = cover;
		this.#field = buildCloudField(cover);
		this.#write();
	}

	/** Follows the sun, as a unit vector towards it. */
	setSun(towards: Vector3): void {
		this.#slant.value.set(...slantOf(towards));
		const { x, y, z } = this.#sun;
		if (Math.hypot(x - towards.x, y - towards.y, z - towards.z) < MOVED) return;
		Object.assign(this.#sun, { x: towards.x, y: towards.y, z: towards.z });
		if (this.#any) this.#write();
	}

	/** Puts the clouds where the wind has them after some seconds, for where the scene's origin is. */
	update(seconds: number, origin: { east: number; north: number }): void {
		this.shiftAt(seconds, origin.east, origin.north, this.#shift.value);
	}

	/** Shares of the field by which a place, in metres east and north, is from its corner at a time. */
	shiftAt(seconds: number, east: number, north: number, to = new Vector2()): Vector2 {
		const drift = driftAfter(seconds);
		return to.set(turns(east - drift[0]), turns(north - drift[1]));
	}

	/** Where in the picture a place in the scene is, by its x and z. */
	place(at: Node<"vec2">): Node<"vec2"> {
		return at.mul(vec2(1, -1)).div(CLOUD_LAYER.across).add(this.#shift);
	}

	/** Share of the sun's light that reaches a place in the scene beneath the clouds. */
	sunlight(at: Node<"vec3">): Node<"float"> {
		const up = float(CLOUD_LAYER.base).sub(at.y).max(0);
		const entry = this.place(at.xz).add(this.#slant.mul(up.div(CLOUD_LAYER.across)));
		return texture(this.texture, entry)
			.level(float(0))
			.g.mul(LEFT - 1)
			.add(1);
	}

	/** The sun's light where `clear` of it, as `sunlight` has it, gets past the clouds, and theirs in place of the rest. */
	beneath(sun: Node<"vec3">, clear: Node<"float">): Node<"vec3"> {
		return mix(vec3(...FROM_CLOUDS), sun, clear);
	}

	/** How deep in a cloud a place is, 0 to 1, by metres east, north and above datum. */
	insideAt(seconds: number, at: { easting: number; northing: number; height: number }): number {
		const [east, north] = driftAfter(seconds);
		const thick = sampleField(this.#field, at.easting - east, at.northing - north);
		const height = (at.height - CLOUD_LAYER.base) / CLOUD_LAYER.depth;
		const deep = Math.min(thick - 0.18 - height, height - 0.04) / 0.12;
		const t = Math.min(1, Math.max(0, deep));
		return t * t * (3 - 2 * t);
	}

	#write(): void {
		const field = this.#field;
		const slant = slantOf(this.#sun);
		const shade = buildCloudShade(field, slant);
		(this.sunGrid.image.data as Uint8Array).set(buildSunGrid(field, slant));
		this.sunGrid.needsUpdate = true;
		this.#any = this.#cover !== "clear";
		for (let n = 0; n < field.length; n++) {
			this.#data[n * 2] = Math.round(field[n]! * 255);
			this.#data[n * 2 + 1] = Math.round(shade[n]! * 255);
		}
		this.texture.needsUpdate = true;
	}

	dispose(): void {
		this.texture.dispose();
		this.sunGrid.dispose();
	}
}
