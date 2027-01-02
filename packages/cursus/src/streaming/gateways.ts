import type { ThingRecord } from "../data/vectors.ts";
import type { ChunkLayer } from "./chunk-layer.ts";
import type { VectorChunkData } from "./jobs.ts";
import { smoothScatter } from "./scatter.ts";

/** What feet and hooves wear the ground bare in front of and behind: metres along it, beyond half its width, and across. */
const WORN: Readonly<Record<string, { beside: number; across: number }>> = {
	gate: { beside: -0.1, across: 2.3 },
	kissing_gate: { beside: 0.1, across: 1.9 },
	stile: { beside: -0.1, across: 1.3 },
	bench: { beside: 0, across: 0.9 },
	picnic_table: { beside: 0.5, across: 1.2 },
	board: { beside: 0, across: 1 },
};
/** Centimetres along those that do not say how wide they are. */
const USUAL: Readonly<Record<string, number>> = { bench: 150, picnic_table: 180, board: 100 };

/** Worn places as plain numbers, in metres from a corner: east, north, which way each lies, then half its length and width. */
export type WornPlaces = Float32Array<ArrayBuffer>;
const NUMBERS = 6;

/** The ground that is worn around gates, stiles and seats in a square. */
export function wornAround(
	{ loaded, grid }: Pick<ChunkLayer<VectorChunkData>, "loaded" | "grid">,
	west: number,
	south: number,
	size: number,
): WornPlaces | undefined {
	const found: number[] = [];
	for (const { x, y, data } of loaded) {
		const [east, north] = [grid.toEasting(x, 0) - west, grid.toNorthing(y, 0) - south];
		if (east > size || north > size || east + grid.size < 0 || north + grid.size < 0) continue;
		for (const thing of data!.records.things) {
			const place = wornBy(thing);
			if (!place) continue;
			const [a, b] = [east + thing.e / 100, north + thing.n / 100];
			if (a < -5 || b < -5 || a > size + 5 || b > size + 5) continue;
			found.push(a, b, ...place);
		}
	}
	return found.length > 0 ? new Float32Array(found) : undefined;
}

function wornBy({ class: name, facing, attrs }: ThingRecord): number[] | undefined {
	const worn = WORN[name];
	// What is on a road has the surface of the road.
	if (!worn || facing === null || attrs.through === "road") return undefined;
	const width = typeof attrs.width === "number" ? attrs.width : (USUAL[name] ?? 120);
	// A bench looks along its facing, and a gate lies along it.
	const turn = ((name in USUAL ? facing + 900 : facing) * Math.PI) / 1800;
	return [Math.sin(turn), Math.cos(turn), width / 200 + worn.beside, worn.across];
}

/**
 * Gives worn places the class of a trodden path, and notes them in `bare`, where nothing
 * grows. Only grass wears: what is hard already stays as it is. Gives back the classes, in a copy if any changed.
 */
export function wearGround(
	codes: Uint8Array<ArrayBuffer>,
	places: WornPlaces | undefined,
	{
		size,
		spacing,
		path,
		grows,
	}: {
		size: number;
		spacing: number;
		/** The code of a trodden path, and whether each code is one that wears. */
		path: number;
		grows: (code: number) => boolean;
	},
	bare: Float32Array,
): Uint8Array<ArrayBuffer> {
	if (!places) return codes;
	const worn = codes.slice();
	for (let at = 0; at < places.length; at += NUMBERS) {
		const [x, y, sine, cosine, long, wide] = places.subarray(at, at + NUMBERS) as unknown as [
			number,
			number,
			number,
			number,
			number,
			number,
		];
		const reach = Math.hypot(long, wide) + 1;
		const first = (from: number) => Math.max(0, Math.ceil((from - reach) / spacing));
		const last = (from: number) => Math.min(size - 1, Math.floor((from + reach) / spacing));
		for (let b = first(y); b <= last(y); b++) {
			for (let a = first(x); a <= last(x); a++) {
				const [dx, dy] = [a * spacing - x, b * spacing - y];
				const along = Math.abs(dx * sine + dy * cosine) / Math.max(long, 0.3);
				const across = Math.abs(dx * cosine - dy * sine) / wide;
				// A ragged oval.
				const ragged =
					0.3 * (smoothScatter(dx / 1.3 + sine * 50, dy / 1.3 + cosine * 50, 880) - 0.5);
				const k = b * size + a;
				if (Math.hypot(along, across) + ragged > 1.05 || !grows(codes[k]!)) continue;
				worn[k] = path;
				bare[k] = 1;
			}
		}
	}
	return worn;
}
