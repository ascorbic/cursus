import type { World } from "@ascorbic/cursus/data";

/** On the Avenue, about 110 m north-east of the stones, looking along its line at them. */
const STONEHENGE = { easting: 412324.5, northing: 142271.5, bearing: 230 };

/**
 * Where to start when the page's address does not say, and which way to face:
 * before Stonehenge if this world covers it, otherwise in the middle of the
 * published tiles. `undefined` if there are no tiles.
 */
export function startingPlace(
	world: World,
): { easting: number; northing: number; bearing?: number } | undefined {
	const { grid } = world;
	const x = grid.tileAt(0, grid.toI(STONEHENGE.easting));
	const y = grid.tileAt(0, grid.toJ(STONEHENGE.northing));
	if (world.tileHash(0, x, y) !== undefined) return { ...STONEHENGE };
	const bounds = world.bounds();
	return (
		bounds && {
			easting: (bounds.minE + bounds.maxE) / 2,
			northing: (bounds.minN + bounds.maxN) / 2,
		}
	);
}
