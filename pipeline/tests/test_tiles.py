import pytest

from cursus_pipeline.tiles import Tile, area_tiles, parse_tile


@pytest.mark.parametrize(
    ("os_name", "ea_name", "bounds"),
    [
        ("SU14SW", "SU1040", (410_000, 140_000, 415_000, 145_000)),
        # The corners of the area.
        ("ST83NE", "ST8535", (385_000, 135_000, 390_000, 140_000)),
        ("SU23NE", "SU2535", (425_000, 135_000, 430_000, 140_000)),
        ("ST85NE", "ST8555", (385_000, 155_000, 390_000, 160_000)),
        ("SU25NE", "SU2555", (425_000, 155_000, 430_000, 160_000)),
        # Either side of the boundary between 100 km squares.
        ("ST94SE", "ST9540", (395_000, 140_000, 400_000, 145_000)),
        ("SU04SW", "SU0040", (400_000, 140_000, 405_000, 145_000)),
        # Far corners of the grid.
        ("SV00SW", "SV0000", (0, 0, 5_000, 5_000)),
        ("TQ38SW", "TQ3080", (530_000, 180_000, 535_000, 185_000)),
        ("HP61SW", "HP6010", (460_000, 1_210_000, 465_000, 1_215_000)),
    ],
)
def test_names_and_bounds(os_name: str, ea_name: str, bounds: tuple[int, int, int, int]) -> None:
    tile = Tile(*bounds[:2])
    assert (tile.os_name, tile.ea_name, tile.bounds) == (os_name, ea_name, bounds)
    assert parse_tile(os_name) == parse_tile(ea_name) == tile


def test_area() -> None:
    tiles = area_tiles()
    assert len(tiles) == len(set(tiles)) == 45
    assert {tile.os_name[:2] for tile in tiles} == {"ST", "SU"}
    west, south, east, north = zip(*(tile.bounds for tile in tiles), strict=True)
    assert (min(west), min(south), max(east), max(north)) == (385_000, 135_000, 430_000, 160_000)
    assert all(parse_tile(t.os_name) == parse_tile(t.ea_name) == t for t in tiles)


def test_lower_case_name() -> None:
    assert parse_tile("SU14sw") == Tile(410_000, 140_000)


@pytest.mark.parametrize("name", ["", "SU14", "SU14XX", "SU1142", "SI14SW", "AA00SW", "ZZ00SW"])
def test_bad_name(name: str) -> None:
    with pytest.raises(ValueError, match=r"5 km tile name|outside the National Grid"):
        parse_tile(name)


def test_bad_corner() -> None:
    with pytest.raises(ValueError, match="not the corner"):
        Tile(410_001, 140_000)
