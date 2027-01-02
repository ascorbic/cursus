import {
	BufferAttribute,
	type BufferGeometry,
	DynamicDrawUsage,
	Group,
	InstancedBufferAttribute,
	InstancedBufferGeometry,
	Mesh,
	type MeshLambertNodeMaterial,
	Sphere,
	Vector2,
	Vector3,
} from "three/webgpu";
import { uniform } from "three/tsl";
import type { ThingRecord } from "../data/vectors.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import { inSunlight } from "./daylight.ts";
import type { DetailTier } from "./detail-tiers.ts";
import { DRAW_ORDER } from "./draw-order.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";
import { createThingMaterials } from "./thing-materials.ts";
import { chance, facingOf, type Level, type ThingForm } from "./things/form.ts";
import { formOf } from "./things/index.ts";
import type { ShapeData } from "./things/shape.ts";

export interface ThingStats {
	/** Things drawn, in view or not, the draws that they take and their triangles. */
	things: number;
	draws: number;
	triangles: number;
	/** Models in GPU memory, and those still to be made. */
	models: number;
	waiting: number;
	gpuBytes: number;
}

interface Batch {
	readonly form: ThingForm;
	readonly model: unknown;
	readonly level: Level;
	shape: ShapeData | undefined;
	mesh: Mesh<InstancedBufferGeometry, MeshLambertNodeMaterial> | undefined;
	/** How many things it has room for. */
	room: number;
	/** What is to be drawn: metres from the anchor, and how each stands. */
	places: number[];
	stances: number[];
	/** Metres to the nearest of them. */
	nearest: number;
	/** The last search that found any. */
	seen: number;
}

/** Without a level of detail, things are only drawn from far off, and not as far. */
const PLAIN: DetailTier["things"] = { near: 0, reach: 0.45 };
/** Metres that the viewer moves before things are looked for again. */
const MOVED = 6;
/** Models made in a frame. Each takes a good part of a millisecond. */
const AT_ONCE = 2;
/** Searches for which the model of things that are gone is kept. */
const KEPT = 40;

/**
 * Draws every thing near the viewer that has a form: see `things/index.ts`. Things
 * with the same model are one draw, however many there are. It knows nothing of what any of them is.
 */
export class ThingRenderer {
	readonly object = new Group();
	readonly #features: FeatureStreamer;
	readonly #terrain: TerrainRenderer;
	readonly #origin = uniform(new Vector2());
	readonly #materials: Readonly<Record<string, MeshLambertNodeMaterial>>;
	readonly #batches = new Map<string, Batch>();
	/** Where what is drawn is measured from, on the lattice's whole metres, so that numbers stay small. */
	readonly #anchor = { easting: 0, northing: 0 };
	readonly #at = { easting: Infinity, northing: Infinity, changes: -1 };
	#tier: DetailTier["things"] = PLAIN;
	#search = 0;
	readonly #stats: ThingStats = {
		things: 0,
		draws: 0,
		triangles: 0,
		models: 0,
		waiting: 0,
		gpuBytes: 0,
	};

	constructor(options: { features: FeatureStreamer; terrain: TerrainRenderer }) {
		this.#features = options.features;
		this.#terrain = options.terrain;
		this.#materials = createThingMaterials({
			origin: this.#origin,
			viewer: options.terrain.viewer,
		});
		this.object.name = "things";
	}

	get stats(): Readonly<ThingStats> {
		return this.#stats;
	}

	/** Changes how far they are drawn, or goes back to what they have without a level of detail. */
	setTier(tier: DetailTier["things"] | undefined): void {
		this.#tier = tier ?? PLAIN;
		this.#at.easting = Infinity;
	}

	/** Call in every frame, after the terrain's update. */
	update(eye?: { easting: number; northing: number }): void {
		const { originEast, originNorth } = this.#terrain;
		this.#origin.value.set(originEast, originNorth);
		const { changes } = this.#features.vectors;
		if (eye) {
			const at = this.#at;
			const moved = Math.hypot(eye.easting - at.easting, eye.northing - at.northing);
			if (!(moved < MOVED) || at.changes !== changes) {
				this.#gather(eye);
				Object.assign(at, { easting: eye.easting, northing: eye.northing, changes });
			}
		}
		this.#make();
		const { easting, northing } = this.#anchor;
		for (const { mesh } of this.#batches.values()) {
			if (mesh) this.#terrain.toScene(easting, northing, 0, mesh.position);
		}
	}

	dispose(): void {
		for (const batch of this.#batches.values()) this.#drop(batch);
		this.#batches.clear();
		for (const material of Object.values(this.#materials)) material.dispose();
	}

	/** Finds what is near enough to draw, and which model each has. */
	#gather(eye: { easting: number; northing: number }): void {
		const { loaded, grid } = this.#features.vectors;
		this.#search++;
		this.#anchor.easting = Math.round(eye.easting);
		this.#anchor.northing = Math.round(eye.northing);
		for (const batch of this.#batches.values()) {
			batch.places = [];
			batch.stances = [];
			batch.nearest = Infinity;
		}
		for (const { x, y, data } of loaded) {
			const east = grid.toEasting(x, 0) - this.#anchor.easting;
			const north = grid.toNorthing(y, 0) - this.#anchor.northing;
			for (const thing of data!.records.things) {
				const form = formOf(thing);
				if (!form) continue;
				const [a, b] = [east + thing.e / 100, north + thing.n / 100];
				const away = Math.hypot(
					a - (eye.easting - this.#anchor.easting),
					b - (eye.northing - this.#anchor.northing),
				);
				// As far again as the viewer can go before it is asked again.
				if (away > form.reach * this.#tier.reach + MOVED) continue;
				const level = away <= form.near * this.#tier.near + MOVED ? "near" : "far";
				this.#batchFor(form, thing, level, away).add(a, b, thing);
			}
		}
		let things = 0;
		for (const [key, batch] of this.#batches) {
			const count = batch.places.length / 4;
			things += count;
			if (count > 0) batch.seen = this.#search;
			else if (this.#search - batch.seen > KEPT) {
				this.#drop(batch);
				this.#batches.delete(key);
				continue;
			}
			if (batch.shape) this.#fill(batch);
		}
		this.#stats.things = things;
	}

	#batchFor(form: ThingForm, thing: ThingRecord, level: Level, away: number) {
		const model = form.model(thing);
		const key = `${form.classes[0]}/${level}/${JSON.stringify(model)}`;
		let batch = this.#batches.get(key);
		if (!batch) {
			batch = {
				form,
				model,
				level,
				shape: undefined,
				mesh: undefined,
				room: 0,
				places: [],
				stances: [],
				nearest: Infinity,
				seen: this.#search,
			};
			this.#batches.set(key, batch);
		}
		batch.nearest = Math.min(batch.nearest, away);
		const { places, stances } = batch;
		return {
			add(east: number, north: number, of: ThingRecord) {
				const { up = 0, lean = [0, 0], stretch = 1 } = form.stance?.(of) ?? {};
				places.push(east, of.ground / 100 + up, -north, (facingOf(form, of) * Math.PI) / 180);
				stances.push(chance(of, 98), lean[0], lean[1], stretch);
			},
		};
	}

	/** Makes the models that are still wanted, the nearest first. */
	#make(): void {
		const wanted = [...this.#batches.values()]
			.filter(({ shape, places }) => !shape && places.length > 0)
			.sort((a, b) => a.nearest - b.nearest);
		for (const batch of wanted.slice(0, AT_ONCE)) {
			batch.shape = batch.form.build(batch.model, batch.level);
			this.#fill(batch);
		}
		const stats = this.#stats;
		stats.waiting = Math.max(0, wanted.length - AT_ONCE);
		stats.draws = stats.triangles = stats.models = stats.gpuBytes = 0;
		for (const { shape, mesh, room } of this.#batches.values()) {
			if (!shape || !mesh) continue;
			const { positions, surfaces, looks, grains, index } = shape;
			const count = mesh.visible ? mesh.geometry.instanceCount : 0;
			stats.models++;
			stats.draws += Number(mesh.visible);
			stats.triangles += (count * index.length) / 3;
			stats.gpuBytes += room * 32;
			for (const each of [positions, surfaces, looks, grains, index]) {
				stats.gpuBytes += each.byteLength;
			}
		}
	}

	/** Gives a batch's mesh the things that it has now. */
	#fill(batch: Batch): void {
		const { places, stances, shape, form } = batch;
		const count = places.length / 4;
		if (batch.mesh && count > batch.room) this.#drop(batch);
		if (!batch.mesh) {
			if (count === 0) return;
			batch.room = 2 ** Math.ceil(Math.log2(Math.max(4, count)));
			const geometry = new InstancedBufferGeometry();
			geometry.setAttribute("position", new BufferAttribute(shape!.positions, 3));
			geometry.setAttribute("thingSurface", new BufferAttribute(shape!.surfaces, 4, true));
			geometry.setAttribute("thingLook", new BufferAttribute(shape!.looks, 4, true));
			geometry.setAttribute("thingGrain", new BufferAttribute(shape!.grains, 2));
			geometry.setIndex(new BufferAttribute(shape!.index, 1));
			for (const name of ["thingPlace", "thingStance"]) {
				const attribute = new InstancedBufferAttribute(new Float32Array(batch.room * 4), 4);
				attribute.setUsage(DynamicDrawUsage);
				geometry.setAttribute(name, attribute);
			}
			geometry.boundingSphere = new Sphere();
			const material = this.#materials[form.material ?? "solid"];
			if (!material) throw new Error(`There is no material for things called ${form.material}`);
			batch.mesh = new Mesh(geometry as BufferGeometry, material) as unknown as NonNullable<
				Batch["mesh"]
			>;
			batch.mesh.renderOrder = DRAW_ORDER.solids;
			inSunlight(batch.mesh);
			this.object.add(batch.mesh);
		}
		const { mesh } = batch;
		mesh.visible = count > 0;
		mesh.geometry.instanceCount = count;
		if (count === 0) return;
		for (const [name, values] of [
			["thingPlace", places],
			["thingStance", stances],
		] as const) {
			const attribute = mesh.geometry.getAttribute(name) as InstancedBufferAttribute;
			attribute.set(values);
			attribute.needsUpdate = true;
		}
		const low = new Vector3(Infinity, Infinity, Infinity);
		const high = new Vector3(-Infinity, -Infinity, -Infinity);
		const at = new Vector3();
		let tallest = 1;
		for (let k = 0; k < count; k++) {
			at.set(places[k * 4]!, places[k * 4 + 1]!, places[k * 4 + 2]!);
			low.min(at);
			high.max(at);
			tallest = Math.max(tallest, stances[k * 4 + 3]!);
		}
		const sphere = mesh.geometry.boundingSphere!;
		sphere.center.addVectors(low, high).multiplyScalar(0.5);
		sphere.radius = low.distanceTo(high) / 2 + shape!.radius * tallest * 1.1;
	}

	#drop(batch: Batch): void {
		if (!batch.mesh) return;
		this.object.remove(batch.mesh);
		batch.mesh.geometry.dispose();
		batch.mesh = undefined;
	}
}
