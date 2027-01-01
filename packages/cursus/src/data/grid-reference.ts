const LETTERS = "ABCDEFGHJKLMNOPQRSTUVWXYZ";

/**
 * British National Grid reference of a position, such as `SU 12250 42190`.
 * `digits` is the number of digits per axis; 5 gives 1 m squares. As is usual
 * for grid references, positions are truncated to the square that holds them.
 */
export function gridReference(easting: number, northing: number, digits = 5): string | undefined {
	const e = Math.floor(easting / 100_000);
	const n = Math.floor(northing / 100_000);
	if (!(e >= 0 && e < 7 && n >= 0 && n < 13)) return undefined;
	const first = (3 - Math.floor(n / 5)) * 5 + Math.floor(e / 5) + 2;
	const second = (4 - (n % 5)) * 5 + (e % 5);
	const unit = 10 ** (5 - digits);
	const part = (value: number) =>
		String(Math.floor((value % 100_000) / unit)).padStart(digits, "0");
	return `${LETTERS[first]}${LETTERS[second]} ${part(easting)} ${part(northing)}`;
}
