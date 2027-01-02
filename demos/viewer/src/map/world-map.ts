import { gridReference, type World } from "@ascorbic/cursus/data";
import { describeDirection } from "../describe.ts";
import { ARROW, WEDGE, wedgePath } from "./marker.ts";
import {
	clampSteps,
	keepMap,
	type MapMemory,
	type MapSetting,
	recallMap,
	type Store,
} from "./memory.ts";
import type { FromWorker, MapName, MapStats, Picked, ToWorker, Viewer } from "./messages.ts";
import {
	ACROSS,
	clampLevel,
	CLOSEST,
	levelOf,
	levelToFit,
	type MapView,
	metresAt,
	type Point,
	reach,
	scaleBar,
	settledLevel,
	type Spot,
	toScreen,
	toSpot,
	withSpotAt,
} from "./projection.ts";
import { edgeOf } from "./source.ts";

/** Where the viewer is, for the map. */
export interface MapViewer extends Spot {
	/** Metres above the ground. */
	height: number;
	/** Radians clockwise from north. */
	bearing: number;
	/** How wide the view is, in radians from side to side. */
	field: number;
}

export interface WorldMapOptions {
	world: World;
	/** Where to put the maps, which is over the whole view. */
	parent: HTMLElement;
	/** Called with a place on the ground that was chosen to go to. */
	onGo: (spot: Spot) => void;
	/** Called when the large map opens, and when it closes. */
	onOpen?: (open: boolean) => void;
	store: Store;
	/** What the page's address asks for. */
	setting?: MapSetting | undefined;
}

/** Share of the way to where it is going that the scale has gone, each second, as a power of e. */
const EASE = 9;
/** Pixels that a pointer may move and still be a click. */
const STEADY = 6;
/** Metres past the world's edge that the large map goes. */
const PAST = 2500;
/** Pixels that an arrow key moves the large map in a second. */
const KEY_SPEED = 620;
/** Longest scale bars, in pixels. */
const BAR = { small: 84, large: 120 };
/** Metres in a second beyond which the viewer has been put somewhere else. */
const JUMPED = 400;

const ICONS = {
	plus: "M8 3v10M3 8h10",
	minus: "M3 8h10",
	close: "M4 4l8 8M12 4l-8 8",
	you: "M8 2.5v3M8 10.5v3M2.5 8h3M10.5 8h3M8 5.2a2.8 2.8 0 1 0 0 5.6a2.8 2.8 0 1 0 0-5.6",
	whole: "M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3",
	compass: "M8 2l3.2 11L8 10.6 4.8 13z",
} as const;

function make<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className: string,
	parent: HTMLElement,
	attributes: Readonly<Record<string, string>> = {},
): HTMLElementTagNameMap[K] {
	const element = document.createElement(tag);
	element.className = className;
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	parent.append(element);
	return element;
}

const svg = (body: string, box = "0 0 16 16") =>
	`<svg viewBox="${box}" aria-hidden="true">${body}</svg>`;

function makeButton(
	parent: HTMLElement,
	icon: keyof typeof ICONS,
	label: string,
	act: () => void,
): HTMLButtonElement {
	const button = make("button", `map-button map-${icon}`, parent, {
		type: "button",
		"aria-label": label,
		title: label,
	});
	button.innerHTML = svg(`<path d="${ICONS[icon]}"/>`);
	button.addEventListener("click", act);
	// Otherwise it would keep the focus, and the space bar would press it again.
	button.addEventListener("mousedown", (event) => event.preventDefault());
	return button;
}

/**
 * A small map in the corner, and a large one that it opens into, where a place can be chosen to go
 * to. Everything on them is drawn in a worker, from what the world has published. Call `update` in
 * every frame.
 */
export class WorldMap {
	readonly #options: WorldMapOptions;
	readonly #worker: Worker;
	readonly #memory: MapMemory;
	readonly #waiting = new Map<number, (answer: FromWorker) => void>();
	readonly #still = matchMedia("(prefers-reduced-motion: reduce)");
	readonly #small: SmallMap;
	readonly #large: LargeMap;
	#nextId = 0;
	#viewer: MapViewer | undefined;

	constructor(options: WorldMapOptions) {
		this.#options = options;
		this.#memory = recallMap(options.store, options.setting);
		this.#worker = new Worker(new URL("./map-worker.ts", import.meta.url), { type: "module" });
		this.#worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
			this.#waiting.get(data.id)?.(data);
			this.#waiting.delete(data.id);
		});
		this.#worker.addEventListener("error", (event) => {
			console.error("The map has stopped", event.message);
		});
		const { world, parent } = options;
		this.#tell({
			type: "start",
			manifest: world.manifest,
			baseUrl: world.baseUrl,
			still: this.#still.matches,
		});
		const tell = this.#tell.bind(this);
		const ask = this.#ask.bind(this);
		this.#small = new SmallMap(parent, this.#memory, tell, {
			open: () => this.open(),
			turn: () => this.turn(),
			zoom: (steps) => this.zoom(steps),
		});
		this.#large = new LargeMap(parent, world, this.#still, tell, ask, {
			close: () => this.close(),
			go: (spot) => this.#go(spot),
		});
		window.addEventListener("keydown", this.#onKey, { capture: true });
		window.addEventListener("keyup", this.#onKeyUp, { capture: true });
		window.addEventListener("blur", () => this.#large.letGo());
		this.#small.show(this.#memory);
	}

	/** Whether the large map is open. */
	get isOpen(): boolean {
		return this.#large.isOpen;
	}

	/** Whether there is a small map. */
	get shown(): boolean {
		return this.#memory.shown;
	}

	/** Brings both maps up to date with where the viewer is. */
	update(viewer: MapViewer, seconds: number): void {
		this.#viewer = viewer;
		if (this.#large.isOpen) this.#large.update(viewer, seconds);
		else if (this.#memory.shown) this.#small.update(viewer, seconds, this.#still.matches);
	}

	open(): void {
		if (this.#large.isOpen || !this.#viewer) return;
		this.#small.hide();
		this.#large.open(this.#viewer);
		this.#options.onOpen?.(true);
	}

	close(): void {
		if (!this.#large.isOpen) return;
		this.#large.close();
		this.#small.show(this.#memory);
		this.#options.onOpen?.(false);
	}

	/** Shows the small map, or puts it away. */
	toggle(): void {
		this.#memory.shown = !this.#memory.shown;
		this.#keep();
	}

	/** Puts the way that the viewer faces at the top of the small map, or north again. */
	turn(): void {
		this.#memory.headingUp = !this.#memory.headingUp;
		this.#keep();
	}

	/** Zooms the small map, in with fewer steps and out with more. */
	zoom(steps: number): void {
		this.#memory.steps = clampSteps(this.#memory.steps + steps);
		this.#keep();
	}

	/** What the maps have cost, for measuring. */
	async stats(): Promise<MapStats> {
		const answer = await this.#ask((id) => ({ type: "stats", id }));
		return (answer as Extract<FromWorker, { type: "stats" }>).stats;
	}

	#keep(): void {
		keepMap(this.#options.store, this.#memory);
		if (!this.#large.isOpen) this.#small.show(this.#memory);
	}

	async #go(spot: Spot): Promise<void> {
		const answer = await this.#ask((id) => ({ type: "land", id, spot }));
		this.close();
		this.#options.onGo((answer as Extract<FromWorker, { type: "landing" }>).spot);
	}

	#tell(message: ToWorker, transfer: Transferable[] = []): void {
		this.#worker.postMessage(message, transfer);
	}

	#ask(question: (id: number) => ToWorker): Promise<FromWorker> {
		const id = this.#nextId++;
		return new Promise((resolve) => {
			this.#waiting.set(id, resolve);
			this.#tell(question(id));
		});
	}

	readonly #onKey = (event: KeyboardEvent): void => {
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		if (this.#large.isOpen) {
			// The map has the keys to itself, so that the arrows do not also walk.
			event.stopImmediatePropagation();
			if (event.code === "Escape" || event.code === "KeyM") {
				event.preventDefault();
				if (!event.repeat) this.#large.back(event.code === "KeyM");
			} else this.#large.press(event);
			return;
		}
		if (event.repeat) return;
		const steps = ZOOM_KEYS[event.code];
		if (event.code === "KeyM") this.open();
		else if (event.code === "KeyN") this.toggle();
		else if (event.code === "KeyO" && this.#memory.shown) this.turn();
		else if (steps !== undefined && this.#memory.shown) this.zoom(steps);
	};

	readonly #onKeyUp = (event: KeyboardEvent): void => this.#large.release(event.code);
}

const ZOOM_KEYS: Readonly<Record<string, number>> = {
	Equal: -1,
	NumpadAdd: -1,
	Minus: 1,
	NumpadSubtract: 1,
};

type Tell = (message: ToWorker, transfer?: Transferable[]) => void;
type Ask = (question: (id: number) => ToWorker) => Promise<FromWorker>;

/** A canvas that the worker draws on, told of a view only when it is another one. */
class Sheet {
	readonly canvas: HTMLCanvasElement;
	readonly #name: MapName;
	readonly #tell: Tell;
	width = 0;
	height = 0;
	#sent = "";

	constructor(name: MapName, canvas: HTMLCanvasElement, tell: Tell) {
		this.canvas = canvas;
		this.#name = name;
		this.#tell = tell;
		const offscreen = canvas.transferControlToOffscreen();
		tell({ type: "canvas", map: name, canvas: offscreen }, [offscreen]);
		new ResizeObserver(() => this.measure()).observe(canvas);
	}

	measure(): void {
		this.width = this.canvas.clientWidth;
		this.height = this.canvas.clientHeight;
	}

	send(view: MapView, viewer?: Viewer): void {
		if (view.width === 0 || view.height === 0) return;
		const ratio = Math.min(3, devicePixelRatio);
		// Less than a pixel of the screen, or a fifth of a degree, would not show.
		const pixel = view.metresPerPixel / ratio;
		const about = (...values: number[]) => values.map((value) => Math.round(value)).join();
		const key = [
			about(view.easting / pixel, view.northing / pixel, view.width, view.height, ratio * 100),
			about(Math.log(view.metresPerPixel) * 2000, view.turn * 300),
			viewer &&
				about(
					viewer.easting / pixel,
					viewer.northing / pixel,
					viewer.bearing * 120,
					viewer.field * 50,
				),
		].join("|");
		if (key === this.#sent) return;
		this.#sent = key;
		this.#tell({ type: "view", map: this.#name, view, ratio, ...(viewer && { viewer }) });
	}

	hide(): void {
		this.#sent = "";
		this.#tell({ type: "hide", map: this.#name });
	}
}

function drawBar(bar: HTMLElement, metresPerPixel: number, most: number): void {
	const { pixels, text } = scaleBar(metresPerPixel, most);
	bar.style.width = `${pixels.toFixed(1)}px`;
	if (bar.textContent !== text) bar.textContent = text;
}

class SmallMap {
	readonly #root: HTMLElement;
	readonly #sheet: Sheet;
	readonly #you: SVGElement;
	readonly #wedge: SVGPathElement;
	readonly #north: HTMLElement;
	readonly #bar: HTMLElement;
	readonly #turnButton: HTMLElement;
	#memory: MapMemory;
	#level: number | undefined;
	#settled: number | undefined;
	#speed = 0;
	#last: Spot | undefined;
	#field = 0;
	#drawn = "";

	constructor(
		parent: HTMLElement,
		memory: MapMemory,
		tell: Tell,
		actions: { open: () => void; turn: () => void; zoom: (steps: number) => void },
	) {
		this.#memory = memory;
		this.#root = make("section", "small-map", parent, { "aria-label": "Map" });
		const open = make("button", "map-open", this.#root, {
			type: "button",
			"aria-label": "Open the large map",
			"aria-haspopup": "dialog",
		});
		this.#sheet = new Sheet("small", make("canvas", "", open), tell);
		const marker = make("span", "map-marker", open, { "aria-hidden": "true" });
		marker.innerHTML =
			`<svg viewBox="-${WEDGE} -${WEDGE} ${WEDGE * 2} ${WEDGE * 2}"><defs><radialGradient id="map-wedge" ` +
			`gradientUnits="userSpaceOnUse" cx="0" cy="0" r="${WEDGE}"><stop offset=".1" stop-color="#1f5fbf" stop-opacity=".42"/>` +
			`<stop offset="1" stop-color="#1f5fbf" stop-opacity="0"/></radialGradient></defs>` +
			`<g><path fill="url(#map-wedge)"/><path class="arrow" d="${ARROW}"/></g></svg>`;
		this.#you = marker.querySelector("g")!;
		this.#wedge = marker.querySelector("path")!;
		this.#north = make("span", "map-north", open, { "aria-hidden": "true" });
		this.#north.innerHTML = svg(`<path d="M8 1l4 8H4z"/><text x="8" y="15.6">N</text>`);
		this.#bar = make("span", "map-bar", open, { "aria-hidden": "true" });
		const buttons = make("div", "map-buttons", this.#root);
		makeButton(buttons, "plus", "Zoom in", () => actions.zoom(-1));
		makeButton(buttons, "minus", "Zoom out", () => actions.zoom(1));
		this.#turnButton = makeButton(
			buttons,
			"compass",
			"Turn the map the way you face",
			actions.turn,
		);

		open.addEventListener("mousedown", (event) => event.preventDefault());
		this.#bindZoom(open, actions.zoom);
		open.addEventListener("click", () => {
			if (!this.#pinched) actions.open();
			this.#pinched = false;
		});
	}

	#pinched = false;

	/** The wheel and a pinch, a step at a time. */
	#bindZoom(target: HTMLElement, zoom: (steps: number) => void): void {
		let turned = 0;
		target.addEventListener(
			"wheel",
			(event) => {
				event.preventDefault();
				turned += wheelSteps(event);
				const steps = Math.trunc(turned);
				turned -= steps;
				if (steps !== 0) zoom(steps);
			},
			{ passive: false },
		);
		const fingers = new Map<number, Point>();
		let apart = 0;
		const distance = () => {
			const [a, b] = [...fingers.values()];
			return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
		};
		target.addEventListener("pointerdown", ({ pointerId, clientX, clientY }) => {
			if (fingers.size === 0) this.#pinched = false;
			fingers.set(pointerId, { x: clientX, y: clientY });
			apart = distance();
		});
		target.addEventListener("pointermove", ({ pointerId, clientX, clientY }) => {
			if (!fingers.has(pointerId)) return;
			fingers.set(pointerId, { x: clientX, y: clientY });
			const now = distance();
			if (now === 0 || apart === 0) return;
			this.#pinched = true;
			const steps = Math.trunc(2 * Math.log2(apart / now));
			if (steps === 0) return;
			zoom(steps);
			apart = now;
		});
		for (const type of ["pointerup", "pointercancel"] as const) {
			window.addEventListener(type, ({ pointerId }) => fingers.delete(pointerId));
		}
	}

	show(memory: MapMemory): void {
		this.#memory = memory;
		this.#root.hidden = !memory.shown;
		document.body.classList.toggle("with-map", memory.shown);
		this.#turnButton.ariaPressed = String(memory.headingUp);
		if (memory.shown) this.#sheet.measure();
		else this.#sheet.hide();
	}

	hide(): void {
		this.#root.hidden = true;
		this.#sheet.hide();
	}

	update(viewer: MapViewer, seconds: number, still: boolean): void {
		const { width, height } = this.#sheet;
		if (width === 0) return;
		const { easting, northing, bearing, field } = viewer;
		if (this.#last && seconds > 0) {
			const speed =
				Math.hypot(easting - this.#last.easting, northing - this.#last.northing) / seconds;
			// Over a second or so, so that a stop on the way does not count.
			if (speed < JUMPED * 8) this.#speed += (speed - this.#speed) * (1 - Math.exp(-seconds * 1.2));
		}
		this.#last = { easting, northing };
		this.#settled = settledLevel(
			ACROSS * reach(viewer.height, this.#speed),
			width,
			this.#memory.steps,
			this.#stepsWere === this.#memory.steps ? this.#settled : undefined,
		);
		this.#stepsWere = this.#memory.steps;
		this.#level = ease(this.#level, this.#settled, seconds, still);
		const turn = this.#memory.headingUp ? bearing : 0;
		const metresPerPixel = metresAt(this.#level);
		this.#sheet.send({ easting, northing, metresPerPixel, turn, width, height });

		const degrees = (angle: number) => ((angle * 180) / Math.PI).toFixed(1);
		const drawn = `${degrees(bearing - turn)} ${degrees(turn)} ${metresPerPixel.toFixed(3)}`;
		if (drawn !== this.#drawn) {
			this.#drawn = drawn;
			this.#you.setAttribute("transform", `rotate(${degrees(bearing - turn)})`);
			this.#north.hidden = Math.abs(Math.sin(turn / 2)) < 0.01;
			this.#north.style.rotate = `${degrees(-turn)}deg`;
			drawBar(this.#bar, metresPerPixel, BAR.small);
		}
		if (Math.abs(field - this.#field) > 0.01) {
			this.#field = field;
			this.#wedge.setAttribute("d", wedgePath(field));
		}
	}

	#stepsWere: number | undefined;
}

/** Moves a level towards another. */
function ease(from: number | undefined, to: number, seconds: number, still: boolean): number {
	if (from === undefined || still || Math.abs(to - from) < 0.004) return to;
	return from + (to - from) * (1 - Math.exp(-seconds * EASE));
}

/** Steps of the scale that a turn of the wheel, or a pinch on a trackpad, is for. Out is above 0. */
function wheelSteps({ deltaY, deltaMode, ctrlKey }: WheelEvent): number {
	const pixels = deltaMode === 1 ? deltaY * 20 : deltaY;
	return Math.min(2, Math.max(-2, pixels * (ctrlKey ? 0.03 : 0.008)));
}

interface Finger extends Point {
	startX: number;
	startY: number;
}

interface Chosen {
	spot: Spot;
	picked: Picked | undefined;
}

class LargeMap {
	readonly #root: HTMLElement;
	readonly #sheet: Sheet;
	readonly #world: World;
	readonly #ask: Ask;
	readonly #still: MediaQueryList;
	readonly #reference: HTMLElement;
	readonly #bar: HTMLElement;
	readonly #pin: HTMLElement;
	readonly #cross: HTMLElement;
	readonly #card: HTMLElement;
	readonly #cardName: HTMLElement;
	readonly #cardDetail: HTMLElement;
	readonly #goButton: HTMLButtonElement;
	readonly #go: (spot: Spot) => void;
	readonly #close: () => void;
	readonly #fingers = new Map<number, Finger>();
	readonly #held = new Set<string>();
	#view: MapView = { easting: 0, northing: 0, metresPerPixel: 4, turn: 0, width: 0, height: 0 };
	#level = 4;
	/** The level that it is going to, and what stays where on the way there. */
	#target = 4;
	#anchor: { spot: Spot; at: Point } | undefined;
	#pinch: { apart: number; level: number; spot: Spot } | undefined;
	#rest: ReturnType<typeof setTimeout> | undefined;
	/** Where the pointer is, if it is over the map. */
	#pointer: Point | undefined;
	#chosen: Chosen | undefined;
	#viewer: MapViewer | undefined;
	#from: Element | null = null;
	#steady = true;
	#lastScale: number | undefined;

	constructor(
		parent: HTMLElement,
		world: World,
		still: MediaQueryList,
		tell: Tell,
		ask: Ask,
		actions: { close: () => void; go: (spot: Spot) => void },
	) {
		this.#world = world;
		this.#still = still;
		this.#ask = ask;
		this.#go = actions.go;
		this.#close = actions.close;
		this.#root = make("div", "large-map", parent);
		this.#root.hidden = true;
		this.#root.addEventListener("click", ({ target }) => {
			if (target === this.#root) actions.close();
		});
		const sheet = make("div", "map-sheet", this.#root, {
			role: "dialog",
			"aria-modal": "true",
			"aria-label": "Map",
		});
		const canvas = make("canvas", "", sheet, {
			tabindex: "0",
			role: "application",
			"aria-label":
				"Map. Arrow keys move it, plus and minus zoom, Enter chooses the place in the middle, Escape closes it.",
		});
		this.#sheet = new Sheet("large", canvas, tell);
		this.#cross = make("span", "map-cross", sheet, { "aria-hidden": "true" });
		this.#cross.hidden = true;
		this.#pin = make("span", "map-pin", sheet, { "aria-hidden": "true" });
		this.#pin.innerHTML = svg(
			`<path d="M10 25C10 17 2 15.5 2 9.2a8 8 0 0 1 16 0C18 15.5 10 17 10 25z"/><circle cx="10" cy="9.3" r="2.9"/>`,
			"0 0 20 26",
		);
		this.#card = make("div", "map-card", sheet, { role: "group", "aria-label": "Chosen place" });
		const words = make("div", "map-words", this.#card, { role: "status" });
		this.#cardName = make("div", "map-name", words);
		this.#cardDetail = make("div", "map-detail", words);
		this.#goButton = make("button", "map-go", this.#card, { type: "button" });
		this.#goButton.addEventListener("click", () => this.#leave());
		this.#choose(undefined);

		const tools = make("div", "map-tools", sheet);
		makeButton(tools, "close", "Close the map", actions.close);
		makeButton(tools, "plus", "Zoom in", () => this.#zoomBy(-1));
		makeButton(tools, "minus", "Zoom out", () => this.#zoomBy(1));
		makeButton(tools, "you", "Show where you are", () => this.#findViewer());
		makeButton(tools, "whole", "Show the whole world", () => this.#showWhole());
		const foot = make("div", "map-foot", sheet);
		this.#reference = make("span", "map-reference", foot);
		this.#bar = make("span", "map-bar", foot, { "aria-hidden": "true" });
		make("span", "map-credit", foot).textContent = "© OpenStreetMap";
		this.#bind(canvas);
	}

	get isOpen(): boolean {
		return !this.#root.hidden;
	}

	open(viewer: MapViewer): void {
		this.#root.hidden = false;
		this.#from = document.activeElement;
		this.#viewer = viewer;
		this.#sheet.measure();
		const { width, height } = this.#sheet;
		this.#level = this.#target = Math.min(5, this.#widest());
		this.#view = {
			easting: viewer.easting,
			northing: viewer.northing,
			metresPerPixel: metresAt(this.#level),
			turn: 0,
			width,
			height,
		};
		this.#anchor = undefined;
		this.#choose(undefined);
		this.#pointer = undefined;
		this.#sheet.canvas.focus({ preventScroll: true });
		this.#cross.hidden = true;
	}

	close(): void {
		this.#root.hidden = true;
		this.letGo();
		this.#fingers.clear();
		this.#pinch = undefined;
		this.#sheet.hide();
		if (this.#from instanceof HTMLElement) this.#from.focus({ preventScroll: true });
	}

	/** Puts away the place that was chosen, or else the map. */
	back(all: boolean): void {
		if (this.#chosen && !all) {
			this.#choose(undefined);
			this.#sheet.canvas.focus({ preventScroll: true });
		} else this.#close();
	}

	letGo(): void {
		this.#held.clear();
	}

	press(event: KeyboardEvent): void {
		const { code } = event;
		const onButton = event.target instanceof HTMLButtonElement && event.target !== this.#goButton;
		if (MOVES[code]) {
			event.preventDefault();
			this.#held.add(code);
			this.#cross.hidden = false;
			this.#pointer = undefined;
			return;
		}
		const steps = ZOOM_KEYS[code];
		if (steps !== undefined) this.#zoomBy(steps);
		else if (code === "Tab") this.#keepFocus(event);
		else if ((event.key === "Enter" || code === "Space") && !onButton && !event.repeat) {
			event.preventDefault();
			if (this.#chosen) return this.#leave();
			const { width, height } = this.#view;
			this.#cross.hidden = false;
			void this.#pick({ x: width / 2, y: height / 2 }).then(() => this.#goButton.focus());
		}
	}

	release(code: string): void {
		this.#held.delete(code);
	}

	/** Goes round the things on the map, and not out to what is behind it. */
	#keepFocus(event: KeyboardEvent): void {
		const stops = [...this.#root.querySelectorAll<HTMLElement>("canvas, button")].filter(
			(each) => each.offsetParent !== null && !(each as HTMLButtonElement).disabled,
		);
		const at = stops.indexOf(document.activeElement as HTMLElement);
		const next = stops.at((at + (event.shiftKey ? -1 : 1)) % stops.length);
		event.preventDefault();
		next?.focus();
	}

	update(viewer: MapViewer, seconds: number): void {
		this.#viewer = viewer;
		const { width, height } = this.#sheet;
		const view = this.#view;
		view.width = width;
		view.height = height;
		if (width === 0) return;
		if (this.#level !== this.#target && !this.#pinch) {
			this.#level = ease(this.#level, this.#target, seconds, this.#still.matches);
			this.#rescale();
			if (this.#level === this.#target) this.#anchor = undefined;
		}
		let [east, north] = [0, 0];
		for (const code of this.#held) {
			east += MOVES[code]![0];
			north += MOVES[code]![1];
		}
		if (east !== 0 || north !== 0) {
			const metres = KEY_SPEED * Math.min(seconds, 0.1) * view.metresPerPixel;
			this.#anchor = undefined;
			view.easting += east * metres;
			view.northing += north * metres;
		}
		this.#keepInside();
		this.#sheet.send(view, viewer);
		this.#showAround();
	}

	/** Puts what is over the map where it belongs. */
	#showAround(): void {
		const view = this.#view;
		const at =
			this.#pointer ?? (this.#cross.hidden ? undefined : { x: view.width / 2, y: view.height / 2 });
		const spot = this.#chosen?.spot ?? (at ? toSpot(view, at) : view);
		const text = gridReference(spot.easting, spot.northing) ?? "";
		if (this.#reference.textContent !== text) this.#reference.textContent = text;
		if (view.metresPerPixel !== this.#lastScale) {
			this.#lastScale = view.metresPerPixel;
			drawBar(this.#bar, view.metresPerPixel, BAR.large);
		}
		if (!this.#chosen) return;
		const { x, y } = toScreen(view, this.#chosen.spot);
		this.#pin.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
		this.#pin.hidden = x < 0 || y < 0 || x > view.width || y > view.height + 20;
	}

	#area(): { width: number; height: number; west: number; south: number } {
		const [west, south, east, north] = edgeOf(this.#world);
		const { originE, originN } = this.#world.grid;
		return {
			west: originE + west,
			south: originN + south,
			width: east - west,
			height: north - south,
		};
	}

	#widest(): number {
		const { width, height } = this.#area();
		const { width: w, height: h } = this.#sheet;
		if (w === 0) return CLOSEST;
		return levelToFit({ width, height }, { width: w * 0.96, height: h * 0.96 });
	}

	#keepInside(): void {
		const { west, south, width, height } = this.#area();
		const view = this.#view;
		const keep = (at: number, low: number, size: number) =>
			Math.min(low + size + PAST, Math.max(low - PAST, at));
		view.easting = keep(view.easting, west, width);
		view.northing = keep(view.northing, south, height);
	}

	#rescale(): void {
		this.#view.metresPerPixel = metresAt(this.#level);
		if (this.#anchor) {
			this.#view = withSpotAt(this.#view, this.#anchor.spot, this.#anchor.at);
		}
	}

	#zoomBy(steps: number, at?: Point): void {
		const point = at ?? { x: this.#view.width / 2, y: this.#view.height / 2 };
		this.#anchor = { spot: toSpot(this.#view, point), at: point };
		this.#target = clampLevel(this.#target + steps, this.#widest());
		// A wheel can stop anywhere, and the map comes to rest at a scale that it is drawn at.
		clearTimeout(this.#rest);
		this.#rest = setTimeout(() => (this.#target = Math.round(this.#target)), at ? 140 : 0);
	}

	#findViewer(): void {
		if (!this.#viewer) return;
		this.#anchor = undefined;
		this.#view.easting = this.#viewer.easting;
		this.#view.northing = this.#viewer.northing;
	}

	#showWhole(): void {
		const { west, south, width, height } = this.#area();
		this.#anchor = undefined;
		this.#view.easting = west + width / 2;
		this.#view.northing = south + height / 2;
		this.#target = this.#widest();
	}

	#bind(canvas: HTMLCanvasElement): void {
		const at = ({ clientX, clientY }: MouseEvent): Point => {
			const { left, top } = canvas.getBoundingClientRect();
			return { x: clientX - left, y: clientY - top };
		};
		canvas.addEventListener(
			"wheel",
			(event) => {
				event.preventDefault();
				this.#zoomBy(wheelSteps(event), at(event));
			},
			{ passive: false },
		);
		canvas.addEventListener("pointerdown", (event) => {
			if (event.button !== 0) return;
			canvas.setPointerCapture(event.pointerId);
			const point = at(event);
			if (this.#fingers.size === 0) this.#steady = true;
			this.#fingers.set(event.pointerId, { ...point, startX: point.x, startY: point.y });
			this.#cross.hidden = true;
			this.#startPinch();
		});
		canvas.addEventListener("pointermove", (event) => {
			const point = at(event);
			if (event.pointerType === "mouse") {
				this.#pointer = point;
				this.#cross.hidden = true;
			}
			const finger = this.#fingers.get(event.pointerId);
			if (!finger) return;
			if (Math.hypot(point.x - finger.startX, point.y - finger.startY) > STEADY) {
				this.#steady = false;
			}
			const before = { x: finger.x, y: finger.y };
			finger.x = point.x;
			finger.y = point.y;
			if (this.#pinch) this.#movePinch();
			else if (!this.#steady) {
				canvas.classList.add("dragging");
				this.#anchor = undefined;
				this.#view = withSpotAt(this.#view, toSpot(this.#view, before), point);
			}
		});
		const lift = (event: PointerEvent, tapped: boolean) => {
			if (!this.#fingers.delete(event.pointerId)) return;
			canvas.classList.remove("dragging");
			if (this.#pinch) {
				this.#pinch = undefined;
				this.#steady = false;
				this.#target = clampLevel(Math.round(this.#level), this.#widest());
				this.#startPinch();
			} else if (tapped && this.#steady) void this.#pick(at(event));
		};
		canvas.addEventListener("pointerup", (event) => lift(event, true));
		canvas.addEventListener("pointercancel", (event) => lift(event, false));
		canvas.addEventListener("pointerleave", () => (this.#pointer = undefined));
		// Safari's own pinch events.
		canvas.addEventListener("gesturestart", (event) => event.preventDefault());
	}

	#middle(): { apart: number; at: Point } | undefined {
		const [a, b] = [...this.#fingers.values()];
		if (!a || !b) return undefined;
		return {
			apart: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
			at: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
		};
	}

	#startPinch(): void {
		const middle = this.#middle();
		if (!middle) return;
		this.#steady = false;
		this.#pinch = {
			apart: middle.apart,
			level: this.#level,
			spot: toSpot(this.#view, middle.at),
		};
	}

	#movePinch(): void {
		const middle = this.#middle();
		if (!middle || !this.#pinch) return;
		const { apart, level, spot } = this.#pinch;
		this.#level = clampLevel(level + levelOf(apart / middle.apart), this.#widest());
		this.#anchor = { spot, at: middle.at };
		this.#target = this.#level;
		this.#rescale();
	}

	async #pick(at: Point): Promise<void> {
		const view = { ...this.#view };
		const answer = await this.#ask((id) => ({ type: "pick", map: "large", id, at }));
		const { picked } = answer as Extract<FromWorker, { type: "picked" }>;
		if (this.isOpen) this.#choose({ spot: picked?.spot ?? toSpot(view, at), picked });
	}

	#choose(chosen: Chosen | undefined): void {
		this.#chosen = chosen;
		this.#card.hidden = this.#pin.hidden = !chosen;
		if (!chosen) return;
		const { spot, picked } = chosen;
		const inside = this.#hasGround(spot);
		const reference = gridReference(spot.easting, spot.northing) ?? "";
		this.#cardName.textContent = picked?.name ?? reference;
		const east = spot.easting - (this.#viewer?.easting ?? spot.easting);
		const north = spot.northing - (this.#viewer?.northing ?? spot.northing);
		this.#cardDetail.textContent = [
			picked?.what,
			picked && reference,
			`${describeDirection(Math.hypot(east, north), east, north)} of you`,
		]
			.filter(Boolean)
			.join(" · ");
		this.#goButton.disabled = !inside;
		this.#goButton.textContent = inside ? "Go here" : "Not in this world";
	}

	/** Whether the world has ground at a place, to be set down on. */
	#hasGround({ easting, northing }: Spot): boolean {
		const { grid } = this.#world;
		const { west, south, width, height } = this.#area();
		if (easting < west || easting > west + width) return false;
		if (northing < south || northing > south + height) return false;
		const [x, y] = [grid.tileAt(0, grid.toI(easting)), grid.tileAt(0, grid.toJ(northing))];
		return this.#world.tileHash(0, x, y) !== undefined;
	}

	#leave(): void {
		if (this.#chosen && this.#hasGround(this.#chosen.spot)) this.#go(this.#chosen.spot);
	}
}

const MOVES: Readonly<Record<string, readonly [east: number, north: number]>> = {
	ArrowUp: [0, 1],
	ArrowDown: [0, -1],
	ArrowLeft: [-1, 0],
	ArrowRight: [1, 0],
	KeyW: [0, 1],
	KeyS: [0, -1],
	KeyA: [-1, 0],
	KeyD: [1, 0],
};
