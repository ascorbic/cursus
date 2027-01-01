import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve, sep } from "node:path";
import type { Plugin } from "vite-plus";

/** Path that published data is served under. */
export const WORLD_PATH = "/world/";

/** Finds the file for a request path, or `undefined` if it is outside `directory`. */
export function worldFile(directory: string, pathname: string): string | undefined {
	if (!pathname.startsWith(WORLD_PATH)) return undefined;
	let path;
	try {
		path = decodeURIComponent(pathname.slice(WORLD_PATH.length));
	} catch {
		return undefined;
	}
	const root = resolve(directory);
	const file = resolve(root, path);
	return path.includes("\0") || !file.startsWith(root + sep) ? undefined : file;
}

/** Headers that a real host would send for a published file. */
export function worldHeaders(pathname: string): Record<string, string> {
	const mutable = pathname.startsWith(`${WORLD_PATH}current/`);
	const cacheControl = mutable ? "no-cache" : "public, max-age=31536000, immutable";
	return pathname.endsWith(".br")
		? {
				"Content-Type": "application/octet-stream",
				"Content-Encoding": "br",
				"Cache-Control": cacheControl,
			}
		: { "Content-Type": "application/json", "Cache-Control": cacheControl };
}

/** Serves a directory of published data from the dev and preview servers. */
export function worldServer(directory: string): Plugin {
	const serve = async (
		request: IncomingMessage,
		response: ServerResponse,
		next: () => void,
	): Promise<void> => {
		const { pathname } = new URL(request.url ?? "/", "http://localhost");
		if (!pathname.startsWith(WORLD_PATH)) return next();
		const file = worldFile(directory, pathname);
		const info = file ? await stat(file).catch(() => undefined) : undefined;
		if (!file || !info?.isFile()) {
			response.statusCode = 404;
			response.end(`Not found in ${directory}`);
			return;
		}
		for (const [name, value] of Object.entries(worldHeaders(pathname))) {
			response.setHeader(name, value);
		}
		response.setHeader("Content-Length", info.size);
		if (request.method === "HEAD") {
			response.end();
			return;
		}
		createReadStream(file)
			.on("error", () => response.destroy())
			.pipe(response);
	};
	const middleware = (request: IncomingMessage, response: ServerResponse, next: () => void) =>
		void serve(request, response, next);
	return {
		name: "cursus-world-server",
		configureServer(server) {
			server.config.logger.info(`Serving world data from ${directory}`);
			server.middlewares.use(middleware);
		},
		configurePreviewServer(server) {
			server.config.logger.info(`Serving world data from ${directory}`);
			server.middlewares.use(middleware);
		},
	};
}
