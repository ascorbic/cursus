import { scatter } from "./scatter.ts";
import { BARK_PATTERNS } from "./tree-barks.ts";
import { MODEL_BASE, TREE_FORMS, type TreeForm } from "./tree-forms.ts";
import { FAR_BOUGHS, FOLIAGE, MESH_SHARES } from "./tree-levels.ts";

/** Layers of the leaf texture: sprays of leaves, one of ivy, the patterns of bark, and ivy that covers bark. */
export const LEAF_PICTURES = ["broad", "tall", "conifer", "thorn", "pine"] as const;
export type LeafPicture = (typeof LEAF_PICTURES)[number];
export const IVY_SPRAY_LAYER = LEAF_PICTURES.length;
/** The first of them. In a model all wood has this one, and a tree's own bark is counted from it. */
export const BARK_LAYER = IVY_SPRAY_LAYER + 1;
export const IVY_LAYER = BARK_LAYER + BARK_PATTERNS.length;
/** The inside of a hedge: leaves behind leaves, and twigs among them, with no gaps. */
export const THICKET_LAYER = IVY_LAYER + 1;
const PICTURE: Readonly<Record<TreeForm, LeafPicture>> = {
	broad: "broad",
	tall: "tall",
	conifer: "conifer",
	open: "broad",
	thorn: "thorn",
	pine: "pine",
	larch: "conifer",
};

/**
 * One tree as indexed triangles, for the material to fit to a tree's measurements.
 * Leaves are in sprays of two triangles that keep their own shape.
 */
export interface TreeModel {
	/** How many sprays of its own leaves there are, without those of ivy. */
	sprays: number;
	/** Middle of the spray, or of the bough there: across in crown radii, and up in tree heights. */
	centres: Float32Array<ArrayBuffer>;
	/**
	 * From there to the corner, in half-widths of a spray or, for wood, trunk radii;
	 * and its rank. Ivy is as leaves, but its middle is moved out from the trunk's.
	 */
	corners: Float32Array<ArrayBuffer>;
	/** Direction for lighting, and how much light gets there. */
	normals: Float32Array<ArrayBuffer>;
	/**
	 * Place in the texture, its layer, and how freely it moves. For wood, the place
	 * is the share of the way around and the distance along in crown radii, and the
	 * last is the radius at the foot of the bough in trunk radii. For ivy, the last
	 * is the trunk's radius there.
	 */
	uvs: Float32Array<ArrayBuffer>;
	/** One mesh after another, which use the same corners. */
	index: Uint16Array<ArrayBuffer>;
	/** The part of `index` that each of `MESH_SHARES` is. */
	meshes: readonly { start: number; count: number }[];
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

/** A trunk, a bough, a branch or a twig. */
export interface Bough {
	path: Vector[];
	/** In trunk radii, at each point of the path. The last is 0 if it comes to a point. */
	radii: number[];
	/** How much light gets to each point. */
	light: number[];
	rank: number;
	/** Corners around it, and around it from further away. */
	sides: number;
	coarse: number;
	/** Points of the path that are left out from further away. */
	skip?: readonly number[];
	/** The bough that it leaves, by its place in the list, except for a trunk. */
	parent: number | undefined;
	/** How far the foot spreads into roots, as a share of its radius at the first points of the path. */
	roots?: readonly number[];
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
	/** How far up the trunk from the first to the last main bough, as a share of what is above the fork. */
	spread: number;
	/** How steeply main boughs leave the trunk: 0 for straight out, and 1 for straight up. */
	steep: number;
	/** How much boughs wind about, in their own lengths. */
	crooked: number;
	/** Radius of the main boughs, as a share of the trunk's where they leave it. */
	thick: number;
	/** How many of the main boughs are stems of their own, out of the ground beside the first. */
	stems?: number;
	/** How far the crown keeps its width down to its base, 0 for a ball and 1 for a dome that sits on the ground. */
	skirt?: number;
	/** How much masses are squashed, on top of what all are. */
	flat?: number;
}

type Leafy = Exclude<TreeForm, "conifer" | "larch">;

const HABITS: Readonly<Record<Leafy, Habit>> = {
	broad: {
		masses: 30,
		size: 0.32,
		out: 0.72,
		widest: -0.05,
		limbs: 6,
		base: MODEL_BASE,
		fork: 0.2,
		top: 0.74,
		spread: 0.4,
		steep: 0.62,
		crooked: 0.05,
		thick: 0.62,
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
		spread: 0.55,
		steep: 0.72,
		crooked: 0.04,
		thick: 0.55,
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
		spread: 0.34,
		steep: 0.5,
		crooked: 0.08,
		thick: 0.66,
	},
	// Many stems that wind about, and leaves down to the ground.
	thorn: {
		masses: 26,
		size: 0.29,
		out: 0.72,
		widest: -0.25,
		limbs: 8,
		base: 0,
		fork: 0.06,
		top: 0.72,
		spread: 0.5,
		steep: 0.66,
		crooked: 0.1,
		thick: 0.8,
		stems: 6,
		skirt: 0.75,
	},
	// A bare pole, and crooked boughs that hold up flat clumps of needles well apart.
	pine: {
		masses: 19,
		size: 0.36,
		out: 0.62,
		widest: 0.15,
		limbs: 7,
		base: 0.27,
		fork: 0.3,
		top: 0.9,
		spread: 0.8,
		steep: 0.3,
		crooked: 0.075,
		thick: 0.5,
		flat: 0.62,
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
		if (way[1] < 0 && habit.skirt) {
			const now = Math.hypot(way[0], way[2]) || 1;
			const wanted = mixed(now, 0.95, habit.skirt);
			way[0] *= wanted / now;
			way[2] *= wanted / now;
		}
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
			flat: (way[1] < -0.3 && !habit.skirt ? 0.65 : 0.85) * (habit.flat ?? 1),
		};
	});
	found.push({ at: [0, middle + half * 0.3, 0], radius: 0.42, flat: 1 });
	return found;
}

/** The corners of a trunk and of a main bough, and of each from further away. */
const SIDES = { trunk: [12, 6], limb: [8, 4], branch: [3, 3], twig: [3, 3] } as const;

/** Shares of the way along a branch, and along a main bough or stem, which has more where it starts. */
const ALONG = { branch: [0, 1 / 3, 2 / 3, 1], limb: [0, 0.06, 0.14, 0.3, 0.5, 0.74, 1] } as const;

/**
 * Points along a curve that leaves `from` and arches over to `to`, and that winds
 * about a little in between. The steeper it is, the further it goes up at first.
 */
function arch(
	from: Vector,
	to: Vector,
	shares: readonly number[],
	steep: number,
	crooked: number,
	random: (n: number) => number,
): Vector[] {
	const length = Math.hypot(...add(to, from, -1));
	const by: Vector = [
		mixed(from[0], to[0], 1 - steep),
		mixed(from[1], to[1], Math.min(1, 0.2 + steep * 0.75)),
		mixed(from[2], to[2], 1 - steep),
	];
	const turns = [random(0), random(1), random(2)];
	return shares.map((t) => {
		// It dies away at both ends, or they would be bent.
		const wave = Math.sin(t * Math.PI) ** 2 * length * crooked;
		return [0, 1, 2].map((n) => {
			const smooth = from[n]! * (1 - t) ** 2 + by[n]! * 2 * t * (1 - t) + to[n]! * t * t;
			return smooth + wave * Math.sin(t * 4 + turns[n]! * 2 * Math.PI);
		}) as Vector;
	});
}

/**
 * The trunk, main boughs that leave it below the leaves, a branch from those to
 * each other mass of leaves, and twigs that spread out inside each mass.
 */
function limbs(habit: Habit, tall: number, all: readonly Mass[], random: Random): Bough[] {
	const top = habit.top * tall;
	const fork = habit.fork * tall;
	const last = fork + (top - fork) * habit.spread;
	// Close together where it spreads into its roots, and then evenly.
	const levels = [-0.02, 0.006, 0.022, 0.05]
		.map((y) => y * tall)
		.concat(
			[0.3, 0.65, 1].map((t) => mixed(0.05 * tall, last, t)),
			[mixed(last, top, 0.5), top],
		);
	const turns = [0, 1, 2, 3].map((n) => random(n, 80) * 2 * Math.PI);
	const sway = habit.crooked * 0.7;
	const path = levels.map((y): Vector => {
		// Straight up out of the ground, and then a slow bend.
		const t = Math.max(0, y / top);
		const bend = sway * t * (1 - 0.3 * t);
		return [
			bend * (Math.sin(t * 5 + turns[0]!) + 0.4 * Math.sin(t * 11 + turns[1]!)),
			y,
			bend * (Math.sin(t * 5 + turns[2]!) + 0.4 * Math.sin(t * 11 + turns[3]!)),
		];
	});
	// It is thinner for each bough that has left it.
	const girth = (y: number) => {
		if (y <= fork) return mixed(1, 0.9, Math.max(0, y / fork));
		if (y <= last) return mixed(0.9, 0.5, (y - fork) / (last - fork));
		return mixed(0.5, 0, (y - last) / (top - last));
	};
	const radii = levels.map((y, k) => girth(y) * ([1.42, 1.24, 1.09, 1.02][k] ?? 1));
	// The crown shades it, most of all at the fork.
	const shade = (y: number) =>
		y < fork ? mixed(0.95, 0.66, (y / fork) ** 1.5) : mixed(0.66, 0.8, (y - fork) / (top - fork));
	const boughs: Bough[] = [
		{
			path,
			radii,
			light: levels.map((y, k) => [0.42, 0.56, 0.76, 0.88][k] ?? shade(y)),
			rank: 0,
			sides: SIDES.trunk[0],
			coarse: SIDES.trunk[1],
			parent: undefined,
			roots: [0.46, 0.38, 0.2, 0.06],
		},
	];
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
	/** Ends of boughs, and the masses that they end in. */
	const ends: { parent: number; mass: Mass; radius: number }[] = [
		{ parent: 0, mass: all.at(-1)!, radius: 0.12 },
	];
	for (let k = 0; k < habit.limbs; k++) {
		const angle =
			((k * 2 + random(k, 84) * 0.6) / habit.limbs) * 2 * Math.PI +
			(k * 2 >= habit.limbs ? Math.PI / habit.limbs : 0);
		const worth = ({ at }: Mass) => {
			const level = (at[1] / tall - habit.base) / (1 - habit.base);
			return at[0] * Math.cos(angle) + at[2] * Math.sin(angle) - Math.abs(level - 0.55) * 0.5;
		};
		rest.sort((a, b) => worth(b) - worth(a));
		const mass = rest.shift()!;
		// They leave at different heights, or they would be the ribs of an umbrella.
		const own = k < (habit.stems ?? 0);
		const from = own
			? {
					at: [
						Math.cos(angle) * mixed(0.05, 0.16, random(k, 85)),
						levels[0]!,
						Math.sin(angle) * mixed(0.05, 0.16, random(k, 85)),
					] as Vector,
					radius: 1,
				}
			: trunkAt(mixed(fork, last, (k + random(k, 85) * 0.7) / habit.limbs));
		const thick = Math.min(from.radius, habit.thick * mixed(own ? 0.6 : 0.85, 1.1, random(k, 86)));
		boughs.push({
			path: arch(from.at, mass.at, ALONG.limb, habit.steep, habit.crooked, (n) =>
				random(k, 87 + n),
			),
			// It starts at the middle of the trunk and no thicker, so its cut end is inside. It swells
			// where it comes out, so that the two run into each other.
			radii: [1.42, 1.34, 1.1, 0.9, 0.7, 0.42, 0.14].map((share) =>
				Math.min(from.radius, share * thick),
			),
			light: own
				? [0.42, 0.5, 0.58, 0.62, 0.64, 0.66, 0.66]
				: [0.4, 0.5, 0.6, 0.72, 0.74, 0.7, 0.66],
			rank: 0.01 + 0.01 * k,
			sides: SIDES.limb[0],
			coarse: SIDES.limb[1],
			skip: [1, 2, 4],
			parent: own ? undefined : 0,
		});
		ends.push({ parent: k + 1, mass, radius: 0.14 * thick });
	}
	const starts = boughs.flatMap(({ path: along, radii: widths }, parent) =>
		parent === 0
			? [0.35, 0.7, 1.2].map((t) => ({ parent, ...trunkAt(Math.min(top * 0.9, last * t)) }))
			: [3, 4, 5].map((n) => ({ parent, at: along[n]!, radius: widths[n]! })),
	);
	for (const [k, mass] of rest.entries()) {
		const to = mass.at;
		// The nearest place to leave from, if it does not have to go down.
		const away = ({ at }: { at: Vector }) =>
			Math.hypot(...add(to, at, -1)) + 3 * Math.max(0, at[1] - to[1] + 0.1);
		const from = starts.reduce((best, each) => (away(each) < away(best) ? each : best));
		const thick = Math.min(0.26, from.radius * 0.75);
		boughs.push({
			path: arch(from.at, to, ALONG.branch, habit.steep * 0.7, habit.crooked, (n) =>
				random(k, 100 + n),
			),
			radii: [1, 0.72, 0.48, 0.22].map((share) => share * thick),
			light: [0.5, 0.66, 0.66, 0.64],
			rank: 0.08 + 0.1 * (k / rest.length),
			sides: SIDES.branch[0],
			coarse: SIDES.branch[1],
			skip: [1],
			parent: from.parent,
		});
		ends.push({ parent: boughs.length - 1, mass, radius: 0.22 * thick });
	}
	for (const [k, { parent, mass, radius }] of ends.entries()) {
		const along = boughs[parent]!.path;
		const end = along.at(-1)!;
		const way = unit(add(end, along.at(-2)!, -1));
		const twigs = 2;
		for (let n = 0; n < twigs; n++) {
			// One goes on, and the others leave to either side.
			const turned = unit([0, 1, 2].map((a) => random(k * 4 + n, 110 + a) - 0.5) as Vector);
			const out = unit(add(way, turned, n === 0 ? 0.35 : 0.85));
			const reach = mass.radius * mixed(0.55, 0.85, random(k * 4 + n, 113));
			boughs.push({
				path: [end, add(end, [out[0], out[1] * mass.flat, out[2]], reach)],
				radii: [Math.max(0.03, radius * 0.9), 0],
				light: [0.64, 0.7],
				// Only close to: the mesh for further away has none.
				rank: 0.41 + 0.19 * ((k + n / twigs) / ends.length),
				sides: SIDES.twig[0],
				coarse: SIDES.twig[1],
				parent,
			});
		}
	}
	return boughs;
}

/** A tree before it is made into triangles. */
interface Grown {
	sprays: Spray[];
	boughs: Bough[];
}

/** One in so many sprays is at the tip of a twig, until all have one. */
const TIP_EVERY = 4;

/** Ends of the boughs that no other leaves the end of. */
export function tipsOf(boughs: readonly Bough[]): Vector[] {
	const carried = new Set(boughs.map(({ path }) => path[0]!));
	return boughs.map(({ path }) => path.at(-1)!).filter((end) => !carried.has(end));
}

function leafy(form: Leafy, count: number, random: Random): Grown {
	const tall = FOLIAGE[form].proportion;
	const habit = HABITS[form];
	const all = masses(habit, tall, random);
	const base = habit.base * tall;
	const middle = (tall + base) / 2;
	const areas = all.map(({ radius }, k) => (k === all.length - 1 ? 0.2 : 1) * radius * radius);
	const total = areas.reduce((sum, area) => sum + area, 0);
	const boughs = limbs(habit, tall, all, random);
	const tips = tipsOf(boughs);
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
		// Each twig has leaves at its tip, which are of low rank and so among the last to go.
		const tip = k % TIP_EVERY === 0 ? tips[k / TIP_EVERY] : undefined;
		const at: Vector = tip ?? [
			mass.at[0] + way[0] * reach,
			mass.at[1] + way[1] * reach * mass.flat,
			mass.at[2] + way[2] * reach,
		];
		// Low down, the trunk and the forks of the boughs are to be seen.
		const inward = Math.hypot(at[0], at[2]);
		const clear =
			form === "thorn" ? 0 : 0.5 * Math.min(1, Math.max(0, (middle - at[1]) / (middle - base)));
		if (!tip && inward < clear) {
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
	return { sprays, boughs };
}

interface Spire {
	/** Whorls of boughs, and how many boughs there are in each. */
	whorls: number;
	whorl: number;
	/** Shape of the outline: 1 for a straight-sided cone, and less for one that bulges. */
	outline: number;
	/** How much boughs hang down. */
	droop: number;
	/** How closely sprays keep to the whorls, 0 to 1. */
	gather: number;
}

const SPIRES: Readonly<Record<"conifer" | "larch", Spire>> = {
	conifer: { whorls: 15, whorl: 7, outline: 0.72, droop: 0.3, gather: 0.5 },
	larch: { whorls: 19, whorl: 5, outline: 0.86, droop: 0.1, gather: 0.42 },
};

/**
 * The sprays of lowest rank are all that is left of a tree further away. Those of
 * a spire are spread through it and larger, or it would be a pole with shelves.
 */
const BACKBONE = { most: 0.16, gone: 0.32, larger: 1.4 } as const;

/** Length and direction of a conifer's bough, for a height that is a share of the crown's. */
function whorled(
	{ whorl: many, outline }: Spire,
	whorl: number,
	bough: number,
	up: number,
	random: Random,
) {
	// The lowest have less light, and are shorter than those above them.
	const low = mixed(0.66, 1, Math.min(1, up / 0.16));
	return {
		limit: (1 - up) ** outline * mixed(0.8, 1.12, random(whorl, 60)) * low + 0.03,
		turn: ((bough + random(whorl * 10 + bough, 61) * 0.8) / many) * 2 * Math.PI + whorl,
		own: mixed(0.72, 1.08, random(whorl * 10 + bough, 62)),
	};
}

/** A spire of whorls of boughs, each a fan of sprays that droops away from the trunk. */
function spire(form: "conifer" | "larch", count: number, random: Random): Grown {
	const shape = SPIRES[form];
	const { whorls: WHORLS, whorl: WHORL, droop: hang } = shape;
	const tall = FOLIAGE[form].proportion;
	const base = MODEL_BASE * tall;
	const sprays: Spray[] = [];
	for (let k = 0; k < count; k++) {
		const r = (n: number) => random(2000 + k, n);
		// More towards the bottom, where it is wider, and gathered into whorls.
		// A few are kept for the tip, which would otherwise be a bare pole.
		const t = r(8) < 0.05 ? mixed(0.8, 0.99, r(9)) : 1 - Math.sqrt(1 - r(0) * 0.995);
		const whorl = Math.floor(t * WHORLS);
		const rank = (k + 0.5) / count;
		const backbone =
			1 - Math.min(1, Math.max(0, (rank - BACKBONE.most) / (BACKBONE.gone - BACKBONE.most)));
		const up = mixed(t, (whorl + 0.5) / WHORLS, shape.gather * (1 - backbone * 0.8));
		const bough = Math.floor(r(1) * WHORL);
		const { limit, turn, own } = whorled(shape, whorl, bough, up, random);
		const out = limit * own * mixed(mixed(0.18, 0.06, backbone), 1, Math.sqrt(r(2)));
		const angle = turn + (r(3) - 0.5) * mixed(0.62, 1.3, backbone);
		const way: Vector = [Math.cos(angle), 0, Math.sin(angle)];
		const at: Vector = [
			way[0] * out,
			mixed(base, tall * 0.985, up) - out * hang + (r(4) - 0.5) * 0.1,
			way[2] * out,
		];
		const droop = -hang - 0.05 - 0.3 * r(5);
		const along = unit([way[0], droop, way[2]]);
		const level = unit(cross([0, 1, 0], along));
		const tilt = (r(6) - 0.5) * 2.2;
		const lift = cross(along, level);
		const across = add(
			[level[0] * Math.cos(tilt), level[1] * Math.cos(tilt), level[2] * Math.cos(tilt)],
			lift,
			Math.sin(tilt),
		);
		const own2 = (0.7 + 0.5 * r(7)) * mixed(1, 0.62, up) * mixed(1, BACKBONE.larger, backbone);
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
	const levels = [-0.007, 0.004, 0.015, 0.035, 0.14, 0.3, 0.5, 0.7, 0.96];
	const sway = [random(0, 80), random(1, 80)].map((each) => each * 2 * Math.PI);
	const boughs: Bough[] = [
		{
			path: levels.map((y): Vector => {
				const bend = 0.035 * Math.max(0, y);
				return [bend * Math.sin(y * 6 + sway[0]!), y * tall, bend * Math.sin(y * 6 + sway[1]!)];
			}),
			radii: [1.38, 1.22, 1.08, 1, 0.9, 0.74, 0.52, 0.3, 0.03],
			light: [0.42, 0.56, 0.76, 0.86, 0.72, 0.62, 0.62, 0.68, 0.8],
			rank: 0,
			sides: SIDES.trunk[0],
			coarse: SIDES.trunk[1],
			parent: undefined,
			roots: [0.22, 0.15, 0.07, 0.02],
		},
	];
	const trunkAt = (y: number) => {
		const share = y / tall;
		const bend = 0.035 * share;
		return [
			bend * Math.sin(share * 6 + sway[0]!),
			y,
			bend * Math.sin(share * 6 + sway[1]!),
		] as Vector;
	};
	// Those of the lowest whorls are to be seen from below, and needles hide the rest.
	const seen = 9;
	for (let k = 0; k < seen * WHORL; k++) {
		const [whorl, bough] = [Math.floor(k / WHORL), k % WHORL];
		const up = (whorl + 0.5) / WHORLS;
		const { limit, turn, own } = whorled(shape, whorl, bough, up, random);
		const out = limit * own * 0.86;
		const [x, z] = [Math.cos(turn), Math.sin(turn)];
		const y = mixed(base, tall * 0.985, up);
		const from = trunkAt(y);
		const at = (share: number): Vector => [
			mixed(from[0], x * out, share),
			// It droops with its own weight, and its end turns up to the light.
			y - out * hang * (1.47 * share - 0.53 * share * share),
			mixed(from[2], z * out, share),
		];
		const low = whorl < 4;
		const thick = mixed(0.2, 0.1, up) * mixed(0.8, 1.2, random(k, 63));
		boughs.push({
			path: (low ? [0, 0.5, 1] : [0, 1]).map(at),
			radii: low ? [thick, thick * 0.6, 0] : [thick, 0],
			light: low ? [0.45, 0.6, 0.7] : [0.5, 0.7],
			// Only the lowest show from further away.
			rank: (whorl < 2 ? 0.13 : 0.41) + 0.19 * (k / (seen * WHORL)),
			sides: 3,
			coarse: 3,
			parent: 0,
		});
	}
	return { sprays, boughs };
}

type Corners = [a: number, b: number, c: number];

/** Triangles and their corners, as they are added. */
class Mesh {
	readonly centres: number[] = [];
	readonly corners: number[] = [];
	readonly normals: number[] = [];
	readonly uvs: number[] = [];
	/** For close to, and for the meshes further away. */
	readonly faces: Record<"near" | "far", { rank: number; corners: Corners }[]> = {
		near: [],
		far: [],
	};

	get count(): number {
		return this.centres.length / 3;
	}

	/** A bough, smoothly rounded: see `Bough`. */
	bough(bough: Bough, fit: (at: Vector) => Vector) {
		const { path, radii, light, rank, sides, coarse, skip, roots } = bough;
		const first = this.count;
		let length = 0;
		let side: Vector | undefined;
		for (const [n, at] of path.entries()) {
			const before = path[Math.max(0, n - 1)]!;
			const after = path[Math.min(path.length - 1, n + 1)]!;
			if (n > 0) length += Math.hypot(...add(at, before, -1));
			const way = unit(add(after, before, -1));
			// Carried on from the last, or the bough would be twisted like a cloth.
			const carried: Vector = side ?? (Math.abs(way[0]) > 0.9 ? [0, 0, 1] : [1, 0, 0]);
			const along = carried[0] * way[0] + carried[1] * way[1] + carried[2] * way[2];
			side = unit(add(carried, way, -along));
			const other = cross(way, side);
			// A trunk that narrows upwards is lit a little from above.
			const slope = (radii[Math.max(0, n - 1)]! - radii[Math.min(radii.length - 1, n + 1)]!) * 0.25;
			for (let s = 0; s <= sides; s++) {
				const angle = (s / sides) * 2 * Math.PI;
				const out = add(
					[side[0] * Math.cos(angle), side[1] * Math.cos(angle), side[2] * Math.cos(angle)],
					other,
					Math.sin(angle),
				);
				const root =
					(roots?.[n] ?? 0) * (0.6 * Math.sin(angle * 3 + 1) + 0.4 * Math.sin(angle * 5));
				const radius = radii[n]! * (1 + root);
				this.centres.push(...fit(at));
				this.corners.push(...out.map((value) => value * radius), rank);
				this.normals.push(...unit(add(out, way, slope)), light[n]! * (1 + root * 0.8));
				this.uvs.push(s / sides, length, BARK_LAYER, roots ? 1 : radii[0]!);
			}
		}
		for (const [name, around] of [
			["near", sides],
			["far", coarse],
		] as const) {
			const step = sides / around;
			const rings = [...path.keys()].filter((n) => name === "near" || !skip?.includes(n));
			for (const [k, n] of rings.slice(0, -1).entries()) {
				const next = rings[k + 1]!;
				for (let s = 0; s < sides; s += step) {
					const a = first + n * (sides + 1) + s;
					const b = first + next * (sides + 1) + s;
					this.faces[name].push({ rank, corners: [a, a + step, b] });
					// One that comes to a point has no more there.
					if (radii[next] === 0) continue;
					this.faces[name].push({ rank, corners: [b, a + step, b + step] });
				}
			}
		}
	}

	/** A flat square that stands for many leaves, and how freely it moves from its foot to its top. */
	spray(
		middle: Vector,
		{ across, along, normal, light }: Omit<Spray, "at">,
		rank: number,
		layer: number,
		moves: readonly [foot: number, top: number],
		/** How far all of it is moved from there, in half-widths of a spray. */
		[east, above, south]: Vector = [0, 0, 0],
	) {
		const first = this.count;
		for (const [u, v] of [
			[-1, -1],
			[1, -1],
			[-1, 1],
			[1, 1],
		] as const) {
			this.centres.push(...middle);
			const from: Vector = [across[0] * u + east, across[1] * u + above, across[2] * u + south];
			this.corners.push(...add(from, along, v), rank);
			this.normals.push(...normal, light);
			this.uvs.push((u + 1) / 2, (v + 1) / 2, layer, v < 0 ? moves[0] : moves[1]);
		}
		for (const name of ["near", "far"] as const) {
			this.faces[name].push({ rank, corners: [first, first + 1, first + 2] });
			this.faces[name].push({ rank, corners: [first + 2, first + 1, first + 3] });
		}
	}
}

/** Sprays of ivy around a trunk, which only trees that have ivy show. */
const IVY_SPRAYS = 44;
/** How far the middle of one is from the bark at most, in half-widths of a spray. */
const IVY_OUT = 0.95;
/** How high they go, as a share of the tree's height: `ivyOf` never goes higher. */
const IVY_TOP = 0.56;

/** The trunk, boughs and leaves of a model, before they are triangles. */
export function growTree(form: TreeForm, variant: number, count: number): Grown {
	const seed = 300 + TREE_FORMS.indexOf(form) * 2 + variant;
	const random: Random = (k, n) => scatter(k, n, seed);
	return form === "conifer" || form === "larch"
		? spire(form, count, random)
		: leafy(form, count, random);
}

/**
 * Makes one model with `count` sprays.
 * The same sizes always give the same model. Meant to run in a worker.
 */
export function buildTreeModel(form: TreeForm, variant: number, count: number): TreeModel {
	const layer = LEAF_PICTURES.indexOf(PICTURE[form]);
	const { sprays, boughs } = growTree(form, variant, count);

	const spray = Math.sqrt(FOLIAGE[form].cover / (4 * count));

	// Fitted so that the crown is as wide and as high as the record says, near enough.
	const across = sprays.map(({ at }) => Math.hypot(at[0], at[2])).sort((a, b) => a - b);
	const spiky = form === "conifer" || form === "larch";
	const widest = across[Math.floor(across.length * 0.97)]! + (spiky ? 0 : 0.06);
	const highest = Math.max(
		...boughs.flatMap(({ path }) => path.map(([, y]) => y)),
		...sprays.map(
			({ at, across: a, along: b }) => at[1] + (Math.abs(a[1]) + Math.abs(b[1])) * 0.6 * spray,
		),
	);
	const fit = ([x, y, z]: Vector): Vector => [x / widest, y / highest, z / widest];

	const mesh = new Mesh();
	for (const bough of boughs) mesh.bough(bough, fit);
	for (const [k, { at, ...each }] of sprays.entries()) {
		mesh.spray(fit(at), each, (k + 0.5) / sprays.length, layer, [0, 1]);
	}
	if (form !== "thorn") {
		const { path, radii } = boughs[0]!;
		const random = (k: number, n: number) => scatter(k, n, 390 + variant);
		for (let k = 0; k < IVY_SPRAYS; k++) {
			// More of it low down.
			const y = IVY_TOP * highest * ((k + random(k, 0)) / IVY_SPRAYS) ** 1.25;
			let n = 0;
			while (n + 2 < path.length && path[n + 1]![1] < y) n++;
			const t = Math.min(1, (y - path[n]![1]) / (path[n + 1]![1] - path[n]![1]));
			const at = add(path[n]!, add(path[n + 1]!, path[n]!, -1), t);
			const radius = mixed(radii[n]!, radii[n + 1]!, t);
			const angle = k * 2.399963 + random(k, 1);
			const out: Vector = [Math.cos(angle), 0, Math.sin(angle)];
			// Against the trunk, or standing out from it a little, so that its outline is leafy.
			const face = unit(add(out, unit([random(k, 2) - 0.5, 0.3, random(k, 3) - 0.5]), 1.25));
			const side = unit(cross([0, 1, 0], face));
			const up = cross(face, side);
			const own = mixed(0.6, 1.3, random(k, 4));
			const scaled = (way: Vector): Vector => [way[0] * own, way[1] * own, way[2] * own];
			const light = mixed(0.75, 1.1, random(k, 5));
			const leaves = { across: scaled(side), along: scaled(up), normal: out, light };
			// Half are there in the meshes for further away too, but few conifers have any.
			const rank = k % 2 === 0 && !spiky ? 0.02 : 0.14 + 0.24 * random(k, 6);
			// Some lie against the bark, and others are shoots that stand well out from it.
			const stands = IVY_OUT * random(k, 7) ** 1.4;
			mesh.spray(
				fit(at),
				leaves,
				rank,
				IVY_SPRAY_LAYER,
				[radius, radius],
				[out[0] * stands, -0.3 * stands, out[2] * stands],
			);
		}
	}
	const index: number[] = [];
	const meshes = MESH_SHARES.map((share) => {
		const faces = mesh.faces[share > FAR_BOUGHS ? "near" : "far"]
			.filter(({ rank }) => rank <= share)
			.sort((a, b) => a.rank - b.rank);
		const start = index.length;
		for (const { corners } of faces) index.push(...corners);
		return { start, count: index.length - start };
	});
	return {
		sprays: count,
		centres: new Float32Array(mesh.centres),
		corners: new Float32Array(mesh.corners),
		normals: new Float32Array(mesh.normals),
		uvs: new Float32Array(mesh.uvs),
		index: new Uint16Array(index),
		meshes,
	};
}
