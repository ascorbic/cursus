import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import worker from "../index.ts";
import { acceptsBrotli, objectKey } from "../world.ts";

const ORIGIN = "https://example.com";
const IMMUTABLE = "public, max-age=31536000, immutable";
const BLOB = "blobs/ab/abcdef.u16.br";
const MANIFEST = "manifests/viewer/plain/present/0123.json";
const POINTER = "current/viewer/plain/present.json";
const SECRET = "do not serve this";

const TILE = new Uint8Array(20_000).map((_, k) => (k >> 6) & 0xff);
let blob: Uint8Array<ArrayBuffer>;

async function bytes(body: Response): Promise<Uint8Array<ArrayBuffer>> {
	return new Uint8Array(await body.arrayBuffer());
}

/** Sends a request through the runtime, which decodes the body as a browser would. */
function get(path: string, init?: RequestInit): Promise<Response> {
	const headers = new Headers(init?.headers);
	headers.set("Accept-Encoding", "gzip, br");
	return exports.default.fetch(`${ORIGIN}${path}`, { ...init, headers });
}

/** Calls the handler itself, so that the body is exactly what the Worker returned. */
function getRaw(path: string, init?: RequestInit<IncomingRequestCfProperties>): Promise<Response> {
	return worker.fetch(new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}${path}`, init));
}

beforeEach(async () => {
	blob = await bytes(
		new Response(new Blob([TILE]).stream().pipeThrough(new CompressionStream("brotli"))),
	);
	await env.BUCKET.put(`public/${BLOB}`, blob, {
		httpMetadata: {
			contentType: "application/octet-stream",
			contentEncoding: "br",
			cacheControl: IMMUTABLE,
		},
	});
	await env.BUCKET.put(`public/${MANIFEST}`, '{"format":"cursus-world"}', {
		httpMetadata: { contentType: "application/json", cacheControl: IMMUTABLE },
	});
	await env.BUCKET.put(`public/${POINTER}`, `{"manifest":"${MANIFEST}"}`, {
		httpMetadata: { contentType: "application/json", cacheControl: "no-cache" },
	});
	await env.BUCKET.put("source/secret", SECRET);
	await env.BUCKET.put("secret", SECRET);
	await env.BUCKET.put("public", SECRET);
	await env.BUCKET.put("public/", SECRET);
	await env.BUCKET.put("publicity/secret", SECRET);
});

describe("object keys", () => {
	it("puts published paths under public/", () => {
		for (const path of [BLOB, MANIFEST, POINTER]) expect(objectKey(path)).toBe(`public/${path}`);
	});

	it.each([
		"",
		"/",
		"current/",
		"/current",
		"current//viewer",
		".",
		"..",
		"../source/secret",
		"current/../../source/secret",
		"current/./viewer",
		".hidden",
		"%2e%2e/source/secret",
		"..%2fsource%2fsecret",
		"..%2Fsource%2Fsecret",
		"..%5csource%5csecret",
		"..\\source\\secret",
		"current%2fviewer",
		"%252e%252e%252fsource",
		"current/viewer%00",
		"current/viewer\0",
		"current/viewer\n",
		"current/a b",
		"current/%",
		"current/é",
	])("refuses %j", (path) => {
		expect(objectKey(path)).toBeUndefined();
	});
});

describe("paths that are refused", () => {
	it.each([
		"/world/",
		"/world//",
		"/world/current/",
		"/world//source/secret",
		"/world/current//viewer/plain/present.json",
		"/world/..%2fsource/secret",
		"/world/..%2Fsource%2Fsecret",
		"/world/%2e%2e%2fsource%2fsecret",
		"/world/..%5csource%5csecret",
		"/world/%252e%252e/source/secret",
		"/world/current%2fviewer/plain/present.json",
		"/world/current/%00",
	])("answers 400 to %s", async (path) => {
		const response = await get(path);
		expect(response.status).toBe(400);
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=10");
	});

	it.each([
		"/source/secret",
		"/secret",
		"/public",
		"/publicity/secret",
		"/world/source/secret",
		"/world/secret",
		"/world/public/",
		"/world/../source/secret",
		"/world/../../source/secret",
		"/world/%2e%2e/source/secret",
		"/world/.%2E/source/secret",
		"/world/..\\source\\secret",
		"/world/..%2fsource/secret",
		"/world/..%2f..%2fsource%2fsecret",
		"/world/..%5csource%5csecret",
		"/world//source/secret",
		"/world/current/../../source/secret",
		"/world/icity/secret",
		"/world/..ity/secret",
		"/world?key=source/secret",
		"/world/?prefix=source/",
		"//world/../source/secret",
	])("does not reach private objects through %s", async (path) => {
		const response = await get(path);
		expect(await response.text()).not.toContain(SECRET);
		expect(response.headers.get("ETag")).not.toBe(
			(await env.BUCKET.head("source/secret"))?.httpEtag,
		);
	});
});

describe("published files", () => {
	it.each([
		[BLOB, "application/octet-stream", "br", IMMUTABLE],
		[MANIFEST, "application/json", null, IMMUTABLE],
		[POINTER, "application/json", null, "no-cache"],
	])("passes through the metadata of %s", async (path, type, encoding, cacheControl) => {
		const response = await get(`/world/${path}`);
		const object = await env.BUCKET.head(`public/${path}`);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(type);
		expect(response.headers.get("Content-Encoding")).toBe(encoding);
		expect(response.headers.get("Cache-Control")).toBe(cacheControl);
		expect(response.headers.get("ETag")).toBe(object?.httpEtag);
		await response.body?.cancel();
	});

	it("returns a manifest's contents", async () => {
		expect(await (await get(`/world/${MANIFEST}`)).json()).toEqual({ format: "cursus-world" });
	});

	it("returns a blob's stored bytes unchanged", async () => {
		const response = await getRaw(`/world/${BLOB}`, { headers: { "Accept-Encoding": "br" } });
		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(response.headers.get("Content-Length")).toBe(String(blob.length));
		expect(await bytes(response)).toEqual(blob);
	});

	it("encodes a blob only once on the way to the client", async () => {
		const response = await get(`/world/${BLOB}`);
		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(await bytes(response)).toEqual(TILE);
	});

	it("answers HEAD with the headers of GET and no body", async () => {
		const response = await get(`/world/${BLOB}`, { method: "HEAD" });
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Encoding")).toBe("br");
		expect(response.headers.get("Content-Length")).toBe(String(blob.length));
		expect(response.headers.get("ETag")).toBeTruthy();
		expect(await response.text()).toBe("");
	});

	it.each(["GET", "HEAD"])(
		"answers 404 to %s for a missing file, cached briefly",
		async (method) => {
			const response = await get("/world/current/viewer/plain/missing.json", { method });
			expect(response.status).toBe(404);
			expect(response.headers.get("Cache-Control")).toBe("public, max-age=10");
		},
	);
});

describe("conditional requests", () => {
	it.each([
		["the ETag", (etag: string) => etag],
		["a weak ETag", (etag: string) => `W/${etag}`],
		["a list", (etag: string) => `"other", ${etag}`],
		["any", () => "*"],
	])("answers 304 to %s", async (_, condition) => {
		const first = await get(`/world/${BLOB}`);
		await first.body?.cancel();
		const etag = first.headers.get("ETag") ?? "";
		for (const method of ["GET", "HEAD"]) {
			const response = await get(`/world/${BLOB}`, {
				method,
				headers: { "If-None-Match": condition(etag) },
			});
			expect(response.status).toBe(304);
			expect(response.headers.get("ETag")).toBe(etag);
			expect(response.headers.get("Cache-Control")).toBe(IMMUTABLE);
			expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
			expect(await response.text()).toBe("");
		}
	});

	it("sends the file if the ETag differs", async () => {
		const response = await get(`/world/${POINTER}`, { headers: { "If-None-Match": '"other"' } });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ manifest: MANIFEST });
	});
});

describe("clients without Brotli", () => {
	it.each([
		["br", true],
		["gzip, deflate, br, zstd", true],
		["gzip, BR;q=0.5", true],
		["*", true],
		["", false],
		["gzip", false],
		["br;q=0", false],
		["br; q=0, *", false],
	])("reads Accept-Encoding: %s", (value, accepted) => {
		expect(acceptsBrotli(value)).toBe(accepted);
	});

	it("receive the decoded tile", async () => {
		const response = await getRaw(`/world/${BLOB}`, { headers: { "Accept-Encoding": "gzip" } });
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(response.headers.get("Content-Length")).toBeNull();
		expect(response.headers.get("Vary")).toBe("Accept-Encoding");
		expect(response.headers.get("ETag")).toMatch(/^W\//);
		expect(await bytes(response)).toEqual(TILE);
	});

	it("are recognised after Cloudflare has replaced Accept-Encoding", async () => {
		const response = await getRaw(`/world/${BLOB}`, {
			headers: { "Accept-Encoding": "br, gzip" },
			cf: { clientAcceptEncoding: "gzip" } as IncomingRequestCfProperties,
		});
		expect(response.headers.get("Content-Encoding")).toBeNull();
		expect(await bytes(response)).toEqual(TILE);
	});
});

describe("every response", () => {
	it.each([
		["/", "GET", 200],
		["/some/app/route", "GET", 200],
		[`/world/${BLOB}`, "GET", 200],
		["/world/missing.json", "GET", 404],
		["/world/", "GET", 400],
		[`/world/${POINTER}`, "POST", 405],
		[`/world/${POINTER}`, "PUT", 405],
		[`/world/${POINTER}`, "DELETE", 405],
		[`/world/${POINTER}`, "OPTIONS", 405],
		["/", "POST", 405],
	])("to %s by %s has status and added headers", async (path, method, status) => {
		const response = await get(path, { method });
		await response.body?.cancel();
		expect(response.status).toBe(status);
		expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		if (status === 405) expect(response.headers.get("Allow")).toBe("GET, HEAD");
	});

	it.each(["/", "/some/app/route", "/?e=412250&n=142190"])("is the app for %s", async (path) => {
		const response = await get(path);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(await response.text()).toContain("Stand-in for the viewer");
	});
});
