import type { GroundClass } from "../data/manifest.ts";
import { type OpenRange, openRangeAt } from "./open-range.ts";
import { type Relief, reliefAt, type ReliefWindow } from "./relief.ts";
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
	/** 1 for what there is a verge beside: sealed ways, and water. */
	sealed: Uint8Array<ArrayBuffer>;
	/** `SHAPED.grass` for grassland whose growth goes by the shape of the ground (see `Relief`), and `SHAPED.sown` for what stops only at a bank. */
	shaped: Uint8Array<ArrayBuffer>;
}

export const SHAPED = { grass: 1, sown: 2 } as const;
const SHAPED_CLASSES: Readonly<Record<string, number>> = {
	chalk_grassland: SHAPED.grass,
	grassland: SHAPED.grass,
	rough_grassland: SHAPED.grass,
	scrub: SHAPED.grass,
	arable: SHAPED.sown,
	winter_cereal: SHAPED.sown,
	spring_cereal: SHAPED.sown,
	oilseed_rape: SHAPED.sown,
	temporary_grass: SHAPED.sown,
	built_up: SHAPED.sown,
};
/** What grows on a bank in the middle of a field. */
const BANK_TRAITS: Traits<number> = { rough: 0.95, chalky: 0.5, flowers: 0.3, crop: 0 };

export function traitTable(table: Readonly<Record<string, GroundClass>>): TraitTable {
	const made: TraitTable = {
		traits: new Float32Array(256 * TRAITS.length),
		down: new Uint8Array(256),
		verged: new Uint8Array(256),
		sealed: new Uint8Array(256),
		shaped: new Uint8Array(256),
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
		made.sealed[code] = Number(entry.name === "tarmac" || entry.name === "water");
		made.shaped[code] = SHAPED_CLASSES[entry.name] ?? 0;
	}
	return made;
}

/**
 * Traits of the ground of one class, given how far it is open range, whether a
 * sealed road is near, how far it is mown around a monument, and its shape.
 */
export function traitsAt(
	table: TraitTable,
	code: number,
	open: number,
	byRoad: boolean,
	mown: number,
	relief?: Relief,
): Traits<number> {
	if (relief && table.shaped[code] && !(byRoad && table.verged[code] && mown === 0)) {
		const flat = traitsAt(table, code, open, byRoad, mown);
		if (table.shaped[code] === SHAPED.sown) {
			const mix = (name: keyof Traits<number>) =>
				NUMBERS.mix(flat[name], BANK_TRAITS[name], relief.bank);
			return {
				rough: mix("rough"),
				chalky: mix("chalky"),
				flowers: mix("flowers"),
				crop: mix("crop"),
			};
		}
		return shaped(flat, relief, 1 - (1 - MOWN_RELIEF) * mown);
	}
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

/** How much of what the shape of the ground does is left where the turf is mown. */
const MOWN_RELIEF = 0.4;

/** Long grass on thin soil where the ground is a mound or a bank, and lush where it is a ditch. */
function shaped(flat: Traits<number>, relief: Relief, much: number): Traits<number> {
	const [mound, ditch] = [relief.mound * much, relief.ditch * much];
	if (mound === 0 && ditch === 0 && relief.heap === 0) return flat;
	const thin = Math.max(flat.chalky, NUMBERS.mix(flat.chalky, 0.4, mound));
	const rough = NUMBERS.mix(flat.rough, 0.95, Math.max(mound, ditch * 0.7));
	// Nettles and docks come up on earth that was tipped, and not the flowers of old turf.
	return {
		...flat,
		rough: NUMBERS.mix(Math.max(flat.rough, rough), 1, relief.heap),
		// A ditch is a little greener than what is around it, and no moat.
		chalky: NUMBERS.mix(thin * (1 - 0.6 * ditch), 0.12, relief.heap),
		flowers: flat.flowers * (1 - relief.heap),
	};
}

/** Metres between the places that `meeting` looks at, each way and twice. */
const MEETS = 2;
const OFFSETS = [-2, -1, 0, 1, 2] as const;

/**
 * Traits at a place where two sorts of grassland meet: the mean of those around it,
 * as one turns into the other over some metres, where the map has a ruled line.
 * Other ground is left out, as a field's edge or a road's is a real one. `undefined`
 * where there is nothing to blend. `own` gives the traits of a place that many
 * samples away, and `codeAt` its class, or 0 if that is not known.
 */
export function meeting(
	table: TraitTable,
	metres: number,
	codeAt: (a: number, b: number) => number,
	own: (a: number, b: number) => Traits<number>,
): Traits<number> | undefined {
	const code = codeAt(0, 0);
	if (table.shaped[code] !== SHAPED.grass) return undefined;
	const step = Math.max(1, Math.round(MEETS / metres));
	let meets = false;
	for (const b of OFFSETS) {
		for (const a of OFFSETS) {
			const other = codeAt(a * step, b * step);
			meets ||= other !== code && table.shaped[other] === SHAPED.grass;
		}
	}
	if (!meets) return undefined;
	const sum = { rough: 0, chalky: 0, flowers: 0, crop: 0 };
	let count = 0;
	for (const b of OFFSETS) {
		for (const a of OFFSETS) {
			if (table.shaped[codeAt(a * step, b * step)] !== SHAPED.grass) continue;
			const traits = own(a * step, b * step);
			count++;
			for (const name of TRAITS) sum[name] += traits[name];
		}
	}
	for (const name of TRAITS) sum[name] /= count;
	return sum;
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
	/** Heights of the same square, which has to be of `RELIEF_LEVEL`. Without them it is all level. */
	relief?: ReliefWindow | undefined;
}

/** A picture of `TRAITS` for a square of ground, blended a little at the edges. Meant to run in a worker. */
export function buildTraitPicture(input: TraitPictureInput): Uint8Array<ArrayBuffer> {
	const { table, codes, i, j, size, step, spacing, range, monuments, relief } = input;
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
	const plain = (a: number, b: number): Traits<number> => {
		const k = b * size + a;
		const code = codes[k]!;
		const open = table.down[code] ? openRangeAt(range, (i + a) * step, (j + b) * step) : 0;
		const mown = mownAt(monuments, (i + a) * step * spacing, (j + b) * step * spacing);
		const shape = relief && table.shaped[code] ? reliefAt(relief, a, b) : undefined;
		return traitsAt(table, code, open, near[k] === 1, mown, shape);
	};
	for (let b = 0, k = 0; b < size; b++) {
		for (let a = 0; a < size; a++, k++) {
			const codeAt = (x: number, y: number) =>
				a + x < 0 || b + y < 0 || a + x >= size || b + y >= size
					? 0
					: codes[(b + y) * size + a + x]!;
			const traits =
				meeting(table, step * spacing, codeAt, (x, y) => plain(a + x, b + y)) ?? plain(a, b);
			for (const [n, name] of TRAITS.entries()) {
				picture[k * TRAITS.length + n] = Math.round(traits[name] * 255);
			}
		}
	}
	return picture;
}
