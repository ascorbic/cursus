import { gridReference, LandBeyond, loadWorld } from "@ascorbic/cursus/data";
import { Walker, type WalkerInput, type WorldPosition } from "@ascorbic/cursus/physics";
import {
	BackdropRenderer,
	BackgroundPipelines,
	CloseDetail,
	Daylight,
	drawExamples,
	FeatureRenderer,
	Sky,
	TerrainRenderer,
} from "@ascorbic/cursus/rendering";
import {
	FeatureStreamer,
	hasFeatures,
	loadBackdrop,
	TileStreamer,
	WorkerJobRunner,
} from "@ascorbic/cursus/streaming";
import { PerspectiveCamera, Scene, WebGPURenderer } from "three/webgpu";
import { type Action, Controls } from "./controls.ts";
import { DetailGovernor, measureRefresh, startingDetail } from "./detail.ts";
import { Explorer } from "./explorer.ts";
import { FrameGuard, rememberState } from "./frame-guard.ts";
import { FrameStats } from "./frame-stats.ts";
import { GpuTime } from "./gpu-time.ts";
import { bindKeyboardAndMouse } from "./keyboard-mouse.ts";
import { compactReadout, detailLine, Panels, watchScreenSize } from "./panels.ts";
import { addressOf } from "./map/memory.ts";
import { WorldMap } from "./map/world-map.ts";
import { readSettings } from "./settings.ts";
import { startingPlace } from "./starting-place.ts";
import { bindTouch, hasTouch } from "./touch-controls.ts";
import { readWalk, topSpeed } from "./walking.ts";

/** Milliseconds between frames beyond which the window is taken to have been out of sight. */
const OUT_OF_SIGHT = 5000;

const EYE_HEIGHT = 1.65;
const READOUT_INTERVAL = 250;
/** Milliseconds that the first view waits, once there is ground, for the GPU to be ready for everything else. */
const READY_WITHIN = 30_000;
/** Frames with nothing left to make, after which everything has been. */
const QUIET_FRAMES = 10;
/** Programs for the GPU to ask for at once. What has been asked for holds up frames in Firefox, whatever is shown. */
const AT_ONCE = 3;
/** How often to see what the cross in the middle of the view is on, in milliseconds. */
const POINT_INTERVAL = 150;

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
	// A level that was asked for by name is kept to.
	const governor = settings.detail === undefined ? new DetailGovernor() : undefined;
	if (governor) measureRefresh((interval) => (governor.interval = interval));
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
	const pipelines = new BackgroundPipelines(renderer);
	const isWebGPU = "isWebGPUBackend" in renderer.backend;

	const jobs = new WorkerJobRunner();
	const streamer = new TileStreamer({ world, jobs });
	const daylight = new Daylight();
	daylight.prepare(renderer);
	const terrain = new TerrainRenderer({ streamer, jobs, light: daylight });
	// Only a version 1 world has anything besides bare ground.
	const features = hasFeatures(world) ? new FeatureStreamer({ world, jobs }) : undefined;
	const standing = features && new FeatureRenderer({ features, terrain });
	const firstLevel =
		settings.detail ??
		startingDetail({
			webGPU: isWebGPU,
			touch: matchMedia("(pointer: coarse)").matches,
			memory: (navigator as { deviceMemory?: number }).deviceMemory,
		});
	const detail = new CloseDetail({
		streamer,
		jobs,
		terrain,
		...(standing && { features: standing }),
		light: daylight,
		level: firstLevel,
	});
	const runSpeed = 5.5 * settings.speed;
	const walker = await Walker.create(
		{
			streamer,
			...(features && { features }),
			walkSpeed: 1.8 * settings.speed,
			runSpeed: topSpeed(runSpeed),
		},
		settings.easting ?? place.easting,
		settings.northing ?? place.northing,
		settings.height,
	);

	const scene = new Scene();
	scene.add(terrain.object);
	if (standing) scene.add(standing.object);
	scene.add(detail.object, daylight.object);
	const sky = new Sky({
		light: daylight,
		cover: settings.clouds,
		...(settings.fog !== undefined && { haze: settings.fog }),
	});
	scene.add(sky.object);
	standing?.water.setSky(sky);
	if (settings.fog !== 0) scene.fogNode = sky.haze;
	let backdrop: BackdropRenderer | undefined;
	// Nothing waits for it: the land beyond the edge only adds to the view.
	loadBackdrop(world, jobs).then(
		(data) => {
			if (!data) return;
			streamer.beyond = new LandBeyond(data.beyond);
			backdrop = new BackdropRenderer({ world, data, terrain, jobs, sky });
			scene.add(backdrop.object);
		},
		(error: unknown) => console.error("Could not load the land beyond the edge", error),
	);
	const camera = new PerspectiveCamera(65, 1, 0.1, 100_000);
	camera.rotation.order = "YXZ";

	/** Where the player has clicked or tapped since the last frame, in CSS pixels. */
	let pointAt: { x: number; y: number } | undefined;
	// The starting place's own bearing is only for arriving there unasked.
	const bearing =
		settings.bearing ?? (settings.easting === undefined ? place.bearing : undefined) ?? 0;
	const controls = new Controls((bearing * Math.PI) / 180, runSpeed);
	bindKeyboardAndMouse(canvas, controls);
	bindTouch(viewer, canvas, element("stick"), controls, (x, y) => (pointAt = { x, y }));
	const explorer = features && new Explorer(features, streamer, element("info"));
	viewer.classList.toggle("has-features", explorer !== undefined);
	document.addEventListener("pointerlockchange", () => {
		viewer.classList.toggle("locked", document.pointerLockElement === canvas);
	});
	canvas.addEventListener("click", ({ clientX, clientY }) => {
		// With the mouse captured, the cross is always being followed.
		if (document.pointerLockElement !== canvas) pointAt = { x: clientX, y: clientY };
	});
	/** Whether the mouse was captured when the large map opened. */
	let wasLocked = false;
	const map = new WorldMap({
		world,
		parent: document.body,
		store: localStorage,
		setting: settings.map,
		onGo({ easting, northing }) {
			walker.teleport(easting, northing);
			flying = false;
			arriving = true;
			history.replaceState(
				null,
				"",
				addressOf(location.href, { easting, northing, bearing: controls.bearing }),
			);
			showState();
		},
		onOpen(open) {
			viewer.inert = open;
			if (open) {
				wasLocked = document.pointerLockElement === canvas;
				if (wasLocked) document.exitPointerLock();
			} else if (wasLocked) {
				// Refused after some keys; a click works.
				Promise.resolve(canvas.requestPointerLock()).catch(() => {});
			}
		},
	});
	const panels = new Panels(watchScreenSize(() => showState()));
	const stats = new FrameStats();
	const guard = new FrameGuard();
	const gpu = new GpuTime(renderer);
	gpu.on = settings.gpu;
	const resetRenderer = rememberState(renderer);
	const onDeviceLost = renderer.onDeviceLost.bind(renderer);
	renderer.onDeviceLost = (info) => {
		onDeviceLost(info);
		showMessage("The browser has lost the graphics device. Reload the page to go on.");
	};
	const input: WalkerInput = { east: 0, north: 0, run: false, jump: false };
	const eye: WorldPosition = { ...walker.position };
	const fly: WorldPosition = { easting: 0, northing: 0, height: 0 };
	let flying = false;
	let autowalk = settings.autowalk;
	/** Until the first view is complete, and after jumping elsewhere. */
	let arriving = true;
	/** Until all that the GPU needs has been made, which is only waited for once. */
	let preparing = true;
	let prepared = { drawn: 0, total: 0 };
	let groundAt: number | undefined;
	let quietFrames = 0;
	let lastTime = 0;
	let lastReadout = 0;
	let lastPoint = 0;
	let work = 0;
	/** Seconds since the frame before. */
	let mapSeconds = 0;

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
			walker.teleport(fly.easting, fly.northing, fly.height);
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
		gpu: () => (gpu.on = !gpu.on),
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
			const line = compactReadout(gridReference(easting, northing), run);
			readoutText.textContent = guard.count > 0 ? `${line}  error: ${describe(guard.last)}` : line;
			return;
		}
		const recent = stats.summary();
		const tiles = streamer.stats;
		const drawn = terrain.stats;
		const close = detail.stats;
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
			`  ${stats.runFrames} frames, ${(stats.runMissedShare * 100).toFixed(1)}% missed a refresh, ${stats.runFramesOver50} over 50 ms; script ${work.toFixed(1)} ms`,
			`  ${gpu.describe()}`,
			`tiles  ${tiles.loaded} loaded, ${tiles.pending + tiles.active} pending${tiles.failed ? `, ${tiles.failed} failed` : ""}`,
			`meshes ${drawn.meshes} loaded, ${drawn.waiting} pending, ${drawn.visible} drawn (${(drawn.triangles / 1e6).toFixed(1)} M triangles)`,
			...(standing && features
				? [
						`things ${standing.stats.solids} solid${standing.stats.trees ? `, ${standing.stats.trees} plain trees` : ""}, ${features.vectors.waiting + features.trees.waiting + standing.stats.waiting} chunks pending`,
					]
				: []),
			detailLine(detail.level, close),
			...(close?.trees
				? [
						`trees  ${close.trees.meshes} with leaves to ${close.trees.reach.toFixed(0)} m (${(close.trees.triangles / 1e6).toFixed(2)} M triangles)`,
					]
				: []),
			`${isWebGPU ? "WebGPU" : "WebGL 2"}${settings.forceWebGL ? " (forced)" : ""}`,
		];
		const error =
			tiles.failed > 0
				? streamer.lastError
				: (terrain.lastError ??
					features?.vectors.lastError ??
					features?.trees.lastError ??
					detail.lastError);
		if (error !== undefined) lines.push(describe(error));
		if (guard.count > 0)
			lines.push(`errors in frames: ${guard.count}, last: ${describe(guard.last)}`);
		readoutText.textContent = lines.join("\n");
	}

	/** Whether anything is being loaded or made, which holds up frames when it arrives. */
	function busy(): boolean {
		const { pending, active } = streamer.stats;
		const chunks = features ? features.vectors.waiting + features.trees.waiting : 0;
		const meshes = terrain.stats.waiting + (standing?.stats.waiting ?? 0);
		return pending + active + chunks + meshes > 0 || detail.busy;
	}

	function frame(time: number): void {
		const began = performance.now();
		guard.run(() => advance(time));
		guard.run(() => gpu.around(draw), resetRenderer);
		guard.run(() => afterDrawing(time));
		work = work * 0.95 + (performance.now() - began) * 0.05;
	}

	function draw(): void {
		sky.update(renderer, camera, terrain);
		pipelines.around(() => renderer.render(scene, camera));
	}

	function advance(time: number): void {
		const elapsed = lastTime === 0 ? 0 : time - lastTime;
		lastTime = time;
		// A gap of seconds is a window that was out of sight, when no frames are asked for, not a frame.
		if (elapsed > 0 && elapsed < OUT_OF_SIGHT && !arriving) {
			stats.record(elapsed);
			if (governor) detail.setLevel(governor.record(elapsed, detail.level, busy()));
		}
		const seconds = Math.min(elapsed / 1000, 0.1);
		mapSeconds = seconds;

		resize();
		readWalk(input, controls, { flying, autowalk, runSpeed });
		if (panels.noteMoving(controls.moving)) showState();
		streamer.beginFrame();
		features?.update(eye.easting, eye.northing);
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
		daylight.update(camera, terrain);
		guard.run(() => standing?.update(eye));
		guard.run(() => detail.update(eye, seconds, camera));
		guard.run(() => updateBackdrop());
		streamer.endFrame();
		// A world of bare ground has no close-up detail, whatever the device could draw.
		sky.setLevel(features ? detail.level : firstLevel);
		sky.blow(seconds);
	}

	function updateBackdrop(): void {
		if (!backdrop) return;
		// The level of detail can change at any time.
		if (backdrop.detail !== detail.surfaces) backdrop.setDetail(detail.surfaces);
		backdrop.update(eye);
	}

	/** Whether the first view has to wait for more than the ground. */
	function isPreparing(time: number): boolean {
		if (!preparing) return false;
		groundAt ??= time;
		prepared = drawExamples(scene, Math.max(0, AT_ONCE - pipelines.waiting));
		const isReady =
			pipelines.waiting === 0 && detail.hasMaterials && prepared.drawn === prepared.total;
		quietFrames = isReady ? quietFrames + 1 : 0;
		preparing = quietFrames < QUIET_FRAMES && time - groundAt < READY_WITHIN;
		return preparing;
	}

	function afterDrawing(time: number): void {
		if (explorer && !arriving) {
			if (pointAt) {
				const { left, top } = canvas.getBoundingClientRect();
				const x = ((pointAt.x - left) / width) * 2 - 1;
				explorer.point(camera, eye, x, 1 - ((pointAt.y - top) / height) * 2);
				lastPoint = time;
			} else if (document.pointerLockElement === canvas && time - lastPoint >= POINT_INTERVAL) {
				explorer.point(camera, eye, 0, 0);
				lastPoint = time;
			}
		}
		pointAt = undefined;

		if (arriving) {
			const { loaded, pending, active, failed } = streamer.stats;
			const hasGround = (walker.placed || flying) && terrain.lod.settled;
			if (hasGround && isPreparing(time)) {
				const { drawn, total } = prepared;
				showMessage(`Preparing the view: ${drawn} of ${total}. This takes longer the first time.`);
			} else if (hasGround) {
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
		const ground = streamer.surfaceAt(eye.easting, eye.northing);
		map.update(
			{
				easting: eye.easting,
				northing: eye.northing,
				height: ground === undefined ? 0 : eye.height - ground,
				bearing: controls.bearing,
				field: 2 * Math.atan(Math.tan((camera.fov * Math.PI) / 360) * camera.aspect),
			},
			mapSeconds,
		);
		if (time - lastReadout >= READOUT_INTERVAL) {
			lastReadout = time;
			updateText();
		}
	}
	showState();
	await renderer.setAnimationLoop(frame);

	// For trying things out in the browser's console, and for automated checks.
	Object.assign(globalThis, {
		cursus: {
			world,
			streamer,
			terrain,
			features,
			standing,
			detail,
			daylight,
			sky,
			scene,
			explorer,
			camera,
			eye,
			walker,
			renderer,
			pipelines,
			controls,
			stats,
			fly,
			governor,
			map,
		},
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
