import {
	ChunkGrid,
	type LoadOptions,
	loadVectorChunk,
	parseTileKey,
	type World,
} from "@ascorbic/cursus/data";
import { type Feature, FeatureIndex } from "@ascorbic/cursus/streaming";
import type { Visit } from "./checklist.ts";
import { describeFeature } from "./describe.ts";

/** How far from the start to look for things to visit, in metres. */
const FURTHEST = 4000;
/** Stones inside a site for it to count as a stone circle or the like. */
const ENOUGH_STONES = 3;

type Place = Pick<Visit, "easting" | "northing">;

/** A position on or near a feature, to give directions to. */
export function placeOf(feature: Feature, index: FeatureIndex): Place {
	const { grid } = index;
	const way = feature.ways[Math.floor(feature.ways.length / 2)];
	if (way) {
		const [east, north] = way.record.line[Math.floor(way.record.line.length / 2)]!;
		return { easting: grid.toEasting(way.x, east), northing: grid.toNorthing(way.y, north) };
	}
	const { x, y, record } = (feature.sites[0] ?? feature.solids[0])!;
	const [west, south, east, north] = record.bounds;
	return {
		easting: grid.toEasting(x, (west + east) / 2),
		northing: grid.toNorthing(y, (south + north) / 2),
	};
}

/** The smallest site with several stones in it. */
function stoneSite(features: Feature[], index: FeatureIndex): Feature | undefined {
	const stones = features
		.filter(({ kind }) => kind === "stone")
		.map((stone) => placeOf(stone, index));
	let best: Feature | undefined;
	let fewest = Infinity;
	for (const site of features) {
		if (site.kind !== "site" || !site.sites.some(({ record }) => record.outline)) continue;
		const inside = stones.filter(
			({ easting, northing }) => index.distanceTo(site, easting, northing) === 0,
		).length;
		if (inside < ENOUGH_STONES) continue;
		const [west, south, east, north] = site.sites[0]!.record.bounds;
		const size = (east - west) * (north - south);
		if (size < fewest) [best, fewest] = [site, size];
	}
	return best;
}

/**
 * Chooses a few features of different kinds to visit: a group of stones, a
 * barrow, a track and a building, each the nearest to the start. It loads the
 * chunks that it needs itself, so the choice does not depend on where the
 * player is. A world that has none of some kind has a shorter list.
 */
export async function chooseVisits(
	world: World,
	start: Place,
	options: LoadOptions = {},
): Promise<Visit[]> {
	if (world.manifest.version !== 1) return [];
	const layer = world.manifest.vectors;
	const grid = new ChunkGrid(layer);
	const index = new FeatureIndex(grid);
	const chunks = Object.keys(layer.chunks)
		.map((key) => {
			const { x, y } = parseTileKey(key)!;
			const east = Math.abs(grid.toEasting(x, 0) + grid.size / 2 - start.easting);
			const north = Math.abs(grid.toNorthing(y, 0) + grid.size / 2 - start.northing);
			const half = grid.size / 2;
			return { x, y, distance: Math.hypot(Math.max(0, east - half), Math.max(0, north - half)) };
		})
		.filter(({ distance }) => distance <= FURTHEST)
		.sort((a, b) => a.distance - b.distance || a.x - b.x || a.y - b.y);

	let chosen: (Feature | undefined)[] = [];
	for (const { x, y, distance } of chunks) {
		const distanceTo = (feature: Feature) =>
			index.distanceTo(feature, start.easting, start.northing);
		// Nothing in this chunk or those after it can be nearer than what has been found.
		if (chosen.length > 0 && chosen.every((found) => found && distanceTo(found) <= distance)) break;
		const chunk = await loadVectorChunk(world, x, y, options);
		if (chunk) index.add(x, y, chunk);

		const features = [...index].sort((a, b) => (a.id < b.id ? -1 : 1));
		const nearest = (accept: (feature: Feature) => boolean) => {
			let best: Feature | undefined;
			let least = Infinity;
			for (const feature of features) {
				if (!accept(feature)) continue;
				const away = distanceTo(feature);
				if (away < least) [best, least] = [feature, away];
			}
			return best;
		};
		chosen = [
			stoneSite(features, index) ?? nearest(({ kind }) => kind === "stone"),
			nearest((feature) => feature.class === "site.barrow"),
			nearest((feature) => feature.class === "way.track"),
			nearest(({ kind }) => kind === "building"),
		];
	}
	return chosen
		.filter((feature) => feature !== undefined)
		.map((feature) => ({
			id: feature.id,
			label: describeFeature(feature),
			...placeOf(feature, index),
		}));
}
