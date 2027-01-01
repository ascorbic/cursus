/**
 * Writes a synthetic world to a directory, by default `data/synthetic` at the
 * root of the repository: node scripts/generate-world.ts [--whole] [--old-form]
 * [directory]
 *
 * With `--whole` it covers the whole 45 km by 25 km area, about 23,000 tiles,
 * and the default directory is `data/synthetic-whole`.
 *
 * With `--old-form` it is as worlds were first published: height tiles hold
 * plain samples, and names are whole hashes.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import {
	bakeTile,
	encodeHeight,
	releaseFiles,
	syntheticWorld,
	tilesCovering,
	WHOLE_AREA,
	wholeAreaHeight,
	type WorldFile,
} from "./synthetic-world.ts";

interface Share {
	root: string;
	index: number;
	count: number;
	oldForm: boolean;
}
interface Baked {
	tiles: [level: number, key: string, hash: string][];
	size: number;
}

function write(root: string, { path, bytes }: WorldFile): number {
	const target = join(root, path);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, bytes);
	return bytes.length;
}

/** Bakes every `count`th tile of the whole area. Runs in a worker thread. */
function bakeShare({ root, index, count, oldForm }: Share): Baked {
	const { i1, j1 } = WHOLE_AREA;
	const sample = (i: number, j: number) =>
		encodeHeight(i < 0 || j < 0 || i > i1 || j > j1 ? undefined : wholeAreaHeight(i, j));
	const baked: Baked = { tiles: [], size: 0 };
	for (const [position, { level, x, y }] of tilesCovering(WHOLE_AREA).entries()) {
		if (position % count !== index) continue;
		const tile = bakeTile(sample, level, x, y, { oldForm });
		if (!tile) continue;
		baked.size += write(root, tile);
		baked.tiles.push([level, `${x},${y}`, tile.hash]);
	}
	return baked;
}

async function writeWholeArea(
	root: string,
	oldForm: boolean,
): Promise<{ files: number; size: number }> {
	const count = Math.max(1, Math.min(8, availableParallelism() - 2));
	const shares = await Promise.all(
		Array.from(
			{ length: count },
			(_, index) =>
				new Promise<Baked>((done, fail) => {
					const share: Share = { root, index, count, oldForm };
					new Worker(new URL(import.meta.url), { workerData: share })
						.once("message", done)
						.once("error", fail);
				}),
		),
	);
	const tiles: Record<string, Record<string, string>> = {};
	const hashes = new Set<string>();
	let size = 0;
	for (const share of shares) {
		size += share.size;
		for (const [level, key, hash] of share.tiles) {
			(tiles[level] ??= {})[key] = hash;
			hashes.add(hash);
		}
	}
	const release = releaseFiles(tiles, { oldForm });
	for (const file of release) size += write(root, file);
	return { files: hashes.size + release.length, size };
}

async function main(): Promise<void> {
	const whole = process.argv.includes("--whole");
	const oldForm = process.argv.includes("--old-form");
	const directory = process.argv.slice(2).find((argument) => !argument.startsWith("--"));
	const root = directory
		? resolve(directory)
		: resolve(import.meta.dirname, "../../../data", whole ? "synthetic-whole" : "synthetic");
	for (const part of ["blobs", "manifests", "current"]) {
		rmSync(join(root, part), { recursive: true, force: true });
	}
	let files = 0;
	let size = 0;
	if (whole) {
		({ files, size } = await writeWholeArea(root, oldForm));
	} else {
		for (const file of syntheticWorld({ oldForm })) {
			files++;
			size += write(root, file);
		}
	}
	console.log(`Wrote ${files} files, ${(size / 2 ** 20).toFixed(1)} MiB, to ${root}`);
}

if (isMainThread) await main();
else parentPort!.postMessage(bakeShare(workerData as Share));
