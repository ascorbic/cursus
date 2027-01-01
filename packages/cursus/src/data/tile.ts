import type { TerrainGrid } from "./grid.ts";
import type { HeightEncoding } from "./manifest.ts";

export class TileDecodeError extends Error {
	override name = "TileDecodeError";
}

/** What is needed to decode tile bytes, as plain values that can be sent to a worker. */
export interface TileLayout {
	intervals: number;
	apron: number;
	encoding: HeightEncoding;
	scale: number;
	offset: number;
	noData: number;
}

export function tileLayout(grid: TerrainGrid): TileLayout {
	return {
		intervals: grid.intervals,
		apron: grid.apron,
		encoding: grid.encoding,
		scale: grid.scale,
		offset: grid.offset,
		noData: grid.noData,
	};
}

export interface DecodedSamples {
	/** Encoded heights for the whole file, apron included, south row first. */
	samples: Uint16Array<ArrayBuffer>;
	/** Lowest and highest height in metres, apron excluded; 0 when there is no data. */
	min: number;
	max: number;
	/** Whether any sample, apron excluded, has no data. */
	hasNoData: boolean;
}

const littleEndianHost = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Arranges the uncompressed bytes of a file as rows of samples, south or
 * innermost row first. Takes ownership of `buffer`.
 */
export function readSamples(
	buffer: ArrayBuffer,
	encoding: HeightEncoding,
	columns: number,
	rows: number,
): Uint16Array<ArrayBuffer> {
	const expected = columns * rows * 2;
	if (buffer.byteLength !== expected) {
		throw new TileDecodeError(
			`The file should hold ${expected} bytes but has ${buffer.byteLength}. ` +
				`If it is smaller, the server may be missing the "Content-Encoding: br" header.`,
		);
	}
	return encoding === "uint16-le" ? readPlain(buffer) : readDeltaPlanes(buffer, columns, rows);
}

/** Reads samples stored as they are, in place. */
function readPlain(buffer: ArrayBuffer): Uint16Array<ArrayBuffer> {
	const samples = new Uint16Array(buffer);
	if (!littleEndianHost) {
		const view = new DataView(buffer);
		for (let k = 0; k < samples.length; k++) samples[k] = view.getUint16(k * 2, true);
	}
	return samples;
}

/**
 * Undoes `uint16-delta-planes`: every low byte, then every high byte, of each
 * sample's difference from its neighbours, plus 128. Storing into the array
 * wraps to 16 bits, as the format requires.
 */
function readDeltaPlanes(
	buffer: ArrayBuffer,
	stride: number,
	rows: number,
): Uint16Array<ArrayBuffer> {
	const bytes = new Uint8Array(buffer);
	const count = stride * rows;
	const samples = new Uint16Array(count);
	for (let b = 0, k = 0; b < rows; b++) {
		let sum = 0;
		for (let a = 0; a < stride; a++, k++) {
			sum += (bytes[k]! | (bytes[k + count]! << 8)) - 128;
			samples[k] = b > 0 ? samples[k - stride]! + sum : sum;
		}
	}
	return samples;
}

/** Decodes the uncompressed bytes of a tile file. Takes ownership of `buffer`. */
export function decodeSamples(buffer: ArrayBuffer, layout: TileLayout): DecodedSamples {
	const { intervals, apron, encoding, noData } = layout;
	const stride = intervals + 1 + 2 * apron;
	const samples = readSamples(buffer, encoding, stride, stride);
	let low = 65536;
	let high = -1;
	let hasNoData = false;
	for (let b = 0; b <= intervals; b++) {
		let k = (b + apron) * stride + apron;
		for (let a = 0; a <= intervals; a++, k++) {
			const value = samples[k]!;
			if (value === noData) {
				hasNoData = true;
				continue;
			}
			if (value < low) low = value;
			if (value > high) high = value;
		}
	}
	const empty = high < 0;
	return {
		samples,
		min: empty ? 0 : layout.offset + low * layout.scale,
		max: empty ? 0 : layout.offset + high * layout.scale,
		hasNoData,
	};
}

/** One decoded height tile. */
export class HeightTile {
	readonly grid: TerrainGrid;
	readonly level: number;
	readonly x: number;
	readonly y: number;
	readonly samples: Uint16Array<ArrayBuffer>;
	readonly min: number;
	readonly max: number;
	readonly hasNoData: boolean;

	constructor(grid: TerrainGrid, level: number, x: number, y: number, decoded: DecodedSamples) {
		this.grid = grid;
		this.level = level;
		this.x = x;
		this.y = y;
		this.samples = decoded.samples;
		this.min = decoded.min;
		this.max = decoded.max;
		this.hasNoData = decoded.hasNoData;
	}

	/** Height in metres of sample `(a, b)`, or `undefined` where there is no data. */
	heightAt(a: number, b: number): number | undefined {
		const value = this.samples[this.grid.sampleIndex(a, b)];
		return value === undefined || value === this.grid.noData ? undefined : this.grid.decode(value);
	}

	/** Whether all four corners of the cell north-east of sample `(a, b)` have data. */
	hasCell(a: number, b: number): boolean {
		if (a < 0 || b < 0 || a >= this.grid.intervals || b >= this.grid.intervals) return false;
		if (!this.hasNoData) return true;
		const { samples, grid } = this;
		const k = grid.sampleIndex(a, b);
		return (
			samples[k] !== grid.noData &&
			samples[k + 1] !== grid.noData &&
			samples[k + grid.stride] !== grid.noData &&
			samples[k + grid.stride + 1] !== grid.noData
		);
	}

	/**
	 * Height of the tile's surface at a fractional position in samples, or
	 * `undefined` outside the cells that have data.
	 */
	surfaceAt(a: number, b: number): number | undefined {
		const a0 = Math.floor(a);
		const b0 = Math.floor(b);
		return this.surfaceInCell(a0, b0, a - a0, b - b0);
	}

	/**
	 * Height within the cell north-east of sample `(a0, b0)`, for `u` and `v`
	 * from 0 to 1. Each cell is two triangles split from its south-west to its
	 * north-east corner, which is the surface that is drawn and collided with.
	 */
	surfaceInCell(a0: number, b0: number, u: number, v: number): number | undefined {
		if (!this.hasCell(a0, b0)) return undefined;
		const { samples, grid } = this;
		const k = grid.sampleIndex(a0, b0);
		const sw = samples[k]!;
		const ne = samples[k + grid.stride + 1]!;
		if (u >= v) {
			const se = samples[k + 1]!;
			return grid.decode(sw + u * (se - sw) + v * (ne - se));
		}
		const nw = samples[k + grid.stride]!;
		return grid.decode(sw + v * (nw - sw) + u * (ne - nw));
	}
}
