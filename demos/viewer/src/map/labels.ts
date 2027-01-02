import type { Place } from "@ascorbic/cursus/data";
import type { Digest, Line, MapSite, WayKind } from "./digest.ts";
import { turned } from "./projection.ts";
import type { TextKind } from "./style.ts";

export type SymbolKind = "church" | "pub" | "stones";

/** Something that could be named on the map, if there is room. Positions are as in a `Digest`. */
export interface Candidate {
	/** The same whenever the same thing is named. */
	key: string;
	/** Nothing, for only a symbol. */
	text: string;
	style: TextKind;
	symbol?: SymbolKind;
	x: number;
	y: number;
	/** The lowest goes first. */
	rank: number;
	/** What it is, in words, for when it is chosen. */
	what: string;
	/** Along a road, which the text follows. */
	line?: Line;
	/** Pixels to keep from another with the same text. */
	apart?: number;
}

export interface PlacedLabel {
	key: string;
	candidate: Candidate;
	/** Where it is fixed to the land, and how far the middle of the text is from there, in pixels. */
	x: number;
	y: number;
	dx: number;
	dy: number;
	/** Radians clockwise on the screen. */
	angle: number;
	/** Size of the text. */
	width: number;
	height: number;
	/** Whether the text is there, or only the symbol. */
	named: boolean;
}

interface Rule {
	style: TextKind;
	rank: number;
	/** Widest scale at which it is named, in metres to a pixel. */
	until: number;
	what: string;
}

const PLACES: Readonly<Record<string, Rule>> = {
	city: { style: "town", rank: 0, until: 999, what: "City" },
	town: { style: "town", rank: 1, until: 999, what: "Town" },
	village: { style: "village", rank: 3, until: 46, what: "Village" },
	suburb: { style: "hamlet", rank: 8, until: 16, what: "Part of a town" },
	hamlet: { style: "hamlet", rank: 8, until: 16, what: "Hamlet" },
	locality: { style: "down", rank: 11, until: 11.5, what: "Named place" },
	hill: { style: "down", rank: 12, until: 11.5, what: "Hill" },
	farm: { style: "farm", rank: 12, until: 5.7, what: "Farm" },
	camp: { style: "hamlet", rank: 8, until: 11.5, what: "Army camp" },
	wood: { style: "wood", rank: 14, until: 8.1, what: "Wood" },
};
/** Words that say what kind of thing it is, and are nobody's name for it. */
const COMMON = new Set(["tumulus", "barrow", "long barrow", "bowl barrow", "memorial", "ruins"]);
/** Road numbers, until what scale. */
const NUMBERS: Readonly<Partial<Record<WayKind, readonly [TextKind, number, number]>>> = {
	trunk: ["trunk", 5, 92],
	primary: ["primary", 6, 65],
	secondary: ["secondary", 9, 33],
};
/** Stones in a site for it to be one of the great ones. */
const GREAT = 10;
/** Metres within which a place and a site of one name are the same. */
const SAME = 1500;

/** Whether a name is a description from a schedule, such as `Three bowl barrows 150m south of ...`. */
export function isDescription(name: string): boolean {
	return (
		name.length > 36 ||
		/\b(forming|approximately|\d+ ?k?m)\b/i.test(name) ||
		/ (on|in|within|near|between|(east|west|north|south) of) /i.test(name) ||
		/^(an?|one|two|three|four|five|six|seven|eight|nine|ten|eighteen|linear|boundary) /i.test(name)
	);
}

/**
 * Everything that could be named at a scale. `less` makes do with fewer, for a small map: it is how
 * much sooner each kind of name goes.
 */
export function candidates(
	places: readonly Place[],
	chunks: Iterable<Digest>,
	origin: { easting: number; northing: number },
	metresPerPixel: number,
	less = 1,
): Candidate[] {
	const found: Candidate[] = [];
	const shown = (until: number) => metresPerPixel <= until * less;
	for (const { kind, name, easting, northing } of places) {
		const rule = PLACES[kind];
		if (!rule || !shown(rule.until)) continue;
		found.push({
			key: `${kind} ${name} ${easting} ${northing}`,
			text: name,
			style: rule.style,
			x: easting - origin.easting,
			y: northing - origin.northing,
			rank: rule.rank,
			what: rule.what,
			apart: kind === "wood" ? 200 : 60,
		});
	}

	const sites = new Map<string, MapSite>();
	const stones: [number, number][] = [];
	const buildings = new Set<string>();
	for (const chunk of chunks) {
		for (const site of chunk.sites) sites.set(site.id, site);
		for (const ring of chunk.stones) stones.push([ring[0]!, ring[1]!]);
		for (const { id, name, kind, x, y } of chunk.buildings) {
			if (buildings.has(id) || (!kind && !name)) continue;
			buildings.add(id);
			const symbol = kind && shown(kind === "church" ? 8.1 : 4.1) ? kind : undefined;
			const text = name && shown(kind ? 1.5 : 0.8) && !isDescription(name) ? name : "";
			if (!symbol && !text) continue;
			found.push({
				key: id,
				text,
				style: "building",
				...(symbol && { symbol }),
				x,
				y,
				rank: kind === "church" ? 7 : kind ? 10 : 18,
				what: kind === "church" ? "Church" : kind ? "Pub" : "Building",
			});
		}
		for (const { name, cells } of chunk.waters) {
			if (!name || !shown(8.1)) continue;
			const middle = [...cells.values()][cells.size >> 1];
			if (!middle) continue;
			found.push({
				key: `${name} ${middle[0].toFixed(0)} ${middle[1].toFixed(0)}`,
				text: name,
				style: "water",
				x: middle[0],
				y: middle[1],
				rank: 13,
				what: "River",
				apart: 420,
			});
		}
		for (const { kind, text, numbered, line } of chunk.named) {
			const number = numbered ? NUMBERS[kind] : undefined;
			if (number ? !shown(number[2]) : numbered || !shown(1.5)) continue;
			found.push({
				key: `${text} ${line[0]!.toFixed(0)} ${line[1]!.toFixed(0)}`,
				text,
				style: number ? number[0] : "street",
				x: line[0]!,
				y: line[1]!,
				rank: number ? number[1] : kind === "track" ? 17 : 16,
				what: "Road",
				line,
				apart: number ? 240 * less : 260,
			});
		}
	}
	const ancient = siteCandidates([...sites.values()], stones, shown, metresPerPixel);
	// The map often has the name of a site as that of a place too.
	const named = found.filter(
		({ text, style, x, y }) =>
			style !== "down" ||
			!ancient.some((site) => site.text === text && Math.hypot(site.x - x, site.y - y) < SAME),
	);
	return [...named, ...ancient].sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : 1));
}

function siteCandidates(
	sites: MapSite[],
	stones: [number, number][],
	shown: (until: number) => boolean,
	metresPerPixel: number,
): Candidate[] {
	const found: Candidate[] = [];
	// Barrows that share a name are a group, which is named once.
	const groups = new Map<string, MapSite[]>();
	for (const site of sites) {
		const { name } = site;
		if (!name || COMMON.has(name.toLowerCase()) || isDescription(name)) continue;
		const group = groups.get(name);
		if (group) group.push(site);
		else groups.set(name, [site]);
	}
	for (const [name, group] of groups) {
		const largest = group.reduce((best, site) => (site.area > best.area ? site : best));
		const [west, south, east, north] = largest.bounds;
		const inside = stones.filter(([x, y]) => x > west && x < east && y > south && y < north).length;
		const great = inside >= GREAT;
		const barrows = largest.kind === "barrow";
		const large = largest.area > 30_000 || (barrows && group.length > 5);
		const until = great ? 65 : large ? 16 : largest.area > 2_500 || barrows ? 5.7 : 1.1;
		if (!shown(until)) continue;
		const middle = (axis: "x" | "y") =>
			barrows ? group.reduce((sum, site) => sum + site[axis], 0) / group.length : largest[axis];
		found.push({
			key: largest.id,
			text: name,
			style: great ? "great" : large ? "site" : "small",
			// Close to, the stones are there themselves.
			...(great && metresPerPixel > 1.1 && { symbol: "stones" }),
			x: middle("x"),
			y: middle("y"),
			rank: great ? 2 : large ? 9 : largest.area > 2_500 ? 13 : barrows ? 15 : 19,
			what: barrows
				? group.length > 1
					? "Group of barrows"
					: "Barrow"
				: "Ancient or historic site",
			apart: 120,
		});
	}
	return found;
}

/** Half the size of each symbol, in pixels. */
export const SYMBOL_HALF = 7;
/** Space around each label. */
const PADDING = 2.5;
/** As far along a road as is looked at for a place for its name, in steps. */
const STEPS = 12;

interface Extent {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

/** Where things are on the screen, in squares, so that only what is near is compared. */
class Taken {
	readonly #squares = new Map<string, Extent[]>();

	*#around({ x0, y0, x1, y1 }: Extent): Generator<string> {
		for (let b = Math.floor(y0 / 64); b <= Math.floor(y1 / 64); b++) {
			for (let a = Math.floor(x0 / 64); a <= Math.floor(x1 / 64); a++) yield `${a},${b}`;
		}
	}

	free(box: Extent): boolean {
		for (const square of this.#around(box)) {
			for (const other of this.#squares.get(square) ?? []) {
				if (box.x0 < other.x1 && box.x1 > other.x0 && box.y0 < other.y1 && box.y1 > other.y0) {
					return false;
				}
			}
		}
		return true;
	}

	take(box: Extent): void {
		for (const square of this.#around(box)) {
			const there = this.#squares.get(square);
			if (there) there.push(box);
			else this.#squares.set(square, [box]);
		}
	}
}

/** Boxes that cover some text at an angle: one if it is level, and otherwise a row of small ones. */
export function boxesOf(
	label: Pick<PlacedLabel, "dx" | "dy" | "angle" | "width" | "height">,
	x = 0,
	y = 0,
): Extent[] {
	const { dx, dy, angle, width, height } = label;
	const [mx, my] = [x + dx, y + dy];
	if (Math.abs(angle) < 0.02) {
		return [box(mx, my, width / 2 + PADDING, height / 2 + PADDING)];
	}
	const count = Math.max(1, Math.ceil(width / height));
	const half = width / count / 2;
	const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
	const [w, h] = [
		Math.abs(cos) * half + (Math.abs(sin) * height) / 2,
		Math.abs(sin) * half + (Math.abs(cos) * height) / 2,
	];
	return Array.from({ length: count }, (_, k) => {
		const along = (k - (count - 1) / 2) * half * 2;
		return box(mx + cos * along, my + sin * along, w + PADDING, h + PADDING);
	});
}

const box = (x: number, y: number, w: number, h: number): Extent => ({
	x0: x - w,
	y0: y - h,
	x1: x + w,
	y1: y + h,
});

/**
 * Chooses which names there is room for, the most important first, so that none is over another.
 * `kept` has the keys of those that were there before, which go before others like them.
 */
export function placeLabels(
	list: readonly Candidate[],
	metresPerPixel: number,
	turn: number,
	measure: (text: string, style: TextKind) => { width: number; height: number },
	kept: ReadonlySet<string> = new Set(),
): PlacedLabel[] {
	const taken = new Taken();
	const same = new Map<string, [number, number][]>();
	const found: PlacedLabel[] = [];
	const order = (each: Candidate) => each.rank - (kept.has(each.key) ? 0.5 : 0);
	const sorted = [...list].sort((a, b) => order(a) - order(b));

	const place = (candidate: Candidate, options: PlacedLabel[], symbol?: Extent): boolean => {
		const apart = candidate.apart ?? 0;
		for (const option of options) {
			const at = turned(option.x, option.y, turn);
			const [x, y] = [at.x / metresPerPixel, at.y / metresPerPixel];
			const others = same.get(candidate.text);
			if (apart > 0 && others?.some(([ox, oy]) => Math.hypot(ox - x, oy - y) < apart)) continue;
			const boxes = boxesOf(option, x, y);
			if (!boxes.every((each) => taken.free(each))) continue;
			for (const each of boxes) taken.take(each);
			if (symbol) taken.take(symbol);
			found.push(option);
			if (others) others.push([x, y]);
			else same.set(candidate.text, [[x, y]]);
			return true;
		}
		return false;
	};

	for (const candidate of sorted) {
		const { key, text, style, symbol, x, y, line } = candidate;
		const size = text ? measure(text, style) : { width: 0, height: 0 };
		const label = (dx: number, dy: number, more: Partial<PlacedLabel> = {}): PlacedLabel => ({
			key,
			candidate,
			x,
			y,
			dx,
			dy,
			angle: 0,
			...size,
			named: true,
			...more,
		});
		if (line) {
			const level = style !== "street";
			const spots = spotsAlong(line, level ? 0 : (size.width + 8) * metresPerPixel, metresPerPixel);
			const options = spots.map((spot, k) =>
				label(0, 0, {
					key: level ? `${key} ${k}` : key,
					x: spot.x,
					y: spot.y,
					angle: level ? 0 : readable(spot.bearing - turn - Math.PI / 2),
				}),
			);
			if (level) for (const each of options) place(candidate, [each]);
			else place(candidate, options);
			continue;
		}
		if (!symbol) {
			const up = size.height * 0.9;
			place(candidate, [label(0, 0), label(0, -up), label(0, up)]);
			continue;
		}
		const at = turned(x, y, turn);
		const mark = box(at.x / metresPerPixel, at.y / metresPerPixel, SYMBOL_HALF, SYMBOL_HALF);
		if (!taken.free(mark)) continue;
		const across = SYMBOL_HALF + 3 + size.width / 2;
		const down = SYMBOL_HALF + 2 + size.height / 2;
		const named =
			text !== "" &&
			place(
				candidate,
				[label(across, 0), label(-across, 0), label(0, down), label(0, -down)],
				mark,
			);
		if (!named) {
			taken.take(mark);
			found.push(label(0, 0, { named: false, width: 0, height: 0 }));
		}
	}
	return found;
}

/** An angle that does not put text upside down. */
function readable(angle: number): number {
	const turns = Math.round(angle / Math.PI);
	return angle - turns * Math.PI;
}

/**
 * Places along a line for text of some length to lie, the nearest to its middle first: where it is
 * straight for as long as the text. With no length, several all along it. In metres.
 */
export function spotsAlong(
	line: Line,
	length: number,
	metresPerPixel: number,
): { x: number; y: number; bearing: number }[] {
	const along = [0];
	for (let k = 2; k < line.length; k += 2) {
		const step = Math.hypot(line[k]! - line[k - 2]!, line[k + 1]! - line[k - 1]!);
		along.push(along.at(-1)! + step);
	}
	const total = along.at(-1)!;
	if (total < length || total === 0) return [];
	const at = (distance: number): [number, number] => {
		let k = 1;
		while (k < along.length - 1 && along[k]! < distance) k++;
		const t = (distance - along[k - 1]!) / (along[k]! - along[k - 1]! || 1);
		return [
			line[k * 2 - 2]! + t * (line[k * 2]! - line[k * 2 - 2]!),
			line[k * 2 - 1]! + t * (line[k * 2 + 1]! - line[k * 2 - 1]!),
		];
	};
	const found = [];
	for (let step = 0; step <= STEPS; step++) {
		// Out from the middle, to one side and the other.
		const share = 0.5 + (step % 2 ? 0.5 : -0.5) * (Math.ceil(step / 2) / (STEPS / 2));
		const centre = length / 2 + share * (total - length);
		const [x, y] = at(centre);
		if (length === 0) {
			if (step < STEPS - 1) found.push({ x, y, bearing: 0 });
			continue;
		}
		const [ax, ay] = at(centre - length / 2);
		const [bx, by] = at(centre + length / 2);
		const across = Math.hypot(bx - ax, by - ay);
		if (across < length * 0.97) continue;
		const bend = [-0.25, 0, 0.25].map((part) => {
			const [px, py] = at(centre + part * length);
			return Math.abs((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / across;
		});
		if (Math.max(...bend) > 2.5 * metresPerPixel) continue;
		found.push({
			x: (ax + bx + 2 * x) / 4,
			y: (ay + by + 2 * y) / 4,
			bearing: Math.atan2(bx - ax, by - ay),
		});
	}
	return found;
}
