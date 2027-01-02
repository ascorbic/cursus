import {
	BufferAttribute,
	BufferGeometry,
	Color,
	Group,
	Mesh,
	MeshLambertNodeMaterial,
	type NodeMaterial,
	type Node,
	Sphere,
	Vector3,
} from "three/webgpu";
import {
	attribute,
	mix,
	modelPosition,
	mx_noise_float,
	positionGeometry,
	positionWorld,
	transformNormalToView,
	uniform,
	varying,
	vec2,
	vec3,
} from "three/tsl";
import { fullManifest } from "../data/chunks.ts";
import type { Deck } from "../data/deck.ts";
import type { FeatureStreamer } from "../streaming/feature-streamer.ts";
import { buildDeckMesh } from "../streaming/deck-mesh.ts";
import { buildDeckRails } from "../streaming/deck-rails.ts";
import { buildGroundColours, type GroundPalette } from "../streaming/ground-colours.ts";
import {
	buildSurfaces,
	DARK_PICTURE,
	SORTS_PICTURE,
	surfaceTable,
} from "../streaming/ground-cover.ts";
import { buildRoadField } from "../streaming/road-field.ts";
import { RoadWays } from "../streaming/road-ways.ts";
import { joinRoads, waysOnDeck } from "../streaming/roads.ts";
import { inSunlight } from "./daylight.ts";
import type { DetailSurfaces } from "./detail-surfaces.ts";
import { example, FLOATS } from "./examples.ts";
import { groundShade } from "./material.ts";
import { groundPalette } from "./palette.ts";
import type { TerrainRenderer } from "./terrain-renderer.ts";

/**
 * How much nearer to the viewer a deck is drawn than it is, as a share of its
 * distance. At its ends it lies exactly on the road, which would otherwise show
 * through it. Each point moves straight towards the eye, so it stays where it
 * is in the picture.
 */
const NEARER = 0.0015;

const CONCRETE = new Color("#75716a");

interface Drawn {
	readonly top: Mesh<BufferGeometry, MeshLambertNodeMaterial>;
	readonly body: Mesh<BufferGeometry, MeshLambertNodeMaterial>;
	readonly rails: Mesh<BufferGeometry, MeshLambertNodeMaterial> | undefined;
	readonly bytes: number;
}

/**
 * Draws the decks that a feature streamer has loaded: on top as the ground of
 * the same classes would look, with plain sides and underside, and a wall or rails along them. Their shape
 * is always that of the full detail, whatever the terrain around them has.
 */
export class DeckRenderer {
	readonly object = new Group();
	readonly #features: FeatureStreamer;
	readonly #terrain: TerrainRenderer;
	readonly #palette: GroundPalette;
	readonly #shares: Float32Array<ArrayBuffer>;
	readonly #sealed: ReadonlySet<number>;
	readonly #ways: RoadWays;
	readonly #originEast = uniform(0);
	readonly #originNorth = uniform(0);
	readonly #drawn = new Map<Deck, Drawn>();
	readonly #bodyMaterial = createBodyMaterial();
	readonly #railMaterial = createRailMaterial();
	#topMaterial: MeshLambertNodeMaterial;
	readonly #topExample: Mesh;
	#changes = -1;

	constructor(features: FeatureStreamer, terrain: TerrainRenderer) {
		this.#features = features;
		this.#terrain = terrain;
		const { table } = fullManifest(features.world)!.classes;
		this.#palette = groundPalette(table);
		this.#shares = surfaceTable(table);
		this.#sealed = new Set(
			Object.entries(table).flatMap(([code, { name }]) =>
				name === "tarmac" ? [Number(code)] : [],
			),
		);
		this.#ways = new RoadWays(features);
		this.#topMaterial = this.#createTopMaterial();
		this.object.name = "decks";
		const shape = { position: FLOATS(3), normal: FLOATS(3) };
		const top = { deckGround: FLOATS(4), deckShares: FLOATS(4), deckSorts: FLOATS(4) };
		const exampleOf = (each: Parameters<typeof example>[0]["each"], material: NodeMaterial) =>
			example({ each, material, light: inSunlight });
		this.#topExample = exampleOf({ ...shape, ...top }, this.#topMaterial);
		this.object.add(
			this.#topExample,
			exampleOf(shape, this.#bodyMaterial),
			exampleOf({ ...shape, railColour: FLOATS(3) }, this.#railMaterial),
		);
	}

	get count(): number {
		return this.#drawn.size;
	}

	get gpuBytes(): number {
		let total = 0;
		for (const { bytes } of this.#drawn.values()) total += bytes;
		return total;
	}

	/** Call in every frame after the terrain's. */
	update(): void {
		const { decks } = this.#features;
		if (this.#changes !== decks.changes) {
			this.#changes = decks.changes;
			const now = new Set(decks);
			for (const [deck, drawn] of this.#drawn) {
				if (now.has(deck)) continue;
				this.#drop(drawn);
				this.#drawn.delete(deck);
			}
			// A deck is small, and there are only ever a few, so they are built as they come.
			for (const deck of now) if (!this.#drawn.has(deck)) this.#drawn.set(deck, this.#create(deck));
		}
		this.#originEast.value = this.#terrain.originEast;
		this.#originNorth.value = this.#terrain.originNorth;
		for (const [{ grid, i, j }, { top, body, rails }] of this.#drawn) {
			this.#terrain.toScene(grid.toEasting(i), grid.toNorthing(j), 0, top.position);
			body.position.copy(top.position);
			rails?.position.copy(top.position);
		}
	}

	/** Gives decks the ground's close-up detail, or takes it away; see `CloseDetail`. */
	setDetail(detail: DetailSurfaces | undefined): void {
		this.#topMaterial.dispose();
		this.#topMaterial = this.#topExample.material = this.#createTopMaterial(detail);
		for (const { top } of this.#drawn.values()) top.material = this.#topMaterial;
	}

	dispose(): void {
		for (const drawn of this.#drawn.values()) this.#drop(drawn);
		this.#drawn.clear();
		this.#topMaterial.dispose();
		this.#bodyMaterial.dispose();
		this.#railMaterial.dispose();
	}

	#drop({ top, body, rails }: Drawn): void {
		this.object.remove(top, body);
		if (rails) this.object.remove(rails);
		rails?.geometry.dispose();
		top.geometry.dispose();
		body.geometry.dispose();
	}

	#create(deck: Deck): Drawn {
		const { top, body } = buildDeckMesh(deck);
		const { ground, shares, sorts } = this.#paint(deck, top.samples);
		const surface = new BufferGeometry();
		surface.setAttribute("position", new BufferAttribute(top.positions, 3));
		surface.setAttribute("normal", new BufferAttribute(top.normals, 3));
		surface.setAttribute("deckGround", new BufferAttribute(ground, 4));
		surface.setAttribute("deckShares", new BufferAttribute(shares, 4));
		surface.setAttribute("deckSorts", new BufferAttribute(sorts, 4));
		surface.setIndex(new BufferAttribute(top.index, 1));
		const rest = new BufferGeometry();
		rest.setAttribute("position", new BufferAttribute(body.positions, 3));
		rest.setAttribute("normal", new BufferAttribute(body.normals, 3));
		rest.setIndex(new BufferAttribute(body.index, 1));
		const sides = buildDeckRails(deck);
		const standing = sides && new BufferGeometry();
		if (sides && standing) {
			standing.setAttribute("position", new BufferAttribute(sides.positions, 3));
			standing.setAttribute("normal", new BufferAttribute(sides.normals, 3));
			standing.setAttribute("railColour", new BufferAttribute(sides.colours, 3));
			standing.setIndex(new BufferAttribute(sides.index, 1));
		}
		const drawn = {
			top: createMesh(surface, this.#topMaterial),
			body: createMesh(rest, this.#bodyMaterial),
			rails: standing && createMesh(standing, this.#railMaterial),
			bytes: [
				top.positions,
				top.normals,
				ground,
				shares,
				sorts,
				top.index,
				...Object.values(body),
				...(sides ? [sides.positions, sides.normals, sides.colours, sides.index] : []),
			].reduce((total, { byteLength }) => total + byteLength, 0),
		};
		this.object.add(drawn.top, drawn.body);
		if (drawn.rails) this.object.add(drawn.rails);
		return drawn;
	}

	/** The colour and the close-up surfaces at each vertex, blended between samples as the terrain's are. */
	#paint(deck: Deck, samples: Float32Array) {
		const { columns, rows, i, j, record } = deck;
		// What makes them for the terrain works on squares.
		const size = Math.max(columns, rows);
		const codes = new Uint8Array(size * size);
		for (let b = 0; b < size; b++) {
			for (let a = 0; a < size; a++) {
				const k = Math.min(b, rows - 1) * columns + Math.min(a, columns - 1);
				codes[b * size + a] = record.classes[k]!;
			}
		}
		const picture = buildGroundColours(
			{ codes, palette: this.#palette, i, j, step: 1 },
			{ intervals: size - 1, apron: 0 },
		);
		const surfaces = buildSurfaces({
			codes,
			size,
			shares: this.#shares,
			roads: this.#roadsOn(deck, codes, size),
		});
		const count = samples.length / 2;
		const ground = new Float32Array(count * 4);
		const shares = new Float32Array(count * 4);
		const sorts = new Float32Array(count * 4);
		const sorted = surfaces.subarray(SORTS_PICTURE * size * size * 4);
		const darkness = surfaces.subarray(DARK_PICTURE * size * size * 4);
		const colour = new Color();
		const at = (pixels: Uint8Array, a: number, b: number, n: number) =>
			pixels[(Math.min(b, size - 1) * size + Math.min(a, size - 1)) * 4 + n]! / 255;
		for (let k = 0; k < count; k++) {
			const [x, y] = [samples[k * 2]!, samples[k * 2 + 1]!];
			const [a, b] = [Math.floor(x), Math.floor(y)];
			const [u, v] = [x - a, y - b];
			const blend = (pixels: Uint8Array, n: number) =>
				(at(pixels, a, b, n) * (1 - u) + at(pixels, a + 1, b, n) * u) * (1 - v) +
				(at(pixels, a, b + 1, n) * (1 - u) + at(pixels, a + 1, b + 1, n) * u) * v;
			colour.setRGB(blend(picture, 0), blend(picture, 1), blend(picture, 2), "srgb");
			ground.set([colour.r, colour.g, colour.b, blend(picture, 3)], k * 4);
			shares.set(
				[0, 1, 2, 3].map((n) => blend(surfaces, n)),
				k * 4,
			);
			sorts.set([blend(sorted, 0), blend(darkness, 2), 0, blend(sorted, 3)], k * 4);
		}
		return { ground, shares, sorts };
	}

	/** Where the edges of the roads on a deck are, if the chunks around it have loaded. */
	#roadsOn({ grid, i, j, record }: Deck, codes: Uint8Array, size: number) {
		const metres = (size - 1) * grid.spacing;
		const found = this.#ways.around(grid.toEasting(i), grid.toNorthing(j), metres);
		if (!found) return undefined;
		return buildRoadField({
			roads: joinRoads(waysOnDeck(found.ways, record)),
			decks: [],
			size,
			spacing: grid.spacing,
			isSealed: (a, b) => this.#sealed.has(codes[b * size + a]!),
			isBuiltUp: () => false,
			onDeck: true,
		});
	}

	#createTopMaterial(detail?: DetailSurfaces): MeshLambertNodeMaterial {
		const material = new MeshLambertNodeMaterial();
		material.positionNode = nearer(this.#terrain.viewer);
		const ground = varying(attribute<"vec4">("deckGround", "vec4"));
		const normal = varying(attribute<"vec3">("normal", "vec3")).normalize();
		const place = vec2(
			positionWorld.x.add(this.#originEast),
			this.#originNorth.sub(positionWorld.z),
		);
		if (detail) {
			const shares = varying(attribute<"vec4">("deckShares", "vec4"));
			const sorts = varying(attribute<"vec4">("deckSorts", "vec4"));
			const surface = detail.ground(
				(_, separate) =>
					groundShade(separate(ground.rgb, ground.a), ground.a, place, normal.y, true),
				normal,
				{ shares, sorts },
			);
			surface.light(material);
		} else {
			material.normalNode = transformNormalToView(normal);
			material.colorNode = groundShade(ground.rgb, ground.a, place, normal.y, false);
		}
		return material;
	}
}

function nearer(viewer: Node<"vec3">): Node<"vec3"> {
	return mix(positionGeometry, viewer.sub(modelPosition), NEARER);
}

function createBodyMaterial(): MeshLambertNodeMaterial {
	// Left where it is, so that the ends, which go down into the road, do not show through it.
	const material = new MeshLambertNodeMaterial();
	material.colorNode = vec3(CONCRETE.r, CONCRETE.g, CONCRETE.b);
	return material;
}

function createRailMaterial(): MeshLambertNodeMaterial {
	const material = new MeshLambertNodeMaterial();
	const at = vec2(positionWorld.x.add(positionWorld.z.mul(0.7)), positionWorld.y);
	// Weathered, more in some places than in others.
	const worn = mx_noise_float(at.mul(vec2(1.3, 2.1)))
		.mul(0.22)
		.add(mx_noise_float(at.mul(9)).mul(0.12));
	material.colorNode = varying(attribute<"vec3">("railColour", "vec3")).mul(worn.add(1));
	return material;
}

function createMesh(
	geometry: BufferGeometry,
	material: MeshLambertNodeMaterial,
): Mesh<BufferGeometry, MeshLambertNodeMaterial> {
	geometry.computeBoundingBox();
	const middle = geometry.boundingBox!.getCenter(new Vector3());
	geometry.boundingSphere = new Sphere(
		middle,
		geometry.boundingBox!.getSize(new Vector3()).length() / 2,
	);
	const mesh = new Mesh(geometry, material);
	inSunlight(mesh);
	// After the terrain, like other features.
	mesh.renderOrder = 1e6;
	return mesh;
}
