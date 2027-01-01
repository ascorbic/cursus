import type { WalkerInput } from "@ascorbic/cursus/physics";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { Controls } from "../src/controls.ts";
import { Keyboard } from "../src/keyboard-mouse.ts";
import { compactReadout, Panels } from "../src/panels.ts";
import { DRAG_SPEED, readStick, STICK, TouchInput } from "../src/touch.ts";
import { readWalk, topSpeed } from "../src/walking.ts";

const WIDTH = 412;
const HEIGHT = 915;
const RUN_SPEED = 5.5;
const WALK_SPEED = 1.8;

let controls: Controls;
let keyboard: Keyboard;
let touch: TouchInput;

beforeEach(() => {
	controls = new Controls(0, RUN_SPEED);
	keyboard = new Keyboard();
	touch = new TouchInput((right, up) => controls.turn(right, up));
	controls.addSource(keyboard);
	controls.addSource(touch);
});

const start = (id: number, x: number, y: number) => touch.start(id, x, y, WIDTH, HEIGHT);

describe("readStick", () => {
	it("ignores the dead zone", () => {
		expect(readStick(0, 0, false)).toEqual({ forward: 0, right: 0, run: false });
		expect(readStick(5, -5, false)).toEqual({ forward: 0, right: 0, run: false });
	});

	it("is analogue from the dead zone to a full walk, and no further", () => {
		expect(readStick(0, -(STICK.dead + 0.001), false).forward).toBeCloseTo(0, 3);
		expect(readStick(0, -(STICK.dead + STICK.walk) / 2, false).forward).toBeCloseTo(0.5);
		expect(readStick(0, -STICK.walk, false)).toMatchObject({ forward: 1, run: false });
		expect(readStick(0, 500, false).forward).toBe(-1);
		const diagonal = readStick(300, -300, false);
		expect(Math.hypot(diagonal.forward, diagonal.right)).toBeCloseTo(1);
		expect(diagonal.forward).toBeCloseTo(diagonal.right);
	});

	it("runs past the outer ring, until the thumb comes well back", () => {
		expect(readStick(0, -(STICK.run - 1), false).run).toBe(false);
		expect(readStick(0, -STICK.run, false).run).toBe(true);
		expect(readStick(0, -(STICK.stopRunning + 1), true).run).toBe(true);
		expect(readStick(0, -(STICK.stopRunning - 1), true).run).toBe(false);
	});
});

describe("touch", () => {
	it("turns the view by the distance dragged, within limits", () => {
		start(1, 300, 300);
		expect(controls.bearing).toBe(0);
		touch.move(1, 340, 280);
		expect(controls.bearing).toBeCloseTo(40 * DRAG_SPEED);
		expect(controls.pitch).toBeCloseTo(20 * DRAG_SPEED);
		touch.move(1, 340, -5000);
		expect(controls.pitch).toBeCloseTo((89 * Math.PI) / 180);
		touch.move(1, 340, 5000);
		expect(controls.pitch).toBeCloseTo((-89 * Math.PI) / 180);
	});

	it("does not turn the view from a control", () => {
		touch.press(1, "jump");
		touch.move(1, 100, 100);
		expect(controls.jump).toBe(true);
		expect([controls.bearing, controls.pitch, controls.forward]).toEqual([0, 0, 0]);
		touch.end(1);
		expect(controls.jump).toBe(false);
	});

	it("moves with one finger while another looks", () => {
		start(1, 90, 800);
		start(2, 300, 500);
		touch.move(1, 90, 800 - STICK.walk);
		expect(controls.bearing).toBe(0);
		touch.move(2, 320, 500);
		expect(controls.bearing).toBeCloseTo(20 * DRAG_SPEED);
		expect(controls.forward).toBe(1);

		touch.end(1);
		expect(controls.forward).toBe(0);
		touch.move(1, 90, 100);
		expect(controls.forward).toBe(0);
		touch.move(2, 340, 500);
		expect(controls.bearing).toBeCloseTo(40 * DRAG_SPEED);
		touch.end(2);
		touch.move(2, 400, 500);
		expect(controls.bearing).toBeCloseTo(40 * DRAG_SPEED);
	});

	it("looks with the newest finger only, and with one that lands beside the stick", () => {
		start(1, 300, 500);
		start(2, 350, 500);
		touch.move(1, 200, 500);
		expect(controls.bearing).toBe(0);
		touch.move(2, 360, 500);
		expect(controls.bearing).toBeCloseTo(10 * DRAG_SPEED);

		start(3, 90, 800);
		start(4, 120, 800);
		touch.move(4, 130, 800);
		expect(controls.bearing).toBeCloseTo(20 * DRAG_SPEED);
		expect(controls.right).toBe(0);
	});

	it("flies up and down while held, and lets go of everything when cleared", () => {
		touch.press(1, "up");
		expect(controls.up).toBe(1);
		touch.press(2, "down");
		expect(controls.up).toBe(0);
		touch.end(1);
		expect(controls.up).toBe(-1);
		start(3, 90, 800);
		touch.move(3, 90, 800 - STICK.run);
		expect(controls.fast).toBe(true);
		touch.clear();
		expect([controls.up, controls.forward, controls.fast]).toEqual([0, 0, false]);
	});
});

describe("keyboard and touch together", () => {
	it("add up to no more than one of them, and cancel when opposed", () => {
		start(1, 90, 800);
		touch.move(1, 90, 800 - (STICK.dead + STICK.walk) / 2);
		expect(controls.forward).toBeCloseTo(0.5);
		keyboard.press("KeyW");
		expect(controls.forward).toBe(1);
		keyboard.release("KeyW");
		keyboard.press("KeyS");
		expect(controls.forward).toBeCloseTo(-0.5);
		touch.end(1);
		expect(controls.forward).toBe(-1);
	});

	it("let Shift run with the stick", () => {
		start(1, 90, 800);
		touch.move(1, 90, 800 - STICK.walk);
		expect(controls.fast).toBe(false);
		keyboard.press("ShiftLeft");
		expect(controls.fast).toBe(true);
		keyboard.clear();
		expect(controls.fast).toBe(false);
	});

	it("keeps the keys' meanings", () => {
		const codes = ["KeyF", "KeyG", "KeyP", "KeyR", "KeyH", "KeyW"];
		expect(codes.map((code) => keyboard.press(code))).toEqual([
			"fly",
			"land",
			"autowalk",
			"reset",
			"hide",
			undefined,
		]);
		keyboard.press("Space");
		expect([keyboard.jump, keyboard.up]).toEqual([true, 1]);
	});
});

describe("readWalk", () => {
	const input: WalkerInput = { east: 0, north: 0, run: false, jump: false };
	/** Speed that the walker makes of its input; see `Walker`. */
	function speed(autowalk = false): number {
		readWalk(input, controls, { flying: false, autowalk, runSpeed: RUN_SPEED });
		const length = Math.hypot(input.east, input.north);
		return ((input.run ? topSpeed(RUN_SPEED) : WALK_SPEED) * length) / Math.max(1, length);
	}

	it("walks and runs at the walker's usual speeds, diagonally too", () => {
		keyboard.press("KeyW");
		expect(speed()).toBeCloseTo(WALK_SPEED);
		keyboard.press("KeyD");
		expect(speed()).toBeCloseTo(WALK_SPEED);
		keyboard.press("ShiftLeft");
		expect(speed()).toBeCloseTo(RUN_SPEED);
		keyboard.release("KeyD");
		expect(speed()).toBeCloseTo(RUN_SPEED);
		expect(input.north).toBeGreaterThan(0);
	});

	it("walks slowly when the stick is pushed a little", () => {
		start(1, 90, 800);
		touch.move(1, 90, 800 - (STICK.dead + STICK.walk) / 2);
		expect(speed()).toBeCloseTo(WALK_SPEED / 2);
	});

	it("walks by itself at a running pace, which can be changed within limits", () => {
		expect(speed(true)).toBeCloseTo(RUN_SPEED);
		controls.stepSpeed(1, false);
		expect(speed(true)).toBeCloseTo(RUN_SPEED * 1.5);
		controls.stepSpeed(20, false);
		expect(speed(true)).toBeCloseTo(RUN_SPEED * 4);
		controls.stepSpeed(-20, false);
		expect(speed(true)).toBeCloseTo(1.4);
		expect(controls.flySpeed).toBe(60);
		controls.stepSpeed(1, true);
		expect(controls.flySpeed).toBe(90);
	});

	it("stands still while flying", () => {
		keyboard.press("KeyW");
		keyboard.press("Space");
		readWalk(input, controls, { flying: true, autowalk: true, runSpeed: RUN_SPEED });
		expect([Math.abs(input.east), Math.abs(input.north), input.jump]).toEqual([0, 0, false]);
	});
});

describe("Panels", () => {
	it("starts as one line on a small screen, and remembers a choice", () => {
		let small = true;
		const panels = new Panels(() => small);
		expect(panels.expanded).toBe(false);
		small = false;
		expect(panels.expanded).toBe(true);
		panels.toggleExpanded();
		expect(panels.expanded).toBe(false);
	});

	it("puts the help away when the player sets off, not while they keep going", () => {
		const panels = new Panels(() => true);
		expect(panels.noteMoving(false)).toBe(false);
		expect(panels.noteMoving(true)).toBe(true);
		expect([panels.help, panels.readout]).toEqual([false, true]);
		panels.help = true;
		expect(panels.noteMoving(true)).toBe(false);
		expect(panels.help).toBe(true);
	});

	it("hides everything, then brings it back", () => {
		const panels = new Panels(() => false);
		panels.toggleAll();
		expect([panels.help, panels.readout]).toEqual([false, false]);
		panels.toggleAll();
		expect([panels.help, panels.readout]).toEqual([true, true]);
	});

	it("fits the position and frame times on a line", () => {
		expect(compactReadout("SU 10519 40520", { median: 8.3, p95: 8.4, worst: 25 })).toBe(
			"SU 10519 40520  8.3 / 8.4 / 25.0 ms",
		);
	});
});
