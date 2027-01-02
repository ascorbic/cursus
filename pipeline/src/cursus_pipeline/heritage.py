"""What Historic England's records add to the features of other sources.

A scheduled monument and a site on the map can be the same thing. Which are is a matter of identity,
so it is never settled by a build: `proposals` finds the pairs, a person or agent reviews them, and
the ledger then has both observations under the one feature. A monument that stands for nothing else
founds a feature of its own.

`enrich` adds the rest, which has nothing to do with identity: what was scheduled, listed, or seen
from the air where a feature is.
"""

import re
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace

import shapely
from shapely.geometry.base import BaseGeometry

from cursus_pipeline.identity import NEAR, Entry, Ledger
from cursus_pipeline.observe_heritage import (
    AERIAL,
    LISTED,
    MONUMENTS,
    is_barrow,
    is_one_thing,
    name_of_kind,
)
from cursus_pipeline.tables import Attributes, Observation, Version

# A site is within a monument if at least this much of it is.
MOSTLY = 0.5
# A listing belongs to the building that its point lies on, or to one this near, in metres.
BESIDE = 2.0
# No barrow is longer than this, in metres. A larger shape is of more than one.
LONGEST = 100.0
# How far outside a monument to look for a site that may be out of place, in metres.
AROUND = 30.0

# The part of a site that has to be drawn for the drawing to say what it is.
LEAST = 0.01

PREHISTORIC = frozenset(
    f"{part}{age}"
    for age in ("neolithic", "bronze age", "iron age", "prehistoric")
    for part in ("", "early ", "middle ", "late ", "later ")
)
_BARROW = re.compile(r"\bbarrow\b|ring ditch|long mound")
_TYPES = re.compile(
    r"\b(twin bell barrow|(?:bowl|bell|disc|saucer|pond|long|round) barrow(?: cemetery)?|"
    r"causewayed enclosure|enclosure|henge|(?<=^the )(?:lesser )?cursus|field system|settlement|"
    r"milestone|linear (?:earthwork|boundary)|boundary earthwork)s?\b"
)
_AGES = {
    "neolithic": "neolithic",
    "bronze age": "bronze age",
    "iron age": "iron age",
    "romano": "roman",
    "roman": "roman",
    "saxon": "early medieval",
    "medieval": "medieval",
    "prehistoric": "prehistoric",
}


def within(shape: BaseGeometry, other: BaseGeometry) -> float:
    """How much of a shape another covers, from 0 to 1. A point need only be very near."""
    if not shape.area:
        return float(other.distance(shape) <= 1)
    return float(shape.intersection(other).area / shape.area)


def _is_site(row: Observation) -> bool:
    """Whether a row is a site that a monument could be. A stone is only ever a part of one."""
    return row.role == "site" and row.source != MONUMENTS and row.class_ != "site.stone"


def standing(
    rows: Iterable[Observation], ledger: Ledger, mapped: Collection[str]
) -> list[Observation]:
    """Rows without repeats, and without monuments whose feature is of a tile that is not mapped.

    The tables of what touches a tile have whatever lies across an edge more than once.
    """
    found = {}
    for row in rows:
        if row.source == MONUMENTS:
            entry = ledger.entries.get(ledger.resolve(row.founding))
            if (entry.tile if entry else row.owner_tile) not in mapped:
                continue
        found[row.obs_id, row.role] = row
    return list(found.values())


# Identity.


@dataclass(frozen=True)
class Match:
    """A monument that is thought to be a site which the ledger has."""

    monument: Observation
    site: Observation
    why: str
    row: Entry


@dataclass(frozen=True)
class Matching:
    matches: list[Match]
    # Monuments that have sites in or around them without being any one of them, and why.
    others: list[str]


def proposals(rows: Collection[Observation], ledger: Ledger) -> Matching:
    """Which monuments are sites that the ledger has already, of those that it does not have.

    They are the same in two cases:

    - The monument is a single barrow by its name, and has a single site in it. It need not be much
      like it in shape, because the law's outline leaves a margin, and the site may be a point.
    - The monument and the site are mostly each other, whatever else is in the monument, and if
      either is a barrow then both are.

    An outline that the map draws around a whole group of barrows is never any one of them.
    """
    sites = [row for row in rows if _is_site(row)]
    monuments = [row for row in rows if row.source == MONUMENTS]
    tree = shapely.STRtree([row.geometry for row in sites])
    inside: dict[str, list[Observation]] = {}
    shared: Counter[str] = Counter()
    for row in monuments:
        inside[row.obs_id] = [
            site
            for site in (sites[index] for index in tree.query(row.geometry.buffer(1)))
            if within(site.geometry, row.geometry) >= MOSTLY
            or (site.geometry.area and within(row.geometry, site.geometry) >= MOSTLY)
        ]
        shared.update(site.founding for site in inside[row.obs_id])
    found, others = [], []
    for row in sorted(monuments, key=lambda each: each.obs_id):
        if ledger.resolve(row.founding) in ledger.entries:
            continue
        single = [each for each in inside[row.obs_id] if shared[each.founding] == 1]
        what = f"{_described(row)}:"
        match _same(row, single):
            case Observation() as site, why if entry := ledger.claimant(site.founding):
                kept = replace(entry, observations=(*entry.observations, row.founding))
                found.append(Match(row, site, why, kept))
            case _ if inside[row.obs_id]:
                listed = ", ".join(_described(each) for each in inside[row.obs_id][:3])
                more = len(inside[row.obs_id]) - 3
                others.append(f"{what} has {listed}{f' and {more} more' if more > 0 else ''}")
            case _:
                near = [
                    sites[index]
                    for index in tree.query(row.geometry, predicate="dwithin", distance=AROUND)
                    if within(sites[index].geometry, row.geometry) < MOSTLY
                ]
                others += [
                    f"{what} {row.geometry.distance(each.geometry):.0f} m from {_described(each)}"
                    for each in near
                    if shared[each.founding] == 0
                ]
    return Matching(found, others)


def _same(row: Observation, sites: Sequence[Observation]) -> tuple[Observation, str] | None:
    name = str(row.attrs["name"])
    if is_barrow(name):
        # What is several times as large is drawn around more than this.
        if len(sites) == 1 and sites[0].geometry.area <= 3 * row.geometry.area:
            return sites[0], "one barrow with one site in it"
        return None
    for site in sites:
        if site.class_ == "site.barrow" or not site.geometry.area:
            continue
        shares = within(site.geometry, row.geometry), within(row.geometry, site.geometry)
        if min(shares) >= MOSTLY:
            return site, f"{shares[0]:.0%} of the site is in it, and is {shares[1]:.0%} of it"
    return None


def _described(row: Observation) -> str:
    name = f' "{row.attrs["name"]}"' if row.attrs.get("name") else ""
    size = f"{row.geometry.area:.0f} m2" if row.geometry.area else "a point"
    return f"{row.obs_id}{name} ({row.class_}, {size})"


# What they add.


def enrich(versions: Iterable[Version], rows: Collection[Observation]) -> list[Version]:
    """Add to observed versions what the records say of them. Nothing that they have is changed,
    other than the point of a barrow, which takes the outline that was drawn from the air."""
    found = list(versions)
    if not any(row.source in (MONUMENTS, AERIAL, LISTED) for row in rows):
        return found
    found = _listed(found, [row for row in rows if row.class_ == "listing.building"])
    dug = {
        row.obs_id
        for row in rows
        if row.source == MONUMENTS
        or row.class_ == "site.barrow"
        or row.tags.get("historic") == "archaeological_site"
    }
    sites = [
        index
        for index, each in enumerate(found)
        if each.kind == "site" and each.class_ != "site.stone" and dug & set(each.evidence)
    ]
    traces = _Traces([row for row in rows if row.source == AERIAL])
    monuments = [row for row in rows if row.source == MONUMENTS]
    tree = shapely.STRtree([row.geometry for row in monuments])
    places = shapely.STRtree([found[index].geometry for index in sites])
    for index in sites:
        each = found[index]
        if each.class_ == "site.barrow" and not each.geometry.area:
            others = [found[sites[near]] for near in places.query(each.geometry.buffer(LONGEST))]
            each = traces.outline(each, [other for other in others if other is not each])
        around = [monuments[near] for near in tree.query(each.geometry)]
        parts = [row.obs_id for row in around if within(each.geometry, row.geometry) >= MOSTLY]
        added = tuple(sorted(set(parts) - set(each.evidence)))
        names = {row.obs_id: str(row.attrs["name"]) for row in monuments}
        own = next((names[entry] for entry in each.evidence if entry in names), None)
        each = replace(each, evidence=(*each.evidence, *added))
        found[index] = _dated(each, own, traces)
    return found


def _with(version: Version, attrs: Attributes, evidence: Sequence[str]) -> Version:
    """A version with attributes that it did not have."""
    return replace(
        version, attrs={**attrs, **version.attrs}, evidence=(*version.evidence, *evidence)
    )


def _listed(versions: list[Version], listings: Sequence[Observation]) -> list[Version]:
    """Give each listing to the building that it lies on. No other building gets anything from it,
    as a listed house says nothing of its shed or of the house next door."""
    places = [index for index, each in enumerate(versions) if each.kind == "building"]
    tree = shapely.STRtree([versions[index].geometry for index in places])
    chosen: dict[int, list[Observation]] = defaultdict(list)
    for row in sorted(listings, key=lambda each: each.obs_id):
        near = tree.query_nearest(row.geometry, max_distance=BESIDE)
        if near.size:
            # Where it is on two, they lie over each other, and the smaller is the finer drawing.
            smallest = min(near.tolist(), key=lambda at: versions[places[at]].geometry.area)
            chosen[places[smallest]].append(row)
    found = list(versions)
    for index, rows in chosen.items():
        # The highest grade, if a building has several entries.
        row = min(rows, key=lambda each: ("I", "II*", "II").index(str(each.attrs["listed_grade"])))
        name: Attributes = {"name": row.attrs["listed_name"]}
        found[index] = _with(versions[index], {**row.attrs, **name}, [each.obs_id for each in rows])
    return found


def _dated(version: Version, name: str | None, traces: "_Traces") -> Version:
    """Say what type of thing a site is and of what period, as far as the records do."""
    attrs: Attributes = {}
    evidence = []
    if name is not None:
        what = name_of_kind(name) if is_one_thing(name) else name
        types = [each[1] for each in _TYPES.finditer(what.lower())]
        ages = [age for word, age in _AGES.items() if re.search(rf"\b{word}\b", name.lower())]
        for term, words in (("site_type", types), ("period", ages)):
            if words:
                attrs[term] = "; ".join(dict.fromkeys(words))
                evidence.append(f"{term} (mapped): the name of its entry on the list")
    alone = version.class_ == "site.barrow"
    # Of a group, go by what comes first in its name.
    barrows = alone or "barrow" in re.split(r",| and ", (name or "").lower())[0]
    if row := traces.best(version.geometry, barrows, alone=alone):
        for term in ("site_type", "period"):
            if term not in attrs and (words := _terms(row, term, barrows)):
                attrs[term] = "; ".join(words)
                evidence.append(f"{term} (mapped): aerial mapping, record {row.attrs['reference']}")
    return _with(version, attrs, evidence)


def _terms(row: Observation, what: str, barrows: bool) -> list[str]:
    """The terms of a trace that go with the thing itself. Each trace has those of all that was ever
    there, such as the gun post that was dug into a barrow."""
    terms = [each for each in str(row.attrs.get(what) or "").split("; ") if each]
    if what == "period":
        own = [each for each in terms if each in PREHISTORIC] if barrows else []
        return own or [each for each in terms if each != "uncertain"]
    return [each for each in terms if _BARROW.search(each)] if barrows else terms


class _Traces:
    """What was drawn from the air. The pieces of one thing share the number of a record."""

    def __init__(self, rows: Sequence[Observation]) -> None:
        self.rows = rows
        self.tree = shapely.STRtree([row.geometry for row in rows])
        pieces = defaultdict(list)
        for row in rows:
            if self._is_barrow(row):
                pieces[row.attrs["reference"]].append(row.geometry)
        # An outline around each barrow, whether its mound, its ditch or both are drawn.
        self.barrows: Mapping[object, BaseGeometry] = {
            record: shapely.union_all(shapes).convex_hull for record, shapes in pieces.items()
        }

    @staticmethod
    def _is_barrow(row: Observation) -> bool:
        return bool(_BARROW.search(str(row.attrs.get("site_type") or "")))

    def outline(self, version: Version, others: Sequence[Version]) -> Version:
        """Give a barrow that is only a point its outline, if what was drawn there is one barrow and
        can be no other."""
        records = {
            row.attrs["reference"] for row in self._near(version.geometry) if self._is_barrow(row)
        }
        shapes = [
            (round(shape.centroid.distance(version.geometry), 3), str(record), shape)
            for record in records
            if (shape := self.barrows[record]).length <= 3 * LONGEST
            and shape.distance(version.geometry) <= NEAR
            and not any(
                other.class_ == "site.barrow" and within(other.geometry, shape) >= MOSTLY
                for other in others
            )
        ]
        if not shapes:
            return version
        _, record, shape = min(shapes, key=lambda each: each[:2])
        return replace(
            version,
            geometry=shape,
            evidence=(*version.evidence, f"outline (mapped): aerial mapping, record {record}"),
        )

    def _near(self, shape: BaseGeometry) -> list[Observation]:
        found = self.tree.query(shape, predicate="dwithin", distance=NEAR)
        return [self.rows[index] for index in sorted(found.tolist())]

    def best(self, shape: BaseGeometry, barrows: bool, *, alone: bool) -> Observation | None:
        """The trace that says most of what a site is.

        For one barrow it is a piece of the barrow whose middle is nearest. For anything else it is
        of whatever covers the most ground within the site, or around it if the site is a point.
        """
        rows = [each for each in self._near(shape) if not barrows or self._is_barrow(each)]
        # A corner of something else says nothing of a whole landscape.
        if shape.area and not alone:
            drawn = sum(row.geometry.area for row in rows if within(row.geometry, shape) >= MOSTLY)
            if drawn < LEAST * shape.area:
                return None
        if alone:
            return min(
                rows,
                key=lambda row: (
                    round(
                        self.barrows[row.attrs["reference"]].centroid.distance(shape.centroid), 3
                    ),
                    row.obs_id,
                ),
                default=None,
            )
        if shape.area:
            rows = [row for row in rows if within(row.geometry, shape) >= MOSTLY]
        total: Counter[tuple[object, object]] = Counter()
        for row in rows:
            total[row.attrs.get("site_type"), row.attrs.get("period")] += row.geometry.area
        largest = max(
            total.items(), key=lambda each: (round(each[1], 3), str(each[0])), default=None
        )
        if largest is None:
            return None
        kind = largest[0]
        return next(
            row for row in rows if (row.attrs.get("site_type"), row.attrs.get("period")) == kind
        )
