import { loadRedirects, type Redirect, type World } from "@ascorbic/cursus/data";
import type { WorldPosition } from "@ascorbic/cursus/physics";
import {
	type Feature,
	type FeatureStreamer,
	type Pick,
	pickFeature,
	type TileStreamer,
} from "@ascorbic/cursus/streaming";
import { type PerspectiveCamera, Vector3 } from "three/webgpu";
import { Checklist, saveKey, type Store } from "./checklist.ts";
import { chooseVisits } from "./choose-visits.ts";
import {
	describeBarrier,
	describeDirection,
	describeFeature,
	describeKind,
	describeUse,
} from "./describe.ts";
import { startingPlace } from "./starting-place.ts";

/** How near on foot counts as a visit, in metres. */
const ARRIVED = 5;

/** The elements that show what is pointed at and the list. */
export interface ExplorerElements {
	info: HTMLElement;
	checklist: HTMLElement;
	title: HTMLElement;
	items: HTMLElement;
	note: HTMLElement;
}

function line(text: string, className?: string): HTMLElement {
	const element = document.createElement("div");
	element.textContent = text;
	if (className) element.className = className;
	return element;
}

/** Pointing at features, and the list of those to visit. */
export class Explorer {
	readonly #features: FeatureStreamer;
	readonly #streamer: TileStreamer;
	readonly #elements: ExplorerElements;
	readonly #store: Store;
	readonly #world: World;
	readonly #key: string;
	readonly #direction = new Vector3();
	#redirects: Map<string, Redirect> = new Map();
	#list: Checklist | undefined;
	#problem: string | undefined;
	#shown: string | undefined;
	#drawn = "";

	constructor(
		features: FeatureStreamer,
		streamer: TileStreamer,
		elements: ExplorerElements,
		store: Store,
	) {
		this.#features = features;
		this.#streamer = streamer;
		this.#elements = elements;
		this.#store = store;
		this.#world = features.world;
		const { game, reconstruction } = this.#world.manifest;
		this.#key = saveKey(game, reconstruction);
	}

	get checklist(): Checklist | undefined {
		return this.#list;
	}

	/** Brings back the saved list, or chooses a new one. */
	async start(): Promise<void> {
		try {
			this.#redirects = await loadRedirects(this.#world);
		} catch (error) {
			console.error(error);
			this.#problem = "Could not check whether anything on the list has been retired.";
		}
		this.#list = Checklist.load(this.#store, this.#key, this.#redirects);
		if (!this.#list) await this.restart();
	}

	/** Chooses the list afresh, and forgets what was visited. */
	async restart(): Promise<void> {
		const place = startingPlace(this.#world);
		if (!place) return;
		try {
			const visits = await chooseVisits(this.#world, place);
			if (visits.length === 0) return;
			this.#list = Checklist.start(this.#store, this.#key, visits, this.#redirects);
		} catch (error) {
			console.error(error);
			this.#problem = "Could not choose anything to visit.";
		}
	}

	/**
	 * Shows what is at a place on the screen, from -1 to 1 rightwards and
	 * upwards, and marks it as visited if it is on the list.
	 */
	point(camera: PerspectiveCamera, eye: WorldPosition, x: number, y: number): Pick | undefined {
		const {
			x: east,
			y: up,
			z: south,
		} = this.#direction.set(x, y, 0.5).unproject(camera).sub(camera.position).normalize();
		const pick = pickFeature(
			this.#features,
			{ ...eye, east, up, north: -south },
			{ groundAt: (easting, northing) => this.#streamer.surfaceAt(easting, northing) },
		);
		this.#show(pick?.feature);
		if (pick) {
			for (const { id } of this.#list?.remaining ?? []) {
				const feature = this.#features.index.get(id);
				// Pointing at a stone also points at the site around it.
				const within =
					feature?.kind === "site" &&
					this.#features.index.distanceTo(feature, pick.easting, pick.northing) === 0;
				if (within || pick.feature?.id === id) this.#list!.visit(id);
			}
		}
		return pick;
	}

	/** Puts away what was pointed at. */
	clear(): void {
		this.#show(undefined);
	}

	/** Marks whatever the player has walked up to, and brings the list up to date. */
	update(position: WorldPosition, onFoot: boolean, open: boolean): void {
		const list = this.#list;
		const { index } = this.#features;
		if (list && onFoot) {
			for (const { id } of list.remaining) {
				const feature = index.get(id);
				if (feature && index.distanceTo(feature, position.easting, position.northing) <= ARRIVED) {
					list.visit(id);
				}
			}
		}
		this.#draw(position, open);
	}

	#show(feature: Feature | undefined): void {
		if (feature?.id === this.#shown) return;
		this.#shown = feature?.id;
		const { info } = this.#elements;
		info.hidden = !feature;
		if (!feature) return;
		info.replaceChildren(
			line(describeFeature(feature), "name"),
			line(describeKind(feature)),
			...describeUse(feature).map((text) => line(text)),
			...describeBarrier(feature).map((text) => line(text)),
			line(feature.id, "id"),
		);
	}

	#draw(position: WorldPosition, open: boolean): void {
		const { checklist, title, items, note } = this.#elements;
		const list = this.#list;
		checklist.hidden = !list && !this.#problem;
		if (checklist.hidden) return;
		const { index } = this.#features;
		const nameOf = (id: string) => {
			const feature = index.get(id);
			return feature?.name ? `${feature.name} (${id})` : id;
		};
		const rows = (list?.visits ?? []).map(({ id, label, easting, northing }) => {
			const visited = list!.isVisited(id);
			const fate = list!.fate(id, nameOf);
			if (fate) {
				const mark = visited ? " You visited it before then." : "";
				return { state: "retired", label, detail: `Retired: ${fate}.${mark}` };
			}
			if (visited) return { state: "visited", label, detail: "Visited" };
			const east = easting - position.easting;
			const north = northing - position.northing;
			const feature = index.get(id);
			const away = feature
				? index.distanceTo(feature, position.easting, position.northing)
				: Math.hypot(east, north);
			return { state: "waiting", label, detail: describeDirection(away, east, north) };
		});
		const live = rows.filter(({ state }) => state !== "retired");
		const done = live.filter(({ state }) => state === "visited").length;
		const finished = list?.finished ?? false;
		const text = finished
			? live.length > 0
				? "You have visited everything on the list."
				: "Everything on the list has been retired."
			: this.#problem;
		const heading = `${finished ? "Finished" : "To visit"}: ${done} of ${live.length}`;

		// Most of the time nothing has changed.
		const drawn = JSON.stringify([open, heading, rows, text]);
		if (drawn === this.#drawn) return;
		this.#drawn = drawn;
		title.textContent = heading;
		title.ariaExpanded = String(open);
		checklist.classList.toggle("open", open);
		checklist.classList.toggle("finished", finished);
		items.replaceChildren(
			...rows.map(({ state, label, detail }) => {
				const item = document.createElement("li");
				item.className = state;
				item.append(line(label, "name"), line(detail, "detail"));
				return item;
			}),
		);
		note.textContent = text ?? "";
		note.hidden = text === undefined;
	}
}
