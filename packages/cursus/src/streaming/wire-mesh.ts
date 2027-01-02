import type { WireRecord } from "../data/vectors.ts";
import { leanOfPole } from "../rendering/things/pole-lean.ts";

/**
 * Wires as strips that the shader turns to face the viewer, with two corners for each place along
 * them. Places are metres east of the chunk's corner, above datum and south of it.
 */
export interface WireMeshData {
	positions: Float32Array<ArrayBuffer>;
	/** The unit vector along the wire there, and which side of it the corner is on. As signed bytes. */
	alongs: Int8Array<ArrayBuffer>;
	/** Half of how thick it is, in `WIRE_STEP`, and a `WIRE_KINDS`. */
	sizes: Uint8Array<ArrayBuffer>;
	index: Uint32Array<ArrayBuffer>;
	/** Metres from the lowest to the highest, east, up and south. */
	bounds: { min: [number, number, number]; max: [number, number, number] };
}

/** Metres for each step of half a thickness. */
export const WIRE_STEP = 0.001;
/** What a strip is of, which decides its colour. */
export const WIRE_KINDS = { metal: 0, cable: 1, insulator: 2 } as const;
type WireKind = keyof typeof WIRE_KINDS;

type Place = readonly [x: number, y: number, z: number];
type End = WireRecord["ends"][number];

/** Strips to a span, for each of these metres of it. What is longer bends less. */
const METRES_EACH = { short: 9, long: 18 } as const;
/** Metres between the two wires of a conductor that has two. */
const BUNDLE = 0.3;
/** Half the thickness of a string of insulators, as far as it can be seen round. */
const DISCS = 0.1;
const POLE_STRING = { from: 0.14, long: 0.42, half: 0.045 } as const;
/** How far a wire goes down where it passes from one side of a support to the other. */
const LOOP = 0.62;

/** Where a wire is held at an end, before any string that lies along it. */
function tipOf(end: End, [across, below]: readonly [number, number], drop: number): Place {
	const [e, n, level, facing] = end;
	const right = ((facing / 10 + 90) * Math.PI) / 180;
	return [
		(e + across * Math.sin(right)) / 100,
		(level - below - drop) / 100,
		-(n + across * Math.cos(right)) / 100,
	];
}

const mix = (a: Place, b: Place, share: number): Place => [
	a[0] + (b[0] - a[0]) * share,
	a[1] + (b[1] - a[1]) * share,
	a[2] + (b[2] - a[2]) * share,
];

class Strips {
	readonly positions: number[] = [];
	readonly alongs: number[] = [];
	readonly sizes: number[] = [];
	readonly index: number[] = [];

	/** One line of places, `half` thick to each side. */
	add(path: readonly Place[], half: number, kind: WireKind): void {
		for (const [k, [x, y, z]] of path.entries()) {
			const [a, b] = [path[Math.max(0, k - 1)]!, path[Math.min(path.length - 1, k + 1)]!];
			const way = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
			const long = Math.hypot(...way) || 1;
			for (const side of [-1, 1]) {
				this.positions.push(x, y, z);
				this.alongs.push(...way.map((each) => Math.round((each / long) * 127)), side * 127);
				this.sizes.push(Math.min(255, Math.round(half / WIRE_STEP)), WIRE_KINDS[kind], 0, 0);
			}
			if (k > 0) {
				const last = this.positions.length / 3 - 1;
				this.index.push(last - 3, last - 2, last - 1, last - 1, last - 2, last);
			}
		}
	}
}

/**
 * The mesh of a chunk's wires, or nothing if it has none. A wire hangs in a parabola, which for
 * these is within a centimetre or two of how a real one hangs.
 */
export function buildWireMesh(records: readonly WireRecord[]): WireMeshData | undefined {
	const strips = new Strips();
	for (const record of records) addWires(strips, record);
	if (strips.index.length === 0) return undefined;
	const { positions } = strips;
	const bounds: WireMeshData["bounds"] = {
		min: [Infinity, Infinity, Infinity],
		max: [-Infinity, -Infinity, -Infinity],
	};
	for (let k = 0; k < positions.length; k++) {
		const axis = (k % 3) as 0 | 1 | 2;
		bounds.min[axis] = Math.min(bounds.min[axis], positions[k]!);
		bounds.max[axis] = Math.max(bounds.max[axis], positions[k]!);
	}
	return {
		positions: new Float32Array(positions),
		alongs: new Int8Array(strips.alongs),
		sizes: new Uint8Array(strips.sizes),
		index: new Uint32Array(strips.index),
		bounds,
	};
}

function addWires(strips: Strips, record: WireRecord): void {
	const { ends, sags, strands, string, bundle, radius } = record;
	const hangs = string > 0;
	const thick = radius / 1000;
	const kind: WireKind = record.class === "wire.cable" ? "cable" : "metal";
	for (const strand of strands) {
		// The wire along the top of a pylon is held by its steel.
		const earth = hangs && strand[1] === 0;
		const held = ends.map((end) => {
			const [x, y, z] = tipOf(end, strand, earth || (hangs && end[4]) ? 0 : string);
			if (hangs) return [x, y, z] as const;
			const [east, north] = leanOfPole(end[0], end[1]);
			const up = end[5] / 100;
			return [x + east * up, y, z - north * up] as const;
		});
		/** Where the wire meets the string on each side of each support, from the one before and to the next. */
		const into: (Place | undefined)[] = [];
		const out: (Place | undefined)[] = [];
		for (let k = 1; k < ends.length; k++) {
			const [a, b] = [held[k - 1]!, held[k]!];
			const length = Math.hypot(b[0] - a[0], b[2] - a[2]);
			const sag = sags[k - 1]! / 100;
			const at = (share: number): Place => {
				const [x, y, z] = mix(a, b, share);
				return [x, y - 4 * sag * share * (1 - share), z];
			};
			const pulls = (end: End) => !earth && end[4] === 1 && kind === "metal";
			const [from, to] = [0, 1].map((side) => {
				if (!pulls(ends[k - 1 + side]!)) return side;
				const reach = hangs ? string / 100 : POLE_STRING.from + POLE_STRING.long;
				const share = Math.min(0.4, reach / length);
				return side === 0 ? share : 1 - share;
			}) as [number, number];
			const count = Math.max(4, Math.ceil(length / (hangs ? METRES_EACH.long : METRES_EACH.short)));
			const path = Array.from({ length: count + 1 }, (_, n) =>
				at(from + ((to - from) * n) / count),
			);
			if (bundle === 2 && !earth) {
				const [dx, dz] = [(b[2] - a[2]) / length, (a[0] - b[0]) / length];
				for (const side of [-BUNDLE / 2, BUNDLE / 2]) {
					strips.add(
						path.map(([x, y, z]): Place => [x + dx * side, y, z + dz * side]),
						thick,
						kind,
					);
				}
			} else {
				strips.add(path, earth ? thick * 0.8 : thick, kind);
			}
			if (pulls(ends[k - 1]!)) {
				if (!hangs) strips.add([a, at(from)], thick, kind);
				strips.add(
					[hangs ? a : at(POLE_STRING.from / length), at(from)],
					hangs ? DISCS : POLE_STRING.half,
					"insulator",
				);
				out[k - 1] = path[0];
			}
			if (pulls(ends[k]!)) {
				if (!hangs) strips.add([at(to), b], thick, kind);
				strips.add(
					[at(to), hangs ? b : at(1 - POLE_STRING.from / length)],
					hangs ? DISCS : POLE_STRING.half,
					"insulator",
				);
				into[k] = path.at(-1);
			}
		}
		if (!hangs) continue;
		for (let k = 1; k < ends.length - 1; k++) {
			const [a, b, tip] = [into[k], out[k], held[k]!];
			if (!a || !b) continue;
			// From the end of one string to that of the other, under the arm and clear of it.
			const low: Place = [tip[0], tip[1] - (string / 100) * LOOP * 1.7, tip[2]];
			const loop = Array.from({ length: 9 }, (_, n): Place => {
				const t = n / 8;
				const [p, q] = [mix(a, low, t), mix(low, b, t)];
				return mix(p, q, t);
			});
			strips.add(loop, thick, kind);
		}
	}
}
