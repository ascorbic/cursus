import type { Brush, Canvas } from "./paint.ts";
import type { SymbolKind } from "./labels.ts";
import * as style from "./style.ts";
import type { TextKind, TextStyle } from "./style.ts";

/** A picture of some text or a symbol, drawn once, and its size in CSS pixels. */
export interface Sprite {
	canvas: Canvas;
	width: number;
	height: number;
}

const HALO_WIDTH = 2.6;
const MOST = 800;

/** Draws names and symbols once each, at the real pixels of the screen. */
export class Sprites {
	readonly #made = new Map<string, Sprite>();
	readonly #sizes = new Map<string, { width: number; height: number }>();
	readonly #ruler = new OffscreenCanvas(1, 1).getContext("2d")!;

	/** Size of some text without its halo. */
	measure = (text: string, kind: TextKind): { width: number; height: number } => {
		const key = `${kind}|${text}`;
		let size = this.#sizes.get(key);
		if (!size) {
			const look: TextStyle = style.TEXT[kind];
			this.#write(this.#ruler, look);
			const width = this.#ruler.measureText(text).width;
			size = look.box
				? { width: width + 8, height: look.size + 4.5 }
				: { width, height: look.size * 1.1 };
			this.#sizes.set(key, size);
		}
		return size;
	};

	text(text: string, kind: TextKind, ratio: number): Sprite {
		return this.#make(`${ratio}|${kind}|${text}`, () => {
			const look: TextStyle = style.TEXT[kind];
			const { width, height } = this.measure(text, kind);
			const pad = look.box ? 1 : HALO_WIDTH;
			return this.#draw(width + pad * 2, height + pad * 2, ratio, (brush, w, h) => {
				this.#write(brush, look);
				brush.textAlign = "left";
				brush.textBaseline = "alphabetic";
				if (look.box) {
					brush.fillStyle = look.box;
					brush.strokeStyle = style.HALO;
					brush.lineWidth = 1;
					brush.beginPath();
					brush.roundRect(0.5, 0.5, w - 1, h - 1, 3);
					brush.fill();
					brush.stroke();
				}
				// By the height of a capital, which is what looks centred.
				const capital = brush.measureText("H").actualBoundingBoxAscent;
				const x = look.box ? pad + 4 : pad;
				const y = Math.round(((h + capital) / 2) * ratio) / ratio;
				if (!look.box) {
					brush.strokeStyle = style.HALO;
					brush.lineWidth = HALO_WIDTH;
					brush.lineJoin = "round";
					brush.strokeText(text, x, y);
				}
				brush.fillStyle = look.colour;
				brush.fillText(text, x, y);
			});
		});
	}

	symbol(kind: SymbolKind, ratio: number): Sprite {
		return this.#make(`${ratio}|symbol|${kind}`, () =>
			this.#draw(18, 18, ratio, (brush) => {
				brush.translate(9, 9);
				SYMBOLS[kind](brush);
			}),
		);
	}

	#make(key: string, make: () => Sprite): Sprite {
		let sprite = this.#made.get(key);
		if (!sprite) {
			if (this.#made.size >= MOST) this.#made.clear();
			sprite = make();
			this.#made.set(key, sprite);
		}
		return sprite;
	}

	#draw(
		width: number,
		height: number,
		ratio: number,
		draw: (brush: Brush, width: number, height: number) => void,
	): Sprite {
		const canvas = new OffscreenCanvas(Math.ceil(width * ratio), Math.ceil(height * ratio));
		const brush = canvas.getContext("2d")!;
		brush.scale(ratio, ratio);
		const size = { width: canvas.width / ratio, height: canvas.height / ratio };
		draw(brush, size.width, size.height);
		return { canvas, ...size };
	}

	#write(brush: Brush, look: TextStyle): void {
		brush.font = look.font;
		brush.letterSpacing = `${look.spacing ?? 0}px`;
	}
}

/** Each is drawn around the middle of a square of 18 pixels. */
const SYMBOLS: Readonly<Record<SymbolKind, (brush: Brush) => void>> = {
	/** A cross on a disc. */
	church(brush) {
		disc(brush, style.CHURCH);
		brush.fillStyle = "#fff";
		brush.fillRect(-0.9, -4, 1.8, 8);
		brush.fillRect(-2.9, -2.1, 5.8, 1.8);
	},
	/** A mug of beer. */
	pub(brush) {
		disc(brush, "#8a5a1c");
		brush.fillStyle = "#ffe9b8";
		brush.fillRect(-3, -2, 4.4, 5.4);
		brush.fillStyle = "#fff";
		brush.beginPath();
		brush.roundRect(-3.5, -3.8, 5.4, 2.4, 1.2);
		brush.fill();
		brush.strokeStyle = "#ffe9b8";
		brush.lineWidth = 1.1;
		brush.beginPath();
		brush.arc(1.6, 0.9, 1.7, -1.4, 1.4);
		brush.stroke();
	},
	/** Two uprights and a lintel. */
	stones(brush) {
		disc(brush, "#7a4318");
		brush.fillStyle = "#fff6e2";
		brush.fillRect(-3.4, -1.3, 2.2, 5);
		brush.fillRect(1.2, -1.3, 2.2, 5);
		brush.fillRect(-4.2, -3.7, 8.4, 2);
	},
};

function disc(brush: Brush, colour: string): void {
	brush.fillStyle = colour;
	brush.strokeStyle = style.HALO;
	brush.lineWidth = 1.3;
	brush.beginPath();
	brush.arc(0, 0, 7, 0, 2 * Math.PI);
	brush.fill();
	brush.stroke();
}
