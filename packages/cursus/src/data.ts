export {
	type Backdrop,
	BACKDROP_SIDES,
	type BackdropLayout,
	backdropLayout,
	type BackdropSide,
	backdropStops,
	decodeBackdrop,
} from "./data/backdrop.ts";
export {
	type BeyondData,
	type BeyondLine,
	type CoverGrid,
	LandBeyond,
	loadLandBeyond,
} from "./data/land-beyond.ts";
export { ChunkDecodeError, ChunkGrid } from "./data/chunks.ts";
export { ClassTile, decodeClasses, loadClassTile } from "./data/classes.ts";
export { Deck, type DeckPoint } from "./data/deck.ts";
export { gridReference } from "./data/grid-reference.ts";
export { TerrainGrid, tileId } from "./data/grid.ts";
export { heightAt, type TileSource } from "./data/heights.ts";
export {
	type BackdropGrid,
	type BackdropLayer,
	type ChunkedLayer,
	type GroundClass,
	type HeightEncoding,
	ManifestError,
	parseManifest,
	parseTileKey,
	type TreeKind,
	type TreeKinds,
	type WorldManifest,
	type WorldManifestV0,
	type WorldManifestV1,
} from "./data/manifest.ts";
export { loadGazetteer, loadPlaces, type Place, type PlaceArea } from "./data/places.ts";
export {
	decodeSamples,
	type DecodedSamples,
	HeightTile,
	TileDecodeError,
	tileLayout,
	type TileLayout,
} from "./data/tile.ts";
export { decodeTrees, loadTreeChunk, TREE_TYPES, TreeChunk, type TreeType } from "./data/trees.ts";
export {
	type BarrierRecord,
	type BlockRecord,
	type BuildingRecord,
	type Confidence,
	type DeckRecord,
	decodeVectors,
	type HeightSource,
	type Listing,
	loadRedirects,
	loadVectorChunk,
	type Polygon,
	type Redirect,
	type RoofForm,
	type RoofRecord,
	type SiteRecord,
	type ThingRecord,
	type WireRecord,
	type VectorChunk,
	type VectorRecord,
	type WaterRecord,
	type WayRecord,
} from "./data/vectors.ts";
export {
	type Fetch,
	fetchBlob,
	fetchTileBytes,
	loadTile,
	type LoadOptions,
	loadWorld,
	type LoadWorldOptions,
	type TileAddress,
	World,
	type WorldBounds,
} from "./data/world.ts";
