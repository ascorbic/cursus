"""What changed between two snapshots of a source, for the features that have persistent identity.

Nothing here decides anything. It finds the observations that are gone or have changed a lot, says
what overlaps them, and proposes rows for the ledger. A person settles each one, by applying the
proposals that are right and writing the others by hand.
"""

from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace

import shapely
from shapely.geometry.base import BaseGeometry

from cursus_pipeline.authored import AuthoredVersion
from cursus_pipeline.identity import NEAR, Entry, Ledger, fingerprint, fits, recorded
from cursus_pipeline.tables import KINDS, Observation

# An observation has changed suspiciously if its old and new shapes share less than this part of
# the larger of them. Lines are held to more, so that a way cut in two is always noticed. Areas are
# held to less, because outlines are often shifted a metre or two to fit newer imagery.
LEAST: Mapping[str, float] = {
    "barrier": 0.8,
    "way": 0.8,
    "building": 0.6,
    "wood": 0.6,
    "site": 0.6,
    "thing": 0.8,
    "line": 0.8,
}
# Anything that shares at least this part of either shape is listed as overlapping.
OVERLAP = 0.2
# And from here on, one shape is mostly within the other.
MOSTLY = 0.5


def covered(one: BaseGeometry, other: BaseGeometry) -> float:
    """How much of one shape another covers, from 0 to 1. Lines and points need only be near."""
    reach = other if one.area and other.area else other.buffer(NEAR)
    whole = one.area or one.length
    if not whole:
        return float(reach.covers(one))
    shared = one.intersection(reach)
    return float((shared.area if one.area else shared.length) / whole)


def alike(one: BaseGeometry, other: BaseGeometry) -> float:
    """The part of the larger of two shapes that they share, from 0 to 1."""
    return min(covered(one, other), covered(other, one))


@dataclass(frozen=True)
class Finding:
    """One thing for a person to look at."""

    what: str
    evidence: tuple[str, ...]
    proposal: str
    # The ledger's rows if the proposal is accepted.
    rows: tuple[Entry, ...] = ()
    # Other rows that a person could use instead, with what each choice means.
    choices: tuple[tuple[str, tuple[Entry, ...]], ...] = ()


@dataclass
class Review:
    compared: int = 0
    # Observations that the ledger has nothing for, so no published feature rests on them.
    unrecorded: int = 0
    gone: list[Finding] = field(default_factory=list)
    changed: list[Finding] = field(default_factory=list)
    # New observations where there is an authored feature that the source never had before.
    authored: list[Finding] = field(default_factory=list)
    # New observations that belong to a source tile that is not mirrored.
    elsewhere: list[str] = field(default_factory=list)

    @property
    def findings(self) -> list[Finding]:
        return [*self.gone, *self.changed, *self.authored]

    def rows(self) -> dict[str, Entry]:
        """Every proposed row, by feature."""
        return {row.feature: row for each in self.findings for row in each.rows}

    def lines(self) -> Iterable[str]:
        """The report, for a person to read."""
        yield f"{self.compared} published features compared"
        if self.unrecorded:
            yield f"{self.unrecorded} more stand for no active feature, so they decide nothing"
        for title, found in (
            ("no longer in the source", self.gone),
            ("changed suspiciously", self.changed),
            ("new, over an authored feature", self.authored),
        ):
            yield f"{title}: {len(found)}"
            for each in found:
                yield f"  {each.what}"
                yield from (f"    {line}" for line in each.evidence)
                yield f"    proposal: {each.proposal}"
                yield from (f"      {row.line()}" for row in each.rows)
                for meaning, rows in each.choices:
                    yield f"    or: {meaning}"
                    yield from (f"      {row.line()}" for row in rows)
        yield f"new, but of a tile that is not mirrored: {len(self.elsewhere)}"
        yield from (f"  {each}" for each in self.elsewhere)


def compare(
    old: Collection[Observation],
    sure: Collection[str],
    new: Collection[Observation],
    ledger: Ledger,
    versions: Iterable[AuthoredVersion],
    shown: Mapping[str, Mapping[str, str]],
    tiles: Collection[str],
) -> Review:
    """Compare two snapshots.

    `sure` are the old observations that would be in the new snapshot if they were still there.
    `shown` has, for each reconstruction, the version that it selects of each feature, with the old
    snapshot. `tiles` are the source tiles that the new one has.
    """
    return _Comparison(old, sure, new, ledger, versions, shown, tiles).review()


class _Comparison:
    def __init__(
        self,
        old: Collection[Observation],
        sure: Collection[str],
        new: Collection[Observation],
        ledger: Ledger,
        versions: Iterable[AuthoredVersion],
        shown: Mapping[str, Mapping[str, str]],
        tiles: Collection[str],
    ) -> None:
        self.old = {each.founding: each for each in old if each.role in KINDS}
        self.new = {each.founding: each for each in new if each.role in KINDS}
        self.sure = sure
        self.ledger = ledger
        self.versions = list(versions)
        self.authored = {each.feature for each in self.versions}
        self.shown = shown
        self.tiles = tiles
        self.rows = list(self.new.values())
        self.tree = shapely.STRtree([each.geometry for each in self.rows])

    def review(self) -> Review:
        review = Review()
        for founding, before in sorted(self.old.items()):
            if founding not in self.sure:
                continue
            entry = self.ledger.claimant(founding)
            if entry is None:
                review.unrecorded += 1
                continue
            review.compared += 1
            after = self.new.get(founding)
            if after is None:
                review.gone.append(self._gone(entry, before))
            elif (reasons := self._reasons(entry, before, after)) and not _settled(
                entry, before, after
            ):
                review.changed.append(self._changed(entry, before, after, reasons))
        review.authored = list(self._over_authored())
        review.elsewhere = [
            f"{_name(each)} belongs to {each.owner_tile}"
            for founding, each in sorted(self.new.items())
            if founding not in self.old and each.owner_tile not in self.tiles
        ]
        return review

    # Evidence.

    def _near(self, kind: str, shape: BaseGeometry) -> list[Observation]:
        """What the new snapshot has of a kind where a shape is, most alike first."""
        found = [
            self.rows[index]
            for index in self.tree.query(shape, predicate="dwithin", distance=NEAR)
            if self.rows[index].role == kind
        ]
        found = [
            each
            for each in found
            if max(covered(shape, each.geometry), covered(each.geometry, shape)) >= OVERLAP
        ]
        return sorted(
            found, key=lambda each: (-round(alike(shape, each.geometry), 6), each.founding)
        )

    def _is_new(self, each: Observation) -> bool:
        return each.founding not in self.old and self.ledger.claimant(each.founding) is None

    def _reasons(self, entry: Entry, before: Observation, after: Observation) -> list[str]:
        """How an observation that kept its identifier has changed, if that is suspicious."""
        reasons = []
        if before.class_ != after.class_:
            reasons.append(f"its class was {before.class_} and is now {after.class_}")
        shared = alike(before.geometry, after.geometry)
        if shared < LEAST[before.role]:
            moved = before.geometry.centroid.distance(after.geometry.centroid)
            sizes = [fingerprint(each.geometry)[1] for each in (before, after)]
            reasons.append(
                f"its old and new shapes share {shared:.0%} of the larger: its middle moved "
                f"{moved:.0f} m, and its size went from {sizes[0]} to {sizes[1]}"
            )
        elif not fits(entry, after.geometry):
            reasons.append("it no longer fits the place and size in the ledger")
        if after.owner_tile not in self.tiles:
            reasons.append(f"it now belongs to {after.owner_tile}, which is not mirrored")
        return reasons

    # Proposals.

    def _gone(self, entry: Entry, before: Observation) -> Finding:
        shape, kind = before.geometry, before.role
        candidates = [
            each
            for each in self._near(kind, shape)
            # One that was there before only matters if it has grown over this.
            if self._is_new(each)
            or (
                (was := self.old.get(each.founding))
                and covered(shape, was.geometry) < MOSTLY <= covered(shape, each.geometry)
            )
        ]
        fresh = [each for each in candidates if self._is_new(each)]
        same = [each for each in fresh if alike(shape, each.geometry) >= LEAST[kind]]
        parts = [each for each in fresh if covered(each.geometry, shape) >= MOSTLY]
        around = [each for each in candidates if covered(shape, each.geometry) >= MOSTLY]
        rows: Sequence[Entry]
        others = tuple(each for each in entry.observations if each != before.founding)
        if len(same) == 1:
            proposal = "the same feature under another identifier, so it keeps its ID"
            rows = [_refreshed(entry, before.founding, same[0])]
        elif others:
            # Its place and size then have to be those of what is left.
            proposal = f"the same feature, which {', '.join(others)} still stands for"
            rows = [replace(entry, observations=others)]
        elif len(parts) > 1:
            proposal, rows = self._left(entry, "split", [self._feature(each) for each in parts])
        elif around:
            proposal, rows = self._left(entry, "merged", [self._feature(around[0])])
        else:
            proposal, rows = self._left(entry, "gone", [])
        return Finding(
            f"{entry.feature}: {_name(before)}",
            tuple(self._overlap(shape, each) for each in candidates) or ("nothing overlaps it",),
            proposal,
            tuple(rows),
        )

    def _changed(
        self, entry: Entry, before: Observation, after: Observation, reasons: list[str]
    ) -> Finding:
        shape = before.geometry
        fresh = [each for each in self._near(before.role, shape) if self._is_new(each)]
        parts = [
            each
            for each in fresh
            if covered(each.geometry, shape) >= MOSTLY > covered(each.geometry, after.geometry)
        ]
        successor = recorded(self.ledger.unused(after.founding), after)
        within = covered(after.geometry, shape) >= MOSTLY
        rows: Sequence[Entry]
        if parts and within:
            others = [self._feature(each) for each in parts]
            proposal, rows = self._left(entry, "split", [successor, *others])
        elif within or covered(shape, after.geometry) >= MOSTLY:
            proposal = "the same feature, so only its place and size are brought up to date"
            kept = _refreshed(entry, before.founding, after)
            rows = [] if kept == entry else [kept]
        else:
            proposal, rows = self._left(entry, "gone", [])
            proposal += "; the identifier now stands for a new feature"
            rows = [*rows, successor]
        if before.attrs.get("name") != after.attrs.get("name"):
            names = (each.attrs.get("name") for each in (before, after))
            reasons = [*reasons, "its name was {} and is now {}".format(*names)]
        return Finding(
            f"{entry.feature}: {_name(before)}",
            (*reasons, *(self._overlap(shape, each) for each in fresh)),
            proposal,
            tuple(rows),
        )

    def _over_authored(self) -> Iterable[Finding]:
        seen = {
            entry.feature for each in self.old if (entry := self.ledger.claimant(each)) is not None
        }
        for version in self.versions:
            entry = self.ledger.entries.get(version.feature)
            if entry is None or not entry.active or entry.observations or entry.feature in seen:
                continue
            for each in self._near(version.kind, version.geometry):
                if not self._is_new(each):
                    continue
                kept = replace(entry, observations=(each.founding,))
                other = self._feature(each)
                left = replace(
                    entry,
                    status="retired",
                    fate="continues",
                    into=(other.feature,),
                    reconstructions=tuple(
                        sorted(name for name, found in self.shown.items() if entry.feature in found)
                    ),
                )
                yield Finding(
                    f"{entry.feature} ({version.version}): {_name(each)}",
                    (self._overlap(version.geometry, each),),
                    "none, so the two stay separate",
                    choices=(
                        ("they are the same, and it keeps its ID", (kept,)),
                        (
                            f"they are the same, under the new ID. Use {other.feature} in the "
                            "authored file too",
                            (left, other),
                        ),
                    ),
                )

    def _left(self, entry: Entry, fate: str, into: Sequence[Entry]) -> tuple[str, Sequence[Entry]]:
        """Rows for a feature that the source no longer has."""
        kept = entry.feature in self.authored
        left = replace(
            entry,
            status="active" if kept else "retired",
            observations=() if kept else entry.observations,
            fate=fate,
            into=tuple(each.feature for each in into),
            reconstructions=tuple(
                sorted(
                    name
                    for name, found in self.shown.items()
                    # Where an authored version was selected, it still is.
                    if found.get(entry.feature) == "observed"
                )
            ),
        )
        proposal = fate if not into else f"{fate} into {', '.join(left.into)}"
        if kept:
            proposal += ", but still in the authored files"
        known = self.ledger.entries
        return proposal, [left, *(each for each in into if each.feature not in known)]

    def _feature(self, each: Observation) -> Entry:
        """The feature that a new observation stands for, recorded already or not."""
        return self.ledger.claimant(each.founding) or recorded(
            self.ledger.unused(each.founding), each
        )

    def _overlap(self, shape: BaseGeometry, each: Observation) -> str:
        new = "new" if each.founding not in self.old else "there before, and has grown"
        return (
            f"overlaps {_name(each)}, {new}: it covers {covered(shape, each.geometry):.0%} of the "
            f"old shape, which covers {covered(each.geometry, shape):.0%} of it"
        )


def _name(each: Observation) -> str:
    name = f' "{each.attrs["name"]}"' if each.attrs.get("name") else ""
    (east, north), size = fingerprint(each.geometry)
    return f"{each.founding}{name}, {each.class_} of size {size} at {east}, {north}"


def _refreshed(entry: Entry, before: str, after: Observation) -> Entry:
    """An entry that keeps its ID, resting on an observation as it is now."""
    at, size = fingerprint(after.geometry)
    observations = tuple(after.founding if each == before else each for each in entry.observations)
    return replace(entry, observations=observations, tile=after.owner_tile, at=at, size=size)


def _settled(entry: Entry, before: Observation, after: Observation) -> bool:
    """Whether a change has been accepted, which brings the entry's place and size up to date."""
    old, new = (_refreshed(entry, each.founding, each) for each in (before, after))
    return entry == new != old
