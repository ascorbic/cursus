import type { ThingRecord } from "../../data/vectors.ts";
import { scatter } from "../../streaming/scatter.ts";
import type { ShapeData } from "./shape.ts";

/** A box in the axes of a model, in metres: see `Shape`. */
export interface Block {
	x: readonly [from: number, to: number];
	y: readonly [from: number, to: number];
	z: readonly [from: number, to: number];
}

/** How one thing stands, apart from what its record says. */
export interface Stance {
	/** Degrees clockwise from north that x of its model points, whatever its record says. */
	bearing?: number;
	/** Degrees clockwise to turn it by, from the way that its record has it face. */
	turn?: number;
	/** Metres to raise it by. */
	up?: number;
	/** Metres that it leans for each metre up, along x and z of its model. */
	lean?: readonly [x: number, z: number];
	/** What its model is stretched by, upwards only. */
	stretch?: number;
}

/** `near` is the whole model. `far` is for where its small parts are too small to see. */
export type Level = "near" | "far";

/**
 * How things of some classes look and behave. Things whose models are equal are drawn together, so
 * a model should have only what changes its shape or its colours. Nothing here may import three.js, as what
 * needs no renderer reads it too.
 */
export interface ThingForm<Model = unknown> {
	classes: readonly string[];
	/** Metres to which things have their whole model, and to which they are drawn, at the high level of detail. */
	near: number;
	reach: number;
	/** What a thing's model is, as plain data. */
	model(thing: ThingRecord): Model;
	build(model: Model, level: Level): ShapeData;
	stance?(thing: ThingRecord): Stance;
	/** What of it stops a walker. Nothing if it has none. */
	blocks?(thing: ThingRecord): readonly Block[];
	/** What is pointed at. */
	outline(thing: ThingRecord): Block;
	/** What it is, in a few words, such as `steel field gate`. */
	describe(thing: ThingRecord): string;
	/** Which material draws it, if it is not the usual one: a name in `createThingMaterials`. */
	material?: string;
}

/** Checks a form against its own type of model, which the registry does not need to know. */
export function defineForm<Model>(form: ThingForm<Model>): ThingForm {
	return form as unknown as ThingForm;
}

/** A number from 0 to 1 that a thing always has. `salt` is for more than one. */
export function chance({ e, n }: Pick<ThingRecord, "e" | "n">, salt: number): number {
	return scatter(e, n, 700 + salt);
}

/** One of some choices, always the same for a thing. */
export function choose<T>(
	thing: Pick<ThingRecord, "e" | "n">,
	salt: number,
	from: readonly T[],
): T {
	return from[Math.min(from.length - 1, Math.floor(chance(thing, salt) * from.length))]!;
}

/** An attribute of a thing that is a number, or what to have without it. */
export function numberOf({ attrs }: ThingRecord, name: string, otherwise: number): number {
	const value = attrs[name];
	return typeof value === "number" ? value : otherwise;
}

/** An attribute of a thing that is a word, if it has it. */
export function wordOf({ attrs }: ThingRecord, name: string): string | undefined {
	const value = attrs[name];
	return typeof value === "string" ? value : undefined;
}

/** Degrees clockwise from north that x of its model points. One that nothing is known of has one of its own. */
export function facingOf(form: ThingForm, thing: ThingRecord): number {
	const { bearing, turn = 0 } = form.stance?.(thing) ?? {};
	if (bearing !== undefined) return bearing + turn;
	const own = thing.facing === null ? chance(thing, 99) * 360 : thing.facing / 10;
	return own + turn;
}
