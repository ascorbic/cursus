import type { ChunkedLayer, WorldManifestV1 } from "./manifest.ts";
import type { World } from "./world.ts";

export class ChunkDecodeError extends Error {
	override name = "ChunkDecodeError";
}

/**
 * Arithmetic on the chunks of a layer. Positions in a chunk are centimetres
 * from its south-west corner. They can be negative or beyond the far edge, as
 * a building is whole in every chunk that it is in.
 */
export class ChunkGrid {
	/** Side of a chunk in metres. */
	readonly size: number;
	readonly originE: number;
	readonly originN: number;

	constructor(layer: ChunkedLayer) {
		this.size = layer.chunkSize;
		this.originE = layer.originE;
		this.originN = layer.originN;
	}

	/** The chunk that holds a position. Chunks include their west and south edges. */
	chunkAt(easting: number, northing: number): { x: number; y: number } {
		return {
			x: Math.floor((easting - this.originE) / this.size),
			y: Math.floor((northing - this.originN) / this.size),
		};
	}

	/** Easting in metres of a position in a chunk. */
	toEasting(x: number, centimetres: number): number {
		return this.originE + x * this.size + centimetres / 100;
	}

	/** Northing in metres of a position in a chunk. */
	toNorthing(y: number, centimetres: number): number {
		return this.originN + y * this.size + centimetres / 100;
	}
}

/** The manifest of a world with every layer, or `undefined` if it has only terrain. */
export function fullManifest(world: World): WorldManifestV1 | undefined {
	return world.manifest.version === 1 ? world.manifest : undefined;
}
