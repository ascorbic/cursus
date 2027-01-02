// Where you are on the map: an arrow, which points up when it is not turned, and the field of the
// view as a wedge. In CSS pixels from the middle of it.

export const ARROW = "M0 -10 L6.6 7.4 Q0 3.6 -6.6 7.4 Z";
export const ARROW_COLOUR = "#1f5fbf";
/** How far the wedge reaches. */
export const WEDGE = 64;

/** The wedge as a path, for a view that is some radians wide. */
export function wedgePath(field: number, reach = WEDGE): string {
	const half = Math.min(field / 2, 1.4);
	const x = (Math.sin(half) * reach).toFixed(1);
	const y = (-Math.cos(half) * reach).toFixed(1);
	return `M0 0 L-${x} ${y} A${reach} ${reach} 0 0 1 ${x} ${y} Z`;
}
