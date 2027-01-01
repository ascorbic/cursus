const LOOK_SPEED = 0.0022;
const MAX_PITCH = (89 * Math.PI) / 180;

/** Keyboard and mouse state. Angles are in radians. */
export class Controls {
	/** Clockwise from north. */
	bearing: number;
	/** Upwards from the horizon. */
	pitch = 0;
	/** Metres per second when flying. */
	flySpeed = 60;
	/** Called with the code of each key as it is pressed, without repeats. */
	onPress: ((code: string) => void) | undefined;
	readonly #held = new Set<string>();

	constructor(element: HTMLElement, bearing: number) {
		this.bearing = bearing;
		element.addEventListener("click", () => {
			if (document.pointerLockElement === element) return;
			// Refused if the lock was released a moment ago; another click works.
			Promise.resolve(element.requestPointerLock()).catch(() => {});
		});
		document.addEventListener("mousemove", (event) => {
			if (document.pointerLockElement !== element) return;
			this.bearing = (this.bearing + event.movementX * LOOK_SPEED) % (2 * Math.PI);
			this.pitch = Math.min(
				MAX_PITCH,
				Math.max(-MAX_PITCH, this.pitch - event.movementY * LOOK_SPEED),
			);
		});
		element.addEventListener(
			"wheel",
			(event) => {
				event.preventDefault();
				this.flySpeed = Math.min(2000, Math.max(2, this.flySpeed * 0.998 ** event.deltaY));
			},
			{ passive: false },
		);
		window.addEventListener("keydown", (event) => {
			if (event.ctrlKey || event.metaKey || event.altKey) return;
			if (event.code === "Space") event.preventDefault();
			if (event.repeat) return;
			this.#held.add(event.code);
			this.onPress?.(event.code);
		});
		window.addEventListener("keyup", (event) => this.#held.delete(event.code));
		window.addEventListener("blur", () => this.#held.clear());
	}

	get forward(): number {
		return this.#axis("KeyW", "ArrowUp") - this.#axis("KeyS", "ArrowDown");
	}

	get right(): number {
		return this.#axis("KeyD", "ArrowRight") - this.#axis("KeyA", "ArrowLeft");
	}

	get up(): number {
		return this.#axis("KeyE", "Space") - this.#axis("KeyQ", "KeyC");
	}

	get fast(): boolean {
		return this.#held.has("ShiftLeft") || this.#held.has("ShiftRight");
	}

	get jump(): boolean {
		return this.#held.has("Space");
	}

	#axis(key: string, alternative: string): number {
		return this.#held.has(key) || this.#held.has(alternative) ? 1 : 0;
	}
}
