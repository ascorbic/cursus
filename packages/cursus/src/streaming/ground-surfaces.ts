import { buildCanopy, buildLeafLight, buildWoods } from "./canopy.ts";
import { buildSurfaces, type Setting, type SurfaceInput } from "./ground-cover.ts";
import { buildRoadField, FAR } from "./road-field.ts";
import { buildPavements, type Ground, type RoadMeshData } from "./road-mesh.ts";
import { buildLines, packStrokes, STROKE_PICTURE } from "./road-lines.ts";
import { type Monuments, mownAt, NUMBERS, VERGE_REACH } from "./sward.ts";
import type { OpenRange } from "./open-range.ts";
import { joinRoads, type Point, type RoadInput } from "./roads.ts";
import { wearGround, type WornPlaces } from "./gateways.ts";
import { buildTrackField, inSplay, isGrass, type TrackMouth, trackMouths } from "./tracks.ts";
import { buildYardPicture, type PackedYards } from "./yard-picture.ts";

export interface GroundSurfaceInput extends Omit<
	SurfaceInput,
	"roads" | "tracks" | "canopy" | "verge"
> {
	/** Lattice position of the south-west sample. */
	corner: readonly [i: number, j: number];
	/** Heights of the square's samples, and how they are encoded. */
	heights?: Pick<Ground, "samples" | "layout"> | undefined;
	/** Where tanks go, around the square. */
	range?: OpenRange | undefined;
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
	/** From `wornAround`, from its south-west sample, and the code of a trodden path. */
	worn?: { places: WornPlaces; path: number } | undefined;
	/** From `packYards`, from its south-west sample, if there is hard ground beside buildings. */
	yards?: PackedYards | undefined;
}

/** What the ground near the viewer is made of, for its material and for what grows on it. */
export interface GroundSurfaces {
	/** From `buildSurfaces`. */
	pictures: Uint8Array<ArrayBuffer>;
	/** From `packStrokes`. */
	strokes: Float32Array<ArrayBuffer>;
	setting: Setting;
	/** Pavements, which stand above the road, if it is known how high the ground is. */
	pavements?: RoadMeshData | undefined;
	/** From `buildYardPicture`, if there is any. */
	yards?: Uint8Array<ArrayBuffer> | undefined;
}

/** What `GroundSurfaceInput.sorts` says of a class. */
export const SORT = { sealed: 1, builtUp: 2, woodland: 3, track: 4 } as const;

/** Works out everything about a square of ground that is drawn close up. Meant to run in a worker. */
export function buildGroundSurfaces(input: GroundSurfaceInput): GroundSurfaces {
	const { worn, size, sorts } = input;
	const bare = new Float32Array(worn ? size * size : 0);
	const codes =
		worn &&
		wearGround(
			input.codes,
			worn.places,
			{ ...input, path: worn.path, grows: (code) => sorts[code] === 0 },
			bare,
		);
	const found = withoutYards(codes ? { ...input, codes } : input);
	const { splay } = found.setting;
	if (splay) for (const [k, each] of bare.entries()) splay[k] = Math.max(splay[k]!, each);
	const yards = buildYardPicture(input.yards, input.size, input.spacing);
	if (!yards) return found;
	// Nothing grows on hard ground, and little right at its edge.
	const { edge } = found.setting;
	for (let k = 0; k < edge.length; k++) edge[k] = Math.min(edge[k]!, yards.edge[k]! + 0.05);
	return { ...found, yards: yards.pixels };
}

function withoutYards(input: GroundSurfaceInput): GroundSurfaces {
	const { size, spacing, ways, sorts, crowns, verged, monuments } = input;
	let { codes } = input;
	const closed = crowns?.length ? buildCanopy(crowns, size) : undefined;
	const woods = closed
		? buildWoods(closed, size, spacing, (k) => sorts[codes[k]!] === SORT.woodland)
		: new Float32Array(size * size);
	const lit = () => closed && buildLeafLight(closed, woods, size, spacing);
	if (!ways || ways.ways.length + (ways.tracks?.length ?? 0) === 0) {
		return {
			pictures: buildSurfaces({
				...input,
				canopy: closed && { closed, woods, leafLight: lit() },
			}),
			strokes: new Float32Array(STROKE_PICTURE.width * STROKE_PICTURE.height * 4),
			setting: {
				edge: new Float32Array(size * size).fill(FAR),
				woods,
				splay: new Float32Array(size * size),
			},
		};
	}
	const { decks } = ways;
	const all = joinRoads(ways.ways);
	const unsealed = joinRoads(ways.tracks ?? []);
	const mouths = trackMouths(all, unsealed);
	const roads = buildRoadField({
		roads: all,
		decks,
		size,
		spacing,
		isSealed: (a, b) => sorts[codes[b * size + a]!] === SORT.sealed,
		isBuiltUp: (a, b) => sorts[codes[b * size + a]!] === SORT.builtUp,
	});
	const metres = (size - 1) * spacing;
	const strokes = packStrokes(buildLines({ roads: all, decks, metres, spacing, mouths }), metres);
	const tracks = ways.tracks && buildTrackField({ ...input, tracks: unsealed });
	const splay = new Float32Array(size * size);
	codes = openMouths(codes, mouths, roads.edge, splay, input);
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
			codes,
			roads,
			tracks,
			canopy: closed && { closed, woods, leafLight },
			verge,
		}),
		strokes,
		setting: { edge: roads.edge, woods, splay },
		pavements:
			input.heights && buildPavements(all, unsealed, roads, { ...input.heights, size, spacing }),
	};
}

/**
 * Classes of the ground with the surface of each track carried out to the edge of
 * the road that it meets, wider there, where wheels cut the corner. Where it does
 * is put into `splay`.
 */
function openMouths(
	codes: Uint8Array<ArrayBuffer>,
	mouths: readonly TrackMouth[],
	edge: Float32Array,
	splay: Float32Array,
	{ size, spacing, sorts }: Pick<GroundSurfaceInput, "size" | "spacing" | "sorts">,
): Uint8Array<ArrayBuffer> {
	const opened = mouths.length > 0 ? new Uint8Array(codes) : codes;
	const inside = (n: number) => Math.min(size - 1, Math.max(0, Math.round(n / spacing)));
	const reach = 8;
	for (const mouth of mouths) {
		if (isGrass(mouth.way)) continue;
		const { edge: at, direction } = mouth;
		if (at.some((n) => n < -reach || n > (size - 1) * spacing + reach)) continue;
		// Of what the track itself is, a little way along it.
		const own = [3, 4, 5, 6]
			.map((by) => {
				const [x, y]: Point = [at[0] + direction[0] * by, at[1] + direction[1] * by];
				return codes[inside(y) * size + inside(x)]!;
			})
			.find((code) => sorts[code] === SORT.track);
		if (own === undefined) continue;
		for (let b = inside(at[1] - reach); b <= inside(at[1] + reach); b++) {
			for (let a = inside(at[0] - reach); a <= inside(at[0] + reach); a++) {
				const k = b * size + a;
				// The class of the road itself can go beyond its edge.
				if (edge[k]! < -0.5) continue;
				if (!inSplay(mouth, [a * spacing, b * spacing], edge[k]!)) continue;
				opened[k] = own;
				splay[k] = 1;
			}
		}
	}
	return opened;
}
