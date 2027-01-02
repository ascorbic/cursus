import type { WayRecord } from "../data/vectors.ts";
import { rankOf, type RoadWay, STREET } from "./roads.ts";

// Which roads have which lines. "Manual" is the Department for Transport's Traffic Signs Manual:
// chapter 3 (2019) for giving way, and chapter 5 (2018) for the rest. What photographs show on roads
// and at junctions here is in `test/fixtures`, and decides where the manual leaves a choice.

/** Narrowest lane that can have a line beside it, in metres. */
const LANE_WIDTH = 2.5;
/**
 * Highest limit, in miles an hour, of a road whose kerb is its edge, and which has no line there.
 * Photographs of the A303 in Winterbourne Stoke, where the limit is 40, show the lines.
 */
const BUILT_UP_LIMIT = 30;
/** Highest limit of a road onto which a residential street may have nothing painted across its end. */
const QUIET_LIMIT = 30;
/** Narrowest road that has a line down its middle, in metres: manual, chapter 5, 2.2.6. */
const TWO_LANES = 5.5;

/** What is painted along a way. */
export interface Markings {
	centre: "broken" | "double" | "hatched" | undefined;
	/** Lines between lanes that go the same way. */
	lanes: number;
	edges: boolean;
	fast: boolean;
}

const NONE: Markings = { centre: undefined, lanes: 0, edges: false, fast: false };

/**
 * Which lines a way has. None if it is worn, if the map says that it has none,
 * or if it is a way into somewhere and not a street or road.
 */
export function markingsOf(way: RoadWay): Markings {
	const rank = rankOf(way);
	const { highway, lanes, oneWay, width } = way;
	if (!way.good || !way.laneMarkings || rank < STREET) return NONE;
	const major = way.class === "way.road.major";
	const limit = way.speedLimit ?? (major ? 60 : 30);
	const fast = limit > 40;
	// Of the lanes, only those that there is room for.
	const room = lanes !== null && width / lanes >= LANE_WIDTH ? lanes : 1;
	// Photographs show none on a smaller road, even a `tertiary` one, unless its lanes are mapped.
	const through = (major || (lanes ?? 0) >= 2) && width >= TWO_LANES;
	const seen = way.centreLine === null || way.centreLine === "none" ? undefined : way.centreLine;
	// Other main roads here have only the line down the middle. A world that does not say what type a
	// road is, or what its limit is, cannot tell the two apart, and an A road is most often the other.
	const isMain = highway !== null && /^(motorway|trunk)$/.test(highway);
	return {
		centre:
			oneWay !== "no" || way.roundabout
				? undefined
				: way.centreLine !== null
					? seen
					: through && lanes !== 1
						? "broken"
						: undefined,
		lanes: oneWay !== "no" && major && !way.roundabout ? room - 1 : 0,
		// In a town or village the kerb is the edge.
		edges: isMain && limit > BUILT_UP_LIMIT,
		fast,
	};
}

/** What is across the end of a road that gives way. */
export interface GiveWay {
	/** Two broken lines, one, one of the longer marks at a roundabout, one of shorter ones at a mini-roundabout, or a flush kerb and no paint. */
	kind: "double" | "single" | "roundabout" | "mini" | "kerb";
	/** Across all of its end, and not only the half that is driven on towards the junction. */
	whole: boolean;
	triangle: boolean;
}

/**
 * What a road has across its end where it gives way to another that goes past,
 * or `undefined` for nothing. It is what someone has seen there, or the map says,
 * if that is known. At a roundabout there is a line across every way in (manual,
 * chapter 5, 6.2.2). Elsewhere it is nothing wherever the map does not tell:
 *
 * - if either road has no lines;
 * - if it is a way into somewhere, or a slip road (manual, chapter 3, 3.1.6 and 3.2.7);
 * - if it is a residential street that meets a road with a limit of 30 miles an
 *   hour or one that is not known. About half of those have been seen to have
 *   lines, and nothing that is mapped says which (3.1.6);
 * - if the world does not say what type of road it is.
 */
export function giveWayOf(
	minor: RoadWay,
	major: RoadWay,
	/** Whether traffic on the minor road comes up to the junction, leaves by it, or both. */
	flow: "both" | "towards" | "away",
	seen?: WayRecord["marks"][string],
	/** Whether the major road is the ring of a mini-roundabout. */
	isMini = false,
): GiveWay | undefined {
	const { highway } = minor;
	if (seen === "none" || flow === "away") return undefined;
	const whole = flow === "towards" || minor.width < TWO_LANES;
	if (seen === "kerb") return { kind: "kerb", whole: true, triangle: false };
	if (highway === null || rankOf(minor) < STREET || minor.roundabout) return undefined;
	const hasLines = major.good && minor.laneMarkings;
	if (!hasLines && seen === undefined) return undefined;
	// The ring of a small one is mapped as having no lines for lanes, and has this all the same.
	if (major.roundabout) return { kind: isMini ? "mini" : "roundabout", whole, triangle: false };
	if (!major.laneMarkings && seen === undefined) return undefined;
	if (seen === undefined && highway.endsWith("_link")) return undefined;
	const residential = !/^(motorway|trunk|primary|secondary|tertiary|unclassified)$/.test(highway);
	if (seen === undefined && residential && (major.speedLimit ?? 0) <= QUIET_LIMIT) return undefined;
	return { kind: seen ?? "double", whole, triangle: !whole && !residential };
}
