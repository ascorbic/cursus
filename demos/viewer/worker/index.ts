import { env } from "cloudflare:workers";
import { WORLD_PATH } from "../src/world-path.ts";
import { serveWorld } from "./world.ts";

async function respond(request: Request): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD" } });
	}
	const { pathname } = new URL(request.url);
	if (pathname.startsWith(WORLD_PATH)) {
		return serveWorld(request, pathname.slice(WORLD_PATH.length), env.BUCKET);
	}
	const asset = await env.ASSETS.fetch(request);
	// A copy, because the headers of a fetched response cannot be changed.
	return new Response(asset.body, asset);
}

export default {
	async fetch(request) {
		const response = await respond(request);
		response.headers.set("X-Robots-Tag", "noindex");
		response.headers.set("X-Content-Type-Options", "nosniff");
		return response;
	},
} satisfies ExportedHandler;
