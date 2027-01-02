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

/**
 * Downloads the names of places, for a map or a signpost. They go on past the world's edge. A world
 * from before there were any, or that is of a time that they are not known for, has none.
 */
export async function loadPlaces(world: World, options: LoadOptions = {}): Promise<Place[]> {
	const layer = fullManifest(world)?.places;
	if (!layer) return [];
	const buffer = await fetchBlob(world, layer.hash, layer.blobSuffix, options);
	let found: unknown;
	try {
		found = (JSON.parse(new TextDecoder().decode(buffer)) as { places?: unknown } | null)?.places;
	} catch (cause) {
		throw new ChunkDecodeError(
			'The names of places are not JSON. The server may be missing the "Content-Encoding: br" header.',
			{ cause },
		);
	}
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
