import type { HeightEncoding, WorldManifest } from "./manifest.ts";
import { readSamples } from "./tile.ts";

/** A side of a world. Its heights are in order of easting, or of northing. */
export interface BackdropSide {
	name: "south" | "north" | "west" | "east";
	/** Whether it runs from south to north, not from west to east. */
	upright: boolean;
	/** Whether it is at the far end of the other axis. */
	far: boolean;
}

/** The sides in the order that each row of a file has them. */
export const BACKDROP_SIDES: readonly BackdropSide[] = [
	{ name: "south", upright: false, far: false },
	{ name: "north", upright: false, far: true },
	{ name: "west", upright: true, far: false },
	{ name: "east", upright: true, far: true },
];

interface HeightLayout {
	spacing: number;
	scale: number;
	offset: number;
}

/** What is needed to decode a backdrop, as plain values that can be sent to a worker. */
export interface BackdropLayout {
	encoding: HeightEncoding;
	/** Metres from the lattice's first sample to that of the world's edge, eastwards and northwards. */
	west: number;
	south: number;
	/** Metres from the first to the last sample of the edge. */
	width: number;
	height: number;
	edge: HeightLayout;
	land: HeightLayout & { rows: readonly number[] };
}

/** A decoded backdrop. Heights are in metres, in rows that go along each side in turn. */
export interface Backdrop {
	layout: BackdropLayout;
	edge: Float32Array<ArrayBuffer>;
	/** One row for each of `layout.land.rows`, innermost first. */
	land: Float32Array<ArrayBuffer>;
}

/** The layout of a world's backdrop, or `undefined` if it has none. */
export function backdropLayout({
	lattice,
	backdrop,
}: Pick<WorldManifest, "lattice" | "backdrop">): BackdropLayout | undefined {
	if (!backdrop) return undefined;
	const { encoding, edge, land } = backdrop;
	const whole = { west: 0, south: 0, width: lattice.width - 1, height: lattice.height - 1 };
	const { west, south, width, height } = backdrop.frame ?? whole;
	return {
		encoding,
		west: west * lattice.spacing,
		south: south * lattice.spacing,
		width: width * lattice.spacing,
		height: height * lattice.spacing,
		edge: { spacing: edge.spacing, scale: edge.scale, offset: edge.offset },
		land: { spacing: land.spacing, scale: land.scale, offset: land.offset, rows: land.rows },
	};
}

/** Positions of heights along a side: every multiple of the spacing, and then its end. */
export function backdropStops(length: number, spacing: number): number[] {
	const count = Math.ceil(length / spacing) + 1;
	return Array.from({ length: count }, (_, k) => Math.min(k * spacing, length));
}

/** Decodes the uncompressed bytes of a backdrop's two files. Takes ownership of them. */
export function decodeBackdrop(
	edge: ArrayBuffer,
	land: ArrayBuffer,
	layout: BackdropLayout,
): Backdrop {
	const read = (buffer: ArrayBuffer, { spacing, scale, offset }: HeightLayout, rows: number) => {
		let columns = 0;
		for (const { upright } of BACKDROP_SIDES) {
			columns += Math.ceil((upright ? layout.height : layout.width) / spacing) + 1;
		}
		const samples = readSamples(buffer, layout.encoding, columns, rows);
		return Float32Array.from(samples, (value) => offset + value * scale);
	};
	return {
		layout,
		edge: read(edge, layout.edge, 1),
		land: read(land, layout.land, layout.land.rows.length),
	};
}
