import { buildCanopy, buildLeafLight, buildWoods } from "./canopy.ts";
import { buildSurfaces, type Setting, type SurfaceInput } from "./ground-cover.ts";
import { buildRoadField, FAR } from "./road-field.ts";
import { buildLines, packStrokes, STROKE_PICTURE } from "./road-lines.ts";
import { type Monuments, mownAt, NUMBERS, VERGE_REACH } from "./sward.ts";
import { joinRoads, type RoadInput } from "./roads.ts";

export interface GroundSurfaceInput extends Omit<SurfaceInput, "roads" | "canopy" | "verge"> {
	/** Metres between samples. */
	spacing: number;
	/** Roads on and around the square, from its south-west sample, if the world has any features. */
	ways?: RoadInput | undefined;
	/** For each class code, what it is, as one of `SORT`, or 0. */
	sorts: Uint8Array<ArrayBuffer>;
	/** For each class code, 1 if it has a verge beside a road. */
	verged: Uint8Array<ArrayBuffer>;
	/** Stones within `MOWN` of the square, in metres from its south-west sample. */
	monuments: Monuments;
}

/** What the ground near the viewer is made of, for its material and for what grows on it. */
export interface GroundSurfaces {
	/** From `buildSurfaces`. */
	pictures: Uint8Array<ArrayBuffer>;
	/** From `packStrokes`. */
	strokes: Float32Array<ArrayBuffer>;
	setting: Setting;
}

/** What `GroundSurfaceInput.sorts` says of a class. */
export const SORT = { sealed: 1, builtUp: 2, woodland: 3 } as const;

/** Works out everything about a square of ground that is drawn close up. Meant to run in a worker. */
export function buildGroundSurfaces(input: GroundSurfaceInput): GroundSurfaces {
	const { codes, size, spacing, ways, sorts, crowns, verged, monuments } = input;
	const closed = crowns?.length ? buildCanopy(crowns, size) : undefined;
	const woods = closed
		? buildWoods(closed, size, spacing, (k) => sorts[codes[k]!] === SORT.woodland)
		: new Float32Array(size * size);
	const lit = () => closed && buildLeafLight(closed, woods, size, spacing);
	if (!ways || ways.ways.length === 0) {
		return {
			pictures: buildSurfaces({
				...input,
				canopy: closed && { closed, woods, leafLight: lit() },
			}),
			strokes: new Float32Array(STROKE_PICTURE.width * STROKE_PICTURE.height * 4),
			setting: { edge: new Float32Array(size * size).fill(FAR), woods },
		};
	}
	const { decks } = ways;
	const all = joinRoads(ways.ways);
	const roads = buildRoadField({
		roads: all,
		decks,
		size,
		spacing,
		isSealed: (a, b) => sorts[codes[b * size + a]!] === SORT.sealed,
		isBuiltUp: (a, b) => sorts[codes[b * size + a]!] === SORT.builtUp,
	});
	const metres = (size - 1) * spacing;
	const strokes = packStrokes(buildLines({ roads: all, decks, metres, spacing }), metres);
	// Dead leaves do not lie on or beside a road, even one through a wood, and it has open shade.
	const offRoad = (k: number) => Math.min(1, Math.max(0, (roads.edge[k]! - 2) / 4));
	for (let k = 0; k < woods.length; k++) woods[k]! *= offRoad(k);
	const leafLight = lit()?.map((each, k) => each * offRoad(k));
	const verge = new Float32Array(size * size);
	for (let k = 0; k < verge.length; k++) {
		const edge = roads.edge[k]!;
		if (edge < -2 || edge > VERGE_REACH + 1) continue;
		const [x, y] = [k % size, Math.floor(k / size)];
		// The class of the road itself can come this far.
		const has = [
			[0, 0],
			[3, 0],
			[-3, 0],
			[0, 3],
			[0, -3],
		].some(([a, b]) => {
			const [u, v] = [x + a!, y + b!];
			return u >= 0 && v >= 0 && u < size && v < size && verged[codes[v * size + u]!] === 1;
		});
		if (!has) continue;
		const mown = mownAt(monuments, x * spacing, y * spacing);
		verge[k] = (1 - NUMBERS.ramp(VERGE_REACH - 1, VERGE_REACH + 1, edge)) * (1 - mown);
	}
	return {
		pictures: buildSurfaces({
			...input,
			roads,
			canopy: closed && { closed, woods, leafLight },
			verge,
		}),
		strokes,
		setting: { edge: roads.edge, woods },
	};
}
