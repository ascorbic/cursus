import type { DepthTexture, Node, NodeBuilder } from "three/webgpu";
import { context, Fn, texture, textureSize, vec2 } from "three/tsl";

interface FilterInput {
	depthTexture: DepthTexture;
	shadowCoord: Node<"vec3">;
}

type Filter = (input: FilterInput) => Node<"float">;

/** How much of the sun is seen from around a place. The GPU blends between the four nearest pixels. */
function lit({ depthTexture, shadowCoord }: FilterInput, offset?: Node<"vec2">): Node<"float"> {
	const at = offset ? shadowCoord.xy.add(offset) : shadowCoord.xy;
	const seen = texture(depthTexture, at) as unknown as {
		compare(depth: Node<"float">): Node<"float">;
	};
	return seen.compare(shadowCoord.z);
}

/**
 * Four looks, at places that are the same for every pixel, which together have smooth
 * edges some three pixels of the map wide. They are a pixel apart, so that what the GPU
 * blends for each meets that of the next: any further, and a spot of light one pixel wide
 * between leaves would come out as four. Moving the places about at random would give
 * softer edges for as much work, but with a grain in them.
 */
export const softEdges = Fn((input: unknown) => {
	const from = input as FilterInput;
	const pixel = vec2(1).div(vec2(textureSize(texture(from.depthTexture), 0) as never));
	const corner = (x: number, y: number) => lit(from, pixel.mul(vec2(x, y)));
	return corner(-0.5, -0.5)
		.add(corner(0.5, -0.5))
		.add(corner(0.5, 0.5))
		.add(corner(-0.5, 0.5))
		.div(4);
}) as unknown as Filter;

/** One look, for leaves and grass: there are many of them on top of each other, and no edge can be made out. */
const oneLook = Fn((input: unknown) => lit(input as FilterInput)) as unknown as Filter;

/** For the `contextNode` of a material whose shadows need not have smooth edges. */
export const quickShadows = (more: { invariant?: boolean } = {}) =>
	context({ shadowFilter: oneLook, small: true, ...more });

/** Whether what is being built is for a material with `quickShadows`. */
export const isSmall = (builder: NodeBuilder | null | undefined): boolean =>
	(builder?.context as { small?: boolean } | undefined)?.small === true;
