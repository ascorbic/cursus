import type { Feature } from "@ascorbic/cursus/streaming";

const CLASSES: Readonly<Record<string, string>> = {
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
export function describeFeature(feature: Pick<Feature, "class" | "name" | "ways">): string {
	const reference = feature.ways[0]?.record.reference;
	return feature.name ?? reference ?? `A ${describeClass(feature.class)}`;
}

const POINTS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** Distance and direction, such as `1.2 km NE`. `east` and `north` are in metres. */
export function describeDirection(distance: number, east: number, north: number): string {
	const point = POINTS[Math.round(Math.atan2(east, north) / (Math.PI / 4) + 8) % 8]!;
	const far = distance >= 1000 ? `${(distance / 1000).toFixed(1)} km` : `${Math.round(distance)} m`;
	return `${far} ${point}`;
}
