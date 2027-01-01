import type { InputSource } from "./controls.ts";

/** Radians for each CSS pixel dragged: 200 pixels turn the view by 57 degrees. */
export const DRAG_SPEED = 0.005;

/** Distances from the centre of the stick, in CSS pixels. */
export const STICK = {
	/** Movement below this is ignored. */
	dead: 8,
	/** Full walking speed. */
	walk: 48,
	/** Running starts here, */
	run: 72,
	/** and stops when the thumb comes back to here. */
	stopRunning: 60,
} as const;

export interface StickState {
	forward: number;
	right: number;
	run: boolean;
}

/** Turns a thumb's distance from where it landed (y downwards) into movement. */
export function readStick(dx: number, dy: number, wasRunning: boolean): StickState {
	const distance = Math.hypot(dx, dy);
	if (distance <= STICK.dead) return { forward: 0, right: 0, run: false };
	const amount = Math.min(1, (distance - STICK.dead) / (STICK.walk - STICK.dead));
	return {
		forward: (-dy / distance) * amount,
		right: (dx / distance) * amount,
		run: distance >= (wasRunning ? STICK.stopRunning : STICK.run),
	};
}

/** Whether a touch that starts here takes the stick, rather than turning the view. */
export function inStickArea(x: number, y: number, width: number, height: number): boolean {
	return x < width / 2 && y > height * 0.45;
}

interface Stick extends StickState {
	readonly id: number;
	/** Where the thumb landed, and where it is now. */
	readonly startX: number;
	readonly startY: number;
	x: number;
	y: number;
}

/**
 * Works out what each finger is doing. A finger keeps the job it had when it
 * landed: pressing a control, moving the stick, or turning the view.
 */
export class TouchInput implements InputSource {
	readonly #turn: (right: number, up: number) => void;
	/** Names of the controls being pressed, by finger. */
	readonly #pressed = new Map<number, string>();
	#stick: Stick | undefined;
	#look: { id: number; x: number; y: number } | undefined;

	constructor(turn: (right: number, up: number) => void) {
		this.#turn = turn;
	}

	/** A finger landed on a control. */
	press(id: number, control: string): void {
		this.#pressed.set(id, control);
	}

	/** A finger landed on the view, which has the given size. */
	start(id: number, x: number, y: number, width: number, height: number): void {
		if (!this.#stick && inStickArea(x, y, width, height)) {
			this.#stick = { id, startX: x, startY: y, x, y, forward: 0, right: 0, run: false };
		} else {
			// Only the newest finger turns the view, so a pinch does nothing odd.
			this.#look = { id, x, y };
		}
	}

	move(id: number, x: number, y: number): void {
		const stick = this.#stick;
		const look = this.#look;
		if (stick?.id === id) {
			stick.x = x;
			stick.y = y;
			Object.assign(stick, readStick(x - stick.startX, y - stick.startY, stick.run));
		} else if (look?.id === id) {
			this.#turn((x - look.x) * DRAG_SPEED, (look.y - y) * DRAG_SPEED);
			look.x = x;
			look.y = y;
		}
	}

	end(id: number): void {
		this.#pressed.delete(id);
		if (this.#stick?.id === id) this.#stick = undefined;
		if (this.#look?.id === id) this.#look = undefined;
	}

	clear(): void {
		this.#pressed.clear();
		this.#stick = this.#look = undefined;
	}

	/** The stick in use, for drawing it. */
	get stick(): Readonly<Stick> | undefined {
		return this.#stick;
	}

	isPressed(control: string): boolean {
		for (const pressed of this.#pressed.values()) if (pressed === control) return true;
		return false;
	}

	get forward(): number {
		return this.#stick?.forward ?? 0;
	}

	get right(): number {
		return this.#stick?.right ?? 0;
	}

	get up(): number {
		return Number(this.isPressed("up")) - Number(this.isPressed("down"));
	}

	get fast(): boolean {
		return this.#stick?.run ?? false;
	}

	get jump(): boolean {
		return this.isPressed("jump");
	}
}
