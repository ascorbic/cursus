import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const KEEP_ONE =
	"Keep a copy of Firefox for this, which nobody browses with, and name the program inside it with " +
	"CURSUS_FIREFOX; or, if whoever is browsing with it agrees, set CURSUS_FIREFOX_SHARED=1 to start " +
	"it as a second instance with a profile of its own.";

/** The application that a program is part of, or the program itself if it is in none. */
const applicationOf = (program: string) => /^.*?\.app\//.exec(program)?.[0] ?? program;

/**
 * Which of the installed programs to start, given the paths of all that are running. Starting an
 * application can apply an update that is waiting, which breaks a copy of it that is open.
 */
export function chooseFirefox(installed: readonly string[], running: readonly string[]): string {
	if (installed.length === 0) {
		throw new Error(
			"No Firefox was found. Install it from https://www.firefox.com (145 or later on a Mac with " +
				"Apple silicon, as WebGPU is on from there), or name one with CURSUS_FIREFOX.",
		);
	}
	const free = installed.find(
		(program) => !running.some((path) => path.startsWith(applicationOf(program))),
	);
	if (free) return free;
	throw new Error(`Already running, so not started: ${installed.join(", ")}. ${KEEP_ONE}`);
}

/** The Firefox that CURSUS_FIREFOX names, or else one of those installed. */
export function findFirefox(): string {
	const names = ["Firefox", "Firefox Developer Edition", "Firefox Nightly"];
	const named = process.env.CURSUS_FIREFOX;
	const places =
		process.platform === "darwin"
			? names.flatMap((name) =>
					["/Applications", join(homedir(), "Applications")].map((folder) =>
						join(folder, `${name}.app/Contents/MacOS/firefox`),
					),
				)
			: (process.env.PATH ?? "").split(":").map((folder) => join(folder, "firefox"));
	const installed = (named ? [named] : places)
		.filter((path) => existsSync(path))
		.map((path) => realpathSync(path));
	if (named && installed.length === 0) {
		throw new Error(`CURSUS_FIREFOX names ${named}, which does not exist`);
	}
	const running = execFileSync("ps", ["-axo", "comm="], {
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	// Where whoever browses with it has agreed, a running Firefox is started as a second instance
	// with a profile of its own. It is started with updates left alone, but that is the only guard.
	if (process.env.CURSUS_FIREFOX_SHARED === "1") return chooseFirefox(installed, []);
	return chooseFirefox(installed, running.split("\n"));
}
