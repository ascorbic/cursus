/**
 * Reads published data from a directory through the package's own loader,
 * checks that every tile agrees with its neighbours and its parent, and prints
 * some heights: node scripts/check-world.ts [directory] [easting northing]
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { gridReference, heightAt, HeightTile, loadTile, loadWorld, tileId } from "../src/data.ts";
import { POINTER } from "./synthetic-world.ts";

const root = resolve(process.argv[2] ?? join(import.meta.dirname, "../../../data/synthetic"));
const easting = Number(process.argv[3] ?? 412250);
const northing = Number(process.argv[4] ?? 142190);

// Stands in for a server that sends the right Content-Encoding.
const fetch = async (url: string) => {
	const bytes = readFileSync(join(root, decodeURIComponent(new URL(url).pathname)));
	return new Response(new Uint8Array(url.endsWith(".br") ? brotliDecompressSync(bytes) : bytes));
};

const world = await loadWorld(`http://localhost/${POINTER}`, { fetch });
const { grid } = world;
const tiles = new Map<number, HeightTile>();
const source = { grid, getTile: (l: number, x: number, y: number) => tiles.get(tileId(l, x, y)) };
let min = Infinity;
let max = -Infinity;
for (const { level, x, y } of world.tiles) {
	const tile = await loadTile(world, level, x, y, { fetch });
	if (!tile) continue;
	tiles.set(tileId(level, x, y), tile);
	if (level === 0) {
		for (let b = 0; b <= grid.intervals; b++) {
			for (let a = 0; a <= grid.intervals; a++) {
				const height = tile.heightAt(a, b);
				if (height === undefined) continue;
				min = Math.min(min, height);
				max = Math.max(max, height);
			}
		}
	}
}

let compared = 0;
let different = 0;
const compare = (one: number | undefined, other: number | undefined) => {
	compared++;
	if (one !== other) different++;
};
const n = grid.intervals;
for (const tile of tiles.values()) {
	const { level, x, y } = tile;
	const east = source.getTile(level, x + 1, y);
	const north = source.getTile(level, x, y + 1);
	for (let k = 0; k <= n; k++) {
		// Shared edges, and each apron against the other tile's interior.
		if (east) {
			compare(tile.heightAt(n, k), east.heightAt(0, k));
			compare(tile.heightAt(n + 1, k), east.heightAt(1, k));
			compare(tile.heightAt(n - 1, k), east.heightAt(-1, k));
		}
		if (north) {
			compare(tile.heightAt(k, n), north.heightAt(k, 0));
			compare(tile.heightAt(k, n + 1), north.heightAt(k, 1));
			compare(tile.heightAt(k, n - 1), north.heightAt(k, -1));
		}
	}
	const parent = source.getTile(level + 1, Math.floor(x / 2), Math.floor(y / 2));
	if (!parent) continue;
	for (let b = 0; b <= n; b += 2) {
		for (let a = 0; a <= n; a += 2) {
			compare(tile.heightAt(a, b), parent.heightAt(((x % 2) * n + a) / 2, ((y % 2) * n + b) / 2));
		}
	}
}

const { game, style, reconstruction } = world.manifest;
console.log(`World ${game}/${style}/${reconstruction}: ${tiles.size} tiles`);
console.log(`Level 0 heights from ${min.toFixed(2)} m to ${max.toFixed(2)} m`);
console.log(`Shared samples compared: ${compared}, different: ${different}`);
for (const [de, dn] of [
	[0, 0],
	[100, 0],
	[0, 100],
	[-100, 0],
	[0, -100],
] as const) {
	const height = heightAt(source, easting + de, northing + dn);
	const reference = gridReference(easting + de, northing + dn);
	console.log(`${reference}: ${height === undefined ? "no data" : `${height.toFixed(3)} m`}`);
}
if (different > 0) process.exitCode = 1;
