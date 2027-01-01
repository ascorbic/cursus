const MAX_PITCH = (89 * Math.PI) / 180;
const MIN_FLY_SPEED = 2;
const MAX_FLY_SPEED = 2000;
/** An ordinary walking pace, in metres per second. */
const STROLL = 1.4;
const SPEED_STEP = 1.5;

/** How much faster than running the player can go when walking by itself. */
export const MAX_AUTOWALK_FACTOR = 4;

/** What one kind of input is asking for at the moment. */
export interface InputSource {
	/** From -1 to 1, along the view, to its right, and upwards. */
	readonly forward: number;
	readonly right: number;
	readonly up: number;
	/** Run, or fly faster. */
	readonly fast: boolean;
	readonly jump: boolean;
}

/** Something done once each time a key or button is pressed. */
export type Action =
	| "fly"
	| "land"
	| "autowalk"
	| "faster"
	| "slower"
	| "reset"
	| "gpu"
	| "hide"
	| "help"
	| "expand"
	| "show-readout"
	| "checklist"
	| "restart";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * The movement and view that the player is asking for. Each kind of input adds
 * itself as a source, and calls `turn` and `act`. Angles are in radians.
 */
export class Controls implements InputSource {
	/** Clockwise from north. */
	bearing: number;
	/** Upwards from the horizon. */
	pitch = 0;
	/** Metres per second when flying. */
	flySpeed = 60;
	/** Metres per second when walking by itself. Starts at the running speed. */
	autowalkSpeed: number;
	/** Called for each action. */
	onAction: ((action: Action) => void) | undefined;
	readonly #runSpeed: number;
	readonly #sources: InputSource[] = [];

	constructor(bearing: number, runSpeed: number) {
		this.bearing = bearing;
		this.autowalkSpeed = this.#runSpeed = runSpeed;
	}

	addSource(source: InputSource): void {
		this.#sources.push(source);
	}

	turn(right: number, up: number): void {
		this.bearing = (this.bearing + right) % (2 * Math.PI);
		this.pitch = clamp(this.pitch + up, -MAX_PITCH, MAX_PITCH);
	}

	act(action: Action): void {
		this.onAction?.(action);
	}

	scaleFlySpeed(factor: number): void {
		this.flySpeed = clamp(this.flySpeed * factor, MIN_FLY_SPEED, MAX_FLY_SPEED);
	}

	/** Changes the speed of flying, or of walking by itself, by whole steps. */
	stepSpeed(steps: number, flying: boolean): void {
		const factor = SPEED_STEP ** steps;
		if (flying) {
			this.scaleFlySpeed(factor);
		} else {
			this.autowalkSpeed = clamp(
				this.autowalkSpeed * factor,
				Math.min(STROLL, this.#runSpeed),
				this.#runSpeed * MAX_AUTOWALK_FACTOR,
			);
		}
	}

	get forward(): number {
		return this.#axis("forward");
	}

	get right(): number {
		return this.#axis("right");
	}

	get up(): number {
		return this.#axis("up");
	}

	get fast(): boolean {
		return this.#sources.some((source) => source.fast);
	}

	get jump(): boolean {
		return this.#sources.some((source) => source.jump);
	}

	/** Whether the player is asking to move. */
	get moving(): boolean {
		return this.forward !== 0 || this.right !== 0 || this.up !== 0 || this.jump;
	}

	/** Sources add up, so opposite ones cancel, but never exceed one source at full. */
	#axis(name: "forward" | "right" | "up"): number {
		let sum = 0;
		for (const source of this.#sources) sum += source[name];
		return clamp(sum, -1, 1);
	}
}
