import { buildCanopy, buildWoods } from "./canopy.ts";
import { buildSurfaces, type Setting, type SurfaceInput } from "./ground-cover.ts";
import { buildRoadField, FAR } from "./road-field.ts";
import { buildLines, packStrokes, STROKE_PICTURE } from "./road-lines.ts";
import { joinRoads, type RoadInput } from "./roads.ts";

export interface GroundSurfaceInput extends Omit<SurfaceInput, "roads" | "canopy"> {
	/** Metres between samples. */
	spacing: number;
	/** Roads on and around the square, from its south-west sample, if the world has any features. */
	ways?: RoadInput | undefined;
	/** For each class code, what it is, as one of `SORT`, or 0. */
	sorts: Uint8Array<ArrayBuffer>;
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
	const { codes, size, spacing, ways, sorts, crowns } = input;
	const closed = crowns?.length ? buildCanopy(crowns, size) : undefined;
	const woods = closed
		? buildWoods(closed, size, spacing, (k) => sorts[codes[k]!] === SORT.woodland)
		: new Float32Array(size * size);
	const canopy = closed && { closed, woods };
	if (!ways || ways.ways.length === 0) {
		return {
			pictures: buildSurfaces({ ...input, canopy }),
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
	const edgeAt = ([x, y]: readonly [number, number]) => {
		const [a, b] = [Math.floor(x / spacing), Math.floor(y / spacing)];
		if (a < 0 || b < 0 || a >= size - 1 || b >= size - 1) return FAR;
		const [u, v] = [x / spacing - a, y / spacing - b];
		const k = b * size + a;
		const { carriageway } = roads;
		const south = carriageway[k]! * (1 - u) + carriageway[k + 1]! * u;
		const north = carriageway[k + size]! * (1 - u) + carriageway[k + size + 1]! * u;
		return south * (1 - v) + north * v;
	};
	const strokes = packStrokes(buildLines({ roads: all, decks, metres, spacing, edgeAt }), metres);
	// Dead leaves do not lie on or beside a road, even one through a wood.
	for (let k = 0; k < woods.length; k++) {
		woods[k]! *= Math.min(1, Math.max(0, (roads.edge[k]! - 2) / 4));
	}
	return {
		pictures: buildSurfaces({ ...input, roads, canopy }),
		strokes,
		setting: { edge: roads.edge, woods },
	};
}
