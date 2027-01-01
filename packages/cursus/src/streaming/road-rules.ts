import { rankOf, type RoadWay, STREET } from "./roads.ts";

// Which roads have which lines. "Manual" is the Department for Transport's Traffic Signs Manual:
// chapter 3 (2019) for giving way, and chapter 5 (2018) for the rest. What photographs show on roads
// and at junctions here is in `test/fixtures`, and decides where the manual leaves a choice.

/** Narrowest lane that can have a line beside it, in metres. */
const LANE_WIDTH = 2.5;
/** Highest limit, in miles an hour, of a road whose kerb is its edge, and which has no line there. */
const BUILT_UP_LIMIT = 40;
/** Highest limit of a road onto which a residential street may have nothing painted across its end. */
const QUIET_LIMIT = 30;
/** Narrowest road that has a line down its middle, in metres: manual, chapter 5, 2.2.6. */
const TWO_LANES = 5.5;

/** What is painted along a way. */
export interface Markings {
	centre: boolean;
	/** Lines between lanes that go the same way. */
	lanes: number;
	edges: boolean;
	fast: boolean;
}

const NONE: Markings = { centre: false, lanes: 0, edges: false, fast: false };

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
	// Other main roads here have only the line down the middle. A world that does not say what type a
	// road is, or what its limit is, cannot tell the two apart, and an A road is most often the other.
	const isMain = highway !== null && /^(motorway|trunk)$/.test(highway);
	return {
		centre: oneWay === "no" && !way.roundabout && through && lanes !== 1,
		lanes: oneWay !== "no" && major && !way.roundabout ? room - 1 : 0,
		// In a town or village the kerb is the edge.
		edges: isMain && limit > BUILT_UP_LIMIT,
		fast,
	};
}

/** What is painted across the end of a road that gives way. */
export interface GiveWay {
	/** Across all of its end, and not only the half that is driven on towards the junction. */
	whole: boolean;
	triangle: boolean;
}

/**
 * What a road has across its end where it gives way to another that goes past,
 * or `undefined` for nothing. That is the answer wherever the map does not tell:
 *
 * - if either road has no lines, or if the other is a roundabout, which has a
 *   marking of its own that is not drawn;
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
): GiveWay | undefined {
	const { highway } = minor;
	if (highway === null || highway.endsWith("_link") || rankOf(minor) < STREET) return undefined;
	if (!major.good || !major.laneMarkings || !minor.laneMarkings) return undefined;
	if (major.roundabout || minor.roundabout || flow === "away") return undefined;
	const residential = !/^(motorway|trunk|primary|secondary|tertiary|unclassified)$/.test(highway);
	if (residential && (major.speedLimit ?? 0) <= QUIET_LIMIT) return undefined;
	const whole = flow === "towards" || minor.width < TWO_LANES;
	return { whole, triangle: !whole && !residential };
}
