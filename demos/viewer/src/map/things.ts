import type { Brush } from "./paint.ts";
import * as style from "./style.ts";

/** A single thing that the map shows, where it is, in metres from the lattice's first sample. */
export interface MapThing {
	class: string;
	x: number;
	y: number;
	/** Radians anticlockwise from east of the way that it faces, or of the line that it is along. */
	turn: number;
}

interface Mark {
	/** Widest scale at which it is drawn, in metres to a pixel. */
	until: number;
	/** Draws it around the origin, in pixels, with y up and x along `turn`. */
	draw: (brush: Brush) => void;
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
};

/** Draws things over everything else. The brush is in metres, with north up. */
export function paintThings(brush: Brush, things: Iterable<MapThing>, scale: number): void {
	for (const { class: name, x, y, turn } of things) {
		const mark = MARKS[name];
		if (!mark || scale > mark.until) continue;
		brush.save();
		brush.translate(x, y);
		brush.rotate(turn);
		brush.scale(scale, scale);
		mark.draw(brush);
		brush.restore();
	}
}
