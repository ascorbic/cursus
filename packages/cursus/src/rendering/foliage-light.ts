import {
	MeshLambertNodeMaterial,
	type Node,
	type NodeBuilder,
	PhongLightingModel,
} from "three/webgpu";
import { diffuseColor, normalView, vec3 } from "three/tsl";
import { quickShadows } from "./shadow-filters.ts";

/** Share of the sun's light that leaves let through, which comes out yellower than what they throw back. */
const THROUGH = vec3(0.34, 0.33, 0.1);

/**
 * Light that has come by way of other leaves, as shares of that of the sky: there is most of it in
 * green. A bush has some, and a tree's crown, which is leaves all the way through, has more.
 */
const AMONG = { bush: vec3(1.45, 1.75, 1.1), tree: vec3(2.15, 2.75, 1.45) } as const;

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

	override setupLightingModel(): PhongLightingModel {
		return new FoliageLighting(AMONG[this.on]);
	}
}
