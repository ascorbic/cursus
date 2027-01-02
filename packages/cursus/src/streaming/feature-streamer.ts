import { fullManifest } from "../data/chunks.ts";
import type { Fetch, World } from "../data/world.ts";
import { ChunkLayer } from "./chunk-layer.ts";
import { DeckIndex } from "./deck-index.ts";
import { FeatureIndex } from "./feature-index.ts";
import type { JobRunner } from "./job-runner.ts";
import type { TreeChunkData, VectorChunkData } from "./jobs.ts";

export interface FeatureStreamerOptions {
	world: World;
	jobs: JobRunner;
	/** Metres around the viewer within which features are loaded. Default 3,000. */
	featureRadius?: number;
	/** Metres around the viewer within which trees are loaded. Default 2,500. */
	treeRadius?: number;
	/** Budget for features in bytes, going by the size of their JSON. Default 24 MiB. */
	featureBudget?: number;
	/** Budget for trees in bytes. Default 24 MiB, which is about 500,000 trees. */
	treeBudget?: number;
	/** Downloads running at once, for each of the two. Default 3. */
	concurrency?: number;
	fetch?: Fetch;
	/** Milliseconds on any steady clock. Defaults to `performance.now`. */
	now?: () => number;
}

/**
 * Keeps the features and trees around a viewer in memory. A world that has
 * only terrain has neither: see `hasFeatures`.
 */
export class FeatureStreamer {
	readonly world: World;
	readonly index: FeatureIndex;
	/** The decks in the chunks that are loaded. */
	readonly decks: DeckIndex;
	readonly vectors: ChunkLayer<VectorChunkData>;
	readonly trees: ChunkLayer<TreeChunkData>;

	constructor(options: FeatureStreamerOptions) {
		const { world, jobs, concurrency = 3 } = options;
		const manifest = fullManifest(world);
		if (!manifest) throw new Error("This world has only terrain");
		this.world = world;
		const shared = {
			world,
			concurrency,
			...(options.fetch && { fetch: options.fetch }),
			...(options.now && { now: options.now }),
		};
		this.vectors = new ChunkLayer<VectorChunkData>({
			...shared,
			layer: manifest.vectors,
			radius: options.featureRadius ?? 3000,
			memoryBudget: options.featureBudget ?? 24 * 2 ** 20,
			decode: (buffer) => {
				const { chunkSize } = manifest.vectors;
				const { spacing, scale, offset } = world.grid;
				return jobs.run("vectors", { buffer, chunkSize, lattice: { spacing, scale, offset } }, [
					buffer,
				]);
			},
			size: (_, downloaded) => downloaded,
			onLoad: ({ x, y, data }) => {
				this.index.add(x, y, data!.records);
				this.decks.add(x, y, data!.records);
			},
			onUnload: ({ x, y, data }) => {
				this.index.remove(x, y, data!.records);
				this.decks.remove(data!.records);
			},
		});
		this.trees = new ChunkLayer<TreeChunkData>({
			...shared,
			layer: manifest.trees,
			radius: options.treeRadius ?? 2500,
			memoryBudget: options.treeBudget ?? 24 * 2 ** 20,
			decode: (buffer) => jobs.run("trees", { buffer, kinds: manifest.trees.kinds }, [buffer]),
			// The records by column, and the copy of them that is drawn.
			size: ({ trees }) => trees.count * (16 + 32),
		});
		this.index = new FeatureIndex(this.vectors.grid);
		this.decks = new DeckIndex(this.vectors.grid, world.grid);
	}

	/** Call in every frame, with the position of the viewer. */
	update(easting: number, northing: number): void {
		this.vectors.update(easting, northing);
		this.trees.update(easting, northing);
	}

	dispose(): void {
		this.vectors.dispose();
		this.trees.dispose();
	}
}

/** Whether a world has features and trees, and not only terrain. */
export function hasFeatures(world: World): boolean {
	return fullManifest(world) !== undefined;
}
