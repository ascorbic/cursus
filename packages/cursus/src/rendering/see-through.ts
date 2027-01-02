import {
	CustomBlending,
	type MeshLambertNodeMaterial,
	type Node,
	OneFactor,
	OneMinusSrcAlphaFactor,
	SrcAlphaFactor,
	ZeroFactor,
} from "three/webgpu";

/**
 * Has a material mix with what is behind it, which three.js then draws after everything solid,
 * the sky too. The alpha of the picture stays 1: see `DRAW_ORDER`.
 */
export function seeThrough(material: MeshLambertNodeMaterial, strength: Node<"float">): void {
	material.transparent = true;
	material.forceSinglePass = true;
	material.opacityNode = strength;
	material.blending = CustomBlending;
	material.blendSrc = SrcAlphaFactor;
	material.blendDst = OneMinusSrcAlphaFactor;
	material.blendSrcAlpha = ZeroFactor;
	material.blendDstAlpha = OneFactor;
}
