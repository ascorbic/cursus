import { backdropLayout } from "../data/backdrop.ts";
import { fetchBlob, type LoadOptions, type World } from "../data/world.ts";
import type { BackdropMeshData } from "./backdrop-mesh.ts";
import type { JobRunner } from "./job-runner.ts";

/** Loads the land beyond a world's edge, ready to draw, or `undefined` if the world has none. */
export async function loadBackdrop(
	world: World,
	jobs: JobRunner,
	options: LoadOptions = {},
): Promise<BackdropMeshData | undefined> {
	const { backdrop } = world.manifest;
	const layout = backdropLayout(world.manifest);
	if (!backdrop || !layout) return undefined;
	const [edge, land] = await Promise.all(
		[backdrop.edge, backdrop.land].map(({ hash }) =>
			fetchBlob(world, hash, backdrop.blobSuffix, options),
		),
	);
	return jobs.run("backdrop", { edge: edge!, land: land!, layout }, [edge!, land!]);
}
