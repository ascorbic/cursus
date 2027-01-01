import csv
import math
from pathlib import Path

import pytest
from pyproj import Transformer

from cursus_pipeline import osgb
from cursus_pipeline.osgb import ConversionError, to_degrees, to_national_grid

# The Ordnance Survey's own test points, as published with the grid in OSTN15-NTv2.zip.
POINTS = Path(__file__).parent / "ostn15"
# The worst of them differs by 8 mm, and the best approximation by 120 mm.
TOLERANCE = 0.01
STONEHENGE = (-1.8262, 51.1789)


def points(name: str) -> tuple[list[float], list[float]]:
    with (POINTS / f"OSTN15_Test{name}.txt").open() as stream:
        rows = [row for row in csv.reader(stream) if row][1:]
    assert len(rows) == 40
    return [float(row[1]) for row in rows], [float(row[2]) for row in rows]


def distances(
    one: tuple[list[float], list[float]], other: tuple[list[float], list[float]]
) -> list[float]:
    return [
        math.dist(a, b)
        for a, b in zip(zip(*one, strict=True), zip(*other, strict=True), strict=True)
    ]


def test_published_points_to_national_grid() -> None:
    latitudes, longitudes = points("Input_ETRStoOSGB")
    converted = to_national_grid(longitudes=longitudes, latitudes=latitudes)
    assert max(distances(converted, points("Output_ETRStoOSGB"))) < TOLERANCE


def test_published_points_to_degrees() -> None:
    eastings, northings = points("Input_OSGBtoETRS")
    latitudes, longitudes = points("Output_OSGBtoETRS")
    converted = to_degrees(eastings=eastings, northings=northings)
    assert max(distances(converted, (longitudes, latitudes))) < TOLERANCE / 60_000


def test_published_points_tell_the_approximation_apart() -> None:
    """PROJ's own choice, with no grid, fails every one of the points that we pass."""
    latitudes, longitudes = points("Input_ETRStoOSGB")
    fallback = Transformer.from_crs("EPSG:4326", "EPSG:27700", always_xy=True)
    eastings, northings = fallback.transform(longitudes, latitudes)
    errors = distances((list(eastings), list(northings)), points("Output_ETRStoOSGB"))
    assert min(errors) > 10 * TOLERANCE


@pytest.fixture
def grid(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    path = tmp_path / "grid.tif"
    monkeypatch.setattr(osgb, "GRID", path)
    return path


def convert() -> tuple[list[float], list[float]]:
    return to_national_grid(longitudes=[STONEHENGE[0]], latitudes=[STONEHENGE[1]])


def test_without_the_grid_it_fails_where_proj_would_approximate(grid: Path) -> None:
    fallback = Transformer.from_crs("EPSG:4326", "EPSG:27700", always_xy=True)
    assert all(map(math.isfinite, fallback.transform(*STONEHENGE))), "PROJ gives no warning"
    with pytest.raises(ConversionError, match="grid is missing"):
        convert()
    with pytest.raises(ConversionError, match="grid is missing"):
        to_degrees(eastings=[410_000], northings=[140_000])


def test_a_different_grid_is_refused(grid: Path) -> None:
    grid.write_bytes(b"not the grid")
    with pytest.raises(ConversionError, match="not the expected OSTN15 grid"):
        convert()


def test_proj_itself_cannot_do_without_the_grid(
    grid: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Even if the checks before it were to pass."""
    grid.write_bytes(b"not the grid")
    monkeypatch.setattr(osgb, "hash_file", lambda _: osgb.GRID_SHA256)
    with pytest.raises(ConversionError, match="could not be used"):
        convert()


def test_grid_may_be_below_a_directory_with_spaces(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    path = tmp_path / "my checkout" / "grid.tif"
    path.parent.mkdir()
    path.write_bytes(osgb.GRID.read_bytes())
    expected = convert()
    monkeypatch.setattr(osgb, "GRID", path)
    assert convert() == expected


@pytest.mark.parametrize(
    ("longitude", "latitude"),
    [(10.0, 40.0), (STONEHENGE[1], STONEHENGE[0]), (math.nan, 51.0), (-1.8, math.inf)],
)
def test_bad_positions_are_refused(longitude: float, latitude: float) -> None:
    with pytest.raises(ConversionError):
        to_national_grid(longitudes=[STONEHENGE[0], longitude], latitudes=[51.0, latitude])


def test_axes_must_match() -> None:
    with pytest.raises(ConversionError, match="1 coordinates on one axis and 2"):
        to_national_grid(longitudes=[1.0], latitudes=[1.0, 2.0])
