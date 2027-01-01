// Copies a directory of published data into the simulated bucket of a running
// `dev:worker` or `preview:worker` server, with the metadata that real uploads have.
//
//   node scripts/seed-bucket.ts [directory] [server URL]
//
// It never contacts Cloudflare: the credentials below only open the simulated bucket.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { AwsClient } from "aws4fetch";
import { WORLD_PATH } from "../src/world-path.ts";
import { worldHeaders } from "../world-server.ts";

const CONCURRENCY = 16;

const root = resolve(import.meta.dirname, "../../..");
const directory = resolve(
	root,
	process.argv[2] ?? process.env.CURSUS_WORLD_DIR ?? "data/synthetic",
);
const server = process.argv[3] ?? "http://localhost:5173";
const bucket = new URL("/cdn-cgi/local/r2/s3/cursus-data/", server).href;
const client = new AwsClient({
	accessKeyId: "local",
	secretAccessKey: "local",
	service: "s3",
	region: "auto",
});

const entries = await readdir(directory, { recursive: true, withFileTypes: true });
const files = entries
	.filter((entry) => entry.isFile())
	.map((entry) => join(entry.parentPath, entry.name));
const total = files.length;

async function upload(): Promise<void> {
	for (let file = files.pop(); file !== undefined; file = files.pop()) {
		const path = relative(directory, file).split(sep).join("/");
		const response = await client.fetch(`${bucket}public/${path}`, {
			method: "PUT",
			headers: worldHeaders(WORLD_PATH + path),
			body: await readFile(file),
		});
		if (!response.ok) {
			throw new Error(`Could not upload ${path}: ${response.status} ${await response.text()}`);
		}
	}
}

await Promise.all(Array.from({ length: CONCURRENCY }, upload));
console.log(`Copied ${total} files from ${directory} to ${bucket}public/`);
