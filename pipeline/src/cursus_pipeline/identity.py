"""Persistent feature IDs, and the ledger of them in `authored/identity/ledger.jsonl`.

An ID is the hash of the observation that founded the feature, so any build gives a source element
the same one. The ledger holds what hashing cannot know: which IDs have been published, and what
became of the ones that are retired.

A feature that a new source snapshot no longer has needs a decision, which is an edit to the
ledger: another entry in `observations` where it carries on, or a `fate` where it does not. What to
decide is found by `review.py`, and `problems` below says whether a world may be published.
"""

import hashlib
import json
import math
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from itertools import pairwise
from pathlib import Path
from typing import Any

from shapely import Point, get_parts
from shapely.geometry.base import BaseGeometry

from cursus_pipeline.authored import AuthoredError, AuthoredVersion, Fields
from cursus_pipeline.errors import CursusError
from cursus_pipeline.tables import (
    KINDS,
    MILLIMETRES,
    Observation,
    doubled_middle,
    middle,
    millimetres,
    owner_of,
    polygons,
)

# What became of an ID, and how many IDs it went into.
FATES: Mapping[str, tuple[int, int | None]] = {
    "continues": (1, 1),
    "merged": (1, 1),
    "split": (2, None),
    "gone": (0, 0),
}

# How far apart two drawings of a line or a point may be and still count as the same place, in
# metres.
NEAR = 5.0
LEDGER = "authored/identity/ledger.jsonl"


class IdentityError(CursusError):
    """Something about identity has to be decided by a person before a world is published."""


def mint(founding: str) -> str:
    """The ID of the feature that an observation founds, given as `<obs_id>#<role>`.

    If the element later stands for something else, its replacement is founded on the same text
    with another `#` and a number, such as `osm:way/123#building#2`.
    """
    return f"f_{hashlib.sha256(founding.encode()).hexdigest()[:16]}"


@dataclass(frozen=True)
class Entry:
    """A published feature.

    It is retired once it is in no source and no authored file. Before that it can have a fate for
    some reconstructions only, such as a demolished house that the past still has.
    """

    feature: str
    kind: str
    # The observation that its ID was made from, or None if it is authored.
    founding: str | None
    # The observations, as `<obs_id>#<role>`, that stand for it now.
    observations: tuple[str, ...]
    # Roughly where and how big it was when it was recorded, to help a person recognise it.
    tile: str
    at: tuple[int, int]
    size: int
    status: str = "active"
    fate: str | None = None
    into: tuple[str, ...] = ()
    # The reconstructions that had it and no longer do.
    reconstructions: tuple[str, ...] = ()

    @property
    def active(self) -> bool:
        return self.status == "active"

    @property
    def outcome(self) -> str:
        return f"{self.fate} into {', '.join(self.into)}" if self.into else str(self.fate)

    def line(self) -> str:
        cells = dict(vars(self))
        if self.fate is None:
            del cells["fate"], cells["into"], cells["reconstructions"]
        return json.dumps(cells, ensure_ascii=False)


@dataclass(frozen=True)
class Known:
    """A feature that the pinned sources or the authored files have, in any reconstruction."""

    kind: str
    founding: str | None
    geometry: BaseGeometry
    # Observations of less trusted sources that stand for it too.
    others: tuple[str, ...] = ()


class Ledger:
    def __init__(self, entries: Iterable[Entry] = ()) -> None:
        self.entries = {each.feature: each for each in entries}
        self._claims = {
            founding: each.feature
            for each in self.entries.values()
            if each.active
            for founding in each.observations
        }

    def resolve(self, founding: str) -> str:
        """The feature that an observation stands for."""
        return self._claims.get(founding) or mint(founding)

    def claimant(self, founding: str) -> Entry | None:
        """The active entry that says an observation stands for it."""
        feature = self._claims.get(founding)
        return self.entries[feature] if feature else None

    def unused(self, founding: str) -> str:
        """What a new feature that an observation stands for is founded on.

        An element that stood for another feature before cannot give it the same ID.
        """
        found, number = founding, 1
        while mint(found) in self.entries:
            number += 1
            found = f"{founding}#{number}"
        return found

    def redirects(self, reconstruction: str) -> dict[str, dict[str, Any]]:
        """What a game needs to read a save with IDs that a reconstruction no longer has."""
        return {
            each.feature: {"fate": each.fate, "into": list(each.into)}
            for each in self.entries.values()
            if reconstruction in each.reconstructions
        }

    def with_rows(self, rows: Iterable[Entry]) -> "Ledger":
        """The ledger with some entries added, or put in place of those of the same features."""
        return Ledger((self.entries | {each.feature: each for each in rows}).values())

    def text(self) -> str:
        return "".join(f"{self.entries[feature].line()}\n" for feature in sorted(self.entries))


def read_ledger(path: Path) -> Ledger:
    """Read a ledger. One that does not exist yet is empty."""
    if not path.is_file():
        return Ledger()
    entries = read_rows(path)
    features = [each.feature for each in entries]
    if features != sorted(set(features)):
        raise AuthoredError(f"{path.name} must have one line per feature, sorted by feature")
    ledger = Ledger(entries)
    check_ledger(ledger, path.name)
    return ledger


def read_rows(path: Path) -> list[Entry]:
    """Read rows in the form of the ledger's, without looking at how they fit together."""
    entries = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        try:
            value = json.loads(line)
        except ValueError as error:
            raise AuthoredError(f"{path.name} line {number} is not JSON") from error
        entries.append(_read_entry(Fields(value, f"{path.name} line {number}")))
    return entries


def check_ledger(ledger: Ledger, name: str) -> None:
    """Raise if entries do not fit together."""
    claims: dict[str, str] = {}
    for feature, entry in ledger.entries.items():
        for other in entry.into:
            if other not in ledger.entries or other == feature:
                raise AuthoredError(f"{name}: {feature} cannot go into {other}")
        # Whoever follows a redirect has to get to an end.
        after, pending = set[str](), list(entry.into)
        while pending:
            if (other := pending.pop()) not in after:
                after.add(other)
                pending += ledger.entries[other].into if other in ledger.entries else ()
        if feature in after:
            raise AuthoredError(f"{name}: {feature} goes into itself, by way of others")
        for each in entry.observations if entry.active else ():
            if first := claims.get(each):
                raise AuthoredError(f"{name}: {first} and {feature} have the same observation")
            claims[each] = feature


def _read_entry(fields: Fields) -> Entry:
    status = fields.choice("status", ("active", "retired"))
    decided = status == "retired" or "fate" in fields
    fate = fields.choice("fate", tuple(FATES)) if decided else None
    into = fields.texts("into") if fate else ()
    reconstructions = fields.texts("reconstructions") if fate else ()
    at = fields.take("at", list)
    entry = Entry(
        feature=fields.take("feature", str),
        kind=fields.choice("kind", KINDS),
        founding=fields.take("founding", str, type(None)),
        observations=fields.texts("observations"),
        tile=fields.take("tile", str),
        at=(int(at[0]), int(at[1])),
        size=fields.take("size", int),
        status=status,
        fate=fate,
        into=into,
        reconstructions=reconstructions,
    )
    fields.done()
    if entry.founding is not None and entry.feature != mint(entry.founding):
        raise AuthoredError(f"{fields.where}: {entry.feature} is not the ID of {entry.founding}")
    if fate:
        fewest, most = FATES[fate]
        if len(into) < fewest or (most is not None and len(into) > most):
            raise AuthoredError(f"{fields.where}: {fate} cannot be into {len(into)} features")
    return entry


def known_features(
    observations: Iterable[Observation], versions: Iterable[AuthoredVersion], ledger: Ledger
) -> dict[str, Known]:
    """Every feature there is. What a reconstruction selects does not matter here.

    Where several observations stand for one, the first of them says what it is like.
    """
    known: dict[str, Known] = {}
    for each in observations:
        if each.role in KINDS:
            feature = ledger.resolve(each.founding)
            if first := known.get(feature):
                known[feature] = replace(first, others=(*first.others, each.founding))
            else:
                known[feature] = Known(each.role, each.founding, each.geometry)
    for version in versions:
        known.setdefault(version.feature, Known(version.kind, None, version.geometry))
    return known


def undecided(ledger: Ledger, known: Mapping[str, Known], tiles: Collection[str]) -> list[str]:
    """Published features that the source no longer has, or has as something rather different, with
    nothing in the ledger to explain it."""
    found = []
    for feature, entry in sorted(ledger.entries.items()):
        # A feature of a tile that is not mirrored here cannot be expected.
        if not entry.active or entry.tile not in tiles:
            continue
        there, rested = known.get(feature), ", ".join(entry.observations)
        advice = (
            f"run `cursus identity review`, and record in {LEDGER} what stands for it now, or its "
            "fate"
        )
        if there is None and not entry.observations:
            what = "is no longer there"
            advice = f"put it back in the authored files, or record its fate in {LEDGER}"
        elif there is None:
            what = f"is no longer there, as nothing has {rested}"
        elif entry.observations and there.founding is None:
            what = f"is only in the authored files now, as nothing has {rested}"
        elif (
            there.founding
            and len(entry.observations) > 1
            and (missing := set(entry.observations) - {there.founding, *there.others})
        ):
            what = f"rests on less than it did, as nothing has {', '.join(sorted(missing))}"
        elif there.founding and not fits(entry, there.geometry):
            what = f"is no longer like its entry, now that {there.founding} has changed"
        elif entry.founding and not entry.observations and entry.fate is None:
            what = "rests on no observation, and has no fate"
        else:
            continue
        found.append(f"{feature} ({entry.kind} at {entry.at[0]}, {entry.at[1]}) {what}: {advice}")
    return found


def fits(entry: Entry, geometry: BaseGeometry) -> bool:
    """Whether a shape could still be what was recorded: it reaches the same place, and is neither
    twice the size nor half of it."""
    smaller, larger = sorted((entry.size, fingerprint(geometry)[1]))
    # Sizes are in whole metres, so very small ones say little.
    return geometry.distance(Point(entry.at)) <= NEAR and larger <= 2 * smaller + 1


def problems(
    ledger: Ledger,
    known: Mapping[str, Known],
    tiles: Collection[str],
    reconstructions: Collection[str],
) -> list[str]:
    """Why no world may be published yet, given the source tiles that the features are from and the
    names of every reconstruction."""
    found = undecided(ledger, known, tiles)
    for feature, entry in sorted(ledger.entries.items()):
        if unknown := sorted(set(entry.reconstructions) - set(reconstructions)):
            found.append(f"{feature} has left {', '.join(unknown)}, which is no reconstruction")
    for feature, each in sorted(known.items()):
        recorded = ledger.entries.get(feature)
        if recorded is None:
            advice = (
                "its authored version names a feature that was never recorded"
                if each.founding is None and feature.startswith("f_")
                else "run `cursus identity append`"
            )
            found.append(f"{feature} ({each.kind}) is not in the ledger: {advice}")
        elif not recorded.active:
            advice = (
                f"if {each.founding} stands for another feature now, add a row for that, founded "
                f"on {ledger.unused(each.founding)}"
                if each.founding
                else "use the ID of what it went into in the authored files, or make it active"
            )
            found.append(f"{feature} is retired ({recorded.outcome}) but is there again: {advice}")
        elif recorded.kind != each.kind:
            found.append(f"{feature} is a {each.kind}, but was recorded as a {recorded.kind}")
    return found


def misplaced(
    ledger: Ledger, reconstruction: str, selected: Collection[str], removed: Iterable[str]
) -> list[str]:
    """Where the ledger and what one reconstruction selects do not agree.

    `removed` are the features that an override took out of it.
    """
    table = ledger.redirects(reconstruction)
    return [
        *(
            f"{feature} is in {reconstruction}, but the ledger says that it has left it "
            f"({ledger.entries[feature].outcome})"
            for feature in sorted(table.keys() & set(selected))
        ),
        *(
            f"{feature} is removed from {reconstruction} by an override, so it needs a fate for "
            f"{reconstruction} in the ledger"
            for feature in sorted(set(removed) - table.keys())
        ),
    ]


def append(ledger: Ledger, known: Mapping[str, Known]) -> tuple[Ledger, list[str]]:
    """Add the features that the ledger does not have. Nothing already in it changes."""
    added = []
    for feature, each in known.items():
        if feature in ledger.entries or (each.founding is None and feature.startswith("f_")):
            continue
        at, size = fingerprint(each.geometry)
        added.append(
            Entry(
                feature=feature,
                kind=each.kind,
                founding=each.founding,
                observations=(each.founding,) if each.founding else (),
                tile=owner_of(each.geometry).ea_name,
                at=at,
                size=size,
            )
        )
    return ledger.with_rows(added), sorted(each.feature for each in added)


def fingerprint(geometry: BaseGeometry) -> tuple[tuple[int, int], int]:
    """Roughly where and how big something is.

    Where it is is the middle of its bounding box, if that is inside it, and otherwise the vertex
    nearest to that. It is all exact arithmetic, so that the ledger is the same whatever machine
    writes it.
    """
    points = millimetres(geometry)
    east, north = doubled_middle(geometry)
    if geometry.area and geometry.covers(Point(middle(geometry))):
        at = east, north
    else:
        # The first from the west, and then from the south, of any that are equally near.
        _, x, y = min(((2 * x - east) ** 2 + (2 * y - north) ** 2, x, y) for x, y in points)
        at = 2 * x, 2 * y
    # In square millimetres, twice over.
    area = sum(
        _doubled_area(polygon.exterior) - sum(map(_doubled_area, polygon.interiors))
        for polygon in polygons(geometry)
    )
    size = area / (2 * MILLIMETRES**2) if area else _length(geometry)
    return (round(at[0] / (2 * MILLIMETRES)), round(at[1] / (2 * MILLIMETRES))), round(size)


def _doubled_area(ring: BaseGeometry) -> int:
    return abs(sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in pairwise(millimetres(ring))))


def _length(geometry: BaseGeometry) -> float:
    """The length of a line, or of several. A square root is exact to the last digit everywhere."""
    sides = (
        math.sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2)
        for part in get_parts(geometry)
        for (x0, y0), (x1, y1) in pairwise(millimetres(part))
    )
    return math.fsum(sides) / MILLIMETRES


def recorded(founding: str, each: Observation) -> Entry:
    """The entry for a new feature that an observation stands for."""
    at, size = fingerprint(each.geometry)
    return Entry(
        feature=mint(founding),
        kind=each.role,
        founding=founding,
        observations=(each.founding,),
        tile=each.owner_tile,
        at=at,
        size=size,
    )


def retire(
    ledger: Ledger,
    feature: str,
    fate: str,
    into: Sequence[str] = (),
    reconstructions: Sequence[str] = ("present",),
) -> Ledger:
    """Record what became of a feature that is in no source and no authored file now."""
    return ledger.with_rows(
        [
            replace(
                ledger.entries[feature],
                status="retired",
                fate=fate,
                into=tuple(into),
                reconstructions=tuple(reconstructions),
            )
        ]
    )
