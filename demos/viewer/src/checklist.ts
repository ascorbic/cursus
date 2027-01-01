import type { Redirect } from "@ascorbic/cursus/data";

/** A feature to visit. The label and place are as they were when it was chosen. */
export interface Visit {
	id: string;
	label: string;
	easting: number;
	northing: number;
}

/** What is kept in the browser's storage, for each game and reconstruction. */
interface Save {
	version: 1;
	visits: Visit[];
	/** IDs of the features that have been visited. */
	visited: string[];
}

export type Store = Pick<Storage, "getItem" | "setItem">;
export type Redirects = ReadonlyMap<string, Redirect>;

/** Where progress is kept. Marks in one reconstruction say nothing of another. */
export function saveKey(game: string, reconstruction: string): string {
	return `cursus/checklist/${game}/${reconstruction}`;
}

function isVisit(value: unknown): value is Visit {
	const visit = value as Visit | null;
	return (
		typeof visit === "object" &&
		visit !== null &&
		typeof visit.id === "string" &&
		typeof visit.label === "string" &&
		Number.isFinite(visit.easting) &&
		Number.isFinite(visit.northing)
	);
}

function readSave(text: string | null): Save | undefined {
	if (text === null) return undefined;
	let save: Partial<Save> | null;
	try {
		save = JSON.parse(text) as Partial<Save> | null;
	} catch {
		return undefined;
	}
	if (save?.version !== 1 || !Array.isArray(save.visits) || !Array.isArray(save.visited)) {
		return undefined;
	}
	return save.visits.length > 0 && save.visits.every(isVisit) ? (save as Save) : undefined;
}

/** The features in use that a retired one went into, however many steps that took. */
export function successors(id: string, redirects: Redirects): string[] {
	const found = new Set<string>();
	const seen = new Set([id]);
	const waiting = [...(redirects.get(id)?.into ?? [])];
	while (waiting.length > 0) {
		const next = waiting.shift()!;
		if (seen.has(next)) continue;
		seen.add(next);
		const redirect = redirects.get(next);
		if (redirect) waiting.push(...redirect.into);
		else found.add(next);
	}
	return [...found];
}

/** Says what became of a retired feature, or `undefined` if it is still in use. */
export function describeFate(
	id: string,
	redirects: Redirects,
	nameOf: (id: string) => string = (other) => other,
): string | undefined {
	const redirect = redirects.get(id);
	if (!redirect) return undefined;
	const into = successors(id, redirects).map(nameOf);
	const last = into.pop();
	if (last === undefined) return "no longer there";
	const names = into.length > 0 ? `${into.join(", ")} and ${last}` : last;
	switch (redirect.fate) {
		case "continues":
			return `now recorded as ${names}`;
		case "merged":
			return `now part of ${names}`;
		case "split":
			return `now divided into ${names}`;
		case "gone":
			return "no longer there";
	}
}

/**
 * A short list of features to visit, and which have been. Marks belong to
 * feature IDs. One whose feature has been retired stays where it is, and never
 * moves to whatever took the feature's place.
 */
export class Checklist {
	readonly visits: readonly Visit[];
	readonly #visited: Set<string>;
	readonly #redirects: Redirects;
	readonly #save: (save: Save) => void;

	private constructor(save: Save, redirects: Redirects, write: (save: Save) => void) {
		this.visits = save.visits;
		this.#visited = new Set(save.visited);
		this.#redirects = redirects;
		this.#save = write;
	}

	/** Brings back the list in `store`, or `undefined` if there is none that can be read. */
	static load(store: Store, key: string, redirects: Redirects): Checklist | undefined {
		let text: string | null = null;
		try {
			text = store.getItem(key);
		} catch {
			// Storage can be turned off. The game still works, but is not kept.
		}
		const save = readSave(text);
		return save && new Checklist(save, redirects, writer(store, key));
	}

	/** Starts a new list, in place of any in `store`. */
	static start(store: Store, key: string, visits: Visit[], redirects: Redirects): Checklist {
		const list = new Checklist({ version: 1, visits, visited: [] }, redirects, writer(store, key));
		list.#write();
		return list;
	}

	isVisited(id: string): boolean {
		return this.#visited.has(id);
	}

	isRetired(id: string): boolean {
		return this.#redirects.has(id);
	}

	/** What became of a retired feature, or `undefined` if it is still in use. */
	fate(id: string, nameOf?: (id: string) => string): string | undefined {
		return describeFate(id, this.#redirects, nameOf);
	}

	/** The features still to be visited. Retired ones cannot be. */
	get remaining(): Visit[] {
		return this.visits.filter(({ id }) => !this.isVisited(id) && !this.isRetired(id));
	}

	get finished(): boolean {
		return this.remaining.length === 0;
	}

	/** Marks a feature as visited. Returns whether that changed anything. */
	visit(id: string): boolean {
		if (!this.remaining.some((visit) => visit.id === id)) return false;
		this.#visited.add(id);
		this.#write();
		return true;
	}

	#write(): void {
		this.#save({ version: 1, visits: [...this.visits], visited: [...this.#visited] });
	}
}

function writer(store: Store, key: string): (save: Save) => void {
	return (save) => {
		try {
			store.setItem(key, JSON.stringify(save));
		} catch {
			// Full, or turned off.
		}
	};
}
