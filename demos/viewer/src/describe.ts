import { describeThing, type Feature } from "@ascorbic/cursus/streaming";

const CLASSES: Readonly<Record<string, string>> = {
	"barrier.fence": "fence",
	"barrier.hedge": "hedge",
	"barrier.wall": "wall",
	building: "building",
	"site.barrow": "barrow",
	"site.monument": "monument",
	"site.stone": "stone",
	"way.path": "path",
	"way.track": "track",
	"way.road.major": "main road",
	"way.road.minor": "minor road",
	"way.road.service": "service road",
};

/** A feature class in words. One that is not known is given as it is. */
export function describeClass(name: string): string {
	return CLASSES[name] ?? name;
}

/** What to call a feature: its name, or its road number, or else what it is. */
export function describeFeature(
	feature: Pick<Feature, "class" | "name" | "ways"> & Partial<Pick<Feature, "things">>,
): string {
	const thing = feature.things?.[0]?.record;
	if (thing && !feature.name) return `A ${describeThing(thing)}`;
	const reference = feature.ways[0]?.record.reference;
	return feature.name ?? reference ?? `A ${describeClass(feature.class)}`;
}

const USES: Readonly<Record<string, string>> = {
	barracks: "barrack block",
	farm_shed: "farm building",
	flats: "block of flats",
	fuel_shop: "petrol station shop",
	industrial_shed: "industrial building",
	terrace: "terraced house",
	utility: "utility building",
};
const USE_SOURCES: Readonly<Record<string, string>> = {
	seen: "seen in a photograph",
	mapped: "as mapped",
	point: "from a place mapped inside it",
	land: "from the land that it is on",
};

/** What a building is used for, and what says so. Nothing if that is not known. */
export function describeUse({ solids }: Pick<Feature, "solids">): string[] {
	const record = solids[0]?.record;
	if (!record || !("use" in record) || !record.use) return [];
	const { use, useSource } = record;
	const words = USES[use] ?? use.replaceAll("_", " ");
	const source = USE_SOURCES[useSource ?? ""];
	return [`${words[0]!.toUpperCase()}${words.slice(1)}${source ? ` (${source})` : ""}`];
}

const SOURCES: Readonly<Record<string, string>> = {
	measured: "measured in lidar",
	mapped: "as mapped",
	authored: "drawn by hand",
	inferred: "a usual height",
};

/** How high a hedge, a fence or a wall is, what says so, and what says that it is there. */
export function describeBarrier(feature: Pick<Feature, "barriers" | "confidence">): string[] {
	const records = feature.barriers.map(({ record }) => record);
	if (records.length === 0) return [];
	const heights = records.flatMap((record) => record.heights);
	const metres = (height: number) => (height / 100).toFixed(1);
	const [low, high] = [metres(Math.min(...heights)), metres(Math.max(...heights))];
	const sources = new Set(records.map(({ heightSource }) => SOURCES[heightSource] ?? heightSource));
	return [
		`${low === high ? low : `${low} to ${high}`} m high (${[...sources].join(", ")})`,
		feature.confidence === "inferred" ? "Found in lidar, and not on the map" : "On the map",
	];
}

/** What kind of thing a feature is, its state, and its grade if it is listed. */
export function describeKind(
	feature: Pick<Feature, "class" | "state" | "listing"> & Partial<Pick<Feature, "things">>,
): string {
	const { listing } = feature;
	const thing = feature.things?.[0]?.record;
	const grade = listing ? `, listed grade ${listing.grade}` : "";
	const kind = thing ? describeThing(thing) : describeClass(feature.class);
	return `${kind}, ${feature.state}${grade}`;
}

const POINTS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** Distance and direction, such as `1.2 km NE`. `east` and `north` are in metres. */
export function describeDirection(distance: number, east: number, north: number): string {
	const point = POINTS[Math.round(Math.atan2(east, north) / (Math.PI / 4) + 8) % 8]!;
	const far = distance >= 1000 ? `${(distance / 1000).toFixed(1)} km` : `${Math.round(distance)} m`;
	return `${far} ${point}`;
}
