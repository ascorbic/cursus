import RAPIER, { type Collider, type World as RapierWorld } from "@dimforge/rapier3d-compat";
import type { Deck } from "../data/deck.ts";
import { buildDeckRails } from "../streaming/deck-rails.ts";
import { buildDeckMesh } from "../streaming/deck-mesh.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import type { LocalFrame } from "./local-frame.ts";

export interface CollisionDecksOptions {
	features: FeatureStreamer;
	frame: LocalFrame;
	world: RapierWorld;
	/** Metres around the player within which decks are solid. Default 64. */
	radius?: number;
}

/**
 * Makes the decks near the player solid, from above and from below. They are
 * built all at once and before anything else, because a player who reaches one
 * that is not there falls through to what is beneath.
 */
export class CollisionDecks {
	readonly #options: CollisionDecksOptions;
	readonly #placed = new Map<Deck, Collider>();
	#changes = -1;

	constructor(options: CollisionDecksOptions) {
		this.#options = options;
	}

	get count(): number {
		return this.#placed.size;
	}

	/** Builds and removes colliders around a position. Gives the decks that became solid. */
	update(easting: number, northing: number): Deck[] {
		const { features, world, radius = 64 } = this.#options;
		const { decks } = features;
		let changed = false;
		const gone = this.#changes === decks.changes ? undefined : new Set(decks);
		this.#changes = decks.changes;
		for (const [deck, collider] of this.#placed) {
			if (gone?.has(deck) !== false && deck.distanceTo(easting, northing) <= radius * 1.5) continue;
			world.removeCollider(collider, false);
			this.#placed.delete(deck);
			changed = true;
		}
		const built = [];
		for (const deck of decks.near(easting, northing, radius)) {
			if (this.#placed.has(deck)) continue;
			const collider = world.createCollider(describe(deck));
			collider.setTranslation(this.#translation(deck));
			this.#placed.set(deck, collider);
			built.push(deck);
			changed = true;
		}
		if (changed) world.step();
		return built;
	}

	/**
	 * Whether it is known what decks there are at a position, and all of those
	 * within `margin` metres are solid. Until then nothing may move there.
	 */
	covers(easting: number, northing: number, margin: number): boolean {
		const { features } = this.#options;
		if (!features.vectors.settledAt(easting, northing)) return false;
		for (const deck of features.decks.near(easting, northing, margin)) {
			if (!this.#placed.has(deck)) return false;
		}
		return true;
	}

	/** Moves the colliders after the local frame's origin has changed. */
	reposition(): void {
		for (const [deck, collider] of this.#placed) collider.setTranslation(this.#translation(deck));
		this.#options.world.step();
	}

	clear(): void {
		const { world } = this.#options;
		for (const collider of this.#placed.values()) world.removeCollider(collider, false);
		this.#placed.clear();
		world.step();
	}

	#translation({ grid, i, j }: Deck) {
		const { frame } = this.#options;
		return { x: frame.toX(grid.toEasting(i)), y: 0, z: frame.toZ(grid.toNorthing(j)) };
	}
}

function describe(deck: Deck): RAPIER.ColliderDesc {
	const { top, body } = buildDeckMesh(deck, true);
	// Nobody walks off the side of a bridge.
	const rails = buildDeckRails(deck);
	const parts = [top, body, ...(rails ? [rails] : [])];
	const positions = new Float32Array(parts.flatMap((part) => [...part.positions]));
	let first = 0;
	const index = new Uint32Array(
		parts.flatMap((part) => {
			const from = first;
			first += part.positions.length / 3;
			return Array.from(part.index, (vertex) => vertex + from);
		}),
	);
	return RAPIER.ColliderDesc.trimesh(positions, index);
}
