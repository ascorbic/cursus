/** The only part of the bucket that is served. */
const PUBLIC_PREFIX = "public/";

// Published names need no escaping, so a path containing "%" is never decoded, only refused.
// Names cannot start with a dot, which rules out dot segments.
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Long enough to absorb repeated requests, short enough that a new file appears promptly. */
const BRIEF_CACHE_CONTROL = "public, max-age=10";

/** Maps a path below the world's URL to an object key, or `undefined` if it is not acceptable. */
export function objectKey(path: string): string | undefined {
	return path.split("/").every((segment) => SEGMENT.test(segment))
		? PUBLIC_PREFIX + path
		: undefined;
}

/** Whether an `Accept-Encoding` value allows Brotli. */
export function acceptsBrotli(acceptEncoding: string): boolean {
	const weights = new Map<string, number>();
	for (const item of acceptEncoding.toLowerCase().split(",")) {
		const [coding = "", ...parameters] = item.split(";").map((part) => part.trim());
		const q = parameters.find((parameter) => parameter.startsWith("q="));
		weights.set(coding, q ? Number(q.slice(2)) : 1);
	}
	return (weights.get("br") ?? weights.get("*") ?? 0) > 0;
}

/** Whether an `If-None-Match` value names this ETag, by weak comparison as RFC 9110 requires. */
function matchesEtag(ifNoneMatch: string, etag: string): boolean {
	const strong = (value: string) => value.trim().replace(/^W\//, "");
	return ifNoneMatch
		.split(",")
		.map(strong)
		.some((candidate) => candidate === "*" || candidate === strong(etag));
}

/** Replaces a response with a 304 if the client, or the cache, already has it. */
async function answerCondition(request: Request, response: Response): Promise<Response> {
	const ifNoneMatch = request.headers.get("If-None-Match");
	const etag = response.headers.get("ETag");
	if (!response.ok || !ifNoneMatch || !etag || !matchesEtag(ifNoneMatch, etag)) return response;
	await response.body?.cancel();
	const headers = new Headers(response.headers);
	for (const name of ["Content-Type", "Content-Encoding", "Content-Length"]) headers.delete(name);
	return new Response(null, { status: 304, headers });
}

function errorResponse(status: number, message: string): Response {
	return new Response(`${message}\n`, {
		status,
		headers: {
			"Cache-Control": BRIEF_CACHE_CONTROL,
			"CDN-Cache-Control": BRIEF_CACHE_CONTROL,
		},
	});
}

/**
 * Answers a GET or HEAD request through the cache in front of `world`, which must serve it with
 * `serveWorld`. Everything that decides what the cache may return is settled here, before it is
 * consulted: the path is checked, and nothing else of the client's request is passed on except
 * whether it accepts Brotli.
 */
export async function fetchWorld(
	request: Request,
	path: string,
	world: Pick<Fetcher, "fetch">,
): Promise<Response> {
	if (objectKey(path) === undefined) return errorResponse(400, "Invalid path");

	// Cloudflare replaces Accept-Encoding before the Worker sees it, and keeps the original here.
	const original = request.cf?.clientAcceptEncoding;
	const acceptEncoding =
		typeof original === "string" ? original : (request.headers.get("Accept-Encoding") ?? "");

	// The cache compares Accept-Encoding exactly, so two values mean at most two copies of a file.
	// The query is part of the cache's key, but selects nothing, so it is dropped.
	const url = new URL(request.url);
	url.search = "";
	const response = await world.fetch(url.href, {
		method: request.method,
		headers: { "Accept-Encoding": acceptsBrotli(acceptEncoding) ? "br" : "identity" },
	});
	// If-None-Match is answered here and not passed on, so that a miss fetches the whole file.
	return answerCondition(request, response);
}

/** Answers a GET or HEAD request for a published file from the bucket. */
export async function serveWorld(
	request: Request,
	path: string,
	bucket: R2Bucket,
): Promise<Response> {
	const key = objectKey(path);
	if (key === undefined) return errorResponse(400, "Invalid path");

	const object = request.method === "HEAD" ? await bucket.head(key) : await bucket.get(key);
	if (!object) return errorResponse(404, "Not found");
	const body = "body" in object ? (object as R2ObjectBody).body : null;

	const headers = new Headers();
	object.writeHttpMetadata(headers);
	headers.set("ETag", object.httpEtag);
	// Cloudflare's cache follows this header, and browsers follow Cache-Control. Only files that
	// are published as immutable are kept: anything else may be replaced at any time.
	const cacheControl = headers.get("Cache-Control") ?? "";
	const isImmutable = /\bimmutable\b/.test(cacheControl);
	headers.set("CDN-Cache-Control", isImmutable ? cacheControl : BRIEF_CACHE_CONTROL);

	const isBrotli = object.httpMetadata?.contentEncoding === "br";
	const decode = isBrotli && !acceptsBrotli(request.headers.get("Accept-Encoding") ?? "");
	if (isBrotli) headers.set("Vary", "Accept-Encoding");
	if (decode) {
		// Different bytes from the stored object, so only weakly the same.
		headers.delete("Content-Encoding");
		headers.set("ETag", `W/${object.httpEtag}`);
	} else {
		headers.set("Content-Length", String(object.size));
	}

	const response = new Response(
		decode ? body?.pipeThrough(new DecompressionStream("brotli")) : body,
		{
			headers,
			// A stored body already has the encoding that Content-Encoding names.
			encodeBody: "manual",
		},
	);
	// The cache asks this way whether a response that has expired is still current.
	return answerCondition(request, response);
}
