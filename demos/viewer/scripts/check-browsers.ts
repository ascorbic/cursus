// Opens the viewer in each sort of browser, at each level of detail, and looks from places that
// between them have every material in view. It fails if anything is logged as an error: a shader
// that a browser will not compile, an exception, or a file that is missing. Browsers differ in what
// shader code they take, and what one refuses is simply not drawn, so looking in one is not enough.
// From the root of the repository:
//
//   pnpm --filter @demo/viewer check-browsers
//
//   --site URL                        what to open (the live site), such as http://localhost:4173
//   --in firefox,chromium,webgl       which to look in: two with WebGPU, and Chromium with WebGL 2
//   --detail high,low,off             which levels of detail
//   --views bridge,wood               which of the views, or others as
//                                     name=easting,northing,height,bearing,pitch
//   --game patch                      which of the site's worlds
//
// Firefox has no WebGPU without a window, so a small one opens behind the others. It looks for
// a Firefox among the applications, or takes the one that CURSUS_FIREFOX names, and for a Chromium that
// Playwright has installed, or the one that CURSUS_CHROMIUM names. Each has a new profile, which is
// deleted afterwards.
import { execFileSync, spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

/** Easting, northing, metres above the ground, bearing and pitch. */
const VIEWS: Readonly<Record<string, string>> = {
	// A road on a deck over a river, with rails, trees and hedges beside it.
	bridge: "406793,143890,1.8,99,-8",
	wood: "402020,142732,1.65,90,0",
	street: "403523,147734,1.65,0,0",
	down: "413330,142250,1.65,75,-10",
	stones: "412215,142170,1.65,45,0",
	edge: "414990,141500,1.7,90,-2",
	air: "403523,147650,50,0,-15",
	clouds: "412000,142000,1500,0,-20",
};
const KINDS = ["firefox", "chromium", "webgl"] as const;
type Kind = (typeof KINDS)[number];
/** Milliseconds that a browser has to start, a page to be ready, and a view to be all there. */
const PATIENCE = { start: 40_000, page: 60_000, view: 45_000 } as const;

const { values: options } = parseArgs({
	options: {
		site: { type: "string", default: "https://cursus.mk.gg" },
		in: { type: "string", default: KINDS.join() },
		detail: { type: "string", default: "high,low,off" },
		views: { type: "string" },
		game: { type: "string", default: "patch" },
	},
});
const kinds = options.in.split(",").map((kind) => {
	if (!(KINDS as readonly string[]).includes(kind)) throw new Error(`No such browser: ${kind}`);
	return kind as Kind;
});
const views = (options.views?.split(/,(?=[a-z])/) ?? Object.keys(VIEWS)).map((view) => {
	const [name, place = VIEWS[view]] = view.split("=") as [string, string?];
	if (!place) throw new Error(`There is no view called ${name}`);
	return { name, place: place.split(",").map(Number) };
});

const pause = (milliseconds: number) => new Promise((done) => setTimeout(done, milliseconds));

/** A page that code can be run in, and that says what goes wrong. */
interface Page {
	go: (url: string) => Promise<unknown>;
	run: (expression: string) => Promise<unknown>;
}
interface Browser {
	name: string;
	page: Page;
	close: () => Promise<void>;
}
type Report = (error: string) => void;

/** What is not an error by its level, but is about a shader or the GPU all the same. */
const SUSPECT = /wgsl|shader|validation error|gpu.*error|program info log/i;

/** Sends commands over a socket and gives back their answers, as both browsers' protocols work. */
async function connect(address: string, heard: (method: string, params: any) => void) {
	const socket = new WebSocket(address);
	await new Promise((done, failed) => {
		socket.addEventListener("open", done);
		socket.addEventListener("error", () => failed(new Error(`Could not connect to ${address}`)));
	});
	const waiting = new Map<number, { done: (answer: any) => void; failed: (e: Error) => void }>();
	let last = 0;
	socket.addEventListener("message", ({ data }) => {
		const { id, method, params, result, error, message } = JSON.parse(data as string);
		if (method) heard(method, params);
		const asked = waiting.get(id);
		if (!asked) return;
		waiting.delete(id);
		if (error) asked.failed(new Error(message ?? error.message ?? error));
		else asked.done(result);
	});
	socket.addEventListener("close", () => {
		for (const { failed } of waiting.values()) failed(new Error("The browser went away"));
		waiting.clear();
	});
	return (method: string, params: object = {}) =>
		new Promise<any>((done, failed) => {
			waiting.set(++last, { done, failed });
			socket.send(JSON.stringify({ id: last, method, params }));
		});
}

/** Waits for a browser to say, in a file, where it listens. */
async function addressIn(log: string, pattern: RegExp, name: string): Promise<string> {
	for (const from = Date.now(); Date.now() - from < PATIENCE.start; await pause(200)) {
		const found = pattern.exec(readFileSync(log, "utf8"));
		if (found) return found[1]!;
	}
	throw new Error(`${name} did not start:\n${readFileSync(log, "utf8").slice(-800)}`);
}

/** The processes that were started with a profile, which nothing else has. */
function processesOf(profile: string): number[] {
	try {
		const found = execFileSync("pgrep", ["-f", "--", profile], { encoding: "utf8" });
		return found
			.split("\n")
			.map(Number)
			.filter((id) => id > 0 && id !== process.pid);
	} catch {
		return [];
	}
}

function signal(ids: readonly number[], name: "SIGTERM" | "SIGKILL"): void {
	for (const id of ids) {
		try {
			process.kill(id, name);
		} catch {
			// It has gone already.
		}
	}
}

/** Leaves neither a process nor a file of a browser. */
async function clear(profile: string): Promise<void> {
	signal(processesOf(profile), "SIGTERM");
	for (let k = 0; k < 25 && processesOf(profile).length > 0; k++) await pause(200);
	signal(processesOf(profile), "SIGKILL");
	rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

function findChromium(): string {
	if (process.env.CURSUS_CHROMIUM) return process.env.CURSUS_CHROMIUM;
	const mac = process.platform === "darwin";
	const cache = join(homedir(), mac ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
	const found = (existsSync(cache) ? readdirSync(cache) : [])
		.filter((name) => /^chromium-\d+$/.test(name))
		.toSorted((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
	for (const name of found) {
		const files = readdirSync(join(cache, name), { recursive: true }) as string[];
		const program = files.find((file) =>
			mac ? /\.app\/Contents\/MacOS\/[^/]+$/.test(file) : file.endsWith("/chrome"),
		);
		if (program) return join(cache, name, program);
	}
	throw new Error(
		"No Chromium was found. Run `npx playwright install chromium`, or name one with CURSUS_CHROMIUM.",
	);
}

function findFirefox(): string {
	if (process.env.CURSUS_FIREFOX) return process.env.CURSUS_FIREFOX;
	const names = ["Firefox", "Firefox Developer Edition", "Firefox Nightly"];
	const found =
		process.platform === "darwin"
			? ["/Applications", join(homedir(), "Applications")].flatMap((folder) =>
					names.map((name) => join(folder, `${name}.app/Contents/MacOS/firefox`)),
				)
			: (process.env.PATH ?? "").split(":").map((folder) => join(folder, "firefox"));
	const program = found.find((path) => existsSync(path));
	if (program) return program;
	throw new Error(
		"No Firefox was found. Install it from https://www.firefox.com (145 or later on a Mac with " +
			"Apple silicon, as WebGPU is on from there), or name one with CURSUS_FIREFOX.",
	);
}

/** Starts a program in a new profile, and closes it again if whatever comes next fails. */
async function start(
	name: string,
	launch: (profile: string, log: string) => void,
	open: (log: string) => Promise<Page>,
): Promise<Browser> {
	const profile = mkdtempSync(join(tmpdir(), "check-browsers-"));
	const close = () => clear(profile);
	opened.add(close);
	try {
		const log = join(profile, "said.txt");
		writeFileSync(log, "");
		launch(profile, log);
		const page = await open(log);
		return {
			name,
			page,
			close: async () => {
				await close();
				opened.delete(close);
			},
		};
	} catch (error) {
		await close();
		opened.delete(close);
		throw error;
	}
}

/** What closes each browser that is open, for when this is interrupted. */
const opened = new Set<() => Promise<void>>();

function openChromium(report: Report): Promise<Browser> {
	const program = findChromium();
	const launch = (profile: string, log: string) => {
		const into = openSync(log, "a");
		const flags = [
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--window-size=1280,720",
			"--enable-unsafe-webgpu",
			...(process.platform === "darwin" ? ["--use-angle=metal"] : []),
			"--no-first-run",
			"about:blank",
		];
		spawn(program, flags, { stdio: ["ignore", "ignore", into] }).on("error", (error) =>
			report(String(error)),
		);
		closeSync(into);
	};
	return start("Chromium", launch, async (log) => {
		const { host } = new URL(await addressIn(log, /(ws:\/\/\S+)/, "Chromium"));
		const pages = (await (await fetch(`http://${host}/json`)).json()) as any[];
		const { webSocketDebuggerUrl } = pages.find(({ type }) => type === "page");
		const send = await connect(webSocketDebuggerUrl, (method, params) => {
			if (method === "Runtime.exceptionThrown") {
				const { exception, text } = params.exceptionDetails;
				report(exception?.description ?? text);
			} else if (method === "Runtime.consoleAPICalled") {
				const text = params.args.map((each: any) => each.value ?? each.description).join(" ");
				if (["error", "assert"].includes(params.type) || SUSPECT.test(text)) report(text);
			} else if (method === "Log.entryAdded") {
				const { level, text, url = "" } = params.entry;
				if (level === "error" || SUSPECT.test(text)) report(`${text} ${url}`.trim());
			}
		});
		for (const domain of ["Runtime", "Log", "Page"]) await send(`${domain}.enable`);
		return {
			go: (url) => send("Page.navigate", { url }),
			run: async (expression) => {
				const answer = await send("Runtime.evaluate", {
					expression,
					awaitPromise: true,
					returnByValue: true,
				});
				if (answer.exceptionDetails) {
					throw new Error(answer.exceptionDetails.exception?.description);
				}
				return answer.result?.value;
			},
		};
	});
}

function openFirefox(report: Report): Promise<Browser> {
	const program = findFirefox();
	const launch = (profile: string, log: string) => {
		const settings = {
			"dom.webgpu.enabled": true,
			"browser.shell.checkDefaultBrowser": false,
			"browser.aboutwelcome.enabled": false,
			"datareporting.policy.dataSubmissionEnabled": false,
			"toolkit.telemetry.enabled": false,
			"app.update.auto": false,
			// Behind other windows it would stop drawing.
			"widget.macos.window_occlusion_tracking.enabled": false,
		};
		writeFileSync(
			join(profile, "user.js"),
			Object.entries(settings)
				.map(([name, value]) => `user_pref("${name}", ${value});\n`)
				.join(""),
		);
		const flags = ["--no-remote", "--new-instance", "--profile", profile];
		flags.push("--remote-debugging-port", "0", "--width", "1280", "--height", "720", "about:blank");
		const app = /^(.*\.app)\/Contents\/MacOS\//.exec(program)?.[1];
		if (app) {
			// In the background, so that it does not take the keyboard from whoever is at it.
			execFileSync("open", ["-g", "-n", "-a", app, "--stderr", log, "--args", ...flags]);
			return;
		}
		const into = openSync(log, "a");
		spawn(program, flags, { stdio: ["ignore", "ignore", into] }).on("error", (error) =>
			report(String(error)),
		);
		closeSync(into);
	};
	return start("Firefox", launch, async (log) => {
		const address = await addressIn(log, /WebDriver BiDi listening on (ws:\/\/\S+)/, "Firefox");
		const send = await connect(`${address}/session`, (method, params) => {
			if (method !== "log.entryAdded") return;
			const text = String(params.text ?? "");
			if (params.level === "error" || SUSPECT.test(text)) report(text);
		});
		await send("session.new", { capabilities: {} });
		await send("session.subscribe", { events: ["log.entryAdded"] });
		const { context } = (await send("browsingContext.getTree")).contexts[0];
		await send("browsingContext.setViewport", { context, viewport: { width: 1280, height: 720 } });
		return {
			go: (url) => send("browsingContext.navigate", { context, url, wait: "none" }),
			run: async (expression) => {
				const answer = await send("script.evaluate", {
					expression: `(async () => JSON.stringify((await (${expression})) ?? null))()`,
					target: { context },
					awaitPromise: true,
				});
				if (answer.type === "exception") throw new Error(answer.exceptionDetails.text);
				return JSON.parse(answer.result.value);
			},
		};
	});
}

/** Runs in the page, where `cursus` is what `main.ts` leaves for automated checks. */
const IN_PAGE = `
globalThis.lookFrom = async ([e, n, h, bearing, pitch], patience) => {
	const ease = (ms) => new Promise((done) => setTimeout(done, ms));
	const { streamer, terrain, features, standing, detail, controls, fly, renderer, world } = cursus;
	const frames = () => renderer.info.frame;
	const from = performance.now(), first = frames();
	let quiet = 0;
	while (performance.now() - from < patience && quiet < 8) {
		const ground = streamer.heightAt(e, n);
		Object.assign(fly, { easting: e, northing: n, height: (ground ?? 90) + h });
		controls.bearing = (bearing * Math.PI) / 180;
		controls.pitch = (pitch * Math.PI) / 180;
		await ease(100);
		const { pending, active } = streamer.stats;
		const waiting = pending + active + terrain.stats.waiting + features.vectors.waiting +
			features.trees.waiting + standing.stats.waiting + (detail.busy ? 1 : 0) +
			(world.manifest.backdrop && !cursus.scene.getObjectByName("backdrop") ? 1 : 0);
		quiet = ground !== undefined && terrain.lod.settled && waiting === 0 ? quiet + 1 : 0;
	}
	// Trees fade in, and some things are only drawn once they have.
	await ease(1500);
	return { settled: quiet >= 8, drawn: frames() - first, webgpu: !!renderer.backend.isWebGPUBackend, level: detail.level };
};`;

const opens: Record<Kind, (report: Report) => Promise<Browser>> = {
	firefox: openFirefox,
	chromium: openChromium,
	webgl: openChromium,
};
const TITLES: Record<Kind, string> = {
	firefox: "Firefox, WebGPU",
	chromium: "Chromium, WebGPU",
	webgl: "Chromium, WebGL 2",
};

let failures = 0;
/** Looks from every place in one browser, and says what was wrong at each. */
async function check(kind: Kind): Promise<void> {
	let found: string[] = [];
	const say = (where: string) => {
		const errors = [...new Set(found)];
		found = [];
		console.log(`${errors.length > 0 ? "FAIL" : "ok  "}  ${TITLES[kind]}, ${where}`);
		for (const error of errors) console.log(error.slice(0, 1200).replaceAll(/^/gm, "        "));
		if (errors.length > 0) failures++;
	};
	let browser: Browser;
	try {
		browser = await opens[kind]((error) => found.push(error));
	} catch (error) {
		found.push(error instanceof Error ? error.message : String(error));
		say("starting");
		return;
	}
	const { page } = browser;
	try {
		for (const detail of options.detail.split(",")) {
			const [e, n] = views[0]!.place;
			const query = `game=${options.game}&e=${e}&n=${n}&detail=${detail}`;
			await page.go(`${options.site}/?${query}${kind === "webgl" ? "&renderer=webgl" : ""}`);
			let ready = false;
			for (const from = Date.now(); !ready && Date.now() - from < PATIENCE.page;) {
				await pause(300);
				// The page before this one may still be there.
				const here = `location.search.includes("detail=${detail}") && !!globalThis.cursus`;
				ready = (await page.run(here).catch(() => false)) === true;
			}
			if (!ready) {
				found.push("The viewer did not start");
				say(`${detail}, loading`);
				continue;
			}
			await page.run(`(() => {${IN_PAGE}; cursus.controls.onAction("fly"); return true;})()`);
			for (const { name, place } of views) {
				try {
					const look = `lookFrom(${JSON.stringify(place)}, ${PATIENCE.view})`;
					const { settled, drawn, webgpu, level } = (await page.run(look)) as any;
					if (webgpu !== (kind !== "webgl")) {
						found.push(
							webgpu ? "It has WebGPU and not WebGL 2" : "It has no WebGPU: is it new enough?",
						);
					}
					if (level !== detail) found.push(`The level of detail is ${level}`);
					if (drawn === 0) found.push("Nothing was drawn");
					if (!settled) console.log(`      (not all had loaded after ${PATIENCE.view / 1000} s)`);
				} catch (error) {
					found.push(String(error));
				}
				say(`${detail}, ${name}`);
			}
		}
	} finally {
		await browser.close();
	}
}

for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
	process.once(name, () => {
		void Promise.all([...opened].map((close) => close())).finally(() => process.exit(1));
	});
}
console.log(`${options.site}, from ${views.length} places`);
// One browser at a time, as each has the GPU to itself then.
for (const kind of kinds) await check(kind);
console.log(failures > 0 ? `\n${failures} failed` : "\nNothing was wrong");
process.exitCode = failures > 0 ? 1 : 0;
