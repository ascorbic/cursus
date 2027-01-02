import { backdropLayout } from "../data/backdrop.ts";
import type { BeyondData } from "../data/land-beyond.ts";
import { fetchBlob, type LoadOptions, type World } from "../data/world.ts";
import type { BackdropMeshData } from "./backdrop-mesh.ts";
import type { JobRunner } from "./job-runner.ts";

/** What `loadBackdrop` gives: the land beyond a world's edge, and the same ready to draw. */
export interface BackdropData extends BackdropMeshData {
	beyond: BeyondData;
}

/** Loads the land beyond a world's edge, or `undefined` if the world has none. */
export async function loadBackdrop(
	world: World,
	jobs: JobRunner,
	options: LoadOptions = {},
): Promise<BackdropData | undefined> {
	const { backdrop } = world.manifest;
	const layout = backdropLayout(world.manifest);
	if (!backdrop || !layout) return undefined;
	const { edge, land, ground, lines } = backdrop;
	const files = [
		fetchBlob(world, edge.hash, backdrop.blobSuffix, options),
		fetchBlob(world, land.hash, backdrop.blobSuffix, options),
		...(ground
			? [ground.near, ground.far].map(({ hash }) =>
					fetchBlob(world, hash, ground.blobSuffix, options),
				)
			: []),
		...(lines ? [fetchBlob(world, lines.hash, lines.blobSuffix, options)] : []),
	];
	const buffers = await Promise.all(files);
	const [first, second, ...rest] = buffers;
	const [near, far] = ground ? rest : [];
	const cover = ground && near && far && { near, far, grids: ground };
	return jobs.run(
		"backdrop",
		{
			edge: first!,
			land: second!,
			layout,
			...(cover && { cover }),
			...(lines && { lines: buffers.at(-1)! }),
		},
		buffers,
	);
}
