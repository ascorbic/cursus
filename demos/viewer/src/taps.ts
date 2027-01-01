/** Longest time, in milliseconds, and distance, in CSS pixels, for a touch to be a tap. */
const LONGEST = 300;
const FURTHEST = 10;

/** Tells a tap from a finger that turns the view, moves the stick or rests on the screen. */
export class TapDetector {
	readonly #fingers = new Map<number, { x: number; y: number; time: number }>();

	start(id: number, x: number, y: number, time: number): void {
		this.#fingers.set(id, { x, y, time });
	}

	move(id: number, x: number, y: number): void {
		const finger = this.#fingers.get(id);
		if (finger && Math.hypot(x - finger.x, y - finger.y) > FURTHEST) this.#fingers.delete(id);
	}

	/** A finger was lifted. Returns where it tapped, if that is what it did. */
	end(id: number, time: number): { x: number; y: number } | undefined {
		const finger = this.#fingers.get(id);
		this.#fingers.delete(id);
		return finger && time - finger.time <= LONGEST ? { x: finger.x, y: finger.y } : undefined;
	}
}
