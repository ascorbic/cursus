"""Persistent feature IDs, and the ledger of them in `authored/identity/ledger.jsonl`.

An ID is the hash of the observation that founded the feature, so any build gives a source element
the same one. The ledger holds what hashing cannot know: which IDs have been published, and what
became of the ones that are retired.

Adopting a new source snapshot needs a review, which is not built yet. It would compare the
`observations.parquet` files of two snapshots, whose keys differ only in `snapshot=`, and propose
rows for the ledger: a new entry in `observations` where a feature carries on, or a `fate` where it
does not. `problems` below then decides whether the result may be published.
"""

import hashlib
import json
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from shapely.geometry.base import BaseGeometry

from cursus_pipeline.authored import AuthoredError, AuthoredVersion, Fields
from cursus_pipeline.errors import CursusError
from cursus_pipeline.tables import KINDS, Observation, owner_of

# What became of a retired ID, and how many IDs it went into.
FATES: Mapping[str, tuple[int, int | None]] = {
    "continues": (1, 1),
    "merged": (1, 1),
    "split": (2, None),
    "gone": (0, 0),
}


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
    """A published feature."""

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
    fate: str | None = None
    into: tuple[str, ...] = ()

    @property
    def active(self) -> bool:
        return self.fate is None

    def line(self) -> str:
        cells = {
            **vars(self),
            "status": "active" if self.active else "retired",
        }
        if self.active:
            del cells["fate"], cells["into"]
        return json.dumps(cells, ensure_ascii=False)


@dataclass(frozen=True)
class Known:
    """A feature that the pinned sources or the authored files have, in any reconstruction."""

    kind: str
    founding: str | None
    geometry: BaseGeometry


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

    def redirects(self) -> dict[str, dict[str, Any]]:
        """What a game needs to read a save that has retired IDs."""
        return {
            each.feature: {"fate": each.fate, "into": list(each.into)}
            for each in self.entries.values()
            if not each.active
        }

    def text(self) -> str:
        return "".join(f"{self.entries[feature].line()}\n" for feature in sorted(self.entries))


def read_ledger(path: Path) -> Ledger:
    """Read a ledger. One that does not exist yet is empty."""
    if not path.is_file():
        return Ledger()
    entries = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        try:
            value = json.loads(line)
        except ValueError as error:
            raise AuthoredError(f"{path.name} line {number} is not JSON") from error
        entries.append(_read_entry(Fields(value, f"{path.name} line {number}")))
    features = [each.feature for each in entries]
    if features != sorted(set(features)):
        raise AuthoredError(f"{path.name} must have one line per feature, sorted by feature")
    ledger = Ledger(entries)
    for entry in entries:
        for feature in entry.into:
            if feature not in ledger.entries or feature == entry.feature:
                raise AuthoredError(f"{path.name}: {entry.feature} cannot go into {feature}")
    claims = [each for entry in entries if entry.active for each in entry.observations]
    if len(set(claims)) != len(claims):
        raise AuthoredError(f"{path.name}: two features have the same observation")
    return ledger


def _read_entry(fields: Fields) -> Entry:
    status = fields.choice("status", ("active", "retired"))
    fate = fields.choice("fate", tuple(FATES)) if status == "retired" else None
    into = fields.texts("into") if fate else ()
    at = fields.take("at", list)
    entry = Entry(
        feature=fields.take("feature", str),
        kind=fields.choice("kind", KINDS),
        founding=fields.take("founding", str, type(None)),
        observations=fields.texts("observations"),
        tile=fields.take("tile", str),
        at=(int(at[0]), int(at[1])),
        size=fields.take("size", int),
        fate=fate,
        into=into,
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
    """Every feature there is. What a reconstruction selects does not matter here."""
    known: dict[str, Known] = {}
    for each in observations:
        if each.role in KINDS:
            feature = ledger.resolve(each.founding)
            known[feature] = Known(each.role, each.founding, each.geometry)
    for version in versions:
        known.setdefault(version.feature, Known(version.kind, None, version.geometry))
    return known


def problems(ledger: Ledger, known: Mapping[str, Known], tiles: Collection[str]) -> list[str]:
    """Why a world may not be published yet, given the source tiles that the features are from."""
    found = []
    for feature, entry in sorted(ledger.entries.items()):
        # A feature of a tile that is not mirrored here cannot be expected.
        if entry.active and feature not in known and entry.tile in tiles:
            found.append(
                f"{feature} ({entry.kind} at {entry.at[0]}, {entry.at[1]}) is no longer there: "
                "record what became of it in the ledger"
            )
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
            found.append(f"{feature} is retired ({recorded.fate}) but is there again")
        elif recorded.kind != each.kind:
            found.append(f"{feature} is a {each.kind}, but was recorded as a {recorded.kind}")
    return found


def append(ledger: Ledger, known: Mapping[str, Known]) -> tuple[Ledger, list[str]]:
    """Add the features that the ledger does not have. Nothing already in it changes."""
    added = []
    for feature, each in known.items():
        if feature in ledger.entries or (each.founding is None and feature.startswith("f_")):
            continue
        point = each.geometry.representative_point()
        added.append(
            Entry(
                feature=feature,
                kind=each.kind,
                founding=each.founding,
                observations=(each.founding,) if each.founding else (),
                tile=owner_of(each.geometry).ea_name,
                at=(round(point.x), round(point.y)),
                size=round(each.geometry.area or each.geometry.length),
            )
        )
    entries: Sequence[Entry] = [*ledger.entries.values(), *added]
    return Ledger(entries), sorted(each.feature for each in added)


def retire(ledger: Ledger, feature: str, fate: str, into: Sequence[str] = ()) -> Ledger:
    """Record what became of a feature."""
    entry = replace(ledger.entries[feature], fate=fate, into=tuple(into))
    return Ledger([*(each for each in ledger.entries.values() if each.feature != feature), entry])
