"""Conversion between longitude and latitude and British National Grid (EPSG:27700).

This is the only place in the pipeline that converts coordinates. Everywhere else the libraries
that could are banned by the linter, because they have no way to insist on accuracy: without the
Ordnance Survey's OSTN15 grid they quietly use an approximation that is about 0.9 m out here.

The grid is part of this package, so nothing is fetched. The transformation is spelled out as a
PROJ pipeline that names the grid file, not chosen by PROJ from a list, so there is no
approximation for it to fall back on: if the grid is missing or a point is outside it, it fails.
"""

import math
from collections.abc import Sequence
from functools import cache
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from cursus_pipeline.errors import CursusError
from cursus_pipeline.store import hash_file

if TYPE_CHECKING:
    from pyproj import Transformer

GRID = Path(__file__).parent / "grids" / "uk_os_OSTN15_NTv2_OSGBtoETRS.tif"
GRID_SHA256 = "5d6ed64d2119952c4c559fa1fccbc594b6520fc3ec3ef2fc10be13202c4384fa"


class ConversionError(CursusError):
    """Coordinates could not be converted accurately, so they were not converted at all."""


def to_national_grid(
    *, longitudes: Sequence[float], latitudes: Sequence[float]
) -> tuple[list[float], list[float]]:
    """Eastings and northings in metres, from ETRS89 longitudes and latitudes in degrees.

    WGS84 positions, such as OpenStreetMap's, are taken to be ETRS89, as is usual in Britain.
    """
    return _convert(longitudes, latitudes, "FORWARD")


def to_degrees(
    *, eastings: Sequence[float], northings: Sequence[float]
) -> tuple[list[float], list[float]]:
    """ETRS89 longitudes and latitudes in degrees, from eastings and northings in metres."""
    return _convert(eastings, northings, "INVERSE")


def to_utm30(
    *, eastings: Sequence[float], northings: Sequence[float]
) -> tuple[list[float], list[float]]:
    """Positions in UTM zone 30N (EPSG:32630), which satellite images are in, from eastings and
    northings. As with degrees, WGS84 is taken to be ETRS89."""
    longitudes, latitudes = to_degrees(eastings=eastings, northings=northings)
    found = _utm30().transform(longitudes, latitudes, errcheck=True)
    return list(found[0]), list(found[1])


@cache
def grid_definition() -> dict[str, Any]:
    """EPSG:27700 as PROJJSON, which GeoParquet files have to carry."""
    from pyproj import CRS

    definition: dict[str, Any] = CRS.from_epsg(27700).to_json_dict()
    return definition


def _convert(
    xs: Sequence[float], ys: Sequence[float], direction: Literal["FORWARD", "INVERSE"]
) -> tuple[list[float], list[float]]:
    from pyproj.exceptions import ProjError

    if len(xs) != len(ys):
        raise ConversionError(f"{len(xs)} coordinates on one axis and {len(ys)} on the other")
    # PROJ passes NaN through without complaint.
    if not all(map(math.isfinite, (*xs, *ys))):
        raise ConversionError("a coordinate is not a finite number")
    try:
        # With errcheck, a point outside the grid is an error and not an infinity.
        converted = _transformer(GRID).transform(
            list(xs), list(ys), direction=direction, errcheck=True
        )
    except ProjError as error:
        raise ConversionError(f"the OSTN15 conversion failed: {error}") from error
    return list(converted[0]), list(converted[1])


@cache
def _utm30() -> "Transformer":
    """Only a projection: both sides are on the same datum."""
    from pyproj import Transformer

    return Transformer.from_pipeline(
        "+proj=pipeline +step +proj=unitconvert +xy_in=deg +xy_out=rad "
        "+step +proj=utm +zone=30 +ellps=GRS80"
    )


@cache
def _transformer(grid: Path) -> "Transformer":
    from pyproj import Transformer
    from pyproj.exceptions import ProjError

    if not grid.is_file():
        raise ConversionError(f"the OSTN15 grid is missing: {grid}")
    if (digest := hash_file(grid)) != GRID_SHA256:
        raise ConversionError(f"{grid} is not the expected OSTN15 grid: its sha256 is {digest}")
    try:
        # Do not put an @ before the grid's path: PROJ would then treat it as optional.
        return Transformer.from_pipeline(
            "+proj=pipeline "
            "+step +proj=unitconvert +xy_in=deg +xy_out=rad "
            f'+step +inv +proj=hgridshift +grids="{grid}" '
            "+step +proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 "
            "+x_0=400000 +y_0=-100000 +ellps=airy"
        )
    except ProjError as error:
        raise ConversionError(f"the OSTN15 grid could not be used: {error}") from error
