// Times seven views of the live site's world, as drawn by the last build of the viewer, so that what
// is added next can be measured against a known baseline. From the root of the repository:
//
//   pnpm build && pnpm --filter @demo/viewer time-views
//
//   --detail high|low|off   what level of detail to time (high)
//   --size 1920x1080        pixels to draw
//   --views down,avenue     which of the views, or others as name=easting,northing,height,bearing,pitch
//   --runs 3                times to go through them, of which the middle one counts
//   --webgl                 with the WebGL 2 fallback
//   --parts                 what each part of a view costs: how much faster it is without that part
//   --shots DIR             also keeps a picture of each view, with wind and clouds held still
//   --build DIR             another build than the last
//   --against DIR           also one to compare it with, turn and turn about, which is the only fair way
//                           on a machine that has other work
//   --world URL             another site to take the world from
//   --game patch            which of its worlds
//
// Frames are not held to the display's rate, so the time between them is what they cost. It needs
// a quiet machine: see that the load it prints is well below the number of cores.
//
// It looks for a Chromium that Playwright has installed, or takes the one that CURSUS_CHROMIUM names.
// The world is only kept in memory.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { availableParallelism, homedir, loadavg, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { WORLD_PATH } from "../src/world-path.ts";
import { worldHeaders } from "../world-server.ts";

/** Easting, northing, metres above the ground, bearing and pitch. */
const VIEWS: Readonly<Record<string, string>> = {
	down: "413330,142250,1.65,75,0",
	avenue: "401350,149935,1.65,90,0",
	wood: "413500,142300,1.65,200,0",
	inwood: "402020,142732,1.65,90,0",
	street: "403523,147734,1.65,0,0",
	above50: "403523,147650,50,0,-15",
	pines: "412500,146700,1.65,0,3",
};

/** Parts of a view, and what hides each and shows it again, as code for the page. */
const PARTS: Readonly<Record<string, readonly [hide: string, show: string]>> = {
	"all shadow maps": ["still(maps, 'renderShadow')", "free(maps, 'renderShadow')"],
	"trees in near map": ["only(casts, 1, 9)", "only(casts, 9, 1)"],
	"trees in far map": ["only(casts, 2, 9)", "only(casts, 9, 2)"],
	"near trees": ["hide(m => m.name === 'near trees')", "show()"],
	"far trees": ["hide(m => m.name === 'far trees')", "show()"],
	"grass and flowers": ["hide(m => m.parent === plants[0])", "show()"],
	"taller plants": ["hide(m => m.parent === plants[1])", "show()"],
	bushes: ["hide(m => within(m, 'shrubs'))", "show()"],
	barriers: ["hide(m => within(m, 'barriers'))", "show()"],
	buildings: ["hide(m => within(m, 'houses'))", "show()"],
	land: ["cursus.terrain.object.visible = false", "cursus.terrain.object.visible = true"],
	sky: ["hide(m => m.name === 'sky')", "show()"],
	"cloud picture": ["still(cursus.sky, 'update')", "free(cursus.sky, 'update')"],
	everything: ["cursus.scene.visible = false", "cursus.scene.visible = true"],
};

const { values: options } = parseArgs({
	options: {
		detail: { type: "string", default: "high" },
		size: { type: "string", default: "1920x1080" },
		views: { type: "string" },
		runs: { type: "string", default: "3" },
		seconds: { type: "string", default: "1.5" },
		webgl: { type: "boolean", default: false },
		parts: { type: "boolean", default: false },
		shots: { type: "string" },
		build: { type: "string" },
		against: { type: "string" },
		game: { type: "string", default: "patch" },
		world: { type: "string", default: "https://cursus.mk.gg" },
	},
});
const [width, height] = options.size.split("x").map(Number) as [number, number];
const build = resolve(
	options.build ?? join(import.meta.dirname, "../.cloudflare/output/v1/workers/default/assets"),
);
const views = (options.views?.split(/,(?=[a-z])/) ?? Object.keys(VIEWS)).map((view) => {
	const [name, place = VIEWS[view]] = view.split("=") as [string, string?];
	if (!place) throw new Error(`There is no view called ${name}`);
	return { name, place: place.split(",").map(Number) };
});

const TYPES: Readonly<Record<string, string>> = {
	".html": "text/html",
	".js": "text/javascript",
	".css": "text/css",
	".wasm": "application/wasm",
};

const kept = new Map<string, Promise<{ status: number; body: Buffer }>>();

/** Serves a build, and the world from the site that has it. */
async function serve(build: string) {
	const server = createServer((request, response) => {
		const { pathname } = new URL(request.url ?? "/", "http://localhost");
		const answer = async () => {
			if (!pathname.startsWith(WORLD_PATH)) {
				const path = pathname === "/" ? "/index.html" : pathname;
				const type = TYPES[extname(path)] ?? "application/octet-stream";
				return {
					status: 200,
					body: await readFile(join(build, path)),
					head: { "Content-Type": type },
				};
			}
			let got = kept.get(pathname);
			if (!got) {
				got = fetch(new URL(pathname, options.world)).then(async (from) => ({
					status: from.status,
					body: Buffer.from(await from.arrayBuffer()),
				}));
				kept.set(pathname, got);
			}
			// Node has already undone its compression.
			const { "Content-Encoding": _, ...head } = worldHeaders(pathname);
			return { ...(await got), head };
		};
		answer().then(
			({ status, body, head }) => response.writeHead(status, head).end(body),
			(error: unknown) => response.writeHead(404).end(String(error)),
		);
	});
	await new Promise<void>((done) => server.listen(0, "localhost", done));
	return { server, port: (server.address() as AddressInfo).port };
}

function findChromium(): string {
	if (process.env.CURSUS_CHROMIUM) return process.env.CURSUS_CHROMIUM;
	const mac = process.platform === "darwin";
	const cache = join(homedir(), mac ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
	const found = readdirSync(cache)
		.filter((name) => /^chromium-\d+$/.test(name))
		.toSorted((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
	for (const name of found) {
		const files = readdirSync(join(cache, name), { recursive: true }) as string[];
		const program = files.find((file) =>
			mac ? /\.app\/Contents\/MacOS\/[^/]+$/.test(file) : file.endsWith("/chrome"),
		);
		if (program) return join(cache, name, program);
	}
	throw new Error("No Chromium was found: name one with CURSUS_CHROMIUM");
}

async function openBrowser() {
	const profile = mkdtempSync(join(tmpdir(), "time-views-"));
	const browser = spawn(
		findChromium(),
		[
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			`--window-size=${width},${height}`,
			"--enable-unsafe-webgpu",
			...(process.platform === "darwin" ? ["--use-angle=metal"] : []),
			"--no-first-run",
			"--disable-dawn-features=timestamp_quantization",
			"--disable-gpu-vsync",
			"--disable-frame-rate-limit",
			"--disable-background-timer-throttling",
			"--disable-renderer-backgrounding",
			"--disable-backgrounding-occluded-windows",
			"about:blank",
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	const address = await new Promise<string>((done) => {
		let said = "";
		browser.stderr.on("data", (data) => {
			said += data;
			const found = /ws:\/\/\S+/.exec(said);
			if (found) done(found[0]);
		});
	});
	const { host } = new URL(address);
	const errors = new Set<string>();
	const open = (url: string) => openPage(host, url, errors);
	const close = async () => {
		const gone = new Promise((done) => browser.on("exit", done));
		browser.kill();
		await gone;
		rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
	};
	return { open, errors, close };
}

/** Opens a page that is ready to be told where to go. */
async function openPage(host: string, url: string, errors: Set<string>) {
	const made = await fetch(`http://${host}/json/new?about:blank`, { method: "PUT" });
	const { webSocketDebuggerUrl } = (await made.json()) as { webSocketDebuggerUrl: string };
	const socket = new WebSocket(webSocketDebuggerUrl);
	await new Promise((done) => socket.addEventListener("open", done));
	const waiting = new Map<number, (answer: any) => void>();
	let last = 0;
	socket.addEventListener("message", ({ data }) => {
		const { id, method, params, result, error } = JSON.parse(data as string);
		if (id) waiting.get(id)?.(result ?? error);
		if (method === "Runtime.consoleAPICalled" && params.type === "error") {
			errors.add(params.args.map((each: any) => each.value ?? each.description).join(" "));
		}
		if (method === "Runtime.exceptionThrown") {
			errors.add(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
		}
	});
	const send = (method: string, params: object = {}) =>
		new Promise<any>((done) => {
			waiting.set(++last, done);
			socket.send(JSON.stringify({ id: last, method, params }));
		});
	const run = async (expression: string) => {
		const answer = await send("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description);
		return answer.result?.value;
	};
	await send("Runtime.enable");
	await send("Page.enable");
	const metrics = { width, height, deviceScaleFactor: 1, mobile: false };
	await send("Emulation.setDeviceMetricsOverride", metrics);
	await send("Page.navigate", { url });
	for (let k = 0; k < 150 && !(await run("!!globalThis.cursus")); k++) {
		await new Promise((done) => setTimeout(done, 200));
	}
	await run(`(()=>{${IN_PAGE}})()`);
	return { send, run };
}

/** Runs in the page, where `cursus` is what `main.ts` leaves for automated checks. */
const IN_PAGE = `
const style = document.createElement("style");
style.textContent = "#viewer > *:not(canvas), .small-map{display:none!important}";
document.head.append(style);
const ease = globalThis.ease = (ms) => new Promise((done) => setTimeout(done, ms));
cursus.controls.onAction("fly");
globalThis.goTo = async ([e, n, h, bearing, pitch]) => {
	const { streamer, terrain, features, standing, detail, controls, fly } = cursus;
	let quiet = 0;
	for (let k = 0; k < 300 && quiet < 8; k++) {
		const ground = streamer.heightAt(e, n);
		Object.assign(fly, { easting: e, northing: n, height: (ground ?? 90) + h });
		controls.bearing = (bearing * Math.PI) / 180;
		controls.pitch = (pitch * Math.PI) / 180;
		await ease(100);
		const { pending, active } = streamer.stats;
		const waiting = pending + active + terrain.stats.waiting + features.vectors.waiting +
			features.trees.waiting + standing.stats.waiting + (detail.busy ? 1 : 0) +
			// The land beyond the edge, if the world has any, comes by itself.
			(cursus.world.manifest.backdrop && !cursus.scene.getObjectByName("backdrop") ? 1 : 0);
		quiet = k > 5 && ground !== undefined && terrain.lod.settled && waiting === 0 ? quiet + 1 : 0;
	}
	// Trees fade in, and the distance at which they become cards moves slowly.
	await ease(1000);
	return quiet >= 8;
};
// As many frames as the GPU can draw, with no more than two on their way to it at once. Without
// the display's rate to hold them back the browser would queue them without end, and the time
// between them would only be that of the script.
{
	const { renderer } = cursus, { backend } = renderer;
	const { gl } = backend, channel = new MessageChannel();
	let next, waiting = 0, held = false;
	globalThis.hold = (on) => { held = on; channel.port2.postMessage(0); };
	const call = () => {
		if (!next || waiting >= 2 || held) return;
		const draw = next;
		next = undefined;
		draw(performance.now());
		waiting++;
		drawn().then(() => { waiting--; channel.port2.postMessage(0); });
		channel.port2.postMessage(0);
	};
	const drawn = async () => {
		if (!gl) return backend.device.queue.onSubmittedWorkDone();
		const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
		gl.flush();
		while (gl.getSyncParameter(fence, gl.SYNC_STATUS) !== gl.SIGNALED) await ease(0);
		gl.deleteSync(fence);
	};
	channel.port1.onmessage = call;
	renderer._animation.stop();
	renderer._animation._context = {
		requestAnimationFrame: (draw) => { next = draw; channel.port2.postMessage(0); return 1; },
		cancelAnimationFrame: () => { next = undefined; },
	};
	// It draws once as it starts, without saying what time it is, which would put the viewer nowhere at all.
	const loop = renderer._animation.getAnimationLoop();
	renderer._animation.setAnimationLoop(null);
	renderer._animation.start();
	renderer._animation.setAnimationLoop(loop);
}
globalThis.timeFor = async (seconds) => {
	const { renderer } = cursus, { backend } = renderer, own = renderer.render;
	const script = [], timers = [];
	let info;
	renderer.render = function (...a) {
		// Only what is drawn to the screen, with the shadow maps that it draws on the way.
		if (this._callDepth >= 0 || this.getRenderTarget()) return own.apply(this, a);
		const timer = backend.beginTimer(), from = performance.now();
		own.apply(this, a);
		script.push(performance.now() - from);
		timers.push(backend.endTimer(timer));
		info = { draws: this.info.render.drawCalls, triangles: this.info.render.triangles };
	};
	const from = performance.now();
	await ease(seconds * 1000);
	const frame = (performance.now() - from) / script.length;
	renderer.render = own;
	const times = (await Promise.race([Promise.all(timers), ease(1000)]) ?? []).filter(Boolean);
	// The GPU starts on a frame while it is still at work on the last one, which is not this one's.
	const gpu = times.map(({ start, end, delta }, n) => start === null ? delta : end - Math.max(start, times[n - 1]?.end ?? 0))
		.filter((time) => time > 0);
	const middle = (list) => list.sort((a, b) => a - b)[list.length >> 1] ?? NaN;
	// Shadow maps and clouds are drawn in turns, which take four frames to come round. Of those rounds the
	// fastest quarter are the ones that nothing else on the machine got in the way of.
	const rounds = [];
	for (let n = 0; n + 4 <= gpu.length; n += 4) rounds.push((gpu[n] + gpu[n + 1] + gpu[n + 2] + gpu[n + 3]) / 4);
	const quiet = rounds.sort((a, b) => a - b)[rounds.length >> 2] ?? NaN;
	return { frame, gpu: quiet, script: middle(script), ...info };
};
{
	const hidden = new Map();
	const all = (test) => { const found = []; cursus.scene.traverse((m) => m.isMesh && test(m) && found.push(m)); return found; };
	const seen = (m) => (m.layers.mask & 1) !== 0;
	const kept = new Map();
	const maps = () => cursus.daylight.object.children.find((l) => l.isSunLight)?.shadow?.shadowNode;
	Object.assign(globalThis, {
		within: (m, name) => { for (let o = m; o; o = o.parent) if (o.name.includes(name)) return true; return false; },
		hide: (test) => { for (const m of all((m) => seen(m) && test(m))) { hidden.set(m, m.layers.mask); m.layers.mask = m.layers.mask & ~1 | 1 << 8; } },
		show: () => { for (const [m, mask] of hidden) m.layers.mask = mask; hidden.clear(); },
		casts: (m) => !seen(m) && within(m, "trees"),
		only: (test, from, to) => { for (const m of all(test)) if (m.layers.mask === 1 << from) m.layers.set(to); },
		still: (what, name) => { const of = typeof what === "function" ? what() : what; if (of) of[name] = () => {}; },
		free: (what, name) => { const of = typeof what === "function" ? what() : what; if (of) delete of[name]; },
		maps,
	});
	Object.defineProperty(globalThis, "plants", { get: () => cursus.detail.object.children.filter((o) => o.name === "ground cover") });
}
// Everything that moves by itself is put where it would be after a minute.
globalThis.holdStill = async () => {
	const { nodeFrame } = cursus.renderer._nodes, { sky } = cursus;
	nodeFrame.update = function () { this.frameId++; this.time = 60; this.deltaTime = 0; };
	sky.blow = () => {};
	sky.seconds = 60;
	sky.cover = sky.cover;
	await ease(1500);
};
`;

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1] ?? NaN;
const ms = (value: number) => (Number.isFinite(value) ? value.toFixed(1) : "-").padStart(6);

const builds = [build, ...(options.against ? [resolve(options.against)] : [])];
const servers = await Promise.all(builds.map(serve));
const browser = await openBrowser();
for (const signal of ["SIGINT", "SIGTERM", "SIGALRM"] as const) {
	process.once(signal, () => void browser.close().finally(() => process.exit(1)));
}

type Times = Record<"frame" | "gpu" | "script" | "draws" | "triangles", number>;
type Page = Awaited<ReturnType<typeof openPage>>;

const go = async ({ run }: Page, { name, place }: (typeof views)[number]) => {
	if (!(await run(`goTo(${JSON.stringify(place)})`))) console.log(`${name} never settled`);
};
/** Has only one of the pages draw. */
const give = async (page: Page, pages: readonly Page[]) => {
	for (const other of pages) await other.run(`hold(${other !== page})`);
	// One that is behind another is slower.
	await page.send("Page.bringToFront");
};
const timesOf = async ({ run }: Page, seconds: number) =>
	(await run(`timeFor(${seconds})`)) as Times;

/**
 * What each part of each view costs: the least time that the view took, less the least that it took
 * without that part. Whatever else the machine does only ever adds to a time.
 */
async function timeParts(page: Page): Promise<void> {
	const least = async (times: number) => {
		const found: number[] = [];
		for (let k = 0; k < times; k++) found.push((await timesOf(page, 0.35)).gpu);
		return Math.min(...found.filter(Number.isFinite));
	};
	const runs = Number(options.runs);
	for (const view of views) {
		await go(page, view);
		const without = new Map<string, number>();
		const whole: number[] = [await least(2)];
		for (let k = 0; k < runs; k++) {
			for (const [part, [hide, show]] of Object.entries(PARTS)) {
				await page.run(`${hide};new Promise((done) => setTimeout(done, 200))`);
				without.set(part, Math.min(await least(1), without.get(part) ?? Infinity));
				await page.run(`${show};new Promise((done) => setTimeout(done, 200))`);
			}
			whole.push(await least(2));
		}
		console.log(`\n${view.name.padEnd(20)} GPU ms, and how many fewer without each part`);
		console.log(`${"  the whole".padEnd(20)} ${ms(Math.min(...whole))}`);
		for (const [part, time] of without) {
			console.log(`  ${part.padEnd(18)} ${ms(Math.min(...whole) - time)}`);
		}
	}
}

/** The time that each view takes, with each build. */
async function timeViews(pages: readonly Page[]): Promise<void> {
	// For each view, and for each page.
	const found = views.map(() => pages.map(() => [] as Times[]));
	// One build after another at a place costs less than going from place to place for each run.
	for (const [at, view] of views.entries()) {
		for (const page of pages) {
			await give(page, pages);
			await go(page, view);
		}
		for (let k = 0; k < Number(options.runs); k++) {
			for (const [n, page] of pages.entries()) {
				await give(page, pages);
				await new Promise((done) => setTimeout(done, 150));
				found[at]![n]!.push(await timesOf(page, Number(options.seconds)));
			}
		}
	}
	console.log("view         frame ms (least to most)   GPU ms  script ms   draws  triangles");
	for (const [at, { name }] of views.entries()) {
		for (const [n, runs] of found[at]!.entries()) {
			const of = (what: keyof Times) => runs.map((time) => time[what]);
			const frames = of("frame").toSorted((a, b) => a - b);
			console.log(
				`${(n === 0 ? name : "  against").padEnd(12)} ${ms(median(frames))}   (${ms(frames[0]!)} to ${ms(frames.at(-1)!)})   ${ms(Math.min(...of("gpu")))}     ${ms(median(of("script")))}  ${String(median(of("draws"))).padStart(6)}   ${(median(of("triangles")) / 1e6).toFixed(2)} M`,
			);
		}
	}
}

async function takePictures(pages: readonly Page[], folder: string): Promise<void> {
	for (const [n, page] of pages.entries()) {
		const to = n === 0 ? folder : join(folder, "against");
		mkdirSync(to, { recursive: true });
		await give(page, pages);
		await page.run("holdStill()");
		for (const view of views) {
			await go(page, view);
			const { data } = await page.send("Page.captureScreenshot", { format: "png" });
			writeFileSync(join(to, `${view.name}.png`), Buffer.from(data, "base64"));
		}
	}
}

try {
	const load = loadavg()[0]!;
	const cores = availableParallelism();
	console.log(
		`${options.webgl ? "WebGL 2" : "WebGPU"}, ${options.detail}, ${width}x${height}; load ${load.toFixed(1)} on ${cores} cores${load > cores ? ": TOO BUSY TO TRUST" : ""}`,
	);
	const [e, n] = views[0]!.place;
	const query = `game=${options.game}&e=${e}&n=${n}&detail=${options.detail}&pixelratio=1${options.webgl ? "&renderer=webgl" : ""}`;
	const pages: Page[] = [];
	for (const { port } of servers) {
		pages.push(await browser.open(`http://localhost:${port}/?${query}`));
	}
	if (options.parts) await timeParts(pages[0]!);
	else if (Number(options.runs) > 0) await timeViews(pages);
	if (options.shots) await takePictures(pages, options.shots);
	if (browser.errors.size > 0) console.log([...browser.errors].join("\n"));
} finally {
	await browser.close();
	for (const { server } of servers) server.close();
}
