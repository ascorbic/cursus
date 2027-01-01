import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { type Fetch, loadWorld } from "../src/data.ts";
import { POINTER, syntheticWorld, type SyntheticWorldOptions } from "../scripts/synthetic-world.ts";

export const BASE = "https://example.test/world/";
export const POINTER_URL = BASE + POINTER;

/** Publishes a synthetic world in memory, served as a real server would. */
export function memoryWorld(options: SyntheticWorldOptions): {
	files: Map<string, Uint8Array>;
	requests: string[];
	fetch: Fetch;
} {
	const files = new Map<string, Uint8Array>();
	const requests: string[] = [];
	for (const { path, bytes } of syntheticWorld(options)) files.set(path, bytes);
	return {
		files,
		requests,
		async fetch(url, init) {
			init?.signal?.throwIfAborted();
			const path = url.slice(BASE.length);
			requests.push(path);
			const bytes = files.get(path);
			if (!bytes) return new Response(null, { status: 404 });
			// Response bodies are already decompressed when Content-Encoding is set.
			return new Response(
				new Uint8Array(path.endsWith(".br") ? brotliDecompressSync(bytes) : bytes),
			);
		},
	};
}

/** Lets promises and timers that are already due run. */
export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A plane that rises 1 cm per metre east and 3 cm per metre north from SU14SW's corner. */
export const plane = (i: number, j: number) => 80 + (i - 25000) * 0.01 + (j - 5000) * 0.03;

const FIXTURE = join(import.meta.dirname, "fixtures/synthetic-world");

/** Serves the invented version 1 world that the pipeline bakes for these tests. */
export const fixtureFetch: Fetch = async (url, init) => {
	init?.signal?.throwIfAborted();
	const bytes = readFileSync(join(FIXTURE, new URL(url).pathname));
	return new Response(new Uint8Array(url.endsWith(".br") ? brotliDecompressSync(bytes) : bytes));
};

export const fixtureWorld = (reconstruction = "present") =>
	loadWorld(`https://example.test/current/patch/plain/${reconstruction}.json`, {
		fetch: fixtureFetch,
	});

/** Feature IDs in that world. */
export const COTTAGE = "f_e74d10d5413772a2";
export const TRACK = "f_3e75152aaafb61ea";
export const ROAD = "f_6acaef93bc2388ab";
export const STONE = "f_2de6cccc1904e0fa";
export const BARROW = "f_fd1b07e84185a1b2";
/** Two uprights and the lintel on them, and the one stone that they were before. */
export const UPRIGHTS = ["a_upright_west", "a_upright_east"];
export const LINTEL = "a_lintel";
export const TRILITHON = "f_4e68ae8646af1a2d";
