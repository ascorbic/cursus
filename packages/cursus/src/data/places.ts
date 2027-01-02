import { ChunkDecodeError, fullManifest } from "./chunks.ts";
import { fetchBlob, type LoadOptions, type World } from "./world.ts";

/** A place with a name and no shape: a village, a farm, a down or a wood. */
export interface Place {
	/**
	 * `city`, `town`, `village`, `suburb`, `hamlet`, `farm`, `camp`, `locality`, `hill` or
	 * `wood`. A client must expect others.
	 */
	kind: string;
	name: string;
	/** In metres on the National Grid. */
	easting: number;
	northing: number;
}

/** Land that a map has an outline of, such as the `danger_area` of a range. */
export interface PlaceArea {
	/** A client must expect others than `danger_area`. */
	kind: string;
	name: string | null;
	/** In metres on the National Grid. Those of holes are among them, so fill them by the even-odd rule. */
	rings: (readonly [easting: number, northing: number])[][];
}

/**
 * Downloads the names of places, for a map or a signpost. They go on past the world's edge. A world
 * from before there were any, or that is of a time that they are not known for, has none.
 */
export async function loadPlaces(world: World, options: LoadOptions = {}): Promise<Place[]> {
	return (await loadGazetteer(world, options)).places;
}

/** The same with the outlines of areas, of which a world can have none. */
export async function loadGazetteer(
	world: World,
	options: LoadOptions = {},
): Promise<{ places: Place[]; areas: PlaceArea[] }> {
	const layer = fullManifest(world)?.places;
	if (!layer) return { places: [], areas: [] };
	const buffer = await fetchBlob(world, layer.hash, layer.blobSuffix, options);
	let found: { places?: unknown; areas?: unknown } | null;
	try {
		found = JSON.parse(new TextDecoder().decode(buffer)) as typeof found;
	} catch (cause) {
		throw new ChunkDecodeError(
			'The names of places are not JSON. The server may be missing the "Content-Encoding: br" header.',
			{ cause },
		);
	}
	return { places: readPlaces(found?.places), areas: readAreas(found?.areas ?? []) };
}

function readAreas(found: unknown): PlaceArea[] {
	if (!Array.isArray(found)) throw new ChunkDecodeError("The areas must be a list");
	return found.map((each: { kind?: unknown; name?: unknown; rings?: unknown }) => {
		const { kind, name = null, rings } = each;
		const isPoint = (at: unknown) =>
			Array.isArray(at) && at.length === 2 && at.every((part) => typeof part === "number");
		if (
			typeof kind !== "string" ||
			(name !== null && typeof name !== "string") ||
			!Array.isArray(rings) ||
			!rings.every((ring) => Array.isArray(ring) && ring.length > 3 && ring.every(isPoint))
		) {
			throw new ChunkDecodeError("An area must have a kind and rings of points");
		}
		return { kind, name, rings: rings as PlaceArea["rings"] };
	});
}

function readPlaces(found: unknown): Place[] {
	if (!Array.isArray(found)) throw new ChunkDecodeError("The names of places must be a list");
	return found.map((each: { kind?: unknown; name?: unknown; point?: unknown }) => {
		const { kind, name, point } = each;
		const [easting, northing] = Array.isArray(point) ? (point as unknown[]) : [];
		if (
			typeof kind !== "string" ||
			typeof name !== "string" ||
			typeof easting !== "number" ||
			typeof northing !== "number"
		) {
			throw new ChunkDecodeError("A place must have a kind, a name and a point");
		}
		return { kind, name, easting, northing };
	});
}
