import RAPIER, {
	type Collider,
	type KinematicCharacterController,
	type World as RapierWorld,
} from "@dimforge/rapier3d-compat";
import type { Deck } from "../data/deck.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import type { TileStreamer } from "../streaming/tile-streamer.ts";
import { CollisionDecks } from "./collision-decks.ts";
import { CollisionFeatures, type CollisionFeaturesOptions } from "./collision-features.ts";
import { CollisionTerrain, type CollisionTerrainOptions } from "./collision-terrain.ts";
import { LocalFrame } from "./local-frame.ts";

export interface WalkerOptions {
	streamer: TileStreamer;
	/** Buildings, stones and trees to collide with. Call its `update` in every frame too. */
	features?: FeatureStreamer;
	/** Metres per second. Defaults 1.8 and 5.5. */
	walkSpeed?: number;
	runSpeed?: number;
	/** Speed of a jump as it leaves the ground, in metres per second. Default 4. */
	jumpSpeed?: number;
	/** Metres. Defaults 1.8 and 0.3. */
	height?: number;
	radius?: number;
	/** Steepest ground that can be climbed, in degrees. Default 50. */
	maxSlope?: number;
	/** Metres from the local frame's origin at which it moves. Default 512. */
	shiftDistance?: number;
	collision?: Omit<CollisionTerrainOptions, "streamer" | "frame" | "world">;
	obstacles?: Omit<CollisionFeaturesOptions, "features" | "frame" | "world" | "playerRadius">;
}

/** What the player is asking for. */
export interface WalkerInput {
	/** Direction to move in; lengths above 1 are treated as 1. */
	east: number;
	north: number;
	run: boolean;
	jump: boolean;
}

/** A position in the world. `height` is the player's feet, in metres above datum. */
export interface WorldPosition {
	easting: number;
	northing: number;
	height: number;
}

/** Physics steps per second. */
const STEP_RATE = 60;
const STEP = 1 / STEP_RATE;
/** Steps to catch up at once; after a longer stall, time is lost instead. */
const MAX_STEPS = 5;
const GRAVITY = 9.81;
/** Gap that Rapier keeps between the player and the ground. */
const SKIN = 0.01;
/** Solid ground needed beyond the player's own radius. */
const MARGIN = 0.1;
/** How far above the height asked for the surface to put a player on may be. */
const NEARLY = 0.5;

let initialised: Promise<void> | undefined;

/**
 * A player on foot. Its position is kept in 64-bit world coordinates, and only
 * each small movement is worked out by Rapier, in a local frame.
 */
export class Walker {
	readonly collision: CollisionTerrain;
	/** What stands on the ground, if the walker was given any features. */
	readonly obstacles: CollisionFeatures | undefined;
	/** What carries roads over gaps in the ground, likewise. */
	readonly decks: CollisionDecks | undefined;
	readonly frame: LocalFrame;
	readonly height: number;
	readonly radius: number;
	readonly walkSpeed: number;
	readonly runSpeed: number;
	readonly #jumpSpeed: number;
	readonly #features: FeatureStreamer | undefined;
	readonly #world: RapierWorld;
	readonly #controller: KinematicCharacterController;
	readonly #collider: Collider;
	readonly #position: WorldPosition;
	readonly #previous: WorldPosition;
	readonly #movement = { x: 0, y: 0, z: 0 };
	readonly #allowed = { east: 0, north: 0 };
	readonly #translation = { x: 0, y: 0, z: 0 };
	#velocityE = 0;
	#velocityN = 0;
	#velocityUp = 0;
	/** Where to put the player: on the highest surface that is not above this. */
	#from: number;
	#placed = false;
	#grounded = false;
	#blocked = false;
	#accumulator = 0;
	#shifts = 0;

	/**
	 * Loads the physics engine and creates a player. Ground is requested by
	 * `update`. For `height`, see `teleport`.
	 */
	static async create(
		options: WalkerOptions,
		easting: number,
		northing: number,
		height?: number,
	): Promise<Walker> {
		initialised ??= RAPIER.init();
		await initialised;
		return new Walker(options, easting, northing, height);
	}

	private constructor(
		options: WalkerOptions,
		easting: number,
		northing: number,
		height = Infinity,
	) {
		this.#from = height;
		this.#features = options.features;
		this.height = options.height ?? 1.8;
		this.radius = options.radius ?? 0.3;
		this.walkSpeed = options.walkSpeed ?? 1.8;
		this.runSpeed = options.runSpeed ?? 5.5;
		this.#jumpSpeed = options.jumpSpeed ?? 4;
		this.#position = { easting, northing, height: 0 };
		this.#previous = { easting, northing, height: 0 };
		this.frame = new LocalFrame(options.streamer.grid, options.shiftDistance);
		this.frame.recentre(easting, northing);
		// The player is moved by hand, so nothing in the engine falls.
		this.#world = new RAPIER.World({ x: 0, y: 0, z: 0 });
		this.collision = new CollisionTerrain({
			...options.collision,
			streamer: options.streamer,
			frame: this.frame,
			world: this.#world,
		});
		this.obstacles =
			options.features &&
			new CollisionFeatures({
				...options.obstacles,
				features: options.features,
				frame: this.frame,
				world: this.#world,
				playerRadius: this.radius,
				playerHeight: this.height,
			});
		this.decks =
			options.features &&
			new CollisionDecks({ features: options.features, frame: this.frame, world: this.#world });
		this.#collider = this.#world.createCollider(
			RAPIER.ColliderDesc.capsule(this.height / 2 - this.radius, this.radius),
		);
		this.#controller = this.#world.createCharacterController(SKIN);
		const maxSlope = ((options.maxSlope ?? 50) * Math.PI) / 180;
		this.#controller.setMaxSlopeClimbAngle(maxSlope);
		this.#controller.setMinSlopeSlideAngle(maxSlope);
		this.#controller.enableSnapToGround(0.5);
	}

	/** Position after the last physics step. Use `pose` for drawing. */
	get position(): Readonly<WorldPosition> {
		return this.#position;
	}

	/** Whether the ground has loaded and the player has been put on it. */
	get placed(): boolean {
		return this.#placed;
	}

	get grounded(): boolean {
		return this.#grounded;
	}

	/** Whether the last step was held back for want of loaded ground. */
	get blocked(): boolean {
		return this.#blocked;
	}

	/** How many times the local frame's origin has moved. */
	get originShifts(): number {
		return this.#shifts;
	}

	/**
	 * Moves the player elsewhere. They are put on the ground, or the roof, once
	 * it has loaded. Where a road is carried over something, that is on the road,
	 * unless `height`, in metres above datum, is beneath it.
	 */
	teleport(easting: number, northing: number, height = Infinity): void {
		this.#from = height;
		this.#position.easting = easting;
		this.#position.northing = northing;
		this.#placed = false;
		this.#grounded = false;
		this.#blocked = false;
		this.#velocityE = this.#velocityN = this.#velocityUp = 0;
		this.#accumulator = 0;
		this.obstacles?.clear();
		this.decks?.clear();
		this.#savePrevious();
	}

	/**
	 * Advances by a frame's time, in fixed steps. Call between the streamer's
	 * `beginFrame` and `endFrame`.
	 */
	update(seconds: number, input: WalkerInput): void {
		const position = this.#position;
		if (this.frame.recentre(position.easting, position.northing)) {
			this.collision.reposition();
			this.obstacles?.reposition();
			this.decks?.reposition();
			this.#shifts++;
		}
		this.collision.update(position.easting, position.northing);
		const built = this.decks?.update(position.easting, position.northing) ?? [];
		if (!this.#placed && !this.#place()) return;
		for (const deck of built) this.#climbOut(deck);
		this.obstacles?.update(position.easting, position.northing, position.height);

		this.#accumulator = Math.min(this.#accumulator + seconds, MAX_STEPS * STEP);
		// The tolerance stops a display at the same rate from skipping steps.
		while (this.#accumulator >= STEP - 1e-9) {
			this.#accumulator = Math.max(0, this.#accumulator - STEP);
			this.#savePrevious();
			this.#step(input);
		}
	}

	/** Position to draw the player at, between the last two physics steps. */
	pose(target: WorldPosition): WorldPosition {
		const t = this.#accumulator / STEP;
		const from = this.#previous;
		const to = this.#position;
		target.easting = from.easting + (to.easting - from.easting) * t;
		target.northing = from.northing + (to.northing - from.northing) * t;
		target.height = from.height + (to.height - from.height) * t;
		return target;
	}

	dispose(): void {
		this.#world.free();
	}

	#savePrevious(): void {
		this.#previous.easting = this.#position.easting;
		this.#previous.northing = this.#position.northing;
		this.#previous.height = this.#position.height;
	}

	#covers(easting: number, northing: number): boolean {
		const margin = this.radius + MARGIN;
		return (
			this.collision.covers(easting, northing, margin) &&
			(this.decks?.covers(easting, northing, margin) ?? true)
		);
	}

	/** Puts a player on a deck that became solid around them, as they could not get out of it. */
	#climbOut(deck: Deck): void {
		const { easting, northing, height } = this.#position;
		const top = deck.heightAt(easting, northing);
		if (top === undefined || height >= top || height + this.height <= top - deck.thickness) return;
		this.#position.height = top + SKIN;
		this.#savePrevious();
	}

	/**
	 * Reduces a movement to what stays on solid, loaded ground: all of it, one
	 * axis of it, or nothing. Leaves the result in `#allowed`.
	 */
	#allow(east: number, north: number): void {
		const { easting, northing } = this.#position;
		const allowed = this.#allowed;
		allowed.east = east;
		allowed.north = north;
		if (this.#covers(easting + east, northing + north)) return;
		this.#blocked = true;
		if (this.#covers(easting + east, northing)) allowed.north = 0;
		else if (this.#covers(easting, northing + north)) allowed.east = 0;
		else allowed.east = allowed.north = 0;
	}

	#place(): boolean {
		const { easting, northing } = this.#position;
		const ground = this.collision.heightAt(easting, northing);
		if (ground === undefined || !this.#covers(easting, northing)) return false;
		if (this.obstacles && !this.obstacles.settledAt(easting, northing)) return false;
		const surface =
			this.#features?.decks.floorAt(
				easting,
				northing,
				ground,
				this.#from + NEARLY,
				this.height + MARGIN,
			) ?? ground;
		const floor = this.obstacles?.floorAt(easting, northing, surface) ?? surface;
		this.#position.height = floor + SKIN;
		this.#savePrevious();
		this.#placed = true;
		this.#grounded = true;
		return true;
	}

	#step(input: WalkerInput): void {
		const position = this.#position;
		const length = Math.hypot(input.east, input.north);
		const speed = (input.run ? this.runSpeed : this.walkSpeed) / Math.max(1, length);
		// Reach the speed asked for within about a tenth of a second.
		const ease = this.#grounded ? 1 - Math.exp(-STEP * 20) : 1 - Math.exp(-STEP * 2);
		this.#velocityE += (input.east * speed - this.#velocityE) * ease;
		this.#velocityN += (input.north * speed - this.#velocityN) * ease;

		const jumping = input.jump && this.#grounded;
		this.#blocked = false;
		if (this.#grounded && !jumping && length === 0) {
			if (Math.hypot(this.#velocityE, this.#velocityN) < 0.01) {
				// Standing still: nothing to work out, and nothing moves.
				this.#velocityE = this.#velocityN = this.#velocityUp = 0;
				return;
			}
		}
		if (jumping) this.#velocityUp = this.#jumpSpeed;
		else if (this.#grounded) this.#velocityUp = -1;
		else this.#velocityUp = Math.max(this.#velocityUp - GRAVITY * STEP, -50);

		const allowed = this.#allowed;
		this.#allow(this.#velocityE * STEP, this.#velocityN * STEP);
		if (allowed.east === 0) this.#velocityE = 0;
		if (allowed.north === 0) this.#velocityN = 0;

		this.#translation.x = this.frame.toX(position.easting);
		this.#translation.y = position.height + this.height / 2;
		this.#translation.z = this.frame.toZ(position.northing);
		this.#collider.setTranslation(this.#translation);
		this.#movement.x = allowed.east;
		this.#movement.y = this.#velocityUp * STEP;
		this.#movement.z = -allowed.north;
		if (jumping) this.#controller.disableSnapToGround();
		this.#controller.computeColliderMovement(this.#collider, this.#movement);
		if (jumping) this.#controller.enableSnapToGround(0.5);
		this.#grounded = this.#controller.computedGrounded() && !jumping;
		const moved = this.#controller.computedMovement(this.#movement);

		// Sliding along a slope can turn the movement, so check it again.
		this.#allow(moved.x, -moved.z);
		position.easting += allowed.east;
		position.northing += allowed.north;
		position.height += moved.y;
		if (this.#velocityUp > 0 && moved.y <= 0) this.#velocityUp = 0;

		const ground = this.collision.heightAt(position.easting, position.northing);
		if (ground !== undefined && position.height < ground) {
			position.height = ground + SKIN;
			this.#grounded = true;
		}
	}
}
