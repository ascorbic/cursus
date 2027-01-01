import type { CloseDetailStats, DetailLevel } from "@ascorbic/cursus/rendering";
import type { FrameSummary } from "./frame-stats.ts";

/** Screens on which the readout starts as one line: phones, either way up. */
const SMALL_SCREEN = "(max-width: 700px), (max-height: 500px)";

/** The readout on one line: position, then median, 95th percentile and worst frame times. */
export function compactReadout(
	position: string | undefined,
	{ median, p95, worst }: Readonly<FrameSummary>,
): string {
	const times = [median, p95, worst].map((time) => time.toFixed(1)).join(" / ");
	return `${position ?? "off the grid"}  ${times} ms`;
}

/** The readout's line about close-up detail. What is not known, or is not there, is left out. */
export function detailLine(
	level: DetailLevel,
	stats: Readonly<Partial<CloseDetailStats>> | undefined,
): string {
	const parts = [`detail ${level}`];
	if (stats?.submitted !== undefined) {
		parts.push(`${stats.submitted} plants in ${stats.shown ?? 0} patches`);
	}
	if (stats?.waiting !== undefined) parts.push(`${stats.waiting} pending`);
	if (stats?.stoneTriangles) parts.push(`${stats.stoneTriangles} triangles of stones`);
	return parts.join(", ");
}

/** Which of the readout and the help are shown, and how much of the readout. */
export class Panels {
	readout = true;
	help = true;
	/** What the player chose, if they have; otherwise it follows the screen's size. */
	#expanded: boolean | undefined;
	#wasMoving = false;
	#listOpen: boolean | undefined;
	readonly #isSmall: () => boolean;

	constructor(isSmall: () => boolean) {
		this.#isSmall = isSmall;
	}

	get expanded(): boolean {
		return this.#expanded ?? !this.#isSmall();
	}

	toggleExpanded(): void {
		this.#expanded = !this.expanded;
	}

	/** Whether the whole list of things to visit is shown, and not only its heading. */
	get listOpen(): boolean {
		return this.#listOpen ?? !this.#isSmall();
	}

	toggleList(): void {
		this.#listOpen = !this.listOpen;
	}

	/** Hides whatever is showing, or brings both back. */
	toggleAll(): void {
		this.readout = this.help = !(this.readout || this.help);
	}

	/**
	 * Puts the help away when the player sets off; it can be opened again on the
	 * move. Returns whether that changed anything.
	 */
	noteMoving(moving: boolean): boolean {
		const hide = this.help && moving && !this.#wasMoving;
		if (hide) this.help = false;
		this.#wasMoving = moving;
		return hide;
	}
}

export function watchScreenSize(onChange: () => void): () => boolean {
	const query = matchMedia(SMALL_SCREEN);
	query.addEventListener("change", onChange);
	return () => query.matches;
}
