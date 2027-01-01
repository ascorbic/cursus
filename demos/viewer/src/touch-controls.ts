import type { Action, Controls } from "./controls.ts";
import { TapDetector } from "./taps.ts";
import { STICK, TouchInput } from "./touch.ts";

/** On-screen controls that act for as long as they are held, rather than once. */
const HELD = new Set(["jump", "up", "down"]);

/** Whether the device has a touchscreen, even if it has a mouse as well. */
export function hasTouch(): boolean {
	return navigator.maxTouchPoints > 0 || matchMedia("(any-pointer: coarse)").matches;
}

/**
 * Feeds touches, and presses of the on-screen controls by any pointer, to
 * `controls`, and calls `onTap` with the place in the page of each tap on the view. Controls are the elements in `viewer` with a `data-control` name.
 */
export function bindTouch(
	viewer: HTMLElement,
	canvas: HTMLElement,
	stick: HTMLElement,
	controls: Controls,
	onTap?: (x: number, y: number) => void,
): void {
	const touch = new TouchInput((right, up) => controls.turn(right, up));
	controls.addSource(touch);
	const taps = new TapDetector();
	const buttons = viewer.querySelectorAll<HTMLElement>("[data-control]");

	function draw(): void {
		for (const button of buttons) {
			button.classList.toggle("pressed", touch.isPressed(button.dataset.control!));
		}
		const active = touch.stick;
		stick.classList.toggle("active", active !== undefined);
		stick.classList.toggle("running", active?.run ?? false);
		// At rest, the style sheet says where it is.
		stick.style.left = active ? `${active.startX}px` : "";
		stick.style.top = active ? `${active.startY}px` : "";
		const dx = active ? active.x - active.startX : 0;
		const dy = active ? active.y - active.startY : 0;
		const scale = Math.min(1, STICK.run / Math.max(1, Math.hypot(dx, dy)));
		stick.style.setProperty("--x", `${dx * scale}px`);
		stick.style.setProperty("--y", `${dy * scale}px`);
	}

	const controlAt = (target: EventTarget | null) =>
		target instanceof Element
			? target.closest<HTMLElement>("[data-control]")?.dataset.control
			: undefined;

	viewer.addEventListener("pointerdown", (event) => {
		const control = controlAt(event.target);
		if (control !== undefined) {
			if (event.button !== 0) return;
			touch.press(event.pointerId, control);
			if (!HELD.has(control)) controls.act(control as Action);
		} else if (event.target === canvas && event.pointerType !== "mouse") {
			taps.start(event.pointerId, event.clientX, event.clientY, event.timeStamp);
			const { left, top, width, height } = canvas.getBoundingClientRect();
			touch.start(event.pointerId, event.clientX - left, event.clientY - top, width, height);
		} else {
			return;
		}
		draw();
	});
	// On the window, because a control may be hidden while a finger is on it.
	window.addEventListener("pointermove", (event) => {
		if (event.pointerType === "mouse") return;
		taps.move(event.pointerId, event.clientX, event.clientY);
		const { left, top } = canvas.getBoundingClientRect();
		touch.move(event.pointerId, event.clientX - left, event.clientY - top);
		if (touch.stick?.id === event.pointerId) draw();
	});
	for (const type of ["pointerup", "pointercancel"] as const) {
		window.addEventListener(type, (event) => {
			touch.end(event.pointerId);
			const tap = taps.end(event.pointerId, event.timeStamp);
			if (tap && type === "pointerup") onTap?.(tap.x, tap.y);
			draw();
		});
	}
	const clear = () => {
		touch.clear();
		draw();
	};
	window.addEventListener("blur", clear);
	document.addEventListener("visibilitychange", clear);

	// Screen readers and the Enter key click without a pointer, which has a count of 0.
	viewer.addEventListener("click", (event) => {
		const control = controlAt(event.target);
		if (event.detail === 0 && control !== undefined && !HELD.has(control)) {
			controls.act(control as Action);
		}
	});
	// Otherwise a clicked button keeps the focus, and the space bar presses it again.
	viewer.addEventListener("mousedown", (event) => {
		if (controlAt(event.target) !== undefined) event.preventDefault();
	});

	// The style sheet's `touch-action` stops scrolling and zooming. This also stops long
	// presses, and the imitation click after a tap, which would capture the mouse.
	viewer.addEventListener(
		"touchstart",
		(event) => {
			if (event.cancelable) event.preventDefault();
		},
		{ passive: false },
	);
	// Safari's own pinch events.
	viewer.addEventListener("gesturestart", (event) => event.preventDefault());
	let lastPointer = "";
	window.addEventListener("pointerdown", (event) => (lastPointer = event.pointerType), true);
	viewer.addEventListener("contextmenu", (event) => {
		if (lastPointer !== "mouse") event.preventDefault();
	});
}
