import type { ThingRecord } from "../../data/vectors.ts";
import type { ThingForm } from "./form.ts";
import { gate } from "./gate.ts";

/** Every form there is. To add one, write its module and put it here. */
export const FORMS: readonly ThingForm[] = [gate];

const BY_CLASS = new Map(FORMS.flatMap((form) => form.classes.map((name) => [name, form])));

/** How a thing looks and behaves, or nothing if that is not known, when it is not drawn. */
export function formOf({ class: name }: Pick<ThingRecord, "class">): ThingForm | undefined {
	return BY_CLASS.get(name);
}

/** What a thing is, in a few words, such as `steel field gate`. */
export function describeThing(thing: ThingRecord): string {
	return formOf(thing)?.describe(thing) ?? thing.class.replaceAll("_", " ");
}
