/** How the wires of a line are held at a support, in metres from its top. As `power.py` in the pipeline has them. */
export interface PowerLayout {
	/** How far to the right of the support each is held, and how far below its top. */
	tips: readonly (readonly [across: number, below: number])[];
	/** Length of the insulators that hang from the tips, or less than 0 where they stand on them. */
	string: number;
	/** What a line of this sort is called. */
	name: string;
	/** Usual height of its supports. */
	height: number;
}

const both = (...arms: readonly (readonly [number, number])[]) =>
	arms.flatMap(([across, below]) => [[-across, below] as const, [across, below] as const]);

export const POWER_LAYOUTS = {
	"400": {
		tips: [[0, 0], ...both([5.6, 1.8], [6.2, 10.4], [5.8, 19.2])],
		string: 3.6,
		name: "400,000 volt",
		height: 41.6,
	},
	"132": {
		tips: [[0, 0], ...both([4.3, 3.7], [5.2, 7.8], [4.5, 11.7])],
		string: 1.6,
		name: "132,000 volt",
		height: 25.6,
	},
	"33x2": {
		tips: both([1.1, 0.25], [1.1, 1.55], [1.1, 2.85]),
		string: -0.3,
		name: "33,000 volt",
		height: 11.5,
	},
	"33": {
		tips: [
			[-1.25, 0.15],
			[0, 0.15],
			[1.25, 0.15],
		],
		string: -0.35,
		name: "33,000 volt",
		height: 10.5,
	},
	"11": {
		tips: [
			[-0.75, 0.2],
			[0, 0],
			[0.75, 0.2],
		],
		string: -0.2,
		name: "11,000 volt",
		height: 9.2,
	},
	"11x2wire": {
		tips: [
			[-0.6, 0.15],
			[0.6, 0.15],
		],
		string: -0.2,
		name: "11,000 volt",
		height: 9,
	},
	low: { tips: [[0, 0.35]], string: 0, name: "low voltage", height: 7.6 },
} as const satisfies Readonly<Record<string, PowerLayout>>;

export type PowerLayoutName = keyof typeof POWER_LAYOUTS;

export function layoutOf(name: string | undefined): PowerLayoutName | undefined {
	return name !== undefined && name in POWER_LAYOUTS ? (name as PowerLayoutName) : undefined;
}
