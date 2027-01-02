import type { WorldPosition } from "@ascorbic/cursus/physics";
import {
	type Feature,
	type FeatureStreamer,
	type Pick,
	pickFeature,
	type TileStreamer,
} from "@ascorbic/cursus/streaming";
import { type PerspectiveCamera, Vector3 } from "three/webgpu";
import { describeBarrier, describeFeature, describeKind, describeUse } from "./describe.ts";

function line(text: string, className?: string): HTMLElement {
	const element = document.createElement("div");
	element.textContent = text;
	if (className) element.className = className;
	return element;
}

/** Pointing at features, to see what they are. */
export class Explorer {
	readonly #features: FeatureStreamer;
	readonly #streamer: TileStreamer;
	readonly #info: HTMLElement;
	readonly #direction = new Vector3();
	#shown: string | undefined;

	/** `info` is the element that says what is pointed at. */
	constructor(features: FeatureStreamer, streamer: TileStreamer, info: HTMLElement) {
		this.#features = features;
		this.#streamer = streamer;
		this.#info = info;
	}

	/** Shows what is at a place on the screen, from -1 to 1 rightwards and upwards. */
	point(camera: PerspectiveCamera, eye: WorldPosition, x: number, y: number): Pick | undefined {
		const {
			x: east,
			y: up,
			z: south,
		} = this.#direction.set(x, y, 0.5).unproject(camera).sub(camera.position).normalize();
		const pick = pickFeature(
			this.#features,
			{ ...eye, east, up, north: -south },
			{ groundAt: (easting, northing) => this.#streamer.surfaceAt(easting, northing) },
		);
		this.#show(pick?.feature);
		return pick;
	}

	/** Puts away what was pointed at. */
	clear(): void {
		this.#show(undefined);
	}

	#show(feature: Feature | undefined): void {
		if (feature?.id === this.#shown) return;
		this.#shown = feature?.id;
		const info = this.#info;
		info.hidden = !feature;
		if (!feature) return;
		info.replaceChildren(
			line(describeFeature(feature), "name"),
			line(describeKind(feature)),
			...describeUse(feature).map((text) => line(text)),
			...describeBarrier(feature).map((text) => line(text)),
			line(feature.id, "id"),
		);
	}
}
