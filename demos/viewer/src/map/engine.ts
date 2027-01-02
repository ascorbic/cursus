import type { World } from "@ascorbic/cursus/data";
import type { Box, Digest } from "./digest.ts";
import { type GroundTable, groundTable } from "./ground.ts";
import {
	boxesOf,
	candidates,
	isDescription,
	type PlacedLabel,
	placeLabels,
	SYMBOL_HALF,
} from "./labels.ts";
import { contains, landing } from "./landing.ts";
import { ARROW, ARROW_COLOUR, WEDGE, wedgePath } from "./marker.ts";
import type { MapName, MapStats, Picked, Viewer } from "./messages.ts";
import {
	around,
	type Brush,
	type Canvas,
	loadGround,
	paintTile,
	type Square,
	TILE,
	TILE_MARGIN,
} from "./paint.ts";
import {
	levelOf,
	type MapView,
	metresAt,
	type Point,
	type Spot,
	toScreen,
	toSpot,
} from "./projection.ts";
import { MapSource } from "./source.ts";
import { Sprites } from "./sprites.ts";
import { PAPER } from "./style.ts";

/** Milliseconds for what is new to fade in. */
const FADE = 220;
/** Bytes of tiles to keep, with the large map open and without. */
const KEPT = { large: 72 * 2 ** 20, small: 14 * 2 ** 20 };
/** Tiles being made at once. */
const MAKING = 6;
/** Half the size of the arrow, in pixels, with a little room. */
const ARROW_HALF = 11;
/** Radians that a map turns before names are placed again. */
const TURNED = 0.12;
/** Least time between placing names again because more has loaded. */
const PLACING = 200;

interface Tile {
	key: string;
	level: number;
	x: number;
	y: number;
	square: Square;
	/** What has been drawn of it, the newest last, and when each was. */
	layers: { canvas: Canvas; since: number }[];
	state: "new" | "making" | "done";
	used: number;
}

interface Label {
	placed: PlacedLabel;
	opacity: number;
	wanted: boolean;
	/** Pixels that its text is moved up or down by, off the viewer. */
	aside: number;
}

interface Surface {
	name: MapName;
	canvas: OffscreenCanvas | undefined;
	view: MapView | undefined;
	viewer: Viewer | undefined;
	ratio: number;
	dirty: boolean;
	/** For when what is drawn has to be turned or stretched. */
	stage: Canvas | undefined;
	labels: Map<string, Label>;
	/** What the names were placed for. */
	placed: { level: number; turn: number; spot: Spot; loads: number; at: number } | undefined;
}

/** Draws the maps, in a worker, whenever something about them changes. */
export class MapEngine {
	readonly #source: MapSource;
	readonly #table: GroundTable;
	readonly #sprites = new Sprites();
	readonly #tiles = new Map<string, Tile>();
	readonly #surfaces: Record<MapName, Surface>;
	/** Without fading, for those who would rather things did not move. */
	readonly #still: boolean;
	readonly #origin: Spot;
	#waiting = false;
	#frame = 0;
	#making = 0;
	#lastTime = 0;
	/** Goes up when names could be placed differently. */
	#loads = 0;
	readonly #stats = { painted: 0, painting: 0, composing: 0, frames: 0 };

	constructor(world: World, still: boolean) {
		this.#source = new MapSource(world);
		this.#still = still;
		this.#table = groundTable(world.manifest.version === 1 ? world.manifest.classes.table : {});
		this.#origin = { easting: world.grid.originE, northing: world.grid.originN };
		const surface = (name: MapName): Surface => ({
			name,
			canvas: undefined,
			view: undefined,
			viewer: undefined,
			ratio: 1,
			dirty: false,
			stage: undefined,
			labels: new Map(),
			placed: undefined,
		});
		this.#surfaces = { small: surface("small"), large: surface("large") };
		this.#source.onChange = () => this.#loaded();
	}

	get stats(): MapStats {
		let bytes = 0;
		for (const { layers } of this.#tiles.values()) {
			for (const { canvas } of layers) bytes += canvas.width * canvas.height * 4;
		}
		return { ...this.#stats, tiles: this.#tiles.size, megabytes: bytes / 2 ** 20 };
	}

	setCanvas(name: MapName, canvas: OffscreenCanvas): void {
		this.#surfaces[name].canvas = canvas;
		this.#wake(this.#surfaces[name]);
	}

	setView(name: MapName, view: MapView, ratio: number, viewer?: Viewer): void {
		const surface = this.#surfaces[name];
		surface.view = view;
		surface.ratio = ratio;
		surface.viewer = viewer;
		this.#wake(surface);
	}

	hide(name: MapName): void {
		const surface = this.#surfaces[name];
		surface.view = surface.stage = surface.placed = undefined;
		surface.labels.clear();
		this.#trim();
	}

	/** What is at a position on a map: what is named there, or else the land's smallest named thing. */
	pick(name: MapName, at: Point): Picked | undefined {
		const surface = this.#surfaces[name];
		const { view } = surface;
		if (!view) return undefined;
		let best: PlacedLabel | undefined;
		let least = Infinity;
		for (const { placed, wanted } of surface.labels.values()) {
			// A road is not a place.
			if (!wanted || placed.candidate.line) continue;
			const { x, y } = toScreen(view, this.#spot(placed));
			const mark = placed.candidate.symbol && Math.hypot(at.x - x, at.y - y);
			const away =
				mark !== undefined && mark <= SYMBOL_HALF + 4
					? mark
					: placed.named &&
						  boxesOf(placed, x, y).some(
								(box) =>
									at.x > box.x0 - 3 && at.x < box.x1 + 3 && at.y > box.y0 - 3 && at.y < box.y1 + 3,
						  )
						? 20
						: Infinity;
			if (away < least) [best, least] = [placed, away];
		}
		if (best) {
			const { text, what } = best.candidate;
			return { name: text || what, what: text ? what : "", spot: this.#spot(best) };
		}
		return this.#pickLand(toSpot(view, at), view.metresPerPixel);
	}

	#pickLand(spot: Spot, scale: number): Picked | undefined {
		const [x, y] = this.#place(spot);
		const box: Box = [x - 1, y - 1, x + 1, y + 1];
		let found: Picked | undefined;
		let least = Infinity;
		for (const { buildings, sites } of this.#source.loaded(box)) {
			for (const { name, kind, rings } of buildings) {
				if (!name || scale > 3 || !contains(rings[0]!, x, y)) continue;
				return { name, what: kind === "church" ? "Church" : kind === "pub" ? "Pub" : "Building" };
			}
			for (const { name, kind, rings, area, x: sx, y: sy } of sites) {
				if (!name) continue;
				const inside = rings
					? contains(rings[0]!, x, y)
					: Math.hypot(sx - x, sy - y) < Math.max(4, 5 * scale);
				if (!inside || area >= least) continue;
				least = area;
				const about = kind === "barrow" ? "Barrow" : "Ancient or historic site";
				// What a schedule says of it is not a name, and can be long.
				found = isDescription(name) ? { name: about, what: name } : { name, what: about };
			}
		}
		return found;
	}

	/** Somewhere by a place to set somebody down. */
	async land(spot: Spot): Promise<Spot> {
		const [x, y] = this.#place(spot);
		const chunks = await this.#source.digests([x - 90, y - 90, x + 90, y + 90]);
		const free = landing(x, y, chunks);
		return { easting: this.#origin.easting + free.x, northing: this.#origin.northing + free.y };
	}

	#place({ easting, northing }: Spot): [x: number, y: number] {
		return [easting - this.#origin.easting, northing - this.#origin.northing];
	}

	#spot({ x, y }: { x: number; y: number }): Spot {
		return { easting: this.#origin.easting + x, northing: this.#origin.northing + y };
	}

	#loaded(): void {
		this.#loads++;
		for (const surface of Object.values(this.#surfaces)) this.#wake(surface);
	}

	#wake(surface: Surface): void {
		surface.dirty = true;
		if (this.#waiting) return;
		this.#waiting = true;
		const next = (time: number) => {
			this.#waiting = false;
			this.#draw(time);
		};
		if (typeof requestAnimationFrame === "function") requestAnimationFrame(next);
		else setTimeout(() => next(performance.now()), 16);
	}

	#draw(time: number): void {
		const began = performance.now();
		this.#frame++;
		const passed = this.#lastTime === 0 ? 0 : Math.min(100, time - this.#lastTime);
		this.#lastTime = time;
		let moving = false;
		for (const surface of Object.values(this.#surfaces)) {
			if (!surface.dirty || !surface.canvas || !surface.view) continue;
			surface.dirty = false;
			if (this.#compose(surface, surface.view, surface.canvas, time, passed)) {
				moving = true;
				this.#wake(surface);
			}
		}
		if (!moving) this.#lastTime = 0;
		this.#stats.frames++;
		this.#stats.composing += performance.now() - began;
		this.#make();
	}

	/** Draws a map. Returns whether it has to be drawn again, as something is fading. */
	#compose(
		surface: Surface,
		view: MapView,
		canvas: OffscreenCanvas,
		time: number,
		passed: number,
	): boolean {
		const { ratio } = surface;
		const width = Math.round(view.width * ratio);
		const height = Math.round(view.height * ratio);
		if (canvas.width !== width || canvas.height !== height) {
			canvas.width = width;
			canvas.height = height;
		}
		const brush = canvas.getContext("2d", { alpha: false })!;
		brush.setTransform(1, 0, 0, 1, 0, 0);
		const level = Math.round(levelOf(view.metresPerPixel));
		const stretch = metresAt(level) / view.metresPerPixel;
		let fading;
		if (view.turn === 0 && Math.abs(stretch - 1) < 1e-4) {
			fading = this.#tilesOnto(brush, view, level, ratio, width, height, time);
		} else {
			// Tiles that are turned or stretched one by one have seams between them.
			const side = Math.ceil(Math.hypot(width, height) / stretch) + 4;
			const stage = (surface.stage ??= new OffscreenCanvas(side, side));
			if (stage.width < side || stage.width > side * 1.6) stage.width = stage.height = side;
			const size = stage.width;
			fading = this.#tilesOnto(
				stage.getContext("2d", { alpha: false })!,
				view,
				level,
				ratio,
				size,
				size,
				time,
			);
			brush.imageSmoothingQuality = "high";
			brush.translate(width / 2, height / 2);
			brush.rotate(-view.turn);
			brush.scale(stretch, stretch);
			brush.drawImage(stage, -size / 2, -size / 2);
			brush.setTransform(1, 0, 0, 1, 0, 0);
		}
		this.#placeNames(surface, view, level, time);
		const appearing = this.#drawNames(brush, surface, view, passed);
		if (surface.viewer) drawViewer(brush, view, surface.viewer, ratio);
		return fading || appearing;
	}

	/** Draws tiles with north up, at their own scale, around the middle of a canvas. */
	#tilesOnto(
		brush: Brush,
		view: MapView,
		level: number,
		ratio: number,
		width: number,
		height: number,
		time: number,
	): boolean {
		brush.fillStyle = PAPER;
		brush.fillRect(0, 0, width, height);
		const side = TILE * ratio;
		const perPixel = metresAt(level) / ratio;
		const [x, y] = this.#place(view);
		// On whole pixels, so that nothing is blurred.
		const left = Math.round(x / perPixel - width / 2);
		const top = Math.round(-y / perPixel - height / 2);
		let fading = false;
		const wanted: { tile: Tile; x: number; y: number }[] = [];
		for (let b = Math.floor(top / side); b * side < top + height; b++) {
			for (let a = Math.floor(left / side); a * side < left + width; a++) {
				const tile = this.#tile(level, a, -b - 1, ratio);
				wanted.push({ tile, x: a * side - left, y: b * side - top });
			}
		}
		for (const { tile, x: px, y: py } of wanted) {
			const first = tile.layers[0];
			if (!first || this.#opacity(first.since, time) < 1) {
				this.#standIn(brush, tile, px, py, side, ratio);
			}
			for (const { canvas, since } of tile.layers) {
				const opacity = this.#opacity(since, time);
				if (opacity < 1) fading = true;
				brush.globalAlpha = opacity;
				brush.drawImage(canvas, px, py);
			}
			brush.globalAlpha = 1;
			if (tile.layers.length > 1 && this.#opacity(tile.layers.at(-1)!.since, time) >= 1) {
				tile.layers.splice(0, tile.layers.length - 1);
			}
		}
		return fading;
	}

	#opacity(since: number, time: number): number {
		return this.#still ? 1 : Math.min(1, Math.max(0, (time - since) / FADE));
	}

	/** Until a tile has been made, whatever there is of other scales, the nearest last. */
	#standIn(brush: Brush, tile: Tile, px: number, py: number, side: number, ratio: number): void {
		const { west, south, metres } = tile.square;
		brush.save();
		brush.beginPath();
		brush.rect(px, py, side, side);
		brush.clip();
		for (const step of [6, 5, 4, 3, 2, 1, -2, -1]) {
			const level = tile.level + step;
			const size = metresAt(level) * TILE;
			const scale = side / metres;
			for (let y = Math.floor(south / size); y * size < south + metres; y++) {
				for (let x = Math.floor(west / size); x * size < west + metres; x++) {
					const other = this.#tiles.get(`${level}/${x}/${y}/${ratio}`);
					const drawn = other?.layers.at(-1);
					if (!other || !drawn) continue;
					other.used = this.#frame;
					brush.drawImage(
						drawn.canvas,
						px + (x * size - west) * scale,
						py + (south + metres - (y + 1) * size) * scale,
						size * scale,
						size * scale,
					);
				}
			}
		}
		brush.restore();
	}

	#tile(level: number, x: number, y: number, ratio: number): Tile {
		const key = `${level}/${x}/${y}/${ratio}`;
		let tile = this.#tiles.get(key);
		if (!tile) {
			const metresPerPixel = metresAt(level);
			const metres = metresPerPixel * TILE;
			tile = {
				key,
				level,
				x,
				y,
				square: { west: x * metres, south: y * metres, metres, metresPerPixel, ratio },
				layers: [],
				state: "new",
				used: 0,
			};
			this.#tiles.set(key, tile);
		}
		tile.used = this.#frame;
		return tile;
	}

	/** Whether a tile was in what was last drawn. */
	#isWanted(tile: Tile): boolean {
		return tile.used >= this.#frame - 1;
	}

	/** Starts on the tiles that are needed, those in the middle first. */
	#make(): void {
		const needed = [...this.#tiles.values()].filter(
			(tile) => tile.state === "new" && this.#isWanted(tile),
		);
		if (needed.length === 0) return;
		const middles = Object.values(this.#surfaces).flatMap(({ view }) =>
			view ? [this.#place(view)] : [],
		);
		const away = ({ square: { west, south, metres } }: Tile) =>
			Math.min(
				...middles.map(([x, y]) => Math.hypot(west + metres / 2 - x, south + metres / 2 - y)),
			) / metres;
		needed.sort((a, b) => away(a) - away(b));
		for (const tile of needed.slice(0, Math.max(0, MAKING - this.#making))) void this.#paint(tile);
		this.#trim();
	}

	async #paint(tile: Tile): Promise<void> {
		tile.state = "making";
		this.#making++;
		try {
			const source = this.#source;
			const ground = await loadGround(source, tile.square, this.#table);
			if (!this.#isWanted(tile)) return;
			const box = around(tile.square, TILE_MARGIN);
			const chunks = source.digests(box);
			const isReady = source.loaded(box).length === source.chunksIn(box).length;
			if (!isReady)
				this.#show(
					tile,
					this.#timed(() => this.#draft(tile, ground)),
				);
			const all = await chunks;
			this.#loads++;
			this.#show(
				tile,
				this.#timed(() => paintTile(tile.square, ground, this.#table, source, all)),
			);
			tile.state = "done";
		} catch (error) {
			console.error("Could not draw part of the map", error);
			tile.state = "done";
		} finally {
			this.#making--;
			if (tile.state === "making") tile.state = "new";
			if (this.#making < MAKING) this.#wakeAll();
		}
	}

	#draft(tile: Tile, ground: Awaited<ReturnType<typeof loadGround>>): Canvas {
		return paintTile(tile.square, ground, this.#table, this.#source, undefined);
	}

	#timed(paint: () => Canvas): Canvas {
		const began = performance.now();
		const canvas = paint();
		this.#stats.painted++;
		this.#stats.painting += performance.now() - began;
		return canvas;
	}

	#show(tile: Tile, canvas: Canvas): void {
		tile.layers.push({ canvas, since: performance.now() });
		this.#wakeAll();
	}

	#wakeAll(): void {
		for (const surface of Object.values(this.#surfaces)) if (surface.view) this.#wake(surface);
	}

	/** Lets go of tiles that have not been drawn for longest, beyond what there is room for. */
	#trim(): void {
		const most = this.#surfaces.large.view ? KEPT.large : KEPT.small;
		const size = ({ square: { ratio }, layers }: Tile) => (TILE * ratio) ** 2 * 4 * layers.length;
		let total = 0;
		for (const tile of this.#tiles.values()) total += size(tile);
		if (total <= most) return;
		for (const tile of [...this.#tiles.values()].sort((a, b) => a.used - b.used)) {
			if (total <= most || this.#isWanted(tile)) return;
			if (tile.state === "making") continue;
			total -= size(tile);
			this.#tiles.delete(tile.key);
		}
	}

	/** Chooses the names to show, if there is a reason to. */
	#placeNames(surface: Surface, view: MapView, level: number, time: number): void {
		const was = surface.placed;
		const scale = metresAt(level);
		const reach = Math.hypot(view.width, view.height) * 0.5 * scale;
		const moved = was
			? Math.hypot(view.easting - was.spot.easting, view.northing - was.spot.northing)
			: Infinity;
		const same = was && was.level === level && moved < reach * 0.5;
		if (same && Math.abs(Math.sin((view.turn - was.turn) / 2)) * 2 < TURNED) {
			if (was.loads === this.#loads) return;
			// More is on its way, so look again in a moment.
			if (time - was.at < PLACING) return this.#wakeLater(surface);
		}
		surface.placed = {
			level,
			turn: view.turn,
			spot: { easting: view.easting, northing: view.northing },
			loads: this.#loads,
			at: time,
		};
		const [x, y] = this.#place(view);
		const box: Box = [x - reach * 1.6, y - reach * 1.6, x + reach * 1.6, y + reach * 1.6];
		const inside = (each: { x: number; y: number; line?: unknown }) =>
			each.line !== undefined ||
			(each.x >= box[0] && each.x <= box[2] && each.y >= box[1] && each.y <= box[3]);
		const chunks: Digest[] = this.#source.loaded(box);
		const list = candidates(
			this.#source.places,
			chunks,
			this.#origin,
			scale,
			surface.name === "small" ? 0.75 : 1,
		).filter(inside);
		const kept = new Set<string>();
		for (const { placed, wanted } of surface.labels.values()) {
			if (wanted) kept.add(placed.candidate.key);
		}
		const { measure } = this.#sprites;
		for (const label of surface.labels.values()) label.wanted = false;
		for (const placed of placeLabels(list, scale, view.turn, measure, kept)) {
			// One that has moved to the other side of its symbol is another one.
			const key = `${placed.key} ${placed.named} ${placed.dx.toFixed()} ${placed.dy.toFixed()}`;
			const there = surface.labels.get(key);
			if (there) Object.assign(there, { placed, wanted: true });
			else surface.labels.set(key, { placed, wanted: true, opacity: 0, aside: 0 });
		}
	}

	#later: ReturnType<typeof setTimeout> | undefined;
	#wakeLater(surface: Surface): void {
		if (this.#later !== undefined) return;
		this.#later = setTimeout(() => {
			this.#later = undefined;
			this.#wake(surface);
		}, PLACING);
	}

	/** Draws the names and symbols. Returns whether any is still appearing or going. */
	#drawNames(brush: Brush, surface: Surface, view: MapView, passed: number): boolean {
		const { ratio } = surface;
		const step = this.#still ? 1 : passed / FADE;
		const viewer = surface.viewer ?? view;
		const you = toScreen(view, viewer);
		let changing = false;
		for (const [key, label] of surface.labels) {
			const { placed, wanted } = label;
			label.opacity = Math.min(1, Math.max(0, label.opacity + (wanted ? step : -step)));
			if (!wanted && label.opacity === 0) {
				surface.labels.delete(key);
				continue;
			}
			if (wanted ? label.opacity < 1 : label.opacity > 0) changing = true;
			const { x, y } = toScreen(view, this.#spot(placed));
			if (x < -150 || y < -150 || x > view.width + 150 || y > view.height + 150) continue;
			brush.globalAlpha = label.opacity;
			const { symbol, text, style } = placed.candidate;
			if (symbol) {
				const { canvas } = this.#sprites.symbol(symbol, ratio);
				brush.drawImage(
					canvas,
					Math.round(x * ratio - canvas.width / 2),
					Math.round(y * ratio - canvas.height / 2),
				);
			}
			if (!placed.named) continue;
			const aside = placed.angle === 0 ? clearOf(you, placed, x, y, label.aside) : 0;
			if (Math.abs(aside - label.aside) > 0.3) {
				label.aside += (aside - label.aside) * Math.min(1, step * 1.5);
				changing = true;
			} else label.aside = aside;
			const { canvas } = this.#sprites.text(text, style, ratio);
			const [mx, my] = [(x + placed.dx) * ratio, (y + placed.dy + label.aside) * ratio];
			if (placed.angle === 0) {
				brush.drawImage(
					canvas,
					Math.round(mx - canvas.width / 2),
					Math.round(my - canvas.height / 2),
				);
			} else {
				brush.translate(mx, my);
				// As it was placed, and turned as much as the map has been since.
				brush.rotate(placed.angle + (surface.placed?.turn ?? 0) - view.turn);
				brush.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
				brush.setTransform(1, 0, 0, 1, 0, 0);
			}
		}
		brush.globalAlpha = 1;
		return changing;
	}
}

/** How far up or down to move some text so that the viewer's arrow is not on it. */
function clearOf(you: Point, label: PlacedLabel, x: number, y: number, now: number): number {
	const across = x + label.dx - you.x;
	const down = y + label.dy - you.y;
	const room = label.height / 2 + ARROW_HALF;
	if (Math.abs(across) >= label.width / 2 + ARROW_HALF || Math.abs(down) >= room) return 0;
	// It keeps to the side that it is on, so as not to jump over.
	return (down + now >= 0 ? room : -room) - down;
}

function drawViewer(brush: Brush, view: MapView, viewer: Viewer, ratio: number): void {
	const { x, y } = toScreen(view, viewer);
	// Past the edge of the map it is at the edge, so that it says which way to go.
	const inset = 14;
	const [cx, cy] = [
		Math.min(view.width - inset, Math.max(inset, x)),
		Math.min(view.height - inset, Math.max(inset, y)),
	];
	const away = cx !== x || cy !== y;
	brush.save();
	brush.scale(ratio, ratio);
	brush.translate(cx, cy);
	brush.rotate(viewer.bearing - view.turn);
	if (!away) {
		const light = brush.createRadialGradient(0, 0, 6, 0, 0, WEDGE);
		light.addColorStop(0, "rgb(31 95 191 / 42%)");
		light.addColorStop(1, "rgb(31 95 191 / 0%)");
		brush.fillStyle = light;
		brush.fill(new Path2D(wedgePath(viewer.field)));
	}
	const arrow = new Path2D(ARROW);
	brush.globalAlpha = away ? 0.75 : 1;
	brush.lineJoin = "round";
	brush.strokeStyle = "#fff";
	brush.lineWidth = 3;
	brush.stroke(arrow);
	brush.fillStyle = ARROW_COLOUR;
	brush.fill(arrow);
	brush.restore();
}
