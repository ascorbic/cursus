import { Color, type DataArrayTexture, MeshLambertNodeMaterial, type Node } from "three/webgpu";
import {
	abs,
	attribute,
	cos,
	cross,
	float,
	Fn,
	fract,
	fwidth,
	hash,
	If,
	int,
	mix,
	positionWorld,
	property,
	select,
	sin,
	smoothstep,
	texture,
	transformNormalToView,
	varying,
	vec2,
	vec3,
} from "three/tsl";
import { DETAIL_SIZE } from "../streaming/detail-textures.ts";
import { COVER, FASCIA, OPENING, TRIM, WALL, WALL_COLOURS } from "../streaming/house-rules.ts";
import { HOUSE_LAYERS } from "../streaming/house-textures.ts";

/** A colour as a constant, in the linear light that lighting works in. */
function colour(css: string) {
	const { r, g, b } = new Color(css);
	return vec3(r, g, b);
}

/** One of some colours, by a number from 0 to 1, with each running a little into the next. */
function among(at: Node<"float">, ...colours: readonly string[]): Node<"vec3"> {
	const step = at.mul(colours.length);
	let found: Node<"vec3"> = colour(colours[0]!);
	for (let k = 1; k < colours.length; k++) {
		found = mix(found, colour(colours[k]!), smoothstep(k - 0.12, k + 0.12, step));
	}
	return found;
}

/** Quiet colours that shops and canopies are painted in. */
function fasciaOf(at: Node<"float">): Node<"vec3"> {
	return among(at, "#47705a", "#3f5f86", "#96403a", "#8c9094", "#b3ad9c", "#54706e");
}

const LAYER = Object.fromEntries(HOUSE_LAYERS.map((name, k) => [name, k])) as Record<
	(typeof HOUSE_LAYERS)[number],
	number
>;

/** Mean of the texture's channels that are about a middle value. */
const MIDDLE = 128 / 255;
const MORTAR = colour("#aba08f");
const LIME = colour("#b0a891");
const FLINT = colour("#7f7f73");
const ASHLAR = colour("#b3aa93");
const PLINTH = colour("#98938a");
const TARRED = colour("#3a3936");
const CHALK = colour("#c3b9a0");
const CONCRETE = colour("#96948c");
const SILL = colour("#cfc6b2");
const GLASS = colour("#1d242a");
const SKY = colour("#93a7b6");
const LICHEN = colour("#8f8d6b");
const MOSS = colour("#5d6138");

/** The colours here are as things look in sunlight. This share of them is what they give back of it. */
const GIVEN_BACK = 0.62;

/** Metres between the ribs of sheets, and the height of a board. */
const RIB = 0.2;
const BOARD = 0.17;

/**
 * Material for the meshes that `buildHouseMesh` lays out. Everything is drawn by the
 * shader, windows and doors too. `viewer` is where the viewer is in the scene. Without `bumps` surfaces are smooth, which costs less.
 */
export function createHouseMaterial(
	textures: DataArrayTexture,
	bumps: boolean,
	viewer: Node<"vec3">,
): MeshLambertNodeMaterial {
	const place = varying(attribute<"vec4">("housePlace", "vec4"));
	// These are the same all over a face, but for what interpolation does to them.
	const fabric = varying(attribute<"vec4">("houseFabric", "vec4").mul(255));
	const opening = varying(attribute<"vec4">("houseOpening", "vec4").mul(255));
	const normal = varying(attribute<"vec4">("houseNormal", "vec4").xyz).normalize();
	const lean = property("vec3", "houseLean");

	const sample = (at: Node<"vec2">, layer: Node<"int">) =>
		texture(textures, at).depth(layer) as unknown as Node<"vec4">;

	const drawn = Fn(() => {
		const what = int(fabric.x.add(0.5)).toVar();
		const is = (code: number) => what.equal(int(code));
		const [u, v, long, below] = [place.x, place.y, place.z, place.w];
		const tint = fabric.y.div(255).toVar();
		const shade = fract(tint.mul(7.31)).toVar();
		const isRoof = what
			.greaterThan(int(WALL.metal))
			.and(what.lessThan(int(TRIM)))
			.toVar();
		const isBanded = is(WALL.banded).toVar();
		const isStone = is(WALL.stone).toVar();
		const isFlint = is(WALL.flint).toVar();
		const isChequer = is(WALL.chequer).toVar();
		const isWall = what
			.lessThanEqual(int(WALL.metal))
			.or(what.greaterThanEqual(int(WALL.stone)))
			.toVar();

		// Every sample that depends on how far apart pixels are is taken before any branch.
		const layer = select(
			is(WALL.brick).or(isStone),
			int(LAYER.brick),
			select(
				isBanded.or(isFlint).or(isChequer),
				int(LAYER.flint),
				select(
					isRoof.and(what.lessThan(int(COVER.slate))),
					int(LAYER.tile),
					select(
						is(COVER.slate),
						int(LAYER.slate),
						select(is(COVER.thatch), int(LAYER.thatch), int(LAYER.plaster)),
					),
				),
			),
		).toVar();
		// The tiles of this century are large and flat, and lie in straight rows.
		// Blocks of stone are laid as bricks are, and are larger.
		const scale = select(
			is(COVER.grey_tile),
			vec2(0.55, 0.36),
			select(isStone, vec2(0.52, 0.42), vec2(1, 1)),
		);
		const at = vec2(u, v)
			.mul(scale)
			.add(vec2(shade.mul(5), 0))
			.div(DETAIL_SIZE)
			.toVar();
		const near = sample(at, layer).toVar();
		const brick = sample(at, int(LAYER.brick)).toVar();
		const broad = sample(vec2(u, v).div(11).add(tint.mul(3)), int(LAYER.plaster)).toVar();
		const blur = fwidth(u).max(fwidth(v)).clamp(0.002, 1.5).toVar();
		const ribs = u
			.div(RIB)
			.mul(Math.PI * 2)
			.toVar();
		// Too fine to draw from further off.
		const ribbed = smoothstep(RIB * 0.7, RIB * 0.2, fwidth(u)).toVar();
		const board = fract(v.div(BOARD)).toVar();
		const boarded = smoothstep(BOARD * 0.8, BOARD * 0.25, fwidth(v)).toVar();

		const light = near.x.sub(MIDDLE).mul(2).toVar();
		// Narrow from side to side and long down the wall, as what runs down it is.
		const runs = sample(vec2(u.div(1.3).add(tint), v.div(9)), int(LAYER.plaster))
			.w.mul(1.5)
			.clamp()
			.toVar();
		const stain = broad.x.sub(MIDDLE).mul(2).toVar();
		const face = vec3(0).toVar();
		const bump = float(0).toVar();
		const slope = vec2(near.yz.sub(MIDDLE).mul(2)).toVar();
		const brickwork = mix(
			among(tint, ...Object.values(WALL_COLOURS.brick)).mul(brick.x.sub(MIDDLE).mul(2).add(1)),
			MORTAR,
			brick.w.mul(0.7),
		).toVar();

		const flints = mix(LIME, FLINT, near.w.mul(0.8)).mul(light.mul(0.9).add(1)).toVar();
		const ashlar = ASHLAR.mul(brick.x.sub(MIDDLE).mul(0.5).add(1))
			.mul(stain.mul(0.25).add(1))
			.toVar();

		If(is(WALL.brick), () => {
			face.assign(brickwork);
			bump.assign(0.45);
		})
			.ElseIf(is(WALL.render), () => {
				face.assign(
					among(tint, ...Object.values(WALL_COLOURS.render))
						.mul(light.mul(0.35).add(1))
						// Green where the damp stays, and grey where rain runs down.
						.mul(mix(vec3(1), vec3(0.9, 0.93, 0.84), near.w.mul(stain.add(0.5).clamp())))
						.mul(
							smoothstep(0.15, 0.7, runs)
								.mul(smoothstep(1.2, 0, below))
								.mul(0.13)
								.oneMinus(),
						),
				);
				// Some have a plinth painted black, which for a wall is what the last number says.
				const tarred = smoothstep(blur, blur.negate(), v.sub(0.42)).mul(
					fabric.w.div(255).oneMinus(),
				);
				face.assign(mix(face, TARRED, tarred));
				bump.assign(0.25);
			})
			.ElseIf(isBanded, () => {
				// Two or three courses of brick, and then a broad band of flint, never quite even.
				const wander = broad.x.sub(MIDDLE).mul(0.1);
				const deep = float(0.84).add(shade.mul(0.3));
				const band = fract(v.add(wander).div(deep));
				const edge = blur.mul(0.7).add(0.015);
				const inBand = smoothstep(edge.negate(), edge, band.sub(0.8).mul(deep));
				const course = fract(v.div(0.308)).greaterThan(0.5);
				const corner = smoothstep(
					edge,
					edge.negate(),
					u.min(long.sub(u)).sub(select(course, float(0.34), float(0.23))),
				);
				face.assign(mix(flints, brickwork, inBand.max(corner)));
				bump.assign(0.45);
			})
			.ElseIf(isFlint, () => {
				const course = fract(v.div(0.62)).greaterThan(0.5);
				const edge = blur.mul(0.7).add(0.012);
				const corner = smoothstep(
					edge,
					edge.negate(),
					u.min(long.sub(u)).sub(select(course, float(0.52), float(0.3))),
				);
				// A piece of stone here and there among the flints.
				const odd = smoothstep(0.35, 0.6, stain).mul(0.35);
				face.assign(mix(flints, ashlar, corner.max(odd)));
				bump.assign(0.45);
			})
			.ElseIf(isChequer, () => {
				const size = 0.3;
				const [i, j] = [u.div(size * 1.25), v.add(broad.x.mul(0.04)).div(size)];
				const gap = blur.add(0.012);
				const near = fract(i)
					.min(fract(i).oneMinus())
					.mul(size * 1.25)
					.min(fract(j).min(fract(j).oneMinus()).mul(size));
				const odd = fract(i.floor().add(j.floor()).mul(0.5)).greaterThan(0.25);
				// From far off they run into one grey.
				const clear = smoothstep(size, size * 0.3, blur);
				const squares = mix(mix(flints, ashlar, 0.5), select(odd, ashlar, flints), clear);
				const joint = smoothstep(gap, 0, near).mul(0.35).mul(clear);
				face.assign(mix(squares, LIME, joint));
				bump.assign(0.35);
			})
			.ElseIf(is(WALL.daub), () => {
				face.assign(CHALK.mul(light.mul(0.5).add(1)).mul(stain.mul(0.35).add(1)));
				bump.assign(0.7);
			})
			.ElseIf(is(WALL.concrete), () => {
				const lift = smoothstep(blur.add(0.02), 0, abs(fract(v.div(1.2)).sub(0.5).mul(1.2)));
				face.assign(
					CONCRETE.mul(light.mul(0.5).add(1))
						.mul(stain.mul(0.4).add(1))
						.mul(lift.mul(0.12).oneMinus())
						.mul(runs.mul(0.16).oneMinus()),
				);
				bump.assign(0.2);
			})
			.ElseIf(is(WALL.panel), () => {
				const seam = smoothstep(0.1, 0, fract(v.div(0.24))).mul(smoothstep(0.24, 0.07, fwidth(v)));
				const shell = among(tint, ...Object.values(WALL_COLOURS.panel))
					.mul(light.mul(0.12).add(1))
					.mul(seam.mul(0.14).oneMinus());
				// The skirt that hides its wheels.
				const skirt = smoothstep(blur, blur.negate(), v.sub(0.5));
				face.assign(mix(shell, PLINTH.mul(0.62), skirt));
				bump.assign(0.05);
			})
			.ElseIf(is(WALL.weatherboard), () => {
				const line = smoothstep(0.16, 0, board).mul(boarded).mul(0.5);
				face.assign(
					among(tint, "#4b3a2b", "#37312b", "#6d6455", "#5a4632")
						.mul(light.mul(0.5).add(1))
						.mul(line.oneMinus()),
				);
			})
			.ElseIf(isStone, () => {
				face.assign(
					mix(
						among(tint, "#b3aa94", "#a8a08d", "#b5a787").mul(light.mul(0.8).add(1)),
						LIME,
						near.w.mul(0.6),
					),
				);
				bump.assign(0.5);
			})
			.ElseIf(is(WALL.metal), () => {
				const sheet = among(tint, "#55634f", "#7c8674", "#a3a8a5", "#4b5a52", "#b3ad98")
					.mul(light.mul(0.3).add(1))
					.mul(sin(ribs).mul(0.07).mul(ribbed).add(1));
				const sill = smoothstep(blur, blur.negate(), v.sub(1.1));
				face.assign(mix(sheet, PLINTH.mul(light.mul(0.5).add(1)), sill));
				slope.assign(vec2(cos(ribs).mul(ribbed).mul(sill.oneMinus()), 0));
				bump.assign(0.16);
			})
			.ElseIf(isRoof, () => {
				const tiles = select(
					is(COVER.red_tile),
					among(tint, "#8f5644", "#825043", "#945a47"),
					select(
						is(COVER.brown_tile),
						among(tint, "#705043", "#64493d", "#7b5a47", "#665247"),
						select(
							is(COVER.grey_tile),
							among(tint, "#50545a", "#4a4e53"),
							among(tint, "#5d646c", "#666a6c", "#555b66"),
						),
					),
				);
				const old = select(is(COVER.grey_tile), float(0.12), float(0.6).add(shade.mul(0.3)));
				// Away from the sun, and along the ridge, more grows on it.
				const away = normal.z.negate().mul(1.4).clamp().mul(0.55).add(0.45);
				const ridge = smoothstep(1.1, 0, v.negate()).mul(0.3);
				const patch = stain.mul(1.7).add(0.35).clamp();
				const mixed = tiles.mul(
					mix(vec3(0.86, 0.9, 0.94), vec3(1.12, 1.04, 0.96), broad.w.add(stain.mul(0.5)).clamp()),
				);
				const grown = mix(mixed, LICHEN, near.w.mul(old).mul(patch.mul(away).add(ridge)));
				const laid = mix(grown, MOSS, smoothstep(0.35, 0.9, patch.mul(away)).mul(old).mul(0.45));
				face.assign(laid.mul(light.add(1)).mul(stain.mul(0.5).add(1)));
				bump.assign(0.8);
				If(is(COVER.thatch), () => {
					// It goes grey in a few years, unevenly.
					const straw = among(tint, "#93825c", "#7d725c", "#6b6253", "#585145", "#48423a");
					face.assign(
						mix(straw, MOSS, near.w.mul(0.22).mul(away))
							.mul(light.mul(0.8).add(1))
							.mul(stain.mul(0.35).add(1)),
					);
					// Wire netting, which only shows from close to.
					const knot = smoothstep(0.02, 0.006, fwidth(v)).mul(0.1);
					const wire = (sign: number) =>
						smoothstep(
							0.004,
							0,
							abs(
								fract(u.mul(0.7).add(v.mul(sign)).div(0.045))
									.sub(0.5)
									.mul(0.045),
							),
						);
					face.mulAssign(wire(1).max(wire(-1)).mul(knot).oneMinus());
					// The cut ends beneath are in their own shadow, and damp.
					face.mulAssign(smoothstep(0.35, -0.5, normal.y).mul(0.55).oneMinus());
					bump.assign(0.5);
				})
					.ElseIf(is(COVER.metal), () => {
						face.assign(
							among(tint, "#8f9594", "#6c7568", "#a09f97", "#59665a", "#8a7c70")
								.mul(light.mul(0.5).add(1))
								.mul(stain.mul(0.5).add(1))
								.mul(sin(ribs).mul(0.07).mul(ribbed).add(1)),
						);
						slope.assign(vec2(cos(ribs).mul(ribbed), 0));
						bump.assign(0.16);
					})
					.ElseIf(is(COVER.felt), () => {
						face.assign(
							among(tint, "#5e5f61", "#77756f", "#6a6a68")
								.mul(light.mul(0.4).add(1))
								.mul(stain.mul(0.5).add(1)),
						);
						bump.assign(0.1);
					});
				// A row of half-round tiles along the ridge, or a cap of straw.
				// The cap of a thatched one is cut in points along its lower edge.
				const points = abs(fract(u.div(0.62)).sub(0.5)).mul(0.44);
				const deep = select(is(COVER.thatch), float(0.62).add(points), float(0.13));
				const capped = select(is(COVER.felt).or(is(COVER.metal)), float(0), float(1));
				const cap = smoothstep(blur, blur.negate(), v.negate().sub(deep)).mul(capped);
				const line = smoothstep(blur.add(0.04), 0, abs(v.negate().sub(deep))).mul(capped);
				face.mulAssign(cap.mul(0.16).add(1));
				face.mulAssign(
					line
						.mul(0.4)
						.mul(float(0.05).div(blur.add(0.04)).min(1))
						.oneMinus(),
				);
			})
			.ElseIf(is(FASCIA), () => {
				// Plain paint, as a name or a sign would be somebody's.
				face.assign(mix(fasciaOf(tint), colour("#d9d7d0"), 0.12));
			})
			.Else(() => {
				face.assign(mix(colour("#3b3631"), colour("#dcdad1"), fabric.w.div(255)));
			});

		If(isWall, () => {
			// Damp at the foot, and less of the sky beneath the eaves. The sun's shadows are real.
			const foot = smoothstep(0.9, -0.1, v.add(stain.mul(0.6)));
			face.mulAssign(mix(vec3(1), vec3(0.62, 0.64, 0.56), foot));
			face.mulAssign(smoothstep(-0.12, 0.5, below).mul(0.25).add(0.75));

			const kind = opening.x.add(0.5).floor().toVar();
			const bays = opening.y.add(0.5).floor().toVar();
			If(bays.greaterThan(0.5), () => {
				const isKind = (code: number) => kind.equal(code);
				const storey = fabric.z.mul(0.02).max(1).toVar();
				const wide = long.div(bays).toVar();
				const bay = u.div(wide).floor().clamp(0, bays.sub(1)).toVar();
				// Under low eaves the ground floor is as high as a door needs, and the one above it is low.
				const ground = select(
					opening.z.add(0.5).floor().equal(2),
					storey.max(2.25).min(storey.mul(1.6)),
					storey,
				).toVar();
				const above = storey.mul(2).sub(ground).toVar();
				const isUpper = opening.z.add(0.5).floor().equal(2).and(v.greaterThanEqual(ground)).toVar();
				const level = select(
					isUpper,
					v.sub(ground).div(above).floor().add(1),
					v.div(ground).floor(),
				).toVar();
				const room = select(isUpper, above, ground).toVar();
				const x = u.sub(bay.add(0.5).mul(wide)).toVar();
				const y = select(isUpper, v.sub(ground), v.sub(level.mul(ground))).toVar();
				const random = hash(bay.add(level.mul(17)).add(tint.mul(4096).floor())).toVar();
				const isModern = isKind(OPENING.modern).toVar();
				const isChurch = isKind(OPENING.church).toVar();
				const isSash = isKind(OPENING.sash).toVar();
				const isRound = isKind(OPENING.round).toVar();
				const isCaravan = isKind(OPENING.caravan).toVar();
				const isBelfry = isKind(OPENING.belfry).toVar();
				const isSteel = isKind(OPENING.steel).toVar();
				const isGothic = isKind(OPENING.gothic).toVar();
				/** The only one in its wall, which for a church is the great one over the altar. */
				const isAlone = bays.lessThan(1.5).toVar();
				// Only the ground floor of a shop has shop windows.
				const isShop = isKind(OPENING.shop).and(level.equal(0)).toVar();
				const isPlain = isKind(OPENING.plain).toVar();
				const isWide = isKind(OPENING.garage).or(isKind(OPENING.shed)).toVar();
				const isDoor = bay
					.add(1)
					.equal(opening.w.add(0.5).floor())
					.and(level.equal(0))
					.or(isWide)
					.toVar();
				const most = wide.mul(0.5).sub(0.22);
				const half = select(
					isWide,
					select(isKind(OPENING.shed), float(2.3), float(1.15)),
					select(
						isDoor,
						float(0.48),
						select(
							isShop,
							wide.mul(0.5).sub(0.16),
							select(
								isModern,
								select(hash(tint.mul(977).floor()).lessThan(0.4), float(0.86), float(0.62)),
								select(
									isChurch,
									select(isAlone, float(1.05), float(0.52)),
									select(
										isCaravan,
										select(isAlone, float(1.1), float(0.55)),
										select(
											isBelfry.or(isSash).or(isRound),
											float(0.46),
											select(
												isGothic,
												float(0.31),
												select(isKind(OPENING.small), float(0.34), float(0.5)),
											),
										),
									),
								),
							),
						),
					),
				)
					.min(select(isShop, wide.mul(0.5).sub(0.16), most))
					.toVar();
				const sill = select(
					isDoor,
					float(-1),
					select(
						isShop,
						float(0.38),
						select(
							isChurch,
							storey.mul(0.36).min(1.9),
							select(
								isCaravan,
								float(1.35),
								select(
									isBelfry,
									float(1.7),
									select(isSash.or(isRound), room.mul(0.3).min(0.8), room.mul(0.36).min(0.95)),
								),
							),
						),
					),
				).toVar();
				const head = select(
					isWide,
					storey.sub(0.35).min(select(isKind(OPENING.shed), float(4.2), float(2.1))),
					select(
						isChurch,
						storey.sub(0.4),
						select(
							isShop,
							float(2.42),
							select(
								isBelfry,
								float(3.5),
								select(
									isRound.and(isDoor.not()),
									room.sub(room.mul(0.13)).min(3.1),
									room.sub(room.mul(0.13)).min(select(isCaravan, float(2.35), float(2.08))),
								),
							),
						),
					),
				).toVar();
				const there = level
					.greaterThanEqual(0)
					.and(level.lessThan(opening.z.add(0.5).floor()))
					.and(half.greaterThan(0.15))
					// Old houses were never so regular.
					.and(isPlain.or(isSteel).and(isDoor.not()).not())
					// A small window at the end of a house lights the stairs, at the top of them.
					.and(isKind(OPENING.small).and(opening.z.greaterThan(1.5)).and(level.lessThan(0.5)).not())
					.and(isKind(OPENING.cottage).and(isDoor.not()).and(random.lessThan(0.07)).not());
				// A church's come to a point.
				const point = y
					.sub(head.sub(half.mul(1.7)))
					.max(0)
					.mul(0.55);
				const aside = abs(x)
					.sub(half)
					.add(select(isChurch.or(isBelfry).or(isGothic).and(isDoor.not()), point, float(0)))
					.add(
						// The head of a round one is half a circle.
						select(
							isRound,
							half.sub(
								half
									.mul(half)
									.sub(y.sub(head.sub(half)).max(0).pow(2))
									.max(0)
									.sqrt(),
							),
							float(0),
						),
					)
					.toVar();
				/** In metres out of the opening. */
				const out = aside.max(sill.sub(y)).max(y.sub(head)).toVar();
				const soft = blur.mul(0.6).add(0.002).toVar();
				const inside = smoothstep(soft, soft.negate(), out)
					.mul(select(there, float(1), float(0)))
					.toVar();

				// What is round it: a pale sill, and bricks on end or stone above.
				const around = select(there.and(isWide.not()), float(1), float(0)).toVar();
				const strip = (from: Node<"float">, to: Node<"float">, reach: number) =>
					smoothstep(soft, soft.negate(), from.sub(y).max(y.sub(to)).max(aside.sub(reach)));
				const ledge = strip(sill.sub(0.08), sill, 0.07)
					.mul(select(isDoor, float(0), float(1)))
					.mul(around);
				const lintel = strip(head, head.add(0.21), 0.1).mul(around);
				const isBrick = is(WALL.brick).or(isBanded);
				const isOld = isSash.or(isKind(OPENING.cottage));
				const header = select(isBrick, brickwork.mul(0.84), face);
				// Rain that drips from the ends of a sill leaves a stain below it.
				const drip = smoothstep(0.6, 0, sill.sub(y))
					.mul(select(y.lessThan(sill), float(1), float(0)))
					.mul(smoothstep(0.1, 0.02, abs(abs(x).sub(half))))
					.mul(select(is(WALL.render), float(0.2), float(0.08)))
					.mul(select(isDoor, float(0), around));
				face.mulAssign(drip.oneMinus());
				const bare = isCaravan.or(isBelfry).or(isKind(OPENING.steel));
				const dressing = select(isFlint.or(isChequer).or(isStone), ashlar, header);
				const surround = select(isChurch, strip(sill.sub(0.05), head, 0.14).mul(around), lintel);
				const sillColour = select(isOld.and(isBrick), header, SILL);
				const dressed = mix(mix(face, dressing, surround), sillColour, ledge.mul(0.85));
				face.assign(select(bare, face, dressed));

				// Bars are fainter from far off, as a pixel has more than a bar in it.
				const bar = (off: Node<"float">, thick: number) =>
					smoothstep(soft.add(thick), soft.negate().add(thick), abs(off)).mul(
						float(thick).div(blur).min(1),
					);
				const tall = head.sub(sill);
				const up = y.sub(sill).div(tall);
				const frame = smoothstep(soft.negate(), soft, out.add(0.075)).toVar();
				// Stone tracery in a church, and two frames that slide in a sash.
				const mullions = bar(
					fract(x.div(0.62).add(select(isAlone, float(0), float(0.5))))
						.sub(0.5)
						.mul(0.62),
					0.05,
				);
				const grid = bar(
					fract(x.div(half.mul(2)).mul(3).add(0.5))
						.sub(0.5)
						.mul(half.mul(0.667)),
					0.011,
				)
					.max(bar(up.sub(0.5).mul(tall), 0.026))
					.max(bar(up.sub(0.25).mul(tall), 0.011))
					.max(bar(up.sub(0.75).mul(tall), 0.011));
				const casement = bar(x, 0.045).max(
					bar(up.sub(0.62).mul(tall), 0.013).mul(select(shade.lessThan(0.5), float(1), float(0))),
				);
				// Small panes set cornerwise in lead, either side of a bar.
				const lead = (sign: number) =>
					bar(
						fract(x.add(y.mul(0.62 * sign)).div(0.15))
							.sub(0.5)
							.mul(0.15),
						0.006,
					).mul(0.55);
				const lattice = bar(x, 0.026).max(lead(1)).max(lead(-1));
				const panes = select(
					isShop,
					bar(fract(x.div(half)).sub(0.5).mul(half), 0.022).max(bar(y.sub(head.sub(0.42)), 0.022)),
					select(
						isModern.or(isCaravan),
						bar(x.sub(half.mul(0.12)), 0.032).max(bar(y.sub(head.sub(0.34)), 0.022)),
						select(
							isChurch,
							mullions,
							select(
								isSash.or(isRound).or(isGothic),
								select(isGothic, lattice, grid),
								select(
									shade.lessThan(0.62),
									casement,
									bar(x, 0.04)
										.max(bar(abs(x).sub(half.mul(0.5)), 0.014))
										.max(bar(up.sub(0.34).mul(tall), 0.014))
										.max(bar(up.sub(0.67).mul(tall), 0.012)),
								),
							),
						),
					),
				);
				const view = viewer.sub(positionWorld).normalize();
				const glance = view.dot(normal).abs().oneMinus().pow(3);
				const glass = mix(
					GLASS,
					SKY,
					glance.mul(0.55).add(random.mul(0.14)).add(up.mul(0.1)).clamp(),
				);
				// Curtains in some of them.
				const drawnBack = smoothstep(half.mul(0.72), half.mul(0.8), abs(x)).mul(
					select(random.greaterThan(0.45), float(0.5), float(0)),
				);
				// Most frames are white. Some are stained, and those of a church are of its stone.
				const white = select(
					isChurch,
					ASHLAR.mul(0.9),
					among(fract(shade.mul(5.3)), "#dcdad2", "#dad7cd", "#d8d5cb", "#d2cdbd", "#5a4331"),
				);
				const curtain = select(isChurch.or(isShop).or(isRound), float(0), drawnBack);
				const slats = smoothstep(0.1, 0.9, fract(y.div(0.17)))
					.mul(0.35)
					.add(0.28);
				const window = mix(
					mix(mix(glass, SILL.mul(0.6), curtain), white, frame.max(panes)),
					TARRED.mul(slats.mul(2)),
					select(isBelfry, float(1), float(0)),
				);
				// The door of a shed or a porch is never white.
				const paint = among(
					select(isModern, tint.mul(0.45), select(isPlain, shade.mul(0.55).add(0.45), shade)),
					"#d8d6cf",
					"#d0cdc4",
					"#3f5347",
					"#39485a",
					"#53362c",
				);
				const panels = bar(fract(y.div(0.52)).sub(0.5).mul(0.52), 0.012).mul(0.35);
				const shutter = among(shade, "#c9c7bf", "#7d8580", "#58685c", "#a9a69c").mul(
					panels.oneMinus(),
				);
				const light = smoothstep(
					soft,
					soft.negate(),
					abs(x)
						.sub(0.24)
						.max(abs(y.sub(1.62)).sub(0.2)),
				);
				const pane = smoothstep(
					soft,
					soft.negate(),
					abs(x).sub(0.34).max(y.sub(1.95)).max(y.sub(0.3).negate()),
				);
				const shopDoor = mix(paint, glass, pane);
				const plain = select(isSteel, vec3(0.17, 0.21, 0.18), mix(paint, GLASS, light.mul(0.8)));
				const door = select(isWide, shutter, select(isKind(OPENING.shop), shopDoor, plain)).mul(
					frame.mul(0.25).oneMinus(),
				);
				// It is set back, so the top of it is in shadow.
				const reveal = smoothstep(0.16, 0, head.sub(y)).mul(0.5).oneMinus();
				face.assign(mix(face, select(isDoor, door, window).mul(reveal), inside));
				bump.mulAssign(inside.oneMinus());
			});
		});

		if (bumps) {
			const isLevel = abs(normal.y).greaterThan(0.99);
			const across = select(
				isLevel,
				vec3(1, 0, 0),
				vec3(normal.z, 0, normal.x.negate()).normalize(),
			).toVar();
			lean.assign(across.mul(slope.x).add(cross(normal, across).mul(slope.y)).mul(bump));
		} else {
			lean.assign(vec3(0));
		}
		return face;
	})();

	const material = new MeshLambertNodeMaterial();
	material.normalNode = transformNormalToView(normal.add(lean)).normalize();
	material.colorNode = drawn.mul(GIVEN_BACK);
	return material;
}
