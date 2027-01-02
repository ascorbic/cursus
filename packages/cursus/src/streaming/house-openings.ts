import { OPENING } from "./house-rules.ts";

/** What windows and doors a stretch of wall has. */
export interface Openings {
	kind: number;
	bays: number;
	storeys: number;
	door: number;
	/** In centimetres. */
	storey: number;
}

export const BLANK: Openings = { kind: OPENING.none, bays: 0, storeys: 0, door: 0, storey: 250 };
