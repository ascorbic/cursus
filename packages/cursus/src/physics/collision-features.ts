import RAPIER, { type Collider, type World as RapierWorld } from "@dimforge/rapier3d-compat";
import type { BarrierRecord } from "../data/vectors.ts";
import { MOVED_TRUNK, type RoadPiece, roadPieces, standClear } from "../streaming/roadside.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import { segmentDistance } from "../streaming/polygon.ts";
import { extrudeSolid } from "../streaming/solid-mesh.ts";
import { roofNear, topOf } from "../streaming/roof-shape.ts";
import { type Solid, solidDistance } from "../streaming/solid-shape.ts";
import { formOf } from "../rendering/things/index.ts";
import { awayFrom, type Box, boxOf } from "../rendering/things/placed.ts";
import { treeShape } from "../streaming/tree-instances.ts";
import type { LocalFrame } from "./local-frame.ts";

export interface CollisionFeaturesOptions {
	features: FeatureStreamer;
	frame: LocalFrame;
	world: RapierWorld;
	/** Radius and height of the player in metres. */
	playerRadius: number;
	playerHeight: number;
	/** Metres around the player within which buildings and blocks are solid. Default 64. */
	solidRadius?: number;
	/** Metres around the player within which tree trunks are solid. Default 32. */
	treeRadius?: number;
	/** Colliders built per update. Default 8. */
	perUpdate?: number;
}

/** Something near the player that is or could be solid: a building, a block or a tree. */
interface Obstacle {
	readonly key: string;
	/** Metres from the player on the level. */
	readonly distance: number;
	/** Heights of its underside and its top above datum. What stands on the ground has no underside. */
	readonly bottom: number;
	readonly top: number;
	/** Height at which the player would stand on it here, which is below its top on a slope. */
	readonly stand: number;
	/** Whether any of it is within the reach that was asked about, between two heights above datum. */
	readonly reaches: (low: number, high: number) => boolean;
	/** Describes its collider, and says where that goes. */
	create(): { description: RAPIER.ColliderDesc; easting: number; northing: number; height: number };
}

interface Placed {
	readonly collider: Collider;
	readonly easting: number;
	readonly northing: number;
	readonly height: number;
	/** The last search that found it. */
	seen: number;
}

/** How far the player moves, in metres, before looking for obstacles again. */
const MOVED = 4;
/** Obstacles stay solid this much further away than where they start to be. */
const SLACK = 8;
/** No trunk is wider than this from its middle, in metres. */
const WIDEST_TRUNK = 0.6;
/** No part of a thing that stops anyone is further than this from where it stands, in metres. */
const WIDEST_THING = 12;

/** First of a chunk's trees at or beyond a position north, which is the order that they are in. */
function firstTree(north: Int32Array, from: number): number {
	let low = 0;
	let high = north.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (north[middle]! < from) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** Hedges and walls stop a player. Anyone can climb a fence, and where its gates are is often not known. */
const STOPPING: readonly string[] = ["barrier.hedge", "barrier.wall"];
/** Centimetres that hedges and walls go on below the ground, which may dip between their vertices. */
const BARRIER_FOOT = 50;

/** Makes the buildings, blocks, hedges, walls, things and tree trunks near the player solid. */
export class CollisionFeatures {
	readonly #options: CollisionFeaturesOptions;
	readonly #placed = new Map<string, Placed>();
	readonly #pieces = new WeakMap<object, readonly RoadPiece[]>();
	#pending: Obstacle[] = [];
	#easting = Infinity;
	#northing = Infinity;
	#vectorChanges = -1;
	#treeChanges = -1;
	#search = 0;

	constructor(options: CollisionFeaturesOptions) {
		this.#options = options;
	}

	/** How many colliders there are. */
	get count(): number {
		return this.#placed.size;
	}

	/** Whether it is known what stands at a position. */
	settledAt(easting: number, northing: number): boolean {
		const { vectors } = this.#options.features;
		return vectors.settledAt(easting, northing);
	}

	/**
	 * Height of the lowest place at a position, from the ground up, where the
	 * player fits: the ground, the gap under a lintel, or the slope of a roof.
	 */
	floorAt(easting: number, northing: number, ground: number): number {
		const { playerRadius, playerHeight } = this.#options;
		const solids = [...this.#solids(easting, northing, playerRadius)];
		let floor = ground;
		// From the lowest up, so that one pass finds whatever is in the way.
		for (const { bottom, stand, reaches } of solids.sort((a, b) => a.bottom - b.bottom)) {
			const head = floor + playerHeight;
			if (bottom < head && reaches(floor, head)) floor = Math.max(floor, stand);
		}
		return floor;
	}

	/** Builds and removes colliders for a player at a position, whose feet are at a height. */
	update(easting: number, northing: number, feet: number): void {
		const { features, perUpdate = 8, world } = this.#options;
		let changed = false;
		if (
			Math.hypot(easting - this.#easting, northing - this.#northing) > MOVED ||
			this.#vectorChanges !== features.vectors.changes ||
			this.#treeChanges !== features.trees.changes
		) {
			this.#easting = easting;
			this.#northing = northing;
			this.#vectorChanges = features.vectors.changes;
			this.#treeChanges = features.trees.changes;
			changed = this.#look(easting, northing);
		}
		if (this.#pending.length > 0) {
			const inside = this.#around(easting, northing, feet);
			let built = 0;
			this.#pending = this.#pending.filter((obstacle) => {
				if (built >= perUpdate || inside.has(obstacle.key)) return true;
				const { description, ...at } = obstacle.create();
				const collider = world.createCollider(description);
				collider.setTranslation(this.#translation(at));
				this.#placed.set(obstacle.key, { collider, ...at, seen: this.#search });
				built++;
				return false;
			});
			if (built > 0) changed = true;
		}
		if (changed) world.step();
	}

	/** Moves the colliders after the local frame's origin has changed. */
	reposition(): void {
		for (const placed of this.#placed.values()) {
			placed.collider.setTranslation(this.#translation(placed));
		}
		this.#options.world.step();
	}

	clear(): void {
		const { world } = this.#options;
		for (const { collider } of this.#placed.values()) world.removeCollider(collider, false);
		this.#placed.clear();
		this.#pending = [];
		this.#easting = this.#northing = Infinity;
		world.step();
	}

	#translation(at: { easting: number; northing: number; height: number }) {
		const { frame } = this.#options;
		return { x: frame.toX(at.easting), y: at.height, z: frame.toZ(at.northing) };
	}

	/**
	 * What the player is in, having got there before it was solid. It must not
	 * become solid until they leave, as they could not get out.
	 */
	#around(easting: number, northing: number, feet: number): Set<string> {
		const { playerRadius, playerHeight } = this.#options;
		const inside = new Set<string>();
		for (const obstacles of [
			this.#solids(easting, northing, playerRadius),
			this.#barriers(easting, northing, playerRadius),
			this.#things(easting, northing, playerRadius),
			this.#trees(easting, northing, playerRadius),
		]) {
			for (const { key, bottom, top, reaches } of obstacles) {
				const head = feet + playerHeight;
				if (feet < top - 0.05 && head > bottom && reaches(feet, head)) inside.add(key);
			}
		}
		return inside;
	}

	/** Lists what should become solid, and removes what is too far away. Returns whether any was. */
	#look(easting: number, northing: number): boolean {
		const { solidRadius = 64, treeRadius = 32, world } = this.#options;
		this.#search++;
		const pending = new Map<string, Obstacle>();
		const note = (obstacle: Obstacle, radius: number) => {
			const placed = this.#placed.get(obstacle.key);
			if (placed) placed.seen = this.#search;
			else if (obstacle.distance <= radius) pending.set(obstacle.key, obstacle);
		};
		for (const solid of this.#solids(easting, northing, solidRadius + SLACK)) {
			note(solid, solidRadius);
		}
		for (const tree of this.#trees(easting, northing, treeRadius + SLACK)) note(tree, treeRadius);
		for (const barrier of this.#barriers(easting, northing, treeRadius + SLACK)) {
			note(barrier, treeRadius);
		}
		for (const thing of this.#things(easting, northing, treeRadius + SLACK)) {
			note(thing, treeRadius);
		}
		this.#pending = [...pending.values()].sort((a, b) => a.distance - b.distance);
		let removed = false;
		for (const [key, { collider, seen }] of this.#placed) {
			if (seen === this.#search) continue;
			world.removeCollider(collider, false);
			this.#placed.delete(key);
			removed = true;
		}
		return removed;
	}

	/** Buildings and blocks within reach. One that is in several chunks can come up again. */
	*#solids(easting: number, northing: number, reach: number): Generator<Obstacle> {
		const { loaded, grid } = this.#options.features.vectors;
		for (const { x, y, data } of loaded) {
			const east = (easting - grid.toEasting(x, 0)) * 100;
			const north = (northing - grid.toNorthing(y, 0)) * 100;
			const { buildings, blocks } = data!.records;
			for (const solids of [buildings, blocks]) {
				for (const solid of solids) {
					const [west, south, right, top] = solid.bounds;
					const outside = Math.hypot(
						Math.max(west - east, east - right, 0),
						Math.max(south - north, north - top, 0),
					);
					if (outside > reach * 100) continue;
					const distance = solidDistance(solid, east, north) / 100;
					if (distance > reach) continue;
					yield {
						key: `${solids === blocks ? "block" : "building"}/${solid.id}/${solid.part}`,
						distance,
						bottom: solid.minHeight > 0 ? (solid.base + solid.minHeight) / 100 : -Infinity,
						top: (solid.base + topOf(solid)) / 100,
						stand:
							(solid.base + (roofNear(solid, [east, north], reach * 100) ?? topOf(solid))) / 100,
						reaches: (low, high) =>
							solidDistance(solid, east, north, low * 100, high * 100) <= reach * 100,
						create: () => describeSolid(solid, grid.toEasting(x, 0), grid.toNorthing(y, 0)),
					};
				}
			}
		}
	}

	/** Hedges and walls within reach: a box for each stretch from one vertex to the next. */
	*#barriers(easting: number, northing: number, reach: number): Generator<Obstacle> {
		const { loaded, grid } = this.#options.features.vectors;
		for (const { x, y, data } of loaded) {
			const east = (easting - grid.toEasting(x, 0)) * 100;
			const north = (northing - grid.toNorthing(y, 0)) * 100;
			for (const barrier of data!.records.barriers) {
				if (!STOPPING.includes(barrier.class)) continue;
				const more = reach * 100 + Math.max(...barrier.widths) / 2;
				const [west, south, right, top] = barrier.bounds;
				if (east < west - more || east > right + more) continue;
				if (north < south - more || north > top + more) continue;
				for (let k = 1; k < barrier.line.length; k++) {
					const [from, to] = [barrier.line[k - 1]!, barrier.line[k]!];
					const middle = segmentDistance(east, north, from[0], from[1], to[0], to[1]);
					const width = Math.max(barrier.widths[k - 1]!, barrier.widths[k]!);
					const distance = Math.max(0, middle - width / 2) / 100;
					if (distance > reach) continue;
					const top =
						Math.max(from[2] + barrier.heights[k - 1]!, to[2] + barrier.heights[k]!) / 100;
					yield {
						key: `barrier/${barrier.id}/${barrier.part}/${k}`,
						distance,
						bottom: -Infinity,
						top,
						stand: top,
						reaches: () => true,
						create: () => describeStretch(barrier, k, grid.toEasting(x, 0), grid.toNorthing(y, 0)),
					};
				}
			}
		}
	}

	/** What of the things within reach stops a walker: a box for each part that does. */
	*#things(easting: number, northing: number, reach: number): Generator<Obstacle> {
		const { loaded, grid } = this.#options.features.vectors;
		for (const { x, y, data } of loaded) {
			const east = easting - grid.toEasting(x, 0);
			const north = northing - grid.toNorthing(y, 0);
			for (const thing of data!.records.things) {
				const middle = Math.hypot(thing.e / 100 - east, thing.n / 100 - north);
				if (middle > reach + WIDEST_THING) continue;
				const form = formOf(thing);
				for (const [k, block] of (form?.blocks?.(thing) ?? []).entries()) {
					const box = boxOf(form!, thing, block);
					const distance = awayFrom(box, east, north);
					if (distance > reach) continue;
					const [low, top] = [box.middle[2] - box.half[1], box.middle[2] + box.half[1]];
					yield {
						key: `thing/${thing.id}/${k}`,
						distance,
						bottom: low,
						top,
						stand: top,
						reaches: () => true,
						create: () => describeBox(box, grid.toEasting(x, 0), grid.toNorthing(y, 0)),
					};
				}
			}
		}
	}

	/** The roads of the chunk that has a place, as far as is known yet. */
	#roads(easting: number, northing: number): readonly RoadPiece[] {
		const { vectors } = this.#options.features;
		const { x, y } = vectors.grid.chunkAt(easting, northing);
		const data = vectors.chunk(x, y)?.data;
		if (!data) return [];
		let found = this.#pieces.get(data);
		if (!found) this.#pieces.set(data, (found = roadPieces(data.records.ways)));
		return found;
	}

	/** Trees whose trunks are within reach. */
	*#trees(easting: number, northing: number, reach: number): Generator<Obstacle> {
		const layer = this.#options.features.trees;
		const { grid } = layer;
		const span = reach + WIDEST_TRUNK + MOVED_TRUNK;
		const first = grid.chunkAt(easting - span, northing - span);
		const last = grid.chunkAt(easting + span, northing + span);
		for (let y = first.y; y <= last.y; y++) {
			for (let x = first.x; x <= last.x; x++) {
				const trees = layer.chunk(x, y)?.data?.trees;
				if (!trees) continue;
				const roads = this.#roads(grid.toEasting(x, 1), grid.toNorthing(y, 1));
				const east = (easting - grid.toEasting(x, 0)) * 100;
				const north = (northing - grid.toNorthing(y, 0)) * 100;
				for (let k = firstTree(trees.north, north - span * 100); k < trees.count; k++) {
					if (trees.north[k]! > north + span * 100) break;
					// Where it is drawn, which can be a little way off where it was found.
					if (Math.abs(trees.east[k]! - east) > span * 100) continue;
					const [atEast, atNorth] = standClear(
						roads,
						trees.east[k]! / 100,
						trees.north[k]! / 100,
					).map((metres) => Math.round(metres * 100)) as [number, number];
					const away = Math.hypot(atEast - east, atNorth - north) / 100;
					if (away > reach + WIDEST_TRUNK) continue;
					const height = trees.height[k]! / 100;
					const { trunkRadius } = treeShape(height, trees.crown[k]! / 100, trees.type[k]!);
					const distance = Math.max(0, away - trunkRadius);
					if (distance > reach) continue;
					const ground = trees.ground[k]! / 100;
					yield {
						// Made again if it turns out that there is a road where it was.
						key: `tree/${x}/${y}/${k}/${atEast},${atNorth}`,
						distance,
						bottom: -Infinity,
						top: ground + height,
						stand: ground + height,
						reaches: () => true,
						create: () => ({
							description: RAPIER.ColliderDesc.cylinder(height / 2, trunkRadius),
							easting: grid.toEasting(x, atEast),
							northing: grid.toNorthing(y, atNorth),
							height: ground + height / 2,
						}),
					};
				}
			}
		}
	}
}

function describeStretch(barrier: BarrierRecord, k: number, easting: number, northing: number) {
	const [from, to] = [barrier.line[k - 1]!, barrier.line[k]!];
	const low = Math.min(from[2], to[2]) - BARRIER_FOOT;
	const high = Math.max(from[2] + barrier.heights[k - 1]!, to[2] + barrier.heights[k]!);
	const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
	// Turned about the vertical, from east towards north.
	const turn = Math.atan2(to[1] - from[1], to[0] - from[0]) / 2;
	return {
		description: RAPIER.ColliderDesc.cuboid(
			length / 200,
			(high - low) / 200,
			Math.max(barrier.widths[k - 1]!, barrier.widths[k]!) / 200,
		).setRotation({ x: 0, y: Math.sin(turn), z: 0, w: Math.cos(turn) }),
		easting: easting + (from[0] + to[0]) / 200,
		northing: northing + (from[1] + to[1]) / 200,
		height: (low + high) / 200,
	};
}

function describeBox({ middle, half, x }: Box, easting: number, northing: number) {
	// Turned about the vertical, from east towards north.
	const turn = Math.atan2(x[1], x[0]) / 2;
	return {
		description: RAPIER.ColliderDesc.cuboid(...half).setRotation({
			x: 0,
			y: Math.sin(turn),
			z: 0,
			w: Math.cos(turn),
		}),
		easting: easting + middle[0],
		northing: northing + middle[1],
		height: middle[2],
	};
}

function describeSolid(solid: Solid, easting: number, northing: number) {
	const { positions, index } = extrudeSolid(solid);
	return {
		description: RAPIER.ColliderDesc.trimesh(positions, index),
		easting,
		northing,
		height: 0,
	};
}
