import {
	MeshLambertNodeMaterial,
	type Node,
	type NodeBuilder,
	PhongLightingModel,
} from "three/webgpu";
import { diffuseColor, mix, normalView, vec3 } from "three/tsl";
import { quickShadows } from "./shadow-filters.ts";

/** Share of the sun's light that leaves let through, which comes out yellower than what they throw back. */
const THROUGH = vec3(0.34, 0.33, 0.1);

/**
 * Light that has come by way of other leaves, as shares of that of the sky: there is most of it in
 * green. A bush has some, and a tree's crown, which is leaves all the way through, has more.
 */
const AMONG = { bush: vec3(1.75, 1.98, 1.32), tree: vec3(2.15, 2.75, 1.45) } as const;
/**
 * The same for the bark in there. It has as much of it, but far less of its colour: most of what gets
 * down to a trunk comes between the leaves, and off the brown floor.
 */
const ON_BARK = vec3(2.25, 2.05, 1.5);

interface DirectLight {
	lightDirection: Node<"vec3">;
	lightColor: Node<"vec3">;
	reflectedLight: { directDiffuse: Node<"vec3"> & { addAssign(value: Node<"vec3">): void } };
}

/** Light on leaves: as on any dull surface, and through them from behind. */
class FoliageLighting extends PhongLightingModel {
	readonly #among: Node<"vec3">;

	constructor(among: Node<"vec3">) {
		super(false);
		this.#among = among;
	}

	override direct(input: unknown): void {
		const { lightDirection, lightColor, reflectedLight } = input as DirectLight;
		const facing = normalView.dot(lightDirection);
		const light = vec3(facing.clamp()).add(THROUGH.mul(facing.negate().clamp()));
		reflectedLight.directDiffuse.addAssign(
			light.mul(lightColor).mul(diffuseColor.rgb).div(Math.PI),
		);
	}

	override indirect(builder: NodeBuilder): void {
		const { irradiance } = builder.context as { irradiance: { mulAssign(by: Node): void } };
		irradiance.mulAssign(this.#among);
		super.indirect(builder);
	}
}

/** A dull material that the sun also shines through. */
export class FoliageMaterial extends MeshLambertNodeMaterial {
	override contextNode = quickShadows();
	/** What its leaves are on. */
	on: keyof typeof AMONG = "bush";
	/** How far a pixel is bark and not a leaf, 0 to 1. */
	barkNode: Node<"float"> | undefined;

	override setupLightingModel(): PhongLightingModel {
		const among = AMONG[this.on];
		return new FoliageLighting(this.barkNode ? mix(among, ON_BARK, this.barkNode) : among);
	}
}
