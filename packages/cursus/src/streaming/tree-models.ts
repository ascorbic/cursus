import { scatter } from "./scatter.ts";
import { MODEL_BASE, TREE_FORMS, type TreeForm } from "./tree-forms.ts";
import { FOLIAGE } from "./tree-levels.ts";

/** Layers of the leaf texture: sprays of leaves, and bark. */
export const LEAF_PICTURES = ["broad", "tall", "conifer", "thorn"] as const;
export type LeafPicture = (typeof LEAF_PICTURES)[number];
export const BARK_LAYER = LEAF_PICTURES.length;
const PICTURE: Readonly<Record<TreeForm, LeafPicture>> = {
	broad: "broad",
	tall: "tall",
	conifer: "conifer",
	open: "broad",
	thorn: "thorn",
};

/**
 * One tree as indexed triangles, for the material to fit to a tree's measurements.
 * Leaves are in sprays of two triangles that keep their own shape.
 */
export interface TreeModel {
	/** How many sprays there are. */
	sprays: number;
	/** Middle of the spray, or of the bough there: across in crown radii, and up in tree heights. */
	centres: Float32Array<ArrayBuffer>;
	/** From there to the corner, in half-widths of a spray or, for wood, trunk radii; and its rank. */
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

interface Habit {
	masses: number;
	/** Of a mass, and from the trunk to one, in crown radii. */
	size: number;
	out: number;
	/** Where the crown is widest, from -1 at its base to 1 at its top. */
	widest: number;
	/** Main boughs that leave the trunk; the rest leave them. */
	limbs: number;
	/** Where leaves start, where boughs start to leave the trunk, and where it ends, in tree heights. */
	base: number;
	fork: number;
	top: number;
}

const HABITS: Readonly<Record<Exclude<TreeForm, "conifer">, Habit>> = {
	broad: {
		masses: 30,
		size: 0.32,
		out: 0.72,
		widest: -0.05,
		limbs: 6,
		base: MODEL_BASE,
		fork: 0.2,
		top: 0.74,
	},
	tall: {
		masses: 26,
		size: 0.36,
		out: 0.68,
		widest: 0.1,
		limbs: 5,
		base: MODEL_BASE,
		fork: 0.22,
		top: 0.78,
	},
	open: {
		masses: 24,
		size: 0.32,
		out: 0.74,
		widest: -0.1,
		limbs: 6,
		base: MODEL_BASE,
		fork: 0.16,
		top: 0.6,
	},
	thorn: {
		masses: 22,
		size: 0.3,
		out: 0.72,
		widest: -0.2,
		limbs: 6,
		base: 0.08,
		fork: 0.03,
		top: 0.5,
	},
};

/** Where the masses of a broadleaved crown are. Heights here are in crown radii. */
function masses(habit: Habit, tall: number, random: Random): Mass[] {
	const base = habit.base * tall;
	const middle = (tall + base) / 2;
	const half = (tall - base) / 2;
	const turn = random(0, 99) * 6;
	const found: Mass[] = Array.from({ length: habit.masses }, (_, k) => {
		const way = around(k, habit.masses, random(k, 1), turn);
		const reach = habit.out * (0.7 + 0.5 * random(k, 2));
		const radius = habit.size * (0.6 + 0.75 * random(k, 3));
		const width = 1 - 0.36 * Math.abs(way[1] - habit.widest) ** 2;
		return {
			at: [
				way[0] * reach * width,
				middle + way[1] * (half - Math.min(half, radius) * 0.7) * (0.74 + 0.45 * random(k, 4)),
				way[2] * reach * width,
			],
			radius,
			flat: way[1] < -0.3 ? 0.65 : 0.85,
		};
	});
	found.push({ at: [0, middle + half * 0.3, 0], radius: 0.42, flat: 1 });
	return found;
}

/** A point on a curve that leaves `from` outwards and turns up to `to`. */
function curve(from: Vector, to: Vector, t: number): Vector {
	const by: Vector = [
		mixed(from[0], to[0], 0.6),
		mixed(from[1], to[1], 0.34),
		mixed(from[2], to[2], 0.6),
	];
	const [a, b, c] = [(1 - t) ** 2, 2 * t * (1 - t), t * t];
	return [0, 1, 2].map((n) => from[n]! * a + by[n]! * b + to[n]! * c) as Vector;
}

/** The trunk, main boughs that leave it below the leaves, and a branch from those to each other mass. */
function limbs(habit: Habit, tall: number, all: readonly Mass[], random: Random): Bough[] {
	const top = habit.top * tall;
	const fork = habit.fork * tall;
	const crook = habit.base < MODEL_BASE ? 0.16 : 0.07;
	const levels = [-0.02 * tall, 0.03 * tall, ...[1, 2, 3, 4, 5].map((k) => (k / 5) * top)];
	const radii = [1.45, 1.05, 0.95, 0.8, 0.58, 0.36, 0.1];
	const path = levels.map((y, k): Vector =>
		k < 2 ? [0, y, 0] : [(random(k, 80) - 0.5) * crook, y, (random(k, 81) - 0.5) * crook],
	);
	const trunk: Bough = { path, radii, rank: 0, sides: 7 };
	/** The middle of the trunk at a height, and its radius there. */
	const trunkAt = (y: number): { at: Vector; radius: number } => {
		let n = 0;
		while (n + 2 < levels.length && levels[n + 1]! < y) n++;
		const t = (y - levels[n]!) / (levels[n + 1]! - levels[n]!);
		const [a, b] = [path[n]!, path[n + 1]!];
		return {
			at: [mixed(a[0], b[0], t), y, mixed(a[2], b[2], t)],
			radius: mixed(radii[n]!, radii[n + 1]!, t),
		};
	};
	const rest = all.slice(0, -1);
	const main: Bough[] = [];
	for (let k = 0; k < habit.limbs; k++) {
		const angle = ((k + random(k, 84) * 0.5) / habit.limbs) * 2 * Math.PI;
		const worth = ({ at }: Mass) => {
			const level = (at[1] / tall - habit.base) / (1 - habit.base);
			return at[0] * Math.cos(angle) + at[2] * Math.sin(angle) - Math.abs(level - 0.55) * 0.5;
		};
		rest.sort((a, b) => worth(b) - worth(a));
		const { at: to } = rest.shift()!;
		// They leave at different heights, or they would be the ribs of an umbrella.
		const from = trunkAt(fork + random(k, 85) * (top - fork) * 0.42);
		const thick = from.radius * mixed(0.55, 0.72, random(k, 86));
		const points = [0, 0.2, 0.45, 0.72, 1].map((t, n) => {
			const point = curve(from.at, to, t);
			const bent = n > 0 && n < 4 ? 0.05 : 0;
			return add(point, [random(k, 87 + n) - 0.5, 0, random(k, 92 + n) - 0.5], bent);
		});
		// It starts at the middle of the trunk and no thicker, so its cut end is inside.
		const narrowing = [1, 0.86, 0.66, 0.42, 0.12].map((share) => share * thick);
		main.push({ path: points, radii: narrowing, rank: 0.01 + 0.01 * k, sides: 5 });
	}
	const branches = rest.map(({ at: to }, k): Bough => {
		const starts = [
			...main.flatMap((limb) =>
				[1, 2, 3].map((n) => ({ at: limb.path[n]!, radius: limb.radii[n]! })),
			),
			...[0.5, 0.7, 0.85].map((share) => trunkAt(top * share)),
		];
		// The nearest place to leave from, if it does not have to go down.
		const away = ({ at }: { at: Vector }) =>
			Math.hypot(...add(to, at, -1)) + 3 * Math.max(0, at[1] - to[1] + 0.1);
		const from = starts.reduce((best, each) => (away(each) < away(best) ? each : best));
		const thick = Math.min(0.3, from.radius * 0.8);
		return {
			path: [0, 0.5, 1].map((t) => curve(from.at, to, t)),
			radii: [thick, thick * 0.62, thick * 0.2],
			rank: 0.08 + 0.1 * (k / rest.length),
			sides: 3,
		};
	});
	return [trunk, ...main, ...branches];
}

function leafy(
	form: Exclude<TreeForm, "conifer">,
	count: number,
	random: Random,
): { sprays: Spray[]; boughs: Bough[] } {
	const tall = FOLIAGE[form].proportion;
	const habit = HABITS[form];
	const all = masses(habit, tall, random);
	const base = habit.base * tall;
	const middle = (tall + base) / 2;
	const areas = all.map(({ radius }, k) => (k === all.length - 1 ? 0.2 : 1) * radius * radius);
	const total = areas.reduce((sum, area) => sum + area, 0);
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
		const outward = unit([mass.at[0], (mass.at[1] - middle) * (2 / tall), mass.at[2]]);
		// Leaves are on the side of a mass that the light comes from.
		const way = unit(add([Math.cos(angle) * flat, y, Math.sin(angle) * flat], outward, 0.5));
		// Some shoots stand out from the rest, and keep the outline from being smooth.
		const stray = r(10) < 0.14;
		const reach =
			mass.radius * (stray ? mixed(1.0, 1.18, r(3)) : mixed(0.6, 1.05, Math.sqrt(r(3))));
		const at: Vector = [
			mass.at[0] + way[0] * reach,
			mass.at[1] + way[1] * reach * mass.flat,
			mass.at[2] + way[2] * reach,
		];
		// Low down, the trunk and the forks of the boughs are to be seen.
		const inward = Math.hypot(at[0], at[2]);
		const clear =
			form === "thorn" ? 0 : 0.5 * Math.min(1, Math.max(0, (middle - at[1]) / (middle - base)));
		if (inward < clear) {
			const further = (clear + 0.25 * r(9)) / Math.max(inward, 0.01);
			at[0] *= further;
			at[2] *= further;
		}
		const crown = unit([at[0], (at[1] - middle) * (2 / tall), at[2]]);
		const normal = unit(add(add([0, 0.22, 0], way, 0.75), crown, 0.55));
		// The spray faces roughly out of its mass, turned some way at random.
		const face = unit(add(way, unit([r(4) - 0.5, r(5) - 0.5, r(6) - 0.5]), 1.15));
		const side = unit(cross(Math.abs(face[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0], face));
		const up = cross(face, side);
		const spin = r(7) * 2 * Math.PI;
		const own = (stray ? 0.62 : 0.75) + 0.5 * r(8);
		const [cos, sin] = [Math.cos(spin) * own, Math.sin(spin) * own];
		const across: Vector = add([side[0] * cos, side[1] * cos, side[2] * cos], up, sin);
		const along: Vector = add([up[0] * cos, up[1] * cos, up[2] * cos], side, -sin);
		// Little light gets to the underside of a mass, or to the inside of the crown.
		const outer = Math.min(1, Math.hypot(at[0], ((at[1] - middle) * 2) / tall, at[2]));
		const light = mixed(0.52, 1.14, (way[1] + 1) / 2) * mixed(0.5, 1, outer ** 1.5);
		sprays.push({ at, across, along, normal, light });
	}
	return { sprays, boughs: limbs(habit, tall, all, random) };
}

/** A spire of whorls of boughs, each a fan of sprays that droops away from the trunk. */
function spire(count: number, random: Random): { sprays: Spray[]; boughs: Bough[] } {
	const tall = FOLIAGE.conifer.proportion;
	const base = MODEL_BASE * tall;
	const sprays: Spray[] = [];
	for (let k = 0; k < count; k++) {
		const r = (n: number) => random(2000 + k, n);
		// More towards the bottom, where it is wider, and gathered into whorls.
		// A few are kept for the tip, which would otherwise be a bare pole.
		const t = r(8) < 0.05 ? mixed(0.8, 0.99, r(9)) : 1 - Math.sqrt(1 - r(0) * 0.995);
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
		const own2 = (0.7 + 0.5 * r(7)) * mixed(1, 0.62, up);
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
		path: [0, 0.03, 0.25, 0.5, 0.75, 0.94].map((y): Vector => [0, y * tall - 0.02, 0]),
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
			rank: 0.02 + k / 100,
			sides: 3,
		});
	}
	return { sprays, boughs };
}

/**
 * Makes one model with `count` sprays.
 * The same sizes always give the same model. Meant to run in a worker.
 */
export function buildTreeModel(form: TreeForm, variant: number, count: number): TreeModel {
	const layer = LEAF_PICTURES.indexOf(PICTURE[form]);
	const seed = 300 + TREE_FORMS.indexOf(form) * 2 + variant;
	const random: Random = (k, n) => scatter(k, n, seed);
	const { sprays, boughs } = form === "conifer" ? spire(count, random) : leafy(form, count, random);

	const spray = Math.sqrt(FOLIAGE[form].cover / (4 * count));

	// Fitted so that the crown is as wide and as high as the record says, near enough.
	const across = sprays.map(({ at }) => Math.hypot(at[0], at[2])).sort((a, b) => a - b);
	const widest = across[Math.floor(across.length * 0.97)]! + (form === "conifer" ? 0 : 0.06);
	const highest = Math.max(
		...boughs.flatMap(({ path }) => path.map(([, y]) => y)),
		...sprays.map(
			({ at, across: a, along: b }) => at[1] + (Math.abs(a[1]) + Math.abs(b[1])) * 0.6 * spray,
		),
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
		sprays: count,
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
