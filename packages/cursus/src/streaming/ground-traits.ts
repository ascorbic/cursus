import type { GroundClass } from "../data/manifest.ts";
import { type OpenRange, openRangeAt } from "./open-range.ts";
import {
	classTraits,
	type Monuments,
	mownAt,
	NUMBERS,
	OPEN_TRAITS,
	type Traits,
	TRAITS,
	VERGE_REACH,
	VERGE_TRAITS,
	VERGED,
} from "./sward.ts";

/** A manifest's classes as `traitsAt` needs them: plain values, by class code. */
export interface TraitTable {
	/** `TRAITS.length` numbers to a code. */
	traits: Float32Array<ArrayBuffer>;
	/** 1 for chalk grassland, which may be open range. */
	down: Uint8Array<ArrayBuffer>;
	/** 1 for classes with a verge beside a sealed road. */
	verged: Uint8Array<ArrayBuffer>;
	sealed: Uint8Array<ArrayBuffer>;
}

export function traitTable(table: Readonly<Record<string, GroundClass>>): TraitTable {
	const made: TraitTable = {
		traits: new Float32Array(256 * TRAITS.length),
		down: new Uint8Array(256),
		verged: new Uint8Array(256),
		sealed: new Uint8Array(256),
	};
	for (const [key, entry] of Object.entries(table)) {
		const code = Number(key);
		const traits = classTraits(entry);
		made.traits.set(
			TRAITS.map((name) => traits[name]),
			code * TRAITS.length,
		);
		made.down[code] = Number(entry.name === "chalk_grassland");
		made.verged[code] = Number(VERGED.has(entry.name));
		made.sealed[code] = Number(entry.name === "tarmac");
	}
	return made;
}

/**
 * Traits of the ground of one class, given how far it is open range, whether a
 * sealed road is near, and how far it is mown around a monument.
 */
export function traitsAt(
	table: TraitTable,
	code: number,
	open: number,
	byRoad: boolean,
	mown: number,
): Traits<number> {
	if (mown > 0) {
		const { crop, ...kept } = traitsAt(table, code, 0, false, 0);
		const around = traitsAt(table, code, open, byRoad, 0);
		const mix = (name: keyof typeof kept, share: number) =>
			NUMBERS.mix(around[name], kept[name] * share, mown);
		return {
			rough: mix("rough", 0.3),
			chalky: mix("chalky", 1),
			flowers: mix("flowers", 0.5),
			crop,
		};
	}
	if (byRoad && table.verged[code]) return VERGE_TRAITS;
	const [rough, chalky, flowers, crop] = table.traits.subarray(code * TRAITS.length) as unknown as [
		number,
		number,
		number,
		number,
	];
	const own = { rough, chalky, flowers, crop };
	if (!table.down[code] || open === 0) return own;
	const more = (name: keyof Traits<number>) => own[name] + (OPEN_TRAITS[name] - own[name]) * open;
	return { rough: more("rough"), chalky: more("chalky"), flowers: more("flowers"), crop };
}

export interface TraitPictureInput {
	table: TraitTable;
	/** Class codes of a square, south row first, and their lattice position, in its own level's samples. */
	codes: Uint8Array<ArrayBuffer>;
	i: number;
	j: number;
	size: number;
	/** Lattice samples between its samples, and metres between lattice samples. */
	step: number;
	spacing: number;
	range: OpenRange | undefined;
	monuments: Monuments;
}

/** A picture of `TRAITS` for a square of ground, blended a little at the edges. Meant to run in a worker. */
export function buildTraitPicture(input: TraitPictureInput): Uint8Array<ArrayBuffer> {
	const { table, codes, i, j, size, step, spacing, range, monuments } = input;
	const look = Math.round(VERGE_REACH / (step * spacing));
	const near = new Uint8Array(size * size);
	for (let k = 0; k < codes.length; k++) {
		if (!table.sealed[codes[k]!]) continue;
		const [x, y] = [k % size, Math.floor(k / size)];
		for (let b = Math.max(0, y - look); b <= Math.min(size - 1, y + look); b++) {
			for (let a = Math.max(0, x - look); a <= Math.min(size - 1, x + look); a++) {
				if ((a - x) ** 2 + (b - y) ** 2 <= look * look) near[b * size + a] = 1;
			}
		}
	}
	const picture = new Uint8Array(size * size * TRAITS.length);
	for (let b = 0, k = 0; b < size; b++) {
		for (let a = 0; a < size; a++, k++) {
			const code = codes[k]!;
			const open = table.down[code] ? openRangeAt(range, (i + a) * step, (j + b) * step) : 0;
			const mown = mownAt(monuments, (i + a) * step * spacing, (j + b) * step * spacing);
			const traits = traitsAt(table, code, open, near[k] === 1, mown);
			for (const [n, name] of TRAITS.entries()) {
				picture[k * TRAITS.length + n] = Math.round(traits[name] * 255);
			}
		}
	}
	return picture;
}
