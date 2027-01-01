"""The 5 km tile grid, in British National Grid (EPSG:27700). Pure functions, no I/O."""

import re
from dataclasses import dataclass

TILE_SIZE = 5_000
SQUARE_SIZE = 100_000

AREA_EAST = (385_000, 430_000)
AREA_NORTH = (135_000, 160_000)

# The National Grid leaves out the letter I.
_LETTERS = "ABCDEFGHJKLMNOPQRSTUVWXYZ"
_QUADRANTS = {"SW": (0, 0), "SE": (1, 0), "NW": (0, 1), "NE": (1, 1)}


@dataclass(frozen=True, order=True)
class Tile:
    """A 5 km tile, identified by its south-west corner in metres."""

    easting: int
    northing: int

    def __post_init__(self) -> None:
        if self.easting % TILE_SIZE or self.northing % TILE_SIZE:
            raise ValueError(f"{self.easting}, {self.northing} is not the corner of a 5 km tile")
        if not (0 <= self.easting < 700_000 and 0 <= self.northing < 1_300_000):
            raise ValueError(f"{self.easting}, {self.northing} is outside the National Grid")

    @property
    def bounds(self) -> tuple[int, int, int, int]:
        """West, south, east and north edges in metres."""
        return (
            self.easting,
            self.northing,
            self.easting + TILE_SIZE,
            self.northing + TILE_SIZE,
        )

    @property
    def os_name(self) -> str:
        """Ordnance Survey name, for example `SU14SW`."""
        east, north = self.easting % SQUARE_SIZE, self.northing % SQUARE_SIZE
        half = (east % 10_000 // TILE_SIZE, north % 10_000 // TILE_SIZE)
        quadrant = next(name for name, offset in _QUADRANTS.items() if offset == half)
        return f"{self._square}{east // 10_000}{north // 10_000}{quadrant}"

    @property
    def ea_name(self) -> str:
        """Environment Agency name, for example `SU1040`: the corner in km within the square."""
        east, north = self.easting % SQUARE_SIZE, self.northing % SQUARE_SIZE
        return f"{self._square}{east // 1000:02}{north // 1000:02}"

    @property
    def _square(self) -> str:
        """Letters of the 100 km square."""
        east, row = self.easting // SQUARE_SIZE, 19 - self.northing // SQUARE_SIZE
        first = row // 5 * 5 + (east + 10) // 5
        second = row % 5 * 5 + east % 5
        return _LETTERS[first] + _LETTERS[second]


def parse_tile(name: str) -> Tile:
    """Read a tile name in either the Ordnance Survey or the Environment Agency form."""
    text = name.strip().upper()
    if match := re.fullmatch(r"([A-HJ-Z]{2})(\d)(\d)(SW|SE|NW|NE)", text):
        square, east, north, quadrant = match.groups()
        half_east, half_north = _QUADRANTS[quadrant]
        offset = (
            int(east) * 10_000 + half_east * TILE_SIZE,
            int(north) * 10_000 + half_north * TILE_SIZE,
        )
    elif match := re.fullmatch(r"([A-HJ-Z]{2})(\d[05])(\d[05])", text):
        square, east, north = match.groups()
        offset = (int(east) * 1000, int(north) * 1000)
    else:
        raise ValueError(f"{name!r} is not a 5 km tile name such as SU14SW or SU1040")
    first, second = (_LETTERS.index(letter) for letter in square)
    square_east = (first % 5 - 2) * 5 + second % 5
    square_north = 19 - first // 5 * 5 - second // 5
    try:
        return Tile(square_east * SQUARE_SIZE + offset[0], square_north * SQUARE_SIZE + offset[1])
    except ValueError as error:
        raise ValueError(f"{name!r} is outside the National Grid") from error


def area_tiles() -> list[Tile]:
    """The 45 tiles of the area of interest, west to east and then south to north."""
    return [
        Tile(easting, northing)
        for northing in range(*AREA_NORTH, TILE_SIZE)
        for easting in range(*AREA_EAST, TILE_SIZE)
    ]
