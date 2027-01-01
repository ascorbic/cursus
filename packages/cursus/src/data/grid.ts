import type { HeightEncoding, WorldManifest } from "./manifest.ts";

const TILE_AXIS = 2 ** 21;

/** A number that identifies a tile, for use as a map key. */
export function tileId(level: number, x: number, y: number): number {
	return (level * TILE_AXIS + x) * TILE_AXIS + y;
}

/**
 * Arithmetic on the sample lattice and its tiles. `i` counts samples eastwards
 * and `j` northwards; positions between samples are fractional `i` and `j`.
 */
export class TerrainGrid {
	readonly originE: number;
	readonly originN: number;
	readonly spacing: number;
	readonly width: number;
	readonly height: number;
	/** Sample intervals across a tile. */
	readonly intervals: number;
	readonly apron: number;
	readonly levels: number;
	readonly encoding: HeightEncoding;
	readonly scale: number;
	readonly offset: number;
	readonly noData: number;
	/** Samples per row in a tile file, including the apron. */
	readonly stride: number;
	/** Uncompressed size of a tile file in bytes. */
	readonly tileBytes: number;

	constructor(manifest: WorldManifest) {
		const { lattice, heights } = manifest;
		this.originE = lattice.originE;
		this.originN = lattice.originN;
		this.spacing = lattice.spacing;
		this.width = lattice.width;
		this.height = lattice.height;
		this.intervals = heights.tileIntervals;
		this.apron = heights.apron;
		this.levels = heights.levels;
		this.encoding = heights.encoding;
		this.scale = heights.scale;
		this.offset = heights.offset;
		this.noData = heights.noData;
		this.stride = this.intervals + 1 + 2 * this.apron;
		this.tileBytes = this.stride * this.stride * 2;
	}

	/** Lattice index, usually fractional, of an easting. */
	toI(easting: number): number {
		return (easting - this.originE) / this.spacing;
	}

	/** Lattice index, usually fractional, of a northing. */
	toJ(northing: number): number {
		return (northing - this.originN) / this.spacing;
	}

	toEasting(i: number): number {
		return this.originE + i * this.spacing;
	}

	toNorthing(j: number): number {
		return this.originN + j * this.spacing;
	}

	/** Lattice samples between neighbouring samples of a level. */
	step(level: number): number {
		return 2 ** level;
	}

	/** Lattice samples spanned by one side of a tile. */
	span(level: number): number {
		return this.intervals * 2 ** level;
	}

	/** Tile coordinate along one axis of the tile whose cells contain an index. */
	tileAt(level: number, index: number): number {
		return Math.floor(index / this.span(level));
	}

	/** Position in a tile file of sample `(a, b)`, where `-apron <= a, b <= intervals + apron`. */
	sampleIndex(a: number, b: number): number {
		return (b + this.apron) * this.stride + a + this.apron;
	}

	/** Height in metres of an encoded value, which must not be the no-data value. */
	decode(value: number): number {
		return this.offset + value * this.scale;
	}
}
