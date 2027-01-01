import { gridReference, loadWorld } from "@ascorbic/cursus/data";
import { Walker, type WalkerInput, type WorldPosition } from "@ascorbic/cursus/physics";
import { TerrainRenderer } from "@ascorbic/cursus/rendering";
import { TileStreamer, WorkerJobRunner } from "@ascorbic/cursus/streaming";
import { PerspectiveCamera, Scene, WebGPURenderer } from "three/webgpu";
import { type Action, Controls } from "./controls.ts";
import { FrameStats } from "./frame-stats.ts";
import { bindKeyboardAndMouse } from "./keyboard-mouse.ts";
import { compactReadout, Panels, watchScreenSize } from "./panels.ts";
import { readSettings } from "./settings.ts";
import { addSky } from "./sky.ts";
import { startingPlace } from "./starting-place.ts";
import { bindTouch, hasTouch } from "./touch-controls.ts";
import { readWalk, topSpeed } from "./walking.ts";

const EYE_HEIGHT = 1.65;
const READOUT_INTERVAL = 250;

function element<T extends HTMLElement>(id: string): T {
	const found = document.getElementById(id);
	if (!found) throw new Error(`The page has no #${id}`);
	return found as T;
}

const viewer = element("viewer");
const canvas = element<HTMLCanvasElement>("view");
const readout = element("readout");
const readoutText = element("readout-text");
const speedValue = element("speed-value");
const message = element("message");
const help = element("help");

function showMessage(text: string | undefined): void {
	message.hidden = text === undefined;
	if (text !== undefined && message.textContent !== text) message.textContent = text;
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function start(): Promise<void> {
	const settings = readSettings(location.href);
	const renderer = new WebGPURenderer({
		canvas,
		antialias: true,
		forceWebGL: settings.forceWebGL,
		// Keeps depth precise from the player's feet to the horizon.
		reversedDepthBuffer: true,
	});
	const [world] = await Promise.all([loadWorld(settings.world), renderer.init()]);
	const place = startingPlace(world);
	if (!place) throw new Error("This world has no terrain tiles");
	const isWebGPU = "isWebGPUBackend" in renderer.backend;

	const jobs = new WorkerJobRunner();
	const streamer = new TileStreamer({ world, jobs });
	const terrain = new TerrainRenderer({ streamer, jobs });
	const runSpeed = 5.5 * settings.speed;
	const walker = await Walker.create(
		{ streamer, walkSpeed: 1.8 * settings.speed, runSpeed: topSpeed(runSpeed) },
		settings.easting ?? place.easting,
		settings.northing ?? place.northing,
	);

	const scene = new Scene();
	scene.add(terrain.object);
	const setHaze = addSky(scene, settings.fog);
	const camera = new PerspectiveCamera(65, 1, 0.1, 100_000);
	camera.rotation.order = "YXZ";

	const controls = new Controls((settings.bearing * Math.PI) / 180, runSpeed);
	bindKeyboardAndMouse(canvas, controls);
	bindTouch(viewer, canvas, element("stick"), controls);
	const panels = new Panels(watchScreenSize(() => showState()));
	const stats = new FrameStats();
	const input: WalkerInput = { east: 0, north: 0, run: false, jump: false };
	const eye: WorldPosition = { easting: 0, northing: 0, height: 0 };
	const fly: WorldPosition = { easting: 0, northing: 0, height: 0 };
	let flying = false;
	let autowalk = settings.autowalk;
	/** Until the first view is complete, and after jumping elsewhere. */
	let arriving = true;
	let lastTime = 0;
	let lastReadout = 0;
	let work = 0;

	/** Makes the page match the state above. */
	function showState(): void {
		readout.hidden = arriving || !panels.readout;
		readout.classList.toggle("expanded", panels.expanded);
		readoutText.ariaExpanded = String(panels.expanded);
		element("show-readout").hidden = arriving || panels.readout;
		help.hidden = !panels.help;
		for (const id of ["land", "up", "down"]) element(id).hidden = !flying;
		for (const id of ["autowalk", "jump"]) element(id).hidden = flying;
		element("fly").ariaPressed = String(flying);
		element("autowalk").ariaPressed = String(autowalk);
		element("speed").hidden = !flying && !autowalk;
		updateText();
	}

	/** The parts that change without an action: the wheel sets the speed too. */
	function updateText(): void {
		const speed = flying ? controls.flySpeed : controls.autowalkSpeed;
		speedValue.textContent = `${speed.toFixed(speed < 10 ? 1 : 0)} m/s`;
		if (!readout.hidden) updateReadout();
	}

	const actions: Record<Action, () => void> = {
		fly() {
			flying = !flying;
			if (flying) Object.assign(fly, eye);
			panels.help = false;
		},
		land() {
			if (!flying) return;
			walker.teleport(fly.easting, fly.northing);
			flying = false;
			arriving = true;
		},
		autowalk() {
			autowalk = !autowalk;
			panels.help = false;
		},
		faster: () => controls.stepSpeed(1, flying),
		slower: () => controls.stepSpeed(-1, flying),
		reset: () => stats.reset(),
		hide: () => panels.toggleAll(),
		help: () => (panels.help = !panels.help),
		expand: () => panels.toggleExpanded(),
		"show-readout": () => (panels.readout = true),
	};
	controls.onAction = (action) => {
		actions[action]();
		showState();
	};

	// The canvas's own size, which follows the address bar and rotation. It is applied at the
	// start of the next frame, because resizing clears the canvas.
	let width = canvas.clientWidth;
	let height = canvas.clientHeight;
	new ResizeObserver(() => {
		width = canvas.clientWidth;
		height = canvas.clientHeight;
	}).observe(canvas);
	let drawnWidth = 0;
	let drawnHeight = 0;
	let drawnRatio = 0;
	function resize(): void {
		const ratio = Math.min(devicePixelRatio, settings.pixelRatio);
		if (width === drawnWidth && height === drawnHeight && ratio === drawnRatio) return;
		if (width === 0 || height === 0) return;
		drawnWidth = width;
		drawnHeight = height;
		drawnRatio = ratio;
		renderer.setPixelRatio(ratio);
		renderer.setSize(width, height, false);
		camera.aspect = width / height;
		camera.updateProjectionMatrix();
	}
	resize();

	// Time spent in a hidden tab is not a slow frame.
	document.addEventListener("visibilitychange", () => (lastTime = 0));

	function moveFlying(seconds: number): void {
		const speed = controls.flySpeed * (controls.fast ? 4 : 1) * seconds;
		const level = Math.cos(controls.pitch);
		const sin = Math.sin(controls.bearing);
		const cos = Math.cos(controls.bearing);
		const { forward, right, up } = controls;
		fly.easting += (forward * sin * level + right * cos) * speed;
		fly.northing += (forward * cos * level - right * sin) * speed;
		fly.height += (forward * Math.sin(controls.pitch) + up) * speed;
		const ground = streamer.heightAt(fly.easting, fly.northing);
		if (ground !== undefined) fly.height = Math.max(fly.height, ground + 1);
		Object.assign(eye, fly);
	}

	function updateReadout(): void {
		const { easting, northing, height } = eye;
		const run = stats.runSummary();
		if (!panels.expanded) {
			readoutText.textContent = compactReadout(gridReference(easting, northing), run);
			return;
		}
		const recent = stats.summary();
		const tiles = streamer.stats;
		const drawn = terrain.stats;
		const ms = (value: number) => value.toFixed(1).padStart(5);
		const lines = [
			`${gridReference(easting, northing) ?? "outside the National Grid"}  eye ${height.toFixed(1)} m`,
			`bearing ${Math.round(((controls.bearing * 180) / Math.PI + 360) % 360)}°  ${
				flying
					? `flying, ${controls.flySpeed.toFixed(0)} m/s`
					: walker.blocked
						? "edge of the loaded ground"
						: autowalk
							? "walking by itself"
							: "on foot"
			}`,
			`frame ms       median   95%  worst`,
			`  last 600     ${ms(recent.median)} ${ms(recent.p95)} ${ms(recent.worst)}`,
			`  since reset  ${ms(run.median)} ${ms(run.p95)} ${ms(run.worst)}`,
			`  ${stats.runFrames} frames, ${stats.runFramesOver50} over 50 ms; script ${work.toFixed(1)} ms`,
			`tiles  ${tiles.loaded} loaded, ${tiles.pending + tiles.active} pending${tiles.failed ? `, ${tiles.failed} failed` : ""}`,
			`meshes ${drawn.meshes} loaded, ${drawn.waiting} pending, ${drawn.visible} drawn (${(drawn.triangles / 1e6).toFixed(1)} M triangles)`,
			`${isWebGPU ? "WebGPU" : "WebGL 2"}${settings.forceWebGL ? " (forced)" : ""}`,
		];
		const error = tiles.failed > 0 ? streamer.lastError : terrain.lastError;
		if (error !== undefined) lines.push(describe(error));
		readoutText.textContent = lines.join("\n");
	}

	function frame(time: number): void {
		const began = performance.now();
		const elapsed = lastTime === 0 ? 0 : time - lastTime;
		lastTime = time;
		if (elapsed > 0 && !arriving) stats.record(elapsed);
		const seconds = Math.min(elapsed / 1000, 0.1);

		resize();
		readWalk(input, controls, { flying, autowalk, runSpeed });
		if (panels.noteMoving(controls.moving)) showState();
		streamer.beginFrame();
		walker.update(seconds, input);
		if (flying) {
			moveFlying(seconds);
		} else {
			walker.pose(eye);
			// Until the ground has loaded, look from a guess at its height.
			eye.height = walker.placed ? eye.height + EYE_HEIGHT : 100;
		}
		camera.rotation.set(controls.pitch, -controls.bearing, 0);
		terrain.update(camera, {
			easting: eye.easting,
			northing: eye.northing,
			height: eye.height,
			viewportHeight: renderer.domElement.height,
			seconds,
			immediate: arriving,
		});
		streamer.endFrame();
		setHaze(eye.height);
		renderer.render(scene, camera);

		if (arriving) {
			const { loaded, pending, active, failed } = streamer.stats;
			if ((walker.placed || flying) && terrain.lod.settled) {
				arriving = false;
				showMessage(undefined);
				stats.reset();
				showState();
			} else {
				let text = `Loading the ground: ${loaded} tiles`;
				if (failed > 0) {
					text = `Could not load ${failed} tiles: ${describe(streamer.lastError)}`;
				} else if (terrain.lod.settled && pending + active === 0) {
					text = `There is no ground to stand on here. ${usingTouch() ? "Tap Fly" : "Press F"} to fly.`;
				}
				showMessage(text);
			}
		}
		if (time - lastReadout >= READOUT_INTERVAL) {
			lastReadout = time;
			updateText();
		}
		work = work * 0.95 + (performance.now() - began) * 0.05;
	}
	showState();
	await renderer.setAnimationLoop(frame);

	// For trying things out in the browser's console, and for automated checks.
	Object.assign(globalThis, {
		cursus: { world, streamer, terrain, walker, renderer, controls, stats, fly },
	});
}

/** Instructions are for whichever input was used last, starting with the device's main one. */
function setInput(kind: "touch" | "keyboard"): void {
	document.body.dataset.input = kind;
}

function usingTouch(): boolean {
	return document.body.dataset.input === "touch";
}

function enableTouch(): void {
	document.body.classList.add("touch");
}

if (hasTouch()) enableTouch();
setInput(matchMedia("(pointer: coarse)").matches ? "touch" : "keyboard");
window.addEventListener("pointerdown", (event) => {
	if (event.pointerType === "mouse") {
		setInput("keyboard");
	} else {
		enableTouch();
		setInput("touch");
	}
});
window.addEventListener("keydown", () => setInput("keyboard"));

start().catch((error: unknown) => {
	console.error(error);
	showMessage(`The viewer could not start. ${describe(error)}`);
});
