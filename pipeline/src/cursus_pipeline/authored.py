"""The hand-made inputs under `authored/`, as `docs/formats/features.md` defines them.

Everything here is read and checked before any task runs. Coordinates are in British National Grid.
"""

import json
import math
import re
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import shapely
from shapely.geometry import shape
from shapely.geometry.base import BaseGeometry

from cursus_pipeline.config import REPOSITORY_ROOT
from cursus_pipeline.errors import CursusError
from cursus_pipeline.tables import (
    CONFIDENCES,
    KINDS,
    SHAPE,
    Attributes,
    Bound,
    check_attributes,
    check_class,
)

DIRECTORY = REPOSITORY_ROOT / "authored"

# Observation layers that a source can be pinned for.
LAYERS = (
    "osm",
    "hedges",
    "hardstanding",
    "monuments",
    "habitat",
    "landcover",
    "crops",
    "woods_nfi",
    "bareness",
    "species",
    "greenness",
    "listed",
    "aerial",
)

# How a reconstruction treats dates that are not exactly known.
type DateRule = Literal["possible", "certain"]
DATE_RULES = ("possible", "certain")

# What may make each derived layer, and the evidence that it reads. `observed` evidence is modern,
# so only a reconstruction that admits observations may use it.
PRODUCERS: Mapping[str, Mapping[str, str]] = {
    "classes": {"classified": "observed", "polygons": "authored"},
    "vegetation": {"detected": "observed", "generated": "authored"},
    "buildings": {"measured": "observed", "authored": "authored"},
    # The decks of bridges: from first returns and the map, or only from the ways selected.
    "decks": {"measured": "observed", "spanned": "authored"},
}


class AuthoredError(CursusError):
    """A file under `authored/` is not in the form that the specification gives."""


def load_json(path: Path) -> Any:  # noqa: ANN401 (unchecked JSON)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise AuthoredError(f"{path} does not exist") from error
    except ValueError as error:
        raise AuthoredError(f"{path} is not JSON: {error}") from error


class Fields:
    """Reads the fields of a JSON object, and refuses any that are missing or not expected."""

    def __init__(self, value: object, where: str) -> None:
        if not isinstance(value, dict):
            raise AuthoredError(f"{where} must be an object")
        self._rest: dict[str, Any] = dict(value)
        self.where = where

    def __contains__(self, name: str) -> bool:
        return name in self._rest

    def take(self, name: str, *kinds: type, default: object = ...) -> Any:  # noqa: ANN401
        if name not in self._rest:
            if default is ...:
                raise AuthoredError(f"{self.where} has no {name!r}")
            return default
        value = self._rest.pop(name)
        if not isinstance(value, kinds) or (isinstance(value, bool) and bool not in kinds):
            raise AuthoredError(f"{self.where}: {name!r} cannot be {value!r}")
        return value

    def choice(self, name: str, options: Sequence[str], default: object = ...) -> Any:  # noqa: ANN401
        value = self.take(name, str, default=default)
        if value not in options and value is not default:
            raise AuthoredError(f"{self.where}: {name!r} must be one of {', '.join(options)}")
        return value

    def texts(self, name: str, default: object = ...) -> tuple[str, ...]:
        value = self.take(name, list, default=default)
        if not all(isinstance(each, str) for each in value):
            raise AuthoredError(f"{self.where}: {name!r} must be a list of strings")
        return tuple(value)

    def done(self) -> None:
        if self._rest:
            raise AuthoredError(f"{self.where} has unknown fields: {', '.join(sorted(self._rest))}")


# Dates and validity.


def first_day(date: str) -> str:
    """The day that a date stands for. One that is just a year or a month stands for its first."""
    if not re.fullmatch(r"\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?", date):
        raise AuthoredError(f"{date!r} is not a date such as 1890, 1890-05 or 1890-05-01")
    return date + "-01" * (2 - date.count("-"))


def read_bound(value: object, where: str) -> Bound:
    fields = Fields(value, where)
    kind = fields.choice("kind", ("known", "approximate", "unknown", "open"))
    names = {"known": ("value",), "approximate": ("earliest", "latest")}.get(kind, ())
    dates = {name: fields.take(name, str) for name in names}
    fields.done()
    for date in dates.values():
        first_day(date)
    if kind == "approximate" and first_day(dates["earliest"]) > first_day(dates["latest"]):
        raise AuthoredError(f"{where}: earliest is after latest")
    return Bound(kind, **dates)


def holds_on(start: Bound, end: Bound, target: str, rule: DateRule) -> bool:
    """Whether an interval, which leaves out its end, contains a date."""
    possible, day = rule == "possible", first_day(target)

    def resolve(bound: Bound, approximate: str | None) -> str | None:
        return first_day(date) if (date := bound.value or approximate) else None

    if "unknown" in (start.kind, end.kind) and not possible:
        return False
    begins = resolve(start, start.earliest if possible else start.latest)
    ends = resolve(end, end.latest if possible else end.earliest)
    return (begins is None or begins <= day) and (ends is None or day < ends)


@dataclass(frozen=True)
class Applies:
    """When an authored item is used: in named reconstructions, or over an interval."""

    reconstructions: tuple[str, ...] | None
    valid_from: Bound | None
    valid_to: Bound | None

    @classmethod
    def read(cls, fields: Fields) -> "Applies":
        if "reconstructions" in fields:
            return cls(fields.texts("reconstructions"), None, None)
        start, end = (
            read_bound(fields.take(name, dict), f"{fields.where} {name}")
            for name in ("valid_from", "valid_to")
        )
        return cls(None, start, end)

    def to(self, reconstruction: "Plan") -> bool:
        if self.reconstructions is not None:
            return reconstruction.name in self.reconstructions
        assert self.valid_from and self.valid_to
        return holds_on(self.valid_from, self.valid_to, reconstruction.target, reconstruction.dates)


# The files.


def read_pins(path: Path) -> dict[str, str]:
    """The one snapshot of each observation layer that a build may read."""
    fields = Fields(load_json(path), path.name)
    snapshots = fields.take("snapshots", dict)
    fields.done()
    for layer, snapshot in snapshots.items():
        if layer not in LAYERS or not isinstance(snapshot, str):
            raise AuthoredError(f"{path.name}: {layer!r} is not a layer with a snapshot")
    return dict(snapshots)


@dataclass(frozen=True)
class Plan:
    """A reconstruction, as its file describes it."""

    name: str
    target: str
    dates: DateRule
    # Observation layers that it admits, the most trusted first.
    observations: tuple[str, ...]
    producers: Mapping[str, str]
    # Ground class where nothing else says.
    fallback: str


def read_plan(path: Path) -> Plan:
    fields = Fields(load_json(path), path.name)
    name = fields.take("name", str)
    if name != path.stem or not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", name):
        raise AuthoredError(f"{path.name}: its name must be that of the file, in a-z, 0-9, - and _")
    target = fields.take("target", str)
    first_day(target)
    dates = fields.choice("dates", DATE_RULES)
    observations = fields.texts("observations", default=[])
    if unknown := set(observations) - set(LAYERS):
        raise AuthoredError(f"{path.name}: {', '.join(unknown)} is not an observation layer")
    layers = Fields(fields.take("layers", dict), f"{path.name} layers")
    producers, fallback = {}, ""
    for layer, known in PRODUCERS.items():
        layer_fields = Fields(layers.take(layer, dict), f"{path.name} {layer}")
        producer = layer_fields.choice("producer", tuple(known))
        evidence = layer_fields.choice("evidence", ("observed", "authored"))
        if layer == "classes":
            fallback = layer_fields.take("fallback", str)
        layer_fields.done()
        if evidence != known[producer]:
            raise AuthoredError(f"{path.name}: {producer} reads {known[producer]} evidence")
        if evidence == "observed" and not observations:
            raise AuthoredError(
                f"{path.name}: {layer} would read modern evidence, but the reconstruction admits "
                "no observations"
            )
        producers[layer] = producer
    layers.done()
    fields.done()
    return Plan(name, target, dates, observations, producers, fallback)


def _features(path: Path) -> Iterator[tuple[Fields, BaseGeometry]]:
    """The features of a GeoJSON file in British National Grid."""
    body = load_json(path)
    name = (body.get("crs") or {}).get("properties", {}).get("name", "")
    if body.get("type") != "FeatureCollection" or not name.endswith("EPSG::27700"):
        raise AuthoredError(f"{path.name} must be a FeatureCollection with its crs as EPSG::27700")
    for index, feature in enumerate(body["features"]):
        where = f"{path.name} feature {index}"
        try:
            geometry = shape(feature["geometry"])
        except (KeyError, TypeError, ValueError, AttributeError, shapely.GEOSException) as error:
            raise AuthoredError(f"{where} has no usable geometry") from error
        if geometry.is_empty or not geometry.is_valid:
            raise AuthoredError(f"{where} has an invalid geometry")
        yield Fields(feature.get("properties"), where), geometry


@dataclass(frozen=True)
class AuthoredVersion:
    """A version of a feature that someone asserts."""

    feature: str
    version: str
    kind: str
    class_: str
    state: str
    attrs: Attributes
    valid_from: Bound
    valid_to: Bound
    confidence: str
    evidence: tuple[str, ...]
    # For a way: the node at each vertex, or None for one that nothing joins.
    nodes: tuple[str | None, ...]
    geometry: BaseGeometry


def read_versions(path: Path) -> Iterator[AuthoredVersion]:
    for fields, geometry in _features(path):
        where = fields.where
        feature = fields.take("feature", str)
        if not re.fullmatch(r"f_[0-9a-f]{16}|a_[a-z0-9][a-z0-9_-]*", feature):
            raise AuthoredError(f"{where}: {feature!r} is not a feature ID")
        version = fields.take("version", str)
        if version == "observed":
            raise AuthoredError(f"{where}: an authored version cannot be called observed")
        kind = fields.choice("kind", KINDS)
        class_ = fields.take("class", str)
        check_class(kind, class_, where)
        attrs = fields.take("attrs", dict, default={})
        check_attributes(attrs, where)
        if (low := attrs.get("min_height")) is not None and not 0 <= low < (
            attrs.get("height") or 0
        ):
            raise AuthoredError(f"{where}: its min_height must be from 0 to below its height")
        top, under = attrs.get("top_level"), attrs.get("underside_level")
        if (top is not None or under is not None) and (
            kind not in ("building", "site")
            or top is None
            or (under is not None and under >= top)
            or {"height", "min_height"} & attrs.keys()
        ):
            raise AuthoredError(
                f"{where}: levels are for a building or a site, in place of its heights, "
                "and an underside_level needs a top_level above it"
            )
        if attrs.keys() & set(SHAPE) and class_ != "site.stone":
            raise AuthoredError(f"{where}: only a stone can have a taper, a lean or a slope")
        if not 0 <= attrs.get("taper", 0) <= 0.9:
            raise AuthoredError(f"{where}: its taper must be from 0 to 0.9")
        check_shape(kind, geometry, where)
        nodes = fields.take("nodes", list, default=[])
        if nodes and (kind != "way" or len(nodes) != len(geometry.coords)):
            raise AuthoredError(f"{where}: nodes must name every vertex of a way")
        yield AuthoredVersion(
            feature=feature,
            version=version,
            kind=kind,
            class_=class_,
            state=fields.take("state", str, default="intact"),
            attrs=attrs,
            valid_from=read_bound(fields.take("valid_from", dict), f"{where} valid_from"),
            valid_to=read_bound(fields.take("valid_to", dict), f"{where} valid_to"),
            confidence=fields.choice("confidence", CONFIDENCES),
            evidence=(f"authored/features/{path.name}", *fields.texts("evidence", default=[])),
            nodes=tuple(nodes),
            geometry=geometry,
        )
        fields.done()


SHAPES: Mapping[str, tuple[str, ...]] = {
    "barrier": ("LineString", "Point"),
    "thing": ("Point",),
    "line": ("LineString",),
    "way": ("LineString",),
    "building": ("Polygon", "MultiPolygon"),
    "wood": ("Polygon", "MultiPolygon"),
    "site": ("Point", "Polygon", "MultiPolygon"),
}


def check_shape(kind: str, geometry: BaseGeometry, where: str) -> None:
    if geometry.geom_type not in SHAPES[kind]:
        raise AuthoredError(f"{where}: a {kind} cannot be a {geometry.geom_type}")


@dataclass(frozen=True)
class Override:
    """A correction to some fields of one version of a feature, or its removal."""

    name: str
    feature: str
    version: str
    # New values, by `class`, `state`, `geometry` or `attrs.<name>`. None to remove the version.
    change: Mapping[str, Any] | None
    # Digest of those fields, or of the whole version if it is removed, when this was written.
    digest: str
    # Digest of the whole version at that time, if it was noted.
    revision: str | None


def read_overrides(path: Path) -> Iterator[Override]:
    fields = Fields(load_json(path), path.name)
    entries = fields.take("overrides", list)
    fields.done()
    for index, entry in enumerate(entries):
        name = f"{path.name}#{index}"
        each = Fields(entry, name)
        remove = each.take("remove", bool, default=False)
        change = None if remove else each.take("set", dict)
        if change is not None:
            _check_change(change, name)
        yield Override(
            name=name,
            feature=each.take("feature", str),
            version=each.take("version", str),
            change=change,
            digest=each.take("digest", str),
            revision=each.take("revision", str, default=None),
        )
        each.take("note", str, default="")
        each.done()


def _check_change(change: Mapping[str, Any], name: str) -> None:
    if not change:
        raise AuthoredError(f"{name} changes nothing")
    for field, value in change.items():
        if field.startswith("attrs."):
            check_attributes({field.removeprefix("attrs."): value}, name)
        elif field not in ("class", "state", "geometry"):
            raise AuthoredError(f"{name}: {field!r} cannot be overridden")


type EditClass = Literal["restoration", "landform"]
EDIT_CLASSES = ("restoration", "landform")
OPERATIONS: Mapping[str, tuple[str, tuple[str, ...]]] = {
    # Each operation's kind of shape, and its parameters in metres.
    "fill": ("Polygon", ("margin",)),
    "mound": ("Point", ("radius", "height")),
}


@dataclass(frozen=True)
class TerrainEdit:
    """A change to the ground."""

    name: str
    edit_class: EditClass
    operation: str
    params: Mapping[str, float]
    # The surface it starts from: as `measured`, or as `edited` by everything before this.
    samples_from: str
    # Where edits of a class overlap, the one with the higher precedence goes last.
    precedence: int
    applies: Applies
    geometry: BaseGeometry

    @property
    def reach(self) -> BaseGeometry:
        """Everything it changes or reads."""
        distance = self.params.get("margin") or self.params.get("radius") or 0
        return self.geometry.buffer(distance)


def read_edits(path: Path) -> Iterator[TerrainEdit]:
    for fields, geometry in _features(path):
        operation = fields.choice("operation", tuple(OPERATIONS))
        kind, names = OPERATIONS[operation]
        if geometry.geom_type != kind:
            raise AuthoredError(f"{fields.where}: {operation} needs a {kind}")
        params = Fields(fields.take("params", dict), f"{fields.where} params")
        values = {name: float(params.take(name, int, float)) for name in names}
        params.done()
        if min(values.values()) <= 0:
            raise AuthoredError(f"{fields.where}: its params must be positive")
        yield TerrainEdit(
            name=fields.take("name", str),
            edit_class=fields.choice("class", EDIT_CLASSES),
            operation=operation,
            params=values,
            samples_from=fields.choice("samples_from", ("measured", "edited")),
            precedence=fields.take("precedence", int, default=0),
            applies=Applies.read(fields),
            geometry=geometry,
        )
        fields.choice("confidence", CONFIDENCES)
        fields.texts("evidence", default=[])
        fields.done()


@dataclass(frozen=True)
class Trees:
    """How to scatter trees over a cover polygon."""

    per_hectare: float
    lowest: float
    highest: float
    type: str


@dataclass(frozen=True)
class Cover:
    """What grew on or covered a piece of ground. Evidence for classes and for vegetation."""

    name: str
    ground_class: str
    trees: Trees | None
    precedence: int
    applies: Applies
    geometry: BaseGeometry


def read_cover(path: Path) -> Iterator[Cover]:
    for fields, geometry in _features(path):
        if geometry.geom_type not in ("Polygon", "MultiPolygon"):
            raise AuthoredError(f"{fields.where}: cover needs a polygon")
        trees = None
        if "trees" in fields:
            each = Fields(fields.take("trees", dict), f"{fields.where} trees")
            trees = Trees(
                per_hectare=float(each.take("per_hectare", int, float)),
                lowest=float(each.take("lowest", int, float)),
                highest=float(each.take("highest", int, float)),
                type=each.choice("type", ("unknown", "broadleaved", "conifer", "mixed")),
            )
            each.done()
            if not (0 < trees.per_hectare <= 10_000 and 0 < trees.lowest <= trees.highest):
                raise AuthoredError(f"{fields.where}: its trees are not possible")
        yield Cover(
            name=fields.take("name", str),
            ground_class=fields.take("class", str),
            trees=trees,
            precedence=fields.take("precedence", int, default=0),
            applies=Applies.read(fields),
            geometry=geometry,
        )
        fields.choice("confidence", CONFIDENCES)
        fields.texts("evidence", default=[])
        fields.done()


# No area may move its buildings further than this, in metres.
FURTHEST = 3.0


@dataclass(frozen=True)
class ShiftArea:
    """An area whose buildings a source has all drawn out of place by about the same amount."""

    name: str
    # The observation layer whose buildings it moves.
    layer: str
    # How far to move them, in metres.
    east: float
    north: float
    # Where it was read from, for the evidence of what it moves.
    source: str
    geometry: BaseGeometry


def read_shift_areas(path: Path) -> Iterator[ShiftArea]:
    for fields, geometry in _features(path):
        where = fields.where
        if geometry.geom_type not in ("Polygon", "MultiPolygon"):
            raise AuthoredError(f"{where}: an area needs a polygon")
        east, north = (float(fields.take(name, int, float)) for name in ("east", "north"))
        if not math.hypot(east, north) <= FURTHEST:
            raise AuthoredError(f"{where}: it cannot move buildings over {FURTHEST:g} m")
        fit = Fields(fields.take("fit", dict), f"{where} fit")
        if fit.take("buildings", int) < 1:
            raise AuthoredError(f"{where}: its shift has to be fitted from some buildings")
        spread = fit.take("spread", list)
        if len(spread) != 2 or not all(isinstance(each, int | float) for each in spread):
            raise AuthoredError(f"{where}: its spread must be two numbers, east and north")
        fit.take("snapshot", str)
        fit.take("survey", int)
        # For a person to judge it by. Only the proposing tool can work these out.
        fit.take("held_out", dict, default={})
        fit.take("lean", list, default=[])
        fit.done()
        name = fields.take("name", str)
        yield ShiftArea(
            name=name,
            layer=fields.choice("layer", LAYERS),
            east=east,
            north=north,
            source=f"authored/registration/{path.name}#{name}",
            geometry=geometry,
        )
        fields.take("note", str, default="")
        fields.done()


def check_shift_areas(areas: Iterable[ShiftArea]) -> list[ShiftArea]:
    """Areas in order of their names, if no two of one layer overlap. Edges may meet."""
    found = sorted(areas, key=lambda each: each.name)
    _check_names([each.name for each in found], "shift areas")
    for index, one in enumerate(found):
        for other in found[index + 1 :]:
            if one.layer == other.layer and one.geometry.intersection(other.geometry).area > 0:
                raise AuthoredError(f"shift areas {one.name} and {other.name} overlap")
    return found


@dataclass(frozen=True)
class BuildingShift:
    """How far a source has drawn one building out of place, where its area does not say."""

    feature: str
    layer: str
    # The whole of it, in metres, and not what is left after the area's.
    east: float
    north: float
    source: str


def read_building_shifts(path: Path) -> Iterator[BuildingShift]:
    body = load_json(path)
    for index, each in enumerate(body.get("buildings", [])):
        where = f"{path.name} building {index}"
        fields = Fields(each, where)
        feature = fields.take("feature", str)
        east, north = (float(fields.take(name, int, float)) for name in ("east", "north"))
        if not math.hypot(east, north) <= 2 * FURTHEST:
            raise AuthoredError(f"{where}: it cannot be moved over {2 * FURTHEST:g} m")
        fit = Fields(fields.take("fit", dict), f"{where} fit")
        # How well it and the lidar agree, as a correlation, by its area's shift and by its own.
        before, after = (float(fit.take(name, int, float)) for name in ("before", "after"))
        if after <= before:
            raise AuthoredError(f"{where}: its shift has to fit better than the one it has")
        fit.take("snapshot", str)
        fit.take("survey", int)
        fit.done()
        yield BuildingShift(
            feature=feature,
            layer=fields.choice("layer", LAYERS),
            east=east,
            north=north,
            source=f"authored/building-shifts/{path.name}#{feature}",
        )
        fields.take("note", str, default="")
        fields.done()


@dataclass(frozen=True)
class Authored:
    """The directory that holds all of it."""

    root: Path = DIRECTORY

    @property
    def ledger(self) -> Path:
        return self.root / "identity" / "ledger.jsonl"

    def pins(self) -> dict[str, str]:
        return read_pins(self.root / "sources.json")

    def plan(self, name: str) -> Plan:
        path = self.root / "reconstructions" / f"{name}.json"
        if not path.is_file():
            known = ", ".join(sorted(each.stem for each in path.parent.glob("*.json")))
            raise AuthoredError(f"there is no reconstruction {name!r}: there is {known or 'none'}")
        return read_plan(path)

    def plans(self) -> list[Plan]:
        """Every reconstruction there is."""
        return [read_plan(path) for path in self.files("reconstructions", ".json").values()]

    def files(self, directory: str, suffix: str) -> dict[str, Path]:
        """Files of one kind, by a name that a task can give its input."""
        found = sorted((self.root / directory).glob(f"*{suffix}"))
        return {f"{directory}_{index}": path for index, path in enumerate(found)}

    def _read[Item](
        self, directory: str, suffix: str, read: Callable[[Path], Iterator[Item]]
    ) -> list[Item]:
        return [item for path in self.files(directory, suffix).values() for item in read(path)]

    def versions(self) -> list[AuthoredVersion]:
        return self._read("features", ".geojson", read_versions)

    def overrides(self) -> list[Override]:
        return self._read("overrides", ".json", read_overrides)

    def shift_areas(self) -> list[ShiftArea]:
        return check_shift_areas(self._read("registration", ".geojson", read_shift_areas))

    def building_shifts(self) -> list[BuildingShift]:
        found = self._read("building-shifts", ".json", read_building_shifts)
        _check_names([each.feature for each in found], "shifts of a building")
        return found

    def edits(self, plan: Plan) -> list[TerrainEdit]:
        """The terrain edits of a reconstruction, in the order that they apply."""
        found = [
            each
            for each in self._read("terrain-edits", ".geojson", read_edits)
            if each.applies.to(plan)
        ]
        _check_names([each.name for each in found], "terrain edits")
        found.sort(key=lambda each: (EDIT_CLASSES.index(each.edit_class), each.precedence))
        for index, one in enumerate(found):
            for other in found[index + 1 :]:
                if (
                    (one.edit_class, one.precedence) == (other.edit_class, other.precedence)
                    and one.reach.intersects(other.reach)
                ):  # fmt: skip
                    raise AuthoredError(
                        f"terrain edits {one.name} and {other.name} overlap: give them a different "
                        "precedence"
                    )
        return sorted(
            found,
            key=lambda each: (EDIT_CLASSES.index(each.edit_class), each.precedence, each.name),
        )

    def cover(self, plan: Plan) -> list[Cover]:
        """The cover polygons of a reconstruction, in the order that they are laid down."""
        found = [
            each for each in self._read("cover", ".geojson", read_cover) if each.applies.to(plan)
        ]
        _check_names([each.name for each in found], "cover polygons")
        return sorted(found, key=lambda each: (each.precedence, each.name))


def _check_names(names: list[str], what: str) -> None:
    if len(set(names)) != len(names):
        raise AuthoredError(f"two {what} have the same name")
