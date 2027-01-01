import { scatter } from "./scatter.ts";
import { MODEL_BASE, TREE_FORMS, type TreeForm, VARIANTS } from "./tree-forms.ts";

/** Layers of the leaf texture: a spray of leaves for each form, and bark. */
export const BARK_LAYER = TREE_FORMS.length;

/**
 * One tree as indexed triangles, for the material to fit to a tree's measurements.
 * Leaves are in sprays of two triangles that keep their own shape.
 */
export interface TreeModel {
	/** Middle of the spray, or of the bough there: across in crown radii, and up in tree heights. */
	centres: Float32Array<ArrayBuffer>;
	/** From there to the corner, in crown radii or, for wood, trunk radii; and the spray's rank. */
	corners: Float32Array<ArrayBuffer>;
	/** Direction for lighting, and how much light gets there. */
	normals: Float32Array<ArrayBuffer>;
	/** Place in the texture, its layer, and how freely it moves. */
	uvs: Float32Array<ArrayBuffer>;
	/** In order of rank, so that a share of the sprays is a share of the index. */
	index: Uint16Array<ArrayBuffer>;
	/** Rank that each triangle needs. */
	ranks: Float32Array<ArrayBuffer>;
}

type Vector = [x: number, y: number, z: number];
const add = (a: Vector, b: Vector, by = 1): Vector => [
	a[0] + b[0] * by,
	a[1] + b[1] * by,
	a[2] + b[2] * by,
];
const cross = (a: Vector, b: Vector): Vector => [
	a[1] * b[2] - a[2] * b[1],
	a[2] * b[0] - a[0] * b[2],
	a[0] * b[1] - a[1] * b[0],
];
const unit = (a: Vector): Vector => {
	const length = Math.hypot(...a) || 1;
	return [a[0] / length, a[1] / length, a[2] / length];
};
const mixed = (a: number, b: number, t: number) => a + (b - a) * t;

/** A mass of leaves. */
interface Mass {
	at: Vector;
	radius: number;
	/** How much it is squashed from top to bottom. */
	flat: number;
}

/** Height of the model in crown radii, so that masses are round for a tree of usual proportions. */
export const PROPORTIONS: Readonly<Record<TreeForm, number>> = {
	broad: 2.5,
	tall: 4,
	conifer: 4.2,
	thorn: 1.1,
};

interface Spray {
	at: Vector;
	across: Vector;
	along: Vector;
	normal: Vector;
	light: number;
}

interface Bough {
	path: Vector[];
	/** In trunk radii, at each point of the path. */
	radii: number[];
	rank: number;
	sides: number;
}

/** A point on a ball, spread evenly over a whole number of them. */
function around(k: number, count: number, jitter: number, turn: number): Vector {
	const y = 1 - (2 * (k + 0.5 + (jitter - 0.5) * 0.7)) / count;
	const flat = Math.sqrt(Math.max(0, 1 - y * y));
	const angle = k * 2.399963 + turn;
	return [Math.cos(angle) * flat, y, Math.sin(angle) * flat];
}

type Random = (k: number, n: number) => number;

/** Where the masses of a broadleaved crown are. Heights here are in crown radii. */
function masses(form: TreeForm, random: Random): Mass[] {
	const tall = PROPORTIONS[form];
	const base = form === "thorn" ? 0.1 * tall : MODEL_BASE * tall;
	const middle = (tall + base) / 2;
	const half = (tall - base) / 2;
	const [count, size, out] =
		form === "broad" ? [24, 0.36, 0.68] : form === "tall" ? [22, 0.4, 0.66] : [15, 0.38, 0.66];
	const turn = random(0, 99) * 6;
	const found: Mass[] = Array.from({ length: count }, (_, k) => {
		const way = around(k, count, random(k, 1), turn);
		const reach = out * (0.72 + 0.5 * random(k, 2));
		const radius = size * (0.62 + 0.66 * random(k, 3));
		// The widest part of an ash is high up, and a thorn's is low.
		const level = form === "tall" ? 0.1 : form === "thorn" ? -0.15 : -0.05;
		const width = 1 - 0.25 * Math.abs(way[1] - level) ** 2;
		return {
			at: [
				way[0] * reach * width,
				middle + way[1] * (half - radius * 0.7) * (0.7 + 0.5 * random(k, 4)),
				way[2] * reach * width,
			],
			radius,
			flat: way[1] < -0.3 ? 0.65 : 0.85,
		};
	});
	found.push({ at: [0, middle + half * 0.3, 0], radius: 0.42, flat: 1 });
	return found;
}

function leafy(
	form: TreeForm,
	count: number,
	random: Random,
): { sprays: Spray[]; boughs: Bough[] } {
	const tall = PROPORTIONS[form];
	const all = masses(form, random);
	const middle = ((1 + MODEL_BASE) / 2) * tall;
	const areas = all.map(({ radius }, k) => (k === all.length - 1 ? 0.25 : 1) * radius * radius);
	const total = areas.reduce((sum, area) => sum + area, 0);
	const size = (form === "thorn" ? 0.27 : 0.235) * Math.sqrt(900 / count) ** 0.85;
	const sprays: Spray[] = [];
	for (let k = 0; k < count; k++) {
		const r = (n: number) => random(1000 + k, n);
		let pick = r(0) * total;
		let m = 0;
		while (m < all.length - 1 && pick > areas[m]!) pick -= areas[m++]!;
		const mass = all[m]!;
		const y = 1 - 2 * r(1);
		const angle = r(2) * 2 * Math.PI;
		const flat = Math.sqrt(1 - y * y);
		const way: Vector = [Math.cos(angle) * flat, y, Math.sin(angle) * flat];
		const reach = mass.radius * mixed(0.72, 1.05, Math.sqrt(r(3)));
		const at: Vector = [
			mass.at[0] + way[0] * reach,
			mass.at[1] + way[1] * reach * mass.flat,
			mass.at[2] + way[2] * reach,
		];
		// Low down, the trunk and the forks of the boughs are to be seen.
		const inward = Math.hypot(at[0], at[2]);
		if (form !== "thorn" && at[1] < middle && inward < 0.34) {
			const outward = (0.34 + 0.2 * r(9)) / Math.max(inward, 0.01);
			at[0] *= outward;
			at[2] *= outward;
		}
		const crown = unit([at[0], (at[1] - middle) * (2 / tall), at[2]]);
		const normal = unit(add(add([0, 0.22, 0], way, 0.75), crown, 0.55));
		// The spray faces roughly out of its mass, turned some way at random.
		const face = unit(add(way, unit([r(4) - 0.5, r(5) - 0.5, r(6) - 0.5]), 0.75));
		const side = unit(cross(Math.abs(face[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0], face));
		const up = cross(face, side);
		const spin = (r(7) - 0.5) * 2.4;
		const own = size * (0.75 + 0.5 * r(8));
		const [cos, sin] = [Math.cos(spin) * own, Math.sin(spin) * own];
		const across: Vector = add([side[0] * cos, side[1] * cos, side[2] * cos], up, sin);
		const along: Vector = add([up[0] * cos, up[1] * cos, up[2] * cos], side, -sin);
		// Little light gets to the underside of a mass, or to the inside of the crown.
		const outer = Math.min(1, Math.hypot(at[0], ((at[1] - middle) * 2) / tall, at[2]));
		const light = mixed(0.58, 1.14, (way[1] + 1) / 2) * mixed(0.6, 1, outer ** 1.5);
		sprays.push({ at, across, along, normal, light });
	}
	const fork = form === "thorn" ? 0.1 * tall : MODEL_BASE * tall * 0.85;
	const top = form === "thorn" ? 0.5 * tall : 0.72 * tall;
	const bend = (k: number): Vector => [
		(random(k, 80) - 0.5) * 0.06,
		(k / 5) * top,
		(random(k, 81) - 0.5) * 0.06,
	];
	const stem: Vector[] = [[0, -0.02 * tall, 0], [0, 0.03 * tall, 0], ...[1, 2, 3, 4, 5].map(bend)];
	const trunk: Bough = {
		path: stem,
		radii: [1.5, 1, 0.9, 0.72, 0.5, 0.3, 0.1],
		rank: 0,
		sides: 7,
	};
	const boughs = [trunk];
	for (const [k, { at }] of all.slice(0, -1).entries()) {
		// Each leaves the trunk below its mass, and turns up towards it.
		const from = Math.min(top * 0.9, Math.max(fork, at[1] - Math.hypot(at[0], at[2]) * 0.9));
		const level = Math.min(4.99, (from / top) * 5);
		const n = Math.floor(level);
		const start = add(n === 0 ? [0, 0, 0] : bend(n), [0, 0, 0]);
		const end = bend(n + 1);
		const base: Vector = [
			mixed(start[0], end[0], level - n),
			from,
			mixed(start[2], end[2], level - n),
		];
		const half: Vector = [
			mixed(base[0], at[0], 0.55) + (random(k, 82) - 0.5) * 0.12,
			mixed(base[1], at[1], 0.4),
			mixed(base[2], at[2], 0.55) + (random(k, 83) - 0.5) * 0.12,
		];
		const thick = 0.5 - 0.22 * (from / top);
		boughs.push({
			// It starts thin, inside the trunk, so that no cut end shows.
			path: [base, add(base, add(half, base, -1), 0.3), half, at],
			radii: [thick * 0.3, thick, thick * 0.65, 0.06],
			rank: 0.12 + 0.5 * (k / all.length),
			sides: 4,
		});
	}
	return { sprays, boughs };
}

/** A spire of whorls of boughs, each a fan of sprays that droops away from the trunk. */
function spire(count: number, random: Random): { sprays: Spray[]; boughs: Bough[] } {
	const tall = PROPORTIONS.conifer;
	const base = MODEL_BASE * tall;
	const sprays: Spray[] = [];
	const size = 0.25 * Math.sqrt(900 / count) ** 0.85;
	for (let k = 0; k < count; k++) {
		const r = (n: number) => random(2000 + k, n);
		// More towards the bottom, where it is wider, and gathered into whorls.
		const t = 1 - Math.sqrt(1 - r(0) * 0.995);
		const whorls = 15;
		const whorl = Math.floor(t * whorls);
		const up = mixed(t, (whorl + 0.5) / whorls, 0.65);
		const limit = (1 - up) ** 0.72 * mixed(0.82, 1.1, random(whorl, 60)) + 0.03;
		const boughs = 7;
		const bough = Math.floor(r(1) * boughs);
		const turn = ((bough + random(whorl * 10 + bough, 61) * 0.8) / boughs) * 2 * Math.PI + whorl;
		const own = mixed(0.72, 1.08, random(whorl * 10 + bough, 62));
		const out = limit * own * mixed(0.18, 1, Math.sqrt(r(2)));
		const angle = turn + (r(3) - 0.5) * 0.62;
		const way: Vector = [Math.cos(angle), 0, Math.sin(angle)];
		const at: Vector = [
			way[0] * out,
			mixed(base, tall * 0.985, up) - out * 0.3 + (r(4) - 0.5) * 0.1,
			way[2] * out,
		];
		const droop = -0.35 - 0.3 * r(5);
		const along = unit([way[0], droop, way[2]]);
		const level = unit(cross([0, 1, 0], along));
		const tilt = (r(6) - 0.5) * 2.2;
		const lift = cross(along, level);
		const across = add(
			[level[0] * Math.cos(tilt), level[1] * Math.cos(tilt), level[2] * Math.cos(tilt)],
			lift,
			Math.sin(tilt),
		);
		const own2 = size * (0.7 + 0.5 * r(7)) * mixed(1, 0.62, up);
		const normal = unit(add([0, 0.5, 0], way));
		const light = mixed(0.38, 1.1, out / (limit * own)) * mixed(0.8, 1.1, up);
		sprays.push({
			at,
			across: [across[0] * own2, across[1] * own2, across[2] * own2],
			along: [along[0] * own2, along[1] * own2, along[2] * own2],
			normal,
			light,
		});
	}
	const trunk: Bough = {
		path: [0, 0.03, 0.25, 0.5, 0.75, 0.97].map((y): Vector => [0, y * tall - 0.02, 0]),
		radii: [1.3, 1, 0.85, 0.6, 0.35, 0.06],
		rank: 0,
		sides: 7,
	};
	const boughs = [trunk];
	for (let k = 0; k < 16; k++) {
		const up = (k / 16) * 0.55;
		const angle = k * 2.4;
		const out = (1 - up) ** 0.72 * 0.75;
		const y = mixed(base, tall, up);
		boughs.push({
			path: [
				[0, y, 0],
				[Math.cos(angle) * out, y - out * 0.3, Math.sin(angle) * out],
			],
			radii: [0.22, 0.04],
			rank: 0.15 + k / 40,
			sides: 3,
		});
	}
	return { sprays, boughs };
}

/**
 * Makes one model with `count` sprays. A model with fewer has larger ones.
 * The same sizes always give the same model. Meant to run in a worker.
 */
export function buildTreeModel(form: TreeForm, variant: number, count: number): TreeModel {
	const layer = TREE_FORMS.indexOf(form);
	const random: Random = (k, n) => scatter(k, n, 300 + layer * VARIANTS + variant);
	const { sprays, boughs } = form === "conifer" ? spire(count, random) : leafy(form, count, random);

	// Fitted so that the crown is as wide and as high as the record says, near enough.
	const across = sprays.map(({ at }) => Math.hypot(at[0], at[2])).sort((a, b) => a - b);
	const widest = across[Math.floor(across.length * 0.97)]! + (form === "conifer" ? 0 : 0.06);
	const highest = Math.max(
		...boughs.flatMap(({ path }) => path.map(([, y]) => y)),
		...sprays.map(({ at, across: a, along: b }) => at[1] + (Math.abs(a[1]) + Math.abs(b[1])) * 0.6),
	);
	const fit = ([x, y, z]: Vector): Vector => [x / widest, y / highest, z / widest];

	const centres: number[] = [];
	const corners: number[] = [];
	const normals: number[] = [];
	const uvs: number[] = [];
	const faces: { rank: number; corners: [number, number, number] }[] = [];
	for (const { path, radii, rank, sides } of boughs) {
		const first = centres.length / 3;
		let length = 0;
		for (const [n, at] of path.entries()) {
			const before = path[Math.max(0, n - 1)]!;
			const after = path[Math.min(path.length - 1, n + 1)]!;
			if (n > 0) length += Math.hypot(...add(at, before, -1));
			const way = unit(add(after, before, -1));
			const side = unit(cross(Math.abs(way[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0], way));
			const other = cross(way, side);
			for (let s = 0; s <= sides; s++) {
				const angle = (s / sides) * 2 * Math.PI;
				const out = add(
					[side[0] * Math.cos(angle), side[1] * Math.cos(angle), side[2] * Math.cos(angle)],
					other,
					Math.sin(angle),
				);
				centres.push(...fit(at));
				corners.push(...out.map((value) => value * radii[n]!), rank);
				normals.push(
					...out,
					n < 2 && rank === 0 ? 0.75 : rank === 0 ? 0.9 : mixed(0.85, 0.6, n / path.length),
				);
				uvs.push((s / sides) * (rank === 0 ? 2 : 1), length * 1.3, BARK_LAYER, 0);
			}
		}
		for (let n = 0; n + 1 < path.length; n++) {
			for (let s = 0; s < sides; s++) {
				const a = first + n * (sides + 1) + s;
				const b = a + sides + 1;
				faces.push({ rank, corners: [a, a + 1, b] }, { rank, corners: [b, a + 1, b + 1] });
			}
		}
	}
	for (const [k, { at, across: a, along: b, normal, light }] of sprays.entries()) {
		const first = centres.length / 3;
		const rank = (k + 0.5) / sprays.length;
		const middle = fit(at);
		for (const [u, v] of [
			[-1, -1],
			[1, -1],
			[-1, 1],
			[1, 1],
		] as const) {
			centres.push(...middle);
			corners.push(...add([a[0] * u, a[1] * u, a[2] * u], b, v), rank);
			normals.push(...normal, light);
			uvs.push((u + 1) / 2, (v + 1) / 2, layer, 0.5 + v / 2);
		}
		faces.push({ rank, corners: [first, first + 1, first + 2] });
		faces.push({ rank, corners: [first + 2, first + 1, first + 3] });
	}
	faces.sort((a, b) => a.rank - b.rank);
	return {
		centres: new Float32Array(centres),
		corners: new Float32Array(corners),
		normals: new Float32Array(normals),
		uvs: new Float32Array(uvs),
		index: new Uint16Array(faces.flatMap((face) => face.corners)),
		ranks: new Float32Array(faces.map(({ rank }) => rank)),
	};
}

/** Triangles of a model that a mesh with a share of its sprays needs: see `MESH_SHARES`. */
export function trianglesWithin({ ranks }: Pick<TreeModel, "ranks">, share: number): number {
	let count = 0;
	while (count < ranks.length && ranks[count]! <= share) count++;
	return count;
}
