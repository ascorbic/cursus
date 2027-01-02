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

/**
 * The things that are worth showing, by class. To add one, put it here. Each is small, as many of them
 * are on paths that they must not hide.
 */
const MARKS: Readonly<Record<string, Mark>> = {
	gate: { until: 1.5, draw: (brush) => barred(brush, 3.2) },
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
