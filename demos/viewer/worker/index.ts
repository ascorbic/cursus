import { env, exports, WorkerEntrypoint } from "cloudflare:workers";
import { WORLD_PATH } from "../src/world-path.ts";
import { fetchWorld, serveWorld } from "./world.ts";

/** Adds the headers that every response carries. */
function addHeaders(response: Response): Response {
	response.headers.set("X-Robots-Tag", "noindex");
	response.headers.set("X-Content-Type-Options", "nosniff");
	return response;
}

/** The part of a URL below the world's path, or `undefined` if it is not in the world. */
function worldPath(request: Request): string | undefined {
	const { pathname } = new URL(request.url);
	return pathname.startsWith(WORLD_PATH) ? pathname.slice(WORLD_PATH.length) : undefined;
}

/**
 * Serves published files from the bucket. Cloudflare keeps its responses in Workers Cache, which
 * cloudflare.config.ts turns on, and runs this only when the cache has no fresh response.
 * Reached only from the default entrypoint, which checks and normalises requests first.
 */
export class World extends WorkerEntrypoint {
	override async fetch(request: Request): Promise<Response> {
		// The headers are added here, so that they are part of the cached response.
		return addHeaders(await serveWorld(request, worldPath(request) ?? "", env.BUCKET));
	}
}

/** Runs for every request: it has no cache in front of it. */
export default {
	async fetch(request) {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return addHeaders(
				new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD" } }),
			);
		}
		const path = worldPath(request);
		if (path !== undefined) {
			const response = await fetchWorld(request, path, exports.World);
			// World's own responses already have the headers, and pass through untouched.
			return response.headers.has("X-Robots-Tag") ? response : addHeaders(response);
		}
		const asset = await env.ASSETS.fetch(request);
		// A copy, because the headers of a fetched response cannot be changed.
		return addHeaders(new Response(asset.body, asset));
	},
} satisfies ExportedHandler;
