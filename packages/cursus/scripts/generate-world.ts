/**
 * Writes the synthetic world to a directory, by default `data/synthetic` at the
 * root of the repository: node scripts/generate-world.ts [directory]
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { syntheticWorld } from "./synthetic-world.ts";

const root = process.argv[2]
	? resolve(process.argv[2])
	: resolve(import.meta.dirname, "../../../data/synthetic");
for (const part of ["blobs", "manifests", "current"]) {
	rmSync(join(root, part), { recursive: true, force: true });
}
let files = 0;
let size = 0;
for (const { path, bytes } of syntheticWorld()) {
	const target = join(root, path);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, bytes);
	files++;
	size += bytes.length;
}
console.log(`Wrote ${files} files, ${(size / 2 ** 20).toFixed(1)} MiB, to ${root}`);
