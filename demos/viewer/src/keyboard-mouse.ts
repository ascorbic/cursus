import type { Action, Controls, InputSource } from "./controls.ts";

/** Radians for each pixel that the mouse moves. */
const LOOK_SPEED = 0.0022;

const ACTIONS: Readonly<Record<string, Action>> = {
	KeyF: "fly",
	KeyG: "land",
	KeyP: "autowalk",
	KeyR: "reset",
	KeyT: "gpu",
	KeyH: "hide",
	KeyL: "checklist",
};

/** The keys being held, by code. */
export class Keyboard implements InputSource {
	readonly #held = new Set<string>();

	press(code: string): Action | undefined {
		this.#held.add(code);
		return ACTIONS[code];
	}

	release(code: string): void {
		this.#held.delete(code);
	}

	clear(): void {
		this.#held.clear();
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

/** Feeds the keyboard, and the mouse over `canvas`, to `controls`. */
export function bindKeyboardAndMouse(canvas: HTMLElement, controls: Controls): void {
	const keyboard = new Keyboard();
	controls.addSource(keyboard);
	canvas.addEventListener("click", () => {
		if (document.pointerLockElement === canvas) return;
		// Refused if the lock was released a moment ago; another click works.
		Promise.resolve(canvas.requestPointerLock()).catch(() => {});
	});
	document.addEventListener("mousemove", (event) => {
		if (document.pointerLockElement !== canvas) return;
		controls.turn(event.movementX * LOOK_SPEED, -event.movementY * LOOK_SPEED);
	});
	canvas.addEventListener(
		"wheel",
		(event) => {
			event.preventDefault();
			controls.scaleFlySpeed(0.998 ** event.deltaY);
		},
		{ passive: false },
	);
	window.addEventListener("keydown", (event) => {
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.code === "Space") event.preventDefault();
		if (event.repeat) return;
		const action = keyboard.press(event.code);
		if (action) controls.act(action);
	});
	window.addEventListener("keyup", (event) => keyboard.release(event.code));
	window.addEventListener("blur", () => keyboard.clear());
}
