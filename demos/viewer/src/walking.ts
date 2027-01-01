import type { WalkerInput } from "@ascorbic/cursus/physics";
import { type Controls, MAX_AUTOWALK_FACTOR } from "./controls.ts";

/**
 * Running speed to give the walker. It is the fastest the player can ever go,
 * because the walker's speeds are fixed; `readWalk` shortens its input to match.
 */
export function topSpeed(runSpeed: number): number {
	return runSpeed * MAX_AUTOWALK_FACTOR;
}

/** Turns what the player is asking for into input for a walker. */
export function readWalk(
	input: WalkerInput,
	controls: Controls,
	state: { flying: boolean; autowalk: boolean; runSpeed: number },
): void {
	const { flying, autowalk, runSpeed } = state;
	const forward = flying ? 0 : autowalk ? 1 : controls.forward;
	const right = flying ? 0 : controls.right;
	input.run = autowalk || controls.fast;
	input.jump = !flying && controls.jump;

	const speed = autowalk ? controls.autowalkSpeed : runSpeed;
	const scale = input.run
		? speed / topSpeed(runSpeed) / Math.max(1, Math.hypot(forward, right))
		: 1;
	const sin = Math.sin(controls.bearing);
	const cos = Math.cos(controls.bearing);
	input.east = (forward * sin + right * cos) * scale;
	input.north = (forward * cos - right * sin) * scale;
}
