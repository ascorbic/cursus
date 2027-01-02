import { type BeyondData, fetchBeyond } from "../data/land-beyond.ts";
import type { LoadOptions, World } from "../data/world.ts";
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
	const files = await fetchBeyond(world, options);
	if (!files) return undefined;
	const { edge, land, cover, lines } = files;
	return jobs.run("backdrop", files, [
		edge,
		land,
		...(cover ? [cover.near, cover.far] : []),
		...(lines ? [lines] : []),
	]);
}
