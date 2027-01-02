import type { Brush } from "./paint.ts";
import * as style from "./style.ts";

/** A single thing that the map shows, where it is, in metres from the lattice's first sample. */
export interface MapThing {
	class: string;
	x: number;
	y: number;
	/** Radians anticlockwise from east of the way that it faces, or of the line that it is along. */
	turn: number;
	/** What sort of its class it is, if the world says. */
	variant?: string;
}

interface Mark {
	/** Widest scale at which it is drawn, in metres to a pixel. */
	until: number;
	/** Draws it around the origin, in pixels, with y up and x along `turn`. */
	draw: (brush: Brush, variant: string | undefined, scale: number) => void;
}

/** Posts at both ends of a bar. */
function barred(brush: Brush, half: number): void {
	brush.strokeStyle = brush.fillStyle = style.THING;
	brush.lineWidth = 1.1;
	brush.beginPath();
	brush.moveTo(-half, 0);
	brush.lineTo(half, 0);
	brush.stroke();
	brush.fillRect(-half - 0.8, -1.6, 1.6, 3.2);
	brush.fillRect(half - 0.8, -1.6, 1.6, 3.2);
}

/** A mast, with the waves that come from it. */
function aerial(brush: Brush): void {
	brush.strokeStyle = brush.fillStyle = style.THING;
	brush.lineWidth = 1;
	brush.beginPath();
	brush.moveTo(-2.2, -4);
	brush.lineTo(0, 3.4);
	brush.lineTo(2.2, -4);
	brush.stroke();
	for (const side of [0, Math.PI]) {
		brush.beginPath();
		brush.arc(0, 3.4, 3.2, side - 0.7, side + 0.7);
		brush.stroke();
	}
	brush.beginPath();
	brush.arc(0, 3.4, 0.9, 0, 2 * Math.PI);
	brush.fill();
}

/** A hulk: a large one with its turret, or only the hull of a small one. */
function hull(brush: Brush, half: number, armed: boolean): void {
	brush.fillStyle = brush.strokeStyle = style.THING;
	brush.fillRect(-half, -half * 0.55, half * 2, half * 1.1);
	if (!armed) return;
	brush.lineWidth = 1;
	brush.beginPath();
	brush.moveTo(0, 0);
	brush.lineTo(half * 2, 0);
	brush.stroke();
	brush.fillStyle = style.PAPER;
	brush.beginPath();
	brush.arc(0, 0, half * 0.34, 0, 2 * Math.PI);
	brush.fill();
}

/** A red pennant on its pole. */
function flag(brush: Brush): void {
	brush.strokeStyle = style.THING;
	brush.fillStyle = style.WARNING;
	brush.lineWidth = 1;
	brush.beginPath();
	brush.moveTo(0, 0);
	brush.lineTo(0, 9);
	brush.stroke();
	brush.beginPath();
	brush.moveTo(0.4, 9);
	brush.lineTo(6.5, 6.7);
	brush.lineTo(0.4, 4.4);
	brush.fill();
}

function hexagon(brush: Brush): void {
	brush.fillStyle = style.THING;
	brush.beginPath();
	for (let k = 0; k < 6; k++) {
		brush.lineTo(Math.cos((k * Math.PI) / 3) * 2.7, Math.sin((k * Math.PI) / 3) * 2.7);
	}
	brush.fill();
}

/**
 * The things that are worth showing, by class. To add one, put it here. Each is small, as many of them
 * are on paths that they must not hide.
 */
const MARKS: Readonly<Record<string, Mark>> = {
	mast: { until: 6, draw: aerial },
	tower: { until: 6, draw: aerial },
	gate: { until: 1.5, draw: (brush) => barred(brush, 3.2) },
	kissing_gate: { until: 1.5, draw: (brush) => barred(brush, 2.2) },
	lift_gate: { until: 1.5, draw: (brush) => barred(brush, 4) },
	/** Two posts with a step between them. */
	stile: {
		until: 1.5,
		draw(brush) {
			brush.fillStyle = style.THING;
			brush.fillRect(-2.4, -1.8, 1.4, 3.6);
			brush.fillRect(1, -1.8, 1.4, 3.6);
			brush.fillRect(-1, -0.5, 2, 1);
		},
	},
	guidepost: {
		until: 1.5,
		draw(brush) {
			brush.fillStyle = style.THING;
			brush.beginPath();
			brush.arc(0, 0, 1.9, 0, 2 * Math.PI);
			brush.fill();
		},
	},
	hulk: {
		until: 5.7,
		draw(brush, variant, scale) {
			// They lie in groups, which from further off would be one blot.
			if (scale > 1.5) hull(brush, 1, false);
			else hull(brush, variant === "large" ? 3.1 : 2.3, variant === "large");
		},
	},
	bunker: { until: 2.9, draw: hexagon },
	flagpole: {
		until: 11.5,
		draw: (brush, variant) => {
			if (variant === "warning") flag(brush);
		},
	},
};

/** Draws things over everything else. The brush is in metres, with north up. */
export function paintThings(brush: Brush, things: Iterable<MapThing>, scale: number): void {
	for (const { class: name, x, y, turn, variant } of things) {
		const mark = MARKS[name];
		if (!mark || scale > mark.until) continue;
		brush.save();
		brush.translate(x, y);
		brush.rotate(turn);
		brush.scale(scale, scale);
		mark.draw(brush, variant, scale);
		brush.restore();
	}
}
