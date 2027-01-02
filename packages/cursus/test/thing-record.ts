import type { ThingRecord } from "../src/data.ts";

/** A thing as it is in a chunk, with whatever is not said as it usually is. */
export const thing = (of: Partial<ThingRecord> & { class: string }): ThingRecord => ({
	id: "f_0",
	part: 0,
	name: null,
	state: "intact",
	version: "observed",
	confidence: "mapped",
	e: 1000,
	n: 2000,
	ground: 9000,
	bounds: [1000, 2000, 1000, 2000],
	facing: 900,
	height: null,
	heightSource: null,
	attrs: {},
	...of,
});
