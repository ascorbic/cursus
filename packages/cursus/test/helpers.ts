import { brotliDecompressSync } from "node:zlib";
import type { Fetch } from "../src/data.ts";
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
