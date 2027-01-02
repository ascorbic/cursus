export { type BackdropData, loadBackdrop } from "./streaming/backdrop.ts";
export {
	type BackdropMeshData,
	type BackdropSideMesh,
	buildBackdropMesh,
} from "./streaming/backdrop-mesh.ts";
export { ChunkLayer, type ChunkLayerOptions, type LayerChunk } from "./streaming/chunk-layer.ts";
export {
	COVER_RULES,
	type CoverRule,
	type CoverTable,
	coverTable,
	type FlowerRule,
	type Plant,
	PLANTS,
} from "./streaming/cover-rules.ts";
export {
	type CoverPatch,
	CoverStreamer,
	type CoverStreamerOptions,
} from "./streaming/cover-streamer.ts";
export { DeckIndex } from "./streaming/deck-index.ts";
export { buildDeckMesh, type DeckMeshData } from "./streaming/deck-mesh.ts";
export {
	type Feature,
	FeatureIndex,
	type FeatureKind,
	type Placed,
	type WayLine,
} from "./streaming/feature-index.ts";
export {
	FeatureStreamer,
	type FeatureStreamerOptions,
	hasFeatures,
} from "./streaming/feature-streamer.ts";
export { FrameBudget } from "./streaming/frame-budget.ts";
export {
	buildGroundColours,
	type GroundInput,
	type GroundPalette,
	PALETTE_FLOATS,
} from "./streaming/ground-colours.ts";
export {
	InlineJobRunner,
	type JobRunner,
	WorkerJobRunner,
	type WorkerJobRunnerOptions,
} from "./streaming/job-runner.ts";
export type {
	TerrainJobName,
	TerrainJobs,
	TreeChunkData,
	VectorChunkData,
} from "./streaming/jobs.ts";
export { MemoryPool, type MemoryPoolOptions } from "./streaming/memory-pool.ts";
export {
	featureOnGround,
	type Pick,
	pickFeature,
	type PickOptions,
	type Ray,
} from "./streaming/pick.ts";
export { describeThing } from "./rendering/things/index.ts";
export { RequestQueue, type RequestQueueOptions } from "./streaming/request-queue.ts";
export { buildSoftStones, type SoftStoneData, type StoneForm } from "./streaming/soft-stones.ts";
export { buildSolidMesh, extrudeSolid, type SolidMeshData } from "./streaming/solid-mesh.ts";
export type { StoneFoot } from "./streaming/stone-contact.ts";
export {
	buildTerrainMesh,
	gridIndex,
	NO_MORPH,
	type TerrainMeshData,
	type TerrainMeshInput,
} from "./streaming/terrain-mesh.ts";
export {
	type StreamerStats,
	type TileEntry,
	TileStreamer,
	type TileStreamerOptions,
} from "./streaming/tile-streamer.ts";
export {
	buildTreeInstances,
	type TreeInstances,
	treeShape,
	type TreeShape,
} from "./streaming/tree-instances.ts";
