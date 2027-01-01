"""What kind of tree each one in a wood is: whether it keeps its leaves, and its genus.

Three observations speak of this, and often disagree. The forest inventory says what type a wood
is, but is out of date for many. The species map gives a species for each 10 m pixel. How much
greenness a wood loses in winter does not name a tree, but is the best judge of whether it loses its
leaves, other than where ivy keeps a broadleaved wood green. Trees outside woods have no source, and
get nothing.

Where the species map says larch it is taken to say nothing. In all five of the places that were
looked at on the ground where that was its main call, there was none: two were evergreen and three
were bare broadleaves. Two of those lose their greenness in winter, as a larch would, so that is no
reason to believe it either.

Each tree is judged by the pixels that it stands in, and not with the rest of its wood, so a wood
can have both evergreen and deciduous trees. A mixture finer than a pixel cannot be seen.
"""

from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass

import numpy as np
import shapely
from numpy.typing import NDArray

from cursus_pipeline.species_map import NO_SPECIES, SPECIES
from cursus_pipeline.tables import (
    DECIDUOUS,
    EVERGREEN,
    GENERA,
    MIXED,
    TREE_CERTAINTIES,
    TREE_KIND_CODES,
    TREE_KINDS,
    Observation,
    TreeKind,
)
from cursus_pipeline.tasks import Json

type Floats = NDArray[np.float64]
type Codes = NDArray[np.uint8]
type Indices = NDArray[np.int64]
type Mask = NDArray[np.bool_]


@dataclass(frozen=True)
class Rule:
    """All provisional. The numbers were chosen on SU14SW and SU04NW, and checked on SU14NW."""

    # A wood stays green if the vegetation index falls by less than the first of these in winter,
    # and loses its leaves if it falls by more than the second.
    green: float = 0.05
    bare: float = 0.13
    # The least confidence, in percent, with which the species map has to call a tree beech.
    sure: int = 60
    # How many trees of a wood have to have a genus for the wood to have a commonest one.
    most: int = 15
    # Greenness says nothing of a wood, or of a part of one, narrower than this, in metres.
    block: float = 30.0


RULE = Rule()

# The genera of the map's species. The two that are "other" have none, and nor do larches, which
# are not believed.
GENUS_OF: Mapping[str, str | None] = {
    "alder": "alder",
    "ash": "ash",
    "beech": "beech",
    "birch": "birch",
    "bishop pine": "pine",
    "coast redwood": "redwood",
    "common alder": "alder",
    "corsican pine": "pine",
    "douglas fir": "douglas_fir",
    "european larch": None,
    "grand fir": "fir",
    "hazel": "hazel",
    "holly": "holly",
    "hornbeam": "hornbeam",
    "hybrid larch": None,
    "hybrid poplar": "poplar",
    "japanese larch": None,
    "lawson cypress": "cypress",
    "lodgepole pine": "pine",
    "monterey pine": "pine",
    "norway maple": "maple",
    "norway spruce": "spruce",
    "oak": "oak",
    "other broadleaf": None,
    "other conifer": None,
    "red oak": "oak",
    "scots pine": "pine",
    "serbian spruce": "spruce",
    "sessile oak": "oak",
    "sitka spruce": "spruce",
    "sweet chestnut": "chestnut",
    "sycamore": "maple",
    "western hemlock": "hemlock",
    "western red cedar": "red_cedar",
    "yew": "yew",
}
# Scientific names of genera, as OpenStreetMap has them. *Prunus* is cherries as well as
# blackthorn, so that needs its species.
SCIENTIFIC: Mapping[str, str] = {
    "abies": "fir",
    "acer": "maple",
    "alnus": "alder",
    "betula": "birch",
    "carpinus": "hornbeam",
    "castanea": "chestnut",
    "chamaecyparis": "cypress",
    "corylus": "hazel",
    "crataegus": "hawthorn",
    "fagus": "beech",
    "fraxinus": "ash",
    "ilex": "holly",
    "larix": "larch",
    "picea": "spruce",
    "pinus": "pine",
    "populus": "poplar",
    "prunus spinosa": "blackthorn",
    "pseudotsuga": "douglas_fir",
    "quercus": "oak",
    "sequoia": "redwood",
    "taxus": "yew",
    "thuja": "red_cedar",
    "tsuga": "hemlock",
}

# Genera and habits are worked with as numbers, where -1 is none.
NAMES = tuple(GENERA)
HABITS = (EVERGREEN, DECIDUOUS, MIXED)
GREEN, BARE, EITHER = 0, 1, 2
NONE = -1
_HABIT = np.array([*(HABITS.index(habit) for habit in GENERA.values()), NONE])
BEECH, PINE = (NAMES.index(name) for name in ("beech", "pine"))
LARCHES = ("european larch", "hybrid larch", "japanese larch")
OTHERS = {"other broadleaf": BARE, "other conifer": GREEN}


def _by_species(values: Mapping[str, int]) -> Indices:
    """A table to look species codes up in."""
    found = np.full(256, NONE, dtype=np.int64)
    found[: len(SPECIES)] = [values[name] for name in SPECIES]
    return found


_GENUS_OF = _by_species(
    {name: NAMES.index(genus) if genus else NONE for name, genus in GENUS_OF.items()}
)
_HABIT_OF = _by_species(
    {
        name: HABITS.index(GENERA[genus]) if genus else OTHERS.get(name, NONE)
        for name, genus in GENUS_OF.items()
    }
)

_LARCH = np.isin(np.arange(256), [SPECIES.index(name) for name in LARCHES])

# What the inventory calls the woods whose trees it says something of.
INVENTORY = (
    "unknown",
    "Broadleaved",
    "Mixed mainly broadleaved",
    "Mixed mainly conifer",
    "Conifer",
)

# What settled a tree's kind, by the step of the rule. The first that fits wins.
DECIDED = (
    "nothing",
    "map tag",
    "stays green",
    "broadleaved but green",
    "beech",
    "loses leaves",
    "map and inventory",
)
# As bits: sources that say another habit than the one a tree was given, and whether the species
# map said larch, which was set aside.
OVERRULED = {"inventory": 1, "species map": 2, "larch": 4}


@dataclass(frozen=True)
class Evidence:
    """What the sources say at each tree."""

    # Codes of the species map and its confidence, in percent.
    species: Codes
    confidence: Codes
    # How much the vegetation index falls in winter, or NaN where that says nothing.
    drop: Floats
    # Positions in `INVENTORY`: what the inventory calls the wood.
    inventory: Codes
    # Which wood of the inventory each tree is in, or -1.
    wood: Indices
    # The genus that OpenStreetMap gives the wood, or -1.
    tagged: Indices


@dataclass(frozen=True)
class Found:
    """By tree: positions in `TREE_KINDS` and `DECIDED`, and bits of `OVERRULED`."""

    kind: Codes
    decided: Codes
    overruled: Codes


def nothing(count: int) -> Found:
    return Found(*(np.zeros(count, dtype=np.uint8) for _ in range(3)))


def decide(evidence: Evidence, rule: Rule) -> Found:
    """Apply the rule. Trees that are in no wood of the inventory, or that the species map does
    not cover, get a kind only if OpenStreetMap names one."""
    species, drop = evidence.species, evidence.drop
    count = len(species)
    inside = (species != NO_SPECIES) & (evidence.wood >= 0)
    genus, habit = _GENUS_OF[species], _HABIT_OF[species]
    broadleaved, mostly, conifer = (
        evidence.inventory == INVENTORY.index(name)
        for name in ("Broadleaved", "Mixed mainly broadleaved", "Conifer")
    )
    with np.errstate(invalid="ignore"):
        stays, loses = drop < rule.green, drop > rule.bare
        # A genus counts towards a wood's commonest where greenness does not speak against it.
        fits = np.where(habit == BARE, ~stays, ~loses)
    leading = {
        side: _commonest(evidence.wood, genus, inside & fits & (habit == side), rule.most)
        for side in (GREEN, BARE)
    }

    given = np.full(count, NONE)
    named = np.full(count, NONE)
    sure = np.zeros(count, dtype=np.int64)
    decided = np.zeros(count, dtype=np.uint8)

    def settle(
        step: str, where: Mask, side: Indices | int, chosen: Indices, certainty: int
    ) -> None:
        where = where & (decided == 0)
        given[where] = np.broadcast_to(side, count)[where]
        named[where] = chosen[where]
        sure[where] = certainty
        # Whatever has no habit was not settled.
        decided[where & (given != NONE)] = DECIDED.index(step)

    tagged = evidence.tagged
    settle("map tag", tagged != NONE, _HABIT[tagged], tagged, MAPPED)

    # Ivy keeps bare broadleaves green, but there can be evergreens that the inventory missed as
    # well, and nothing tells one from the other.
    unnamed = np.full(count, NONE)
    settle(
        "broadleaved but green",
        inside & stays & (broadleaved | mostly),
        EITHER,
        unnamed,
        CONJECTURAL,
    )

    # Conifers that stay green. Nothing says which, other than the species map.
    own = np.where((habit == GREEN) & (genus != NONE), genus, leading[GREEN])
    evergreen = np.where(own == NONE, PINE, own)
    settle("stays green", inside & stays, GREEN, evergreen, LEAF_INFERRED)

    # Conifers that lose their needles are larch, and one such wood has been seen, which the species
    # map calls beech. But most woods with these readings were broadleaves that the inventory has
    # wrong, and nothing here tells the two apart. So which genus it is stays open.
    open_ = conifer | (evidence.inventory == INVENTORY.index("Mixed mainly conifer"))

    beech = (
        ~open_ & (genus == BEECH) & (evidence.confidence >= rule.sure) & (leading[BARE] == BEECH)
    )
    settle("beech", inside & loses & beech, BARE, genus, BOTH_INFERRED)

    deciduous = np.where(open_, NONE, np.where(habit == BARE, genus, leading[BARE]))
    settle("loses leaves", inside & loses, BARE, deciduous, LEAF_INFERRED)

    # Greenness is no help, so go by the other two. Where they disagree, a wood that is called
    # broadleaved is, and the species map is the better of the two on one that is called conifer.
    side = np.where((habit == NONE) & conifer, GREEN, habit)
    side = np.where(broadleaved, BARE, side)
    lead = np.where(leading[BARE] != NONE, BARE, np.where(leading[GREEN] != NONE, GREEN, NONE))
    side = np.where(side == NONE, lead, side)
    chosen = np.where(side == BARE, deciduous, evergreen)
    settle("map and inventory", inside, side, chosen, CONJECTURAL)

    kind = _CODES[given, named, sure]
    kind[decided == 0] = 0
    inventory = np.where(broadleaved, BARE, np.where(conifer, GREEN, NONE))
    overruled = np.zeros(count, dtype=np.uint8)
    settled = decided != 0
    for source, says in (("inventory", inventory), ("species map", habit)):
        overruled[settled & (says != NONE) & (given != EITHER) & (says != given)] |= OVERRULED[
            source
        ]
    overruled[settled & _LARCH[species]] |= OVERRULED["larch"]
    return Found(kind, decided, overruled)


# Positions in `TREE_CERTAINTIES`.
CONJECTURAL, LEAF_INFERRED, BOTH_INFERRED, MAPPED = range(4)


def _codes() -> Codes:
    """The code of each habit, genus and certainty. The last genus is none."""
    table = np.zeros((len(HABITS), len(NAMES) + 1, len(TREE_CERTAINTIES)), dtype=np.uint8)
    for side, habit in enumerate(HABITS):
        for sure, (leaf, of_genus) in enumerate(TREE_CERTAINTIES):
            for number, name in enumerate(NAMES):
                if GENERA[name] == habit:
                    found = TreeKind(habit, leaf, name, of_genus)
                    table[side, number, sure] = TREE_KIND_CODES[found]
            if sure <= (CONJECTURAL if habit == MIXED else LEAF_INFERRED):
                table[side, NONE, sure] = TREE_KIND_CODES[TreeKind(habit, leaf)]
    return table


_CODES = _codes()


def _commonest(wood: Indices, genus: Indices, counted: Mask, most: int) -> Indices:
    """For each tree, the commonest genus of its wood, or -1 if too few of its trees have one."""
    found = np.full(len(wood), NONE)
    if not (wood >= 0).any():
        return found
    counted = counted & (genus != NONE) & (wood >= 0)
    counts = np.zeros((int(wood.max()) + 1, len(NAMES)), dtype=np.int64)
    np.add.at(counts, (wood[counted], genus[counted]), 1)
    leader = np.where(counts.sum(axis=1) >= most, counts.argmax(axis=1), NONE)
    found[wood >= 0] = leader[wood[wood >= 0]]
    return found


# Where trees are.


def inventory_at(wood: Indices, woods: Sequence[Observation]) -> Codes:
    """What the inventory calls the wood that each position is in, given `wood_at`."""
    codes = [
        INVENTORY.index(value) if (value := row.attrs.get("value")) in INVENTORY else 0
        for row in woods
    ]
    found: Codes = np.array([*codes, 0], dtype=np.uint8)[wood]
    return found


# Woods of the inventory where there is nothing to tell the kind of, because the trees that the
# pixels showed have gone, or are not trees.
NOT_WOODS = frozenset({"cover.wood.felled"})


def wood_at(eastings: Floats, northings: Floats, woods: Sequence[Observation]) -> Indices:
    """Which of some woods each position is in, or -1."""
    return _inside(
        eastings,
        northings,
        [
            row.geometry
            if row.class_.startswith("cover.wood") and row.class_ not in NOT_WOODS
            else shapely.Point()
            for row in woods
        ],
    )


def _inside(eastings: Floats, northings: Floats, shapes: Sequence[shapely.Geometry]) -> Indices:
    found = np.full(len(eastings), NONE)
    if shapes and len(eastings):
        tree = shapely.STRtree(shapely.points(eastings, northings))
        shape, place = tree.query(np.array(shapes, dtype=object), predicate="intersects")
        found[place] = shape
    return found


def in_block(
    eastings: Floats, northings: Floats, woods: Sequence[Observation], width: float
) -> Mask:
    """Whether each position is in a part of a wood that is at least so wide. Woods side by side
    count as one."""
    shapes = [row.geometry for row in woods if row.class_.startswith("cover.wood")]
    if not shapes:
        return np.zeros(len(eastings), dtype=np.bool_)
    # A little more than is taken off, as the corners do not grow back.
    wide = shapely.union_all(shapes).buffer(-width / 2).buffer(width / 2 + 5)
    shapely.prepare(wide)
    inside: Mask = shapely.contains_xy(wide, eastings, northings)
    return inside


def tagged_at(eastings: Floats, northings: Floats, rows: Collection[Observation]) -> Indices:
    """The genus that OpenStreetMap gives the wood that each position is in, or -1."""
    named = [
        (row.geometry, genus)
        for row in rows
        if row.role == "wood" and (genus := genus_of(row.tags)) is not None
    ]
    at = _inside(eastings, northings, [geometry for geometry, _ in named])
    genera = np.array([*(NAMES.index(genus) for _, genus in named), NONE])
    found: Indices = genera[at]
    return found


def genus_of(tags: Mapping[str, object]) -> str | None:
    """The genus in the tags of a wood, if they name one and no more than one."""
    for tag in ("species", "taxon", "genus"):
        words = str(tags.get(tag) or "").lower().split()
        if not words or any(";" in word for word in words):
            continue
        for name in (" ".join(words[:2]), words[0]):
            if name in SCIENTIFIC:
                return SCIENTIFIC[name]
    return None


def summary(found: Found, evidence: Evidence) -> dict[str, Json]:
    """Counts of trees, for the record of the task."""
    kinds = [TREE_KINDS[code] for code in range(len(TREE_KINDS))]
    counts = np.bincount(found.kind, minlength=len(kinds)).tolist()
    habits: dict[str, int] = {}
    genera: dict[str, int] = {}
    for kind, count in zip(kinds, counts, strict=True):
        if kind is None or not count:
            continue
        for into, name, confidence in (
            (habits, kind.habit, kind.habit_confidence),
            (genera, kind.genus or "none", kind.genus_confidence or ""),
        ):
            label = f"{name} {confidence}".strip()
            into[label] = into.get(label, 0) + count
    larch = found.overruled & OVERRULED["larch"] != 0
    deciduous = np.array([kind is not None and kind.habit == DECIDUOUS for kind in kinds])
    conifer = evidence.inventory == INVENTORY.index("Conifer")
    mostly = conifer | (evidence.inventory == INVENTORY.index("Mixed mainly conifer"))
    falls = np.isin(found.decided, [DECIDED.index(step) for step in ("beech", "loses leaves")])
    return {
        "habits": habits,
        "genera": dict(sorted(genera.items())),
        "decided": {
            name: int(count)
            for name, count in zip(
                DECIDED, np.bincount(found.decided, minlength=len(DECIDED)), strict=True
            )
        },
        "overruled": {
            name: int((found.overruled & bit != 0).sum()) for name, bit in OVERRULED.items()
        },
        "inventory_conifers": {
            "all": int(conifer.sum()),
            "deciduous": int((conifer & deciduous[found.kind]).sum()),
        },
        # Those whose genus is left open because they could be.
        "could_be_larch": int((mostly & falls).sum()),
        "mapped_larches": {
            "in_woods": int(larch.sum()),
            "evergreen": int((larch & ~deciduous[found.kind]).sum()),
            "deciduous": int((larch & deciduous[found.kind]).sum()),
        },
    }
