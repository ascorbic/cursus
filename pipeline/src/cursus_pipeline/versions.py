"""Features and their versions: what exists in one reconstruction.

One task for the whole area builds the table of versions, applies the overrides and selects at most
one version of each feature. It is one task because an override can move a feature to another tile,
and because it only reads vectors.
"""

import hashlib
import json
from collections.abc import Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Any

import numpy as np
import shapely
from shapely.affinity import translate
from shapely.geometry import shape
from shapely.geometry.base import BaseGeometry

from cursus_pipeline import authored, hedges, heritage, identity, observe_heritage, tables, uses
from cursus_pipeline import tiles as tile_grid
from cursus_pipeline.authored import (
    Authored,
    AuthoredVersion,
    BuildingShift,
    DateRule,
    Override,
    Plan,
    ShiftArea,
    check_shift_areas,
    holds_on,
    read_building_shifts,
    read_overrides,
    read_shift_areas,
    read_versions,
)
from cursus_pipeline.errors import TaskError
from cursus_pipeline.identity import Ledger, read_ledger
from cursus_pipeline.observe_osm import table_key
from cursus_pipeline.tables import (
    KINDS,
    MARGIN,
    Bound,
    Node,
    Observation,
    Version,
    owner_of,
)
from cursus_pipeline.tasks import Json, Task, TaskContext
from cursus_pipeline.tiles import Tile

UNKNOWN = Bound("unknown")
# What takes part in a version's revision. Where it came from, and its owner, do not.
_CONTENT = (
    "basis",
    "valid_from",
    "valid_to",
    "observed_from",
    "observed_to",
    "kind",
    "class",
    "state",
    "attrs",
    "nodes",
    "geometry",
    "confidence",
)


def _digest(value: object) -> str:
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()


def _plain(version: Version, name: str) -> object:
    """A field of a version as JSON, with positions to the nearest millimetre."""
    if name.startswith("attrs."):
        return version.attrs.get(name.removeprefix("attrs."))
    value = getattr(version, "class_" if name == "class" else name)
    if name == "geometry":
        return shapely.to_wkt(value, rounding_precision=3)
    if name == "nodes":
        return [each.id for each in value]
    return vars(value) if isinstance(value, Bound) else value


def revision_of(version: Version) -> str:
    """A digest of a version's content, which changes whenever anything in it does."""
    return _digest({name: _plain(version, name) for name in _CONTENT})


def field_digest(version: Version, names: Collection[str]) -> str:
    """A digest of some fields, for an override to say what it was written against."""
    return _digest({name: _plain(version, name) for name in names})


def _finish(version: Version) -> Version:
    """Fill in what follows from the rest."""
    return replace(
        version, revision=revision_of(version), owner_tile=owner_of(version.geometry).ea_name
    )


def name_nodes(
    feature: str, geometry: BaseGeometry, known: Mapping[tuple[float, float], str]
) -> tuple[Node, ...]:
    """Nodes for a way that was drawn by hand, keeping the names of any that it still goes through.

    The others get a name that no other way has, so nothing joins there.
    """
    if geometry.geom_type != "LineString":
        return ()
    return tuple(
        Node(known.get((round(x, 3), round(y, 3)), f"{feature}/{index}"), x, y)
        for index, (x, y) in enumerate(shapely.get_coordinates(geometry).tolist())
    )


def observed_version(row: Observation, ledger: Ledger) -> Version:
    """The version that a source's record of a feature gives."""
    ruined = row.tags.get("ruins") == "yes" or row.tags.get("building") == "ruins"
    return _finish(
        Version(
            feature=ledger.resolve(row.founding),
            version="observed",
            revision="",
            basis="observed",
            valid_from=UNKNOWN,
            valid_to=UNKNOWN,
            observed_from=row.observed_from,
            observed_to=row.observed_to,
            kind=row.role,
            class_=row.class_,
            state="ruin" if ruined else "intact",
            attrs=row.attrs,
            nodes=row.nodes,
            geometry=row.geometry,
            evidence=(row.obs_id,),
            # What is found by a rule in a measurement is a step short of what someone drew.
            confidence="inferred" if row.source == hedges.LAYER else "mapped",
            patched_by=(),
            owner_tile="",
        )
    )


def with_uses(rows: Sequence[Observation]) -> list[Observation]:
    """The same rows, where each building has what the map says that it is used for."""
    buildings = [each for each in rows if each.role == "building"]
    found = {
        each.founding: {"use_mapped": use[0], "use_from": use[1]}
        for each, use in zip(buildings, uses.uses_of(buildings, rows), strict=True)
        if use
    }
    return [
        replace(each, attrs={**each.attrs, **found[each.founding]})
        if each.role == "building" and each.founding in found
        else each
        for each in rows
    ]


def asserted_version(each: AuthoredVersion) -> Version:
    """The version that an authored record gives."""
    coordinates = shapely.get_coordinates(each.geometry).tolist()
    named = {
        (round(x, 3), round(y, 3)): node
        for (x, y), node in zip(coordinates, each.nodes, strict=False)
        if node
    }
    return _finish(
        Version(
            feature=each.feature,
            version=each.version,
            revision="",
            basis="asserted",
            valid_from=each.valid_from,
            valid_to=each.valid_to,
            observed_from=None,
            observed_to=None,
            kind=each.kind,
            class_=each.class_,
            state=each.state,
            attrs=each.attrs,
            nodes=name_nodes(each.feature, each.geometry, named) if each.kind == "way" else (),
            geometry=each.geometry,
            evidence=each.evidence,
            confidence=each.confidence,
            patched_by=(),
            owner_tile="",
        )
    )


def observed_versions(
    rows: Iterable[Observation], ledger: Ledger, order: Sequence[str]
) -> Iterator[Version]:
    """The observed version of each feature, from all the observations that stand for it.

    `order` has the layers, the most trusted first. What the first says counts, and the others add
    the attributes that it does not have, and an outline if it has only a point.
    """
    found: dict[str, list[Observation]] = {}
    for row in sorted(rows, key=lambda each: order.index(each.source)):
        found.setdefault(ledger.resolve(row.founding), []).append(row)
    for first, *others in found.values():
        version = observed_version(first, ledger)
        for each in others:
            point = version.geometry.geom_type == "Point"
            version = replace(
                version,
                attrs={**each.attrs, **version.attrs},
                geometry=each.geometry if point else version.geometry,
                evidence=(*version.evidence, each.obs_id),
            )
        yield version


type VersionTable = dict[tuple[str, str], Version]


def version_table(versions: Iterable[Version]) -> VersionTable:
    table: VersionTable = {}
    for each in versions:
        if (key := (each.feature, each.version)) in table:
            sources = ", ".join((*table[key].evidence, *each.evidence))
            raise TaskError(f"{each.feature} has two versions called {each.version}: {sources}")
        table[key] = each
    return table


@dataclass
class Report:
    """What became of the overrides, and what was left out. Any conflict blocks publishing."""

    conflicts: list[dict[str, Any]] = field(default_factory=list)
    carried: list[dict[str, Any]] = field(default_factory=list)
    # Overrides of features that belong to a source tile that is not mirrored here.
    elsewhere: list[dict[str, Any]] = field(default_factory=list)
    # Features that belong to a source tile with no terrain.
    unowned: list[str] = field(default_factory=list)
    # Features that an override removed, and that have no other version to take its place.
    removed: list[str] = field(default_factory=list)
    # How many buildings each shift area moved.
    shifted: dict[str, int] = field(default_factory=dict)


def apply_overrides(
    table: VersionTable,
    overrides: Sequence[Override],
    report: Report,
    absent: Collection[str] = (),
) -> VersionTable:
    """Apply each override whose fields are still as they were when it was written.

    `absent` are features that cannot be expected, because their source tile is not mirrored.
    """
    original, changed = dict(table), dict(table)
    for each in overrides:
        key = (each.feature, each.version)
        entry = {"override": each.name, "feature": each.feature, "version": each.version}
        if key not in original and each.feature in absent and each.version == "observed":
            report.elsewhere.append(entry)
            continue
        if key not in original:
            report.conflicts.append({**entry, "reason": "there is no such version"})
            continue
        before = original[key]
        digest = (
            before.revision if each.change is None else field_digest(before, each.change.keys())
        )
        if digest != each.digest:
            what = "the version" if each.change is None else ", ".join(sorted(each.change))
            report.conflicts.append(
                {**entry, "reason": f"{what} changed since it was written", "digest": digest}
            )
            continue
        if each.change is not None and each.revision not in (None, before.revision):
            report.carried.append({**entry, "revision": before.revision})
        if each.change is None:
            changed.pop(key, None)
        elif key in changed:
            changed[key] = _patch(changed[key], each.change, each.name)
    return changed


def _patch(version: Version, change: Mapping[str, Any], name: str) -> Version:
    attrs = dict(version.attrs)
    values: dict[str, Any] = {}
    for each, value in change.items():
        if each.startswith("attrs."):
            attrs[each.removeprefix("attrs.")] = value
        elif each == "geometry":
            geometry = shape(value)
            authored.check_shape(version.kind, geometry, name)
            known = {
                (round(node.easting, 3), round(node.northing, 3)): node.id for node in version.nodes
            }
            values |= {
                "geometry": geometry,
                "nodes": name_nodes(version.feature, geometry, known),
            }
        else:
            values["class_" if each == "class" else each] = value
    if "class_" in values:
        tables.check_class(version.kind, values["class_"], name)
    attrs = {each: value for each, value in attrs.items() if value is not None}
    return _finish(replace(version, **values, attrs=attrs, patched_by=(*version.patched_by, name)))


def shift_buildings(
    table: VersionTable,
    areas: Sequence[ShiftArea],
    drawn: Collection[tuple[str, str]],
    report: Report,
    singles: Sequence[BuildingShift] = (),
) -> VersionTable:
    """Move the buildings of a source by the shift of the area that they are in, or by their own.

    Only observed versions move, and not those in `drawn`, whose geometry was set by hand. Buildings
    that touch move together, so that an edge between two areas never pulls them apart or pushes
    one into another: they go by the largest of them. What is in no area stays where it is. One of
    `singles` takes the place of the area's shift, for its building and all that touch it.
    """
    moved = dict(table)
    layers = {each.layer for each in areas} | {each.layer for each in singles}
    for layer in sorted(layers):
        rows = [
            each
            for key, each in sorted(table.items())
            if each.kind == "building"
            and each.basis == "observed"
            and each.evidence[0].startswith(f"{layer}:")
            and key not in drawn
        ]
        here = [each for each in areas if each.layer == layer]
        alone = {each.feature: each for each in singles if each.layer == layer}
        for group in touching([each.geometry for each in rows]):
            largest = max(
                group, key=lambda index: (round(rows[index].geometry.area, 6), rows[index].feature)
            )
            point = shapely.Point(tables.middle(rows[largest].geometry))
            # Areas are in order of their names, and a point on a shared edge is in the first.
            area = next((each for each in here if each.geometry.intersects(point)), None)
            own = [alone[rows[index].feature] for index in group if rows[index].feature in alone]
            if own:
                shift: ShiftArea | BuildingShift = min(own, key=lambda each: each.feature)
                name = "single buildings"
            elif area is not None:
                shift, name = area, area.name
            else:
                continue
            for each in (rows[index] for index in group):
                moved[each.feature, each.version] = _finish(
                    replace(
                        each,
                        geometry=translate(each.geometry, shift.east, shift.north),
                        evidence=(*each.evidence, shift.source),
                    )
                )
            report.shifted[name] = report.shifted.get(name, 0) + len(group)
    return moved


def touching(shapes: Sequence[BaseGeometry]) -> Iterable[list[int]]:
    """Shapes in groups, by position, where each touches another of its group."""
    near: list[list[int]] = [[] for _ in shapes]
    found = np.array(shapes, dtype=object)
    for one, other in shapely.STRtree(found).query(found, predicate="intersects").T.tolist():
        near[one].append(other)
    seen: set[int] = set()
    for first in range(len(shapes)):
        if first in seen:
            continue
        group, waiting = [], [first]
        seen.add(first)
        while waiting:
            group.append(each := waiting.pop())
            waiting += (fresh := set(near[each]) - seen)
            seen |= fresh
        yield group


def select(table: VersionTable, target: str, dates: DateRule) -> list[Version]:
    """At most one version of each feature: an asserted one that holds on the date, or else the
    observed one. Two asserted versions that both hold are an error."""
    observed = {each.feature: each for each in table.values() if each.basis == "observed"}
    asserted: dict[str, Version] = {}
    for each in table.values():
        if each.basis != "asserted" or not holds_on(each.valid_from, each.valid_to, target, dates):
            continue
        if other := asserted.get(each.feature):
            raise TaskError(
                f"{each.feature} has two versions on {target}: {other.version} and {each.version}"
            )
        asserted[each.feature] = each
    chosen = observed | asserted
    return [chosen[feature] for feature in sorted(chosen)]


def choose(
    plan: Plan,
    rows: Iterable[Observation],
    versions: Iterable[AuthoredVersion],
    overrides: Iterable[Override],
    ledger: Ledger,
    mapped: Collection[str],
    areas: Sequence[ShiftArea] = (),
    singles: Sequence[BuildingShift] = (),
) -> tuple[list[Version], Report]:
    """The features of a reconstruction, out of the observations that it admits and the authored
    versions. `mapped` are the source tiles that the observations are from, and `areas` shift the
    buildings among them."""
    report = Report()
    found = with_uses(heritage.standing(rows, ledger, mapped))
    observed = observed_versions(
        [row for row in found if row.role in KINDS], ledger, plan.observations
    )
    table = version_table(
        [
            *map(_finish, heritage.enrich(observed, found)),
            *(asserted_version(each) for each in versions),
        ]
    )
    # An override of something observed means nothing where observations are not admitted.
    patches = [each for each in overrides if plan.observations or each.version != "observed"]
    absent = {each.feature for each in ledger.entries.values() if each.tile not in mapped}
    patched = apply_overrides(table, patches, report, absent)
    # Overrides are written against the geometry as the source gave it, so they come first.
    drawn = {(each.feature, each.version) for each in patches if "geometry" in (each.change or {})}
    patched = shift_buildings(patched, areas, drawn, report, singles)
    selected = select(patched, plan.target, plan.dates)
    left = {each.feature for each in select(table, plan.target, plan.dates)}
    report.removed = sorted(left - {each.feature for each in selected})
    return selected, report


# The task.


def feature_key(reconstruction: str, kind: str, tile: Tile, table: str) -> str:
    """Where the `features` of a kind that a tile owns are, or those that `touches` lists."""
    scope = f"work/reconstruct/reconstruction={reconstruction}/features"
    return f"{scope}/{kind}/tile={tile.ea_name}/{table}.parquet"


def report_key(reconstruction: str) -> str:
    return f"work/reconstruct/reconstruction={reconstruction}/features/report.json"


def features_task(
    plan: Plan,
    files: Authored,
    tiles: Sequence[Tile],
    observed: Mapping[str, tuple[str, Collection[Tile]]],
    hedged: Mapping[Tile, str] | None = None,
) -> Task:
    """Select the features of a reconstruction.

    `observed` has, for each layer that the plan admits, its snapshot and the tiles that have it.
    `hedged` has the keys of the hedges that are found in lidar, which have no snapshot.
    """
    overrides = files.files("overrides", ".json")
    versions = files.files("features", ".geojson")
    observations = {
        f"{layer}_{tile.ea_name.lower()}": table_key(
            # What belongs to one tile can say something of what belongs to the next.
            layer,
            snapshot,
            tile,
            "touches" if layer in observe_heritage.LAYERS else "observations",
        )
        for layer, (snapshot, available) in observed.items()
        for tile in sorted(available)
    }
    observations |= {
        f"hedges_{tile.ea_name.lower()}": key for tile, key in sorted((hedged or {}).items())
    }
    # The ledger only says which feature an observation stands for.
    ledger = {"ledger": files.ledger} if observations and files.ledger.is_file() else {}
    # Shifts are fitted to modern lidar, and only move what was observed.
    shifts = files.files("registration", ".geojson") if observations else {}
    singles = files.files("building-shifts", ".json") if observations else {}

    def run(context: TaskContext) -> dict[str, Json]:
        selected, report = choose(
            plan,
            [row for name in observations for row in tables.read(context.input(name), Observation)],
            [each for name in versions for each in read_versions(context.input(name))],
            [each for name in overrides for each in read_overrides(context.input(name))],
            read_ledger(context.input("ledger")) if ledger else Ledger(),
            {tile.ea_name for _, available in observed.values() for tile in available},
            check_shift_areas(
                each for name in shifts for each in read_shift_areas(context.input(name))
            ),
            [each for name in singles for each in read_building_shifts(context.input(name))],
        )
        names = {tile.ea_name for tile in tiles}
        report.unowned = [each.feature for each in selected if each.owner_tile not in names]
        kept = [each for each in selected if each.owner_tile in names]
        for kind in KINDS:
            _write_kind(context, plan.name, kind, [each for each in kept if each.kind == kind])
        text = json.dumps(vars(report), indent=2, ensure_ascii=False) + "\n"
        context.output(report_key(plan.name)).write_text(text, encoding="utf-8")
        return {
            "features": {kind: sum(each.kind == kind for each in kept) for kind in KINDS},
            "conflicts": len(report.conflicts),
            "carried": len(report.carried),
            "unowned": len(report.unowned),
            "shifted": sum(report.shifted.values()),
        }

    def _write_kind(context: TaskContext, name: str, kind: str, rows: list[Version]) -> None:
        shapes = np.array([each.geometry for each in rows], dtype=object)
        for tile in tiles:
            west, south, east, north = tile.bounds
            around = shapely.box(west - MARGIN, south - MARGIN, east + MARGIN, north + MARGIN)
            near = shapely.intersects(shapes, around) if rows else []
            for table, chosen in (
                ("features", [each for each in rows if each.owner_tile == tile.ea_name]),
                ("touches", [each for each, hit in zip(rows, near, strict=True) if hit]),
            ):
                tables.write(context.output(feature_key(name, kind, tile, table)), Version, chosen)

    return Task(
        name="reconstruct-features",
        version="2",
        scope={"reconstruction": plan.name},
        params={"target": plan.target, "dates": plan.dates},
        inputs={**observations, **versions, **overrides, **ledger, **shifts, **singles},
        outputs=[
            report_key(plan.name),
            *(
                feature_key(plan.name, kind, tile, table)
                for kind in KINDS
                for tile in tiles
                for table in ("features", "touches")
            ),
        ],
        run=run,
        modules=[authored, heritage, identity, observe_heritage, tables, tile_grid, uses],
    )
