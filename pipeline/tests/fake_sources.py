"""Stand-ins for the data services, which answer from trimmed copies of their real responses."""

import copy
import hashlib
import io
import json
import re
import struct
import zipfile
from collections.abc import Callable, Mapping
from functools import cache
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs

import httpx
import numpy as np
from extracts import Published, boundary, plain
from mosaics import mosaic
from numpy.typing import NDArray
from rasterio.windows import Window
from species_file import species_file, wood

from cursus_pipeline import historic_england, species_map
from cursus_pipeline.sentinel2 import Part
from cursus_pipeline.tiles import parse_tile

FIXTURES = Path(__file__).parent / "fixtures"
WFS = {
    "priority-habitat-inventory-england": "priority-habitats",
    "living-england-2022-23": "living-england",
    "crop-map-of-england-2025": "crop-map",
    "national-trees-outside-woodland-map-v2": "trees-outside-woodland",
}
# What the services really send for a layer that has nothing in the box.
EMPTY_WFS = {
    "type": "FeatureCollection",
    "features": [],
    "totalFeatures": 0,
    "numberMatched": 0,
    "numberReturned": 0,
    "timeStamp": "2027-01-01T11:13:36.726Z",
    "crs": None,
}
WFS_EXCEPTION = (
    '<?xml version="1.0" encoding="UTF-8"?><ows:ExceptionReport '
    'xmlns:ows="http://www.opengis.net/ows/1.1" version="2.0.0">\n'
    '<ows:Exception exceptionCode="InvalidParameterValue" locator="typeName">\n'
    "<ows:ExceptionText>Feature type :x unknown</ows:ExceptionText>\n"
    "</ows:Exception>\n</ows:ExceptionReport>\n"
)
OVERPASS_ERROR = (
    '<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml">\n'
    "<head><title>OSM3S Response</title></head>\n<body>\n"
    '<p><strong style="color:#FF0000">Error</strong>: {} </p>\n</body>\n</html>\n'
)
PROJECTION = b'PROJCS["British_National_Grid",GEOGCS["GCS_OSGB_1936"]]'
SU = (400_000.0, 100_000.0, 500_000.0, 200_000.0)
SHAPES = {
    "Building": 5,
    "Road": 3,
    "SurfaceWater_Area": 5,
    "SurfaceWater_Line": 3,
    "Woodland": 5,
}


def load(name: str) -> Any:  # noqa: ANN401
    return json.loads((FIXTURES / f"{name}.json").read_text())


def openmap_zip(
    square: str = "SU",
    shapes: dict[str, int] = SHAPES,
    bounds: tuple[float, float, float, float] = SU,
    projection: bytes = PROJECTION,
) -> bytes:
    """Shapefiles with real headers and no shapes, laid out as in the real ZIPs."""
    buffer = io.BytesIO()
    folder = f"OS OpenMap Local (ESRI Shape File) {square}"
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(f"{folder}/readme.txt", "x")
        for layer, kind in shapes.items():
            header = struct.pack(">7i", 9994, 0, 0, 0, 0, 0, 50)
            header += struct.pack("<2i8d", 1000, kind, *bounds, 0, 0, 0, 0)
            for end, content in (
                ("shp", header),
                ("shx", header),
                ("dbf", b"x"),
                ("prj", projection),
            ):
                archive.writestr(f"{folder}/data/{square}_{layer}.{end}", content)
    return buffer.getvalue()


def terrain50_tile(
    corner: tuple[int, int], metres: Callable[[NDArray[np.float64], NDArray[np.float64]], Any]
) -> bytes:
    """One 10 km tile of OS Terrain 50, given the height at some eastings and northings."""
    west, south = corner
    at = np.arange(200) * 50 + 25.0
    grid = np.broadcast_to(metres(*np.meshgrid(west + at, south + at)), (200, 200))
    lines = ["ncols 200", "nrows 200", f"xllcorner {west}", f"yllcorner {south}", "cellsize 50"]
    lines += [" ".join(f"{each:.1f}" for each in row) for row in grid[::-1]]
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("X.asc", "\r\n".join(lines) + "\r\n")
        archive.writestr("X.gml", "<x/>")
    return buffer.getvalue()


def terrain50_zip(tiles: dict[str, bytes]) -> bytes:
    """The product as it is laid out, given its tiles by names such as SU14."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, content in tiles.items():
            lower = name.lower()
            archive.writestr(f"data/{lower[:2]}/{lower}_OST50GRID_20260529.zip", content)
        archive.writestr("licence.txt", "x")
    return buffer.getvalue()


@cache
def turf(band: int, parts: tuple[Part, ...], block: int) -> bytes:
    """A satellite mosaic with nothing bare in it."""
    return mosaic(band, parts, lambda _: None, block)


@cache
def beeches(species: int = 2) -> bytes:
    """The species map, as far as it is asked for, with a wood in the middle of SU14SW."""
    around = species_map.window_of(parse_tile("SU14SW"))
    block = Window(around.col_off + 250, around.row_off + 250, 20, 20)
    return b"".join(species_file(wood(block, species, 70)))


def heritage() -> dict[str, list[dict[str, Any]]]:
    """Invented features for each of Historic England's layers, by the layer's address."""
    square = [[412_000, 142_000], [412_030, 142_000], [412_030, 142_030], [412_000, 142_000]]
    found = {}
    for layer in historic_england.LAYERS:
        point = layer is historic_england.LISTED
        geometry = (
            {"type": "MultiPoint", "coordinates": [[412_010, 142_010]]}
            if point
            else {"type": "Polygon", "coordinates": [square]}
        )
        properties = {
            **dict.fromkeys(layer.schema.properties, "Invented"),
            layer.schema.classes: "Invented",
        }
        found[f"/{layer.service}/FeatureServer/{layer.number}"] = [
            {"type": "Feature", "id": number, "geometry": geometry, "properties": properties}
            for number in range(1, 1 if layer.product == "battlefields" else 4)
        ]
    return found


class FakeSources:
    """Every service behind one transport.

    `bodies` can be edited to change what a service holds. `change` edits an answer on its way
    out, and `failures` are given instead of the next answers.
    """

    def __init__(self) -> None:
        self.bodies = {
            name: load(name)
            for name in (*WFS.values(), "forest-inventory", "forest-inventory-layer")
        }
        self.heritage = heritage()
        self.openstreetmap = load("openstreetmap")
        # What Overpass says of its slots. These requests are only counted.
        self.slots = "Rate limit: 2\n2 slots available now.\n"
        self.slot_requests = 0
        self.extract = Published(plain(), boundary())
        self.product = load("openmap-product")
        self.downloads = load("openmap-downloads")
        self.set_zip(openmap_zip())
        flat = terrain50_tile((410_000, 140_000), lambda e, _: 100 + 0 * e)
        self.terrain50 = terrain50_zip({"SU14": flat})
        self.terrain50_release = "2026-07"
        self.mosaic_parts = [Part(row, column) for row in (2, 3) for column in (7, 8)]
        # The side of the blocks in the satellite mosaics, which differs from year to year.
        self.mosaic_block = 1024
        self.mosaic_tag = '"1"'
        self.species = beeches()
        self.requests: list[httpx.Request] = []
        self.failures: list[httpx.Response | Exception] = []
        self.change: Callable[[dict[str, Any]], object] = lambda _: None
        # The most features a service sends, whatever it is asked for.
        self.cap = 300_000
        # Hosts that are down.
        self.down: set[str] = set()

    def set_zip(self, content: bytes) -> None:
        self.zip = content
        self.downloads[0]["size"] = len(content)
        self.downloads[0]["md5"] = hashlib.md5(content).hexdigest()

    @property
    def urls(self) -> list[httpx.URL]:
        return [request.url for request in self.requests]

    def __call__(self, request: httpx.Request) -> httpx.Response:
        request.read()
        if request.url.path == "/api/status":
            self.slot_requests += 1
            return httpx.Response(200, text=self.slots)
        self.requests.append(request)
        if request.url.host in self.down:
            return httpx.Response(403)
        if self.failures:
            failure = self.failures.pop(0)
            if isinstance(failure, Exception):
                raise failure
            return failure
        match request.url.host:
            case "environment.data.gov.uk" if request.url.path.startswith("/api/datasets/"):
                return httpx.Response(302, headers={"location": "https://blob.test/map?sig=secret"})
            case "environment.data.gov.uk":
                return self._answer(self.wfs(request.url))
            case "services-eu1.arcgis.com":
                return self._answer(self._historic_england(request.url))
            case "services2.arcgis.com":
                return self._answer(self._arcgis(request.url))
            case "overpass-api.de":
                assert parse_qs(request.content.decode())["data"]
                return self._answer(copy.deepcopy(self.openstreetmap))
            case "download.geofabrik.de":
                return self._extract(request.url)
            case "api.os.uk":
                if "/Terrain50" in request.url.path:
                    return self._terrain50(request.url)
                return self._openmap(request.url)
            case "data.source.coop":
                return self._mosaic(request)
            case "blob.test" if request.url.path == "/map":
                first, last = map(int, request.headers["range"].removeprefix("bytes=").split("-"))
                # The start and the rows of our area, which in the real file are far apart.
                at = first if first == 0 else species_map.START_BYTES
                headers = {
                    "content-range": f"bytes {first}-{last}/{species_map.SIZE}",
                    "etag": '"1"',
                    "x-ms-copy-source": "https://blob.test/other?sig=secret",
                }
                content = self.species[at : at + last - first + 1]
                return httpx.Response(206, content=content, headers=headers)
            case "blob.test":
                terrain = request.url.path == "/terrain50.zip"
                return httpx.Response(200, content=self.terrain50 if terrain else self.zip)
        raise AssertionError(f"unexpected request to {request.url}")

    def _mosaic(self, request: httpx.Request) -> httpx.Response:
        """Part of a file, as the server sends it."""
        band = 0 if request.url.path.endswith("B04.tif") else 1
        whole = turf(band, tuple(self.mosaic_parts), self.mosaic_block)
        first, last = map(int, request.headers["range"].removeprefix("bytes=").split("-"))
        content = whole[first : last + 1].ljust(last + 1 - first, b"\0")
        headers = {"content-range": f"bytes {first}-{last}/170000000", "etag": self.mosaic_tag}
        return httpx.Response(206, content=content, headers=headers)

    def _answer(self, body: dict[str, Any]) -> httpx.Response:
        self.change(body)
        return httpx.Response(200, json=body, headers={"set-cookie": "session=1"})

    def wfs(self, url: httpx.URL) -> dict[str, Any]:
        body = self.bodies[WFS[url.path.split("/")[-2]]]
        layer = url.params["typeNames"].split(":")[1]
        features = [each for each in body["features"] if each["id"].startswith(f"{layer}.")]
        if not features:
            return copy.deepcopy(EMPTY_WFS)
        order = url.params["sortBy"]
        features.sort(key=lambda each: str(each["properties"][order]))
        start = int(url.params["startIndex"])
        page = features[start : start + min(int(url.params["count"]), self.cap)]
        return copy.deepcopy(
            {
                **body,
                "features": page,
                "totalFeatures": len(features),
                "numberMatched": len(features),
                "numberReturned": len(page),
            }
        )

    def _historic_england(self, url: httpx.URL) -> dict[str, Any]:
        address = url.path.partition("/rest/services")[2]
        layer = next(
            each
            for each in historic_england.LAYERS
            if address.startswith(f"/{each.service}/FeatureServer/{each.number}")
        )
        if not address.endswith("/query"):
            return {"name": layer.title}
        body = {
            "type": "FeatureCollection",
            "crs": {"type": "name", "properties": {"name": "EPSG:27700"}},
            "features": self.heritage[address.removesuffix("/query")],
        }
        return self._page(url, body)

    def _arcgis(self, url: httpx.URL) -> dict[str, Any]:
        if not url.path.endswith("/query"):
            return copy.deepcopy(dict(self.bodies["forest-inventory-layer"]))
        return self._page(url, self.bodies["forest-inventory"])

    def _page(self, url: httpx.URL, body: Mapping[str, Any]) -> dict[str, Any]:
        if url.params.get("returnCountOnly") == "true":
            return {"count": len(body["features"])}
        start = int(url.params["resultOffset"])
        end = start + min(int(url.params["resultRecordCount"]), self.cap)
        answer = {**body, "features": body["features"][start:end]}
        if end < len(body["features"]):
            answer["properties"] = {"exceededTransferLimit": True}
        return copy.deepcopy(answer)

    def _extract(self, url: httpx.URL) -> httpx.Response:
        folder, _, name = url.path.rpartition("/")
        assert folder == "/europe/united-kingdom/england"
        dated = f"england-{self.extract.latest[2:].replace('-', '')}.osm.pbf"
        if name == "england-latest.osm.pbf":
            return httpx.Response(307, headers={"location": f"{folder}/{dated}"})
        if name == "england.poly":
            return httpx.Response(200, content=self.extract.boundary)
        if name == f"{dated}.md5":
            return httpx.Response(200, text=f"{self.extract.md5}  {dated}\n")
        assert re.fullmatch(r"england-\d{6}\.osm\.pbf(\.md5)?", name), name
        if name == dated:
            return httpx.Response(200, content=self.extract.content)
        return httpx.Response(404)

    def _openmap(self, url: httpx.URL) -> httpx.Response:
        if "redirect" in url.params:
            return httpx.Response(307, headers={"location": "https://blob.test/x.zip?sig=secret"})
        if url.path.endswith("/downloads"):
            return httpx.Response(200, json=self.downloads)
        return httpx.Response(200, json=self.product)

    def _terrain50(self, url: httpx.URL) -> httpx.Response:
        if "redirect" in url.params:
            return httpx.Response(
                307, headers={"location": "https://blob.test/terrain50.zip?sig=x"}
            )
        if not url.path.endswith("/downloads"):
            return httpx.Response(200, json={"id": "Terrain50", "version": self.terrain50_release})
        entry = {
            "md5": hashlib.md5(self.terrain50).hexdigest(),
            "size": len(self.terrain50),
            "url": f"https://{url.host}{url.path}?area=GB&redirect",
            "area": "GB",
        }
        formats = ("ASCII Grid and GML (Grid)", "GeoPackage")
        return httpx.Response(200, json=[{**entry, "format": each} for each in formats])
