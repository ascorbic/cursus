/** What is at the top of the small map, or that there is none. */
export type MapSetting = "off" | "north" | "heading";

/** What is kept of the map from one visit to the next. */
export interface MapMemory {
	shown: boolean;
	/** Whether the way that the viewer faces is at the top, and not north. */
	headingUp: boolean;
	/** Steps in (below 0) or out from the scale that it chooses for itself. */
	steps: number;
}

export type Store = Pick<Storage, "getItem" | "setItem">;

const KEY = "cursus/map";
export const MOST_STEPS = 6;

/** Brings back what was kept. What the page's address says goes before it. */
export function recallMap(store: Store, setting?: MapSetting): MapMemory {
	const found: MapMemory = { shown: true, headingUp: false, steps: 0 };
	try {
		const kept = JSON.parse(store.getItem(KEY) ?? "{}") as Partial<MapMemory> | null;
		if (typeof kept?.shown === "boolean") found.shown = kept.shown;
		if (typeof kept?.headingUp === "boolean") found.headingUp = kept.headingUp;
		if (Number.isInteger(kept?.steps)) found.steps = clampSteps(kept!.steps!);
	} catch {
		// Storage can be turned off, and can have anything in it.
	}
	if (setting) {
		found.shown = setting !== "off";
		if (found.shown) found.headingUp = setting === "heading";
	}
	return found;
}

export function keepMap(store: Store, memory: MapMemory): void {
	try {
		store.setItem(KEY, JSON.stringify(memory));
	} catch {
		// Full, or turned off.
	}
}

export function clampSteps(steps: number): number {
	return Math.min(MOST_STEPS, Math.max(-MOST_STEPS, steps));
}

/**
 * The page's address for a place, so that loading it again comes back there. A height is left out, as
 * it was for where the page began.
 */
export function addressOf(
	page: string,
	place: { easting: number; northing: number; bearing: number },
): string {
	const url = new URL(page);
	const degrees = Math.round((place.bearing * 180) / Math.PI);
	url.searchParams.set("e", String(Math.round(place.easting)));
	url.searchParams.set("n", String(Math.round(place.northing)));
	url.searchParams.set("bearing", String(((degrees % 360) + 360) % 360));
	url.searchParams.delete("h");
	return url.href;
}
