/** The only part of the bucket that is served. */
const PUBLIC_PREFIX = "public/";

// Published names need no escaping, so a path containing "%" is never decoded, only refused.
// Names cannot start with a dot, which rules out dot segments.
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Long enough to absorb repeated requests, short enough that a new file appears promptly. */
const ERROR_CACHE_CONTROL = "public, max-age=10";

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
	return ifNoneMatch
		.split(",")
		.map((candidate) => candidate.trim())
		.some((candidate) => candidate === "*" || candidate.replace(/^W\//, "") === etag);
}

function errorResponse(status: number, message: string): Response {
	return new Response(`${message}\n`, {
		status,
		headers: { "Cache-Control": ERROR_CACHE_CONTROL },
	});
}

/** Answers a GET or HEAD request for a published file. */
export async function serveWorld(
	request: Request,
	path: string,
	bucket: R2Bucket,
): Promise<Response> {
	const key = objectKey(path);
	if (key === undefined) return errorResponse(400, "Invalid path");

	const isHead = request.method === "HEAD";
	const object = isHead ? await bucket.head(key) : await bucket.get(key);
	if (!object) return errorResponse(404, "Not found");
	const body = "body" in object ? (object as R2ObjectBody).body : null;

	const headers = new Headers();
	object.writeHttpMetadata(headers);
	headers.set("ETag", object.httpEtag);

	// Cloudflare replaces Accept-Encoding before the Worker sees it, and keeps the original here.
	const original = request.cf?.clientAcceptEncoding;
	const acceptEncoding =
		typeof original === "string" ? original : (request.headers.get("Accept-Encoding") ?? "");
	const isBrotli = object.httpMetadata?.contentEncoding === "br";
	const decode = isBrotli && !acceptsBrotli(acceptEncoding);
	if (isBrotli) headers.set("Vary", "Accept-Encoding");
	if (decode) {
		// Different bytes from the stored object, so only weakly the same.
		headers.delete("Content-Encoding");
		headers.set("ETag", `W/${object.httpEtag}`);
	}

	const ifNoneMatch = request.headers.get("If-None-Match");
	if (ifNoneMatch !== null && matchesEtag(ifNoneMatch, object.httpEtag)) {
		await body?.cancel();
		headers.delete("Content-Type");
		headers.delete("Content-Encoding");
		return new Response(null, { status: 304, headers });
	}

	if (!decode) headers.set("Content-Length", String(object.size));
	return new Response(decode ? body?.pipeThrough(new DecompressionStream("brotli")) : body, {
		headers,
		// A stored body already has the encoding that Content-Encoding names.
		encodeBody: "manual",
	});
}
