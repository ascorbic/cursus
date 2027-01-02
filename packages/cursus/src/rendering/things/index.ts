import type { ThingRecord } from "../../data/vectors.ts";
import type { ThingForm } from "./form.ts";
import { bench, picnicTable } from "./bench.ts";
import { board } from "./board.ts";
import { bollard, cycleBarrier } from "./bollard.ts";
import { cattleGrid } from "./cattle-grid.ts";
import { flagpole } from "./flagpole.ts";
import { gate } from "./gate.ts";
import { guidepost } from "./guidepost.ts";
import { hulk } from "./hulk.ts";
import { kissingGate } from "./kissing-gate.ts";
import { liftGate } from "./lift-gate.ts";
import { mast } from "./mast.ts";
import { pole } from "./pole.ts";
import { pylon } from "./pylon.ts";
import { substation } from "./substation.ts";
import { markerPost } from "./marker-post.ts";
import { pillbox } from "./pillbox.ts";
import { stile } from "./stile.ts";

/** Every form there is. To add one, write its module and put it here. */
export const FORMS: readonly ThingForm[] = [
	gate,
	kissingGate,
	stile,
	cattleGrid,
	liftGate,
	bollard,
	cycleBarrier,
	guidepost,
	board,
	bench,
	picnicTable,
	pylon,
	pole,
	mast,
	substation,
	hulk,
	pillbox,
	flagpole,
	markerPost,
];

const BY_CLASS = new Map(FORMS.flatMap((form) => form.classes.map((name) => [name, form])));

/** How a thing looks and behaves, or nothing if that is not known, when it is not drawn. */
export function formOf({ class: name }: Pick<ThingRecord, "class">): ThingForm | undefined {
	return BY_CLASS.get(name);
}

/** What a thing is, in a few words, such as `steel field gate`. */
export function describeThing(thing: ThingRecord): string {
	return formOf(thing)?.describe(thing) ?? thing.class.replaceAll("_", " ");
}
