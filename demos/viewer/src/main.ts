import { gridReference, loadWorld } from "@ascorbic/cursus/data";
import { Walker, type WalkerInput, type WorldPosition } from "@ascorbic/cursus/physics";
import { TerrainRenderer } from "@ascorbic/cursus/rendering";
import { TileStreamer, WorkerJobRunner } from "@ascorbic/cursus/streaming";
import { PerspectiveCamera, Scene, WebGPURenderer } from "three/webgpu";
import { Controls } from "./controls.ts";
import { FrameStats } from "./frame-stats.ts";
import { readSettings } from "./settings.ts";
import { addSky } from "./sky.ts";

const EYE_HEIGHT = 1.65;
const READOUT_INTERVAL = 250;

function element<T extends HTMLElement>(id: string): T {
	const found = document.getElementById(id);
	if (!found) throw new Error(`The page has no #${id}`);
	return found as T;
}

const canvas = element<HTMLCanvasElement>("view");
const readout = element("readout");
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
	const world = await loadWorld(settings.world);
	const bounds = world.bounds();
	if (!bounds) throw new Error("This world has no terrain tiles");

	const renderer = new WebGPURenderer({
		canvas,
		antialias: true,
		forceWebGL: settings.forceWebGL,
		// Keeps depth precise from the player's feet to the horizon.
		reversedDepthBuffer: true,
	});
	await renderer.init();
	const isWebGPU = "isWebGPUBackend" in renderer.backend;

	const jobs = new WorkerJobRunner();
	const streamer = new TileStreamer({ world, jobs });
	const terrain = new TerrainRenderer({ streamer, jobs });
	const walker = await Walker.create(
		{ streamer, walkSpeed: 1.8 * settings.speed, runSpeed: 5.5 * settings.speed },
		settings.easting ?? (bounds.minE + bounds.maxE) / 2,
		settings.northing ?? (bounds.minN + bounds.maxN) / 2,
	);

	const scene = new Scene();
	scene.add(terrain.object);
	addSky(scene, settings.fog);
	const camera = new PerspectiveCamera(65, 1, 0.1, 100_000);
	camera.rotation.order = "YXZ";

	const controls = new Controls(canvas, (settings.bearing * Math.PI) / 180);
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

	controls.onPress = (code) => {
		if (code === "KeyF") {
			flying = !flying;
			if (flying) Object.assign(fly, eye);
		} else if (code === "KeyG" && flying) {
			walker.teleport(fly.easting, fly.northing);
			flying = false;
			arriving = true;
		} else if (code === "KeyP") {
			autowalk = !autowalk;
		} else if (code === "KeyR") {
			stats.reset();
		} else if (code === "KeyH") {
			readout.hidden = help.hidden = !help.hidden;
		}
	};

	function resize(): void {
		renderer.setPixelRatio(Math.min(devicePixelRatio, settings.pixelRatio));
		renderer.setSize(innerWidth, innerHeight, false);
		camera.aspect = innerWidth / innerHeight;
		camera.updateProjectionMatrix();
	}
	window.addEventListener("resize", resize);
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

	function readInput(): void {
		const sin = Math.sin(controls.bearing);
		const cos = Math.cos(controls.bearing);
		const forward = flying ? 0 : autowalk ? 1 : controls.forward;
		const right = flying ? 0 : controls.right;
		input.east = forward * sin + right * cos;
		input.north = forward * cos - right * sin;
		input.run = autowalk || controls.fast;
		input.jump = !flying && controls.jump;
	}

	function updateReadout(): void {
		const { easting, northing, height } = eye;
		const recent = stats.summary();
		const run = stats.runSummary();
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
		const error = streamer.lastError ?? terrain.lastError;
		if (error !== undefined) lines.push(describe(error));
		readout.textContent = lines.join("\n");
	}

	function frame(time: number): void {
		const began = performance.now();
		const elapsed = lastTime === 0 ? 0 : time - lastTime;
		lastTime = time;
		if (elapsed > 0 && !arriving) stats.record(elapsed);
		const seconds = Math.min(elapsed / 1000, 0.1);

		readInput();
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
		renderer.render(scene, camera);

		if (arriving) {
			const { loaded, pending, active, failed } = streamer.stats;
			if ((walker.placed || flying) && terrain.lod.settled) {
				arriving = false;
				readout.hidden = help.hidden;
				showMessage(undefined);
				stats.reset();
			} else {
				let text = `Loading the ground: ${loaded} tiles`;
				if (failed > 0) {
					text = `Could not load ${failed} tiles: ${describe(streamer.lastError)}`;
				} else if (terrain.lod.settled && pending + active === 0) {
					text = "There is no ground to stand on here. Press F to fly.";
				}
				showMessage(text);
			}
		}
		if (time - lastReadout >= READOUT_INTERVAL) {
			lastReadout = time;
			if (!readout.hidden) updateReadout();
		}
		work = work * 0.95 + (performance.now() - began) * 0.05;
	}
	await renderer.setAnimationLoop(frame);

	// For trying things out in the browser's console, and for automated checks.
	Object.assign(globalThis, {
		cursus: { world, streamer, terrain, walker, renderer, controls, stats, fly },
	});
}

start().catch((error: unknown) => {
	console.error(error);
	showMessage(`The viewer could not start. ${describe(error)}`);
});
