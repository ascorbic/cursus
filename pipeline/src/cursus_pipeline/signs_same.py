"""Which records of a survey are one sign that was recorded twice, and which only look like it.

Drives put one sign up to 30 m apart along the road, and hardly apart across it. A reading says
what a sign is well, and where it is badly. So two records of one kind that are on one side of the
road and near each other along it are one sign, unless something shows that they are two: a
photograph with both in it, or a drive that by itself puts them well apart. Where that is not
enough to go on, the records are left apart and each says that it may be a repeat.
"""

import math
from collections.abc import Callable, Sequence
from dataclasses import dataclass

from cursus_pipeline import signs_reading
from cursus_pipeline.signs_reading import LIMITS, VAGUE, WORDED, Plate, close, words

# How far apart along the road, and across it, two records of one kind are still taken for one.
ALONG = 30.0
ACROSS = 14.0
# How sure it must be that both were seen on one side of the road.
SIDED = 0.2
# The same for two that have the same words on them, which few signs near each other have.
WORDS_ALONG = 70.0
WORDS_ACROSS = 14.0
# Two that are this near along the road, and were not seen on its two sides,
# may be one, and are for someone to look at.
NEAR_ALONG = 45.0
# What one drive by itself puts further apart than this, along the road, is two signs.
OWN = 9.0
# What says so little of a sign that two of them being alike means little.
PLAIN = frozenset({"other notice", "small print notice", signs_reading.PRIVATE})


@dataclass(frozen=True)
class Spot:
    """A record, as far as it matters for whether it is another one again."""

    east: float
    north: float
    # The direction of the road there, whichever way, in radians.
    road: float
    # What is on the faces that were read, each face by itself.
    faces: tuple[tuple[Plate, ...], ...]
    names: tuple[str, ...]
    # Which side of the road it was seen on, looking along `road`: -1 is left, and 1 right.
    side: float = 0.0


def apart(one: Spot, other: Spot) -> tuple[float, float]:
    """How far apart two records are along the road and across it."""
    east, north = other.east - one.east, other.north - one.north
    ux, uy = math.sin(one.road), math.cos(one.road)
    return abs(east * ux + north * uy), abs(east * uy - north * ux)


def sides(one: Spot, other: Spot) -> float:
    """Whether two records were seen on one side of the road, 1, or on its two sides, -1."""
    turned = math.cos(one.road - other.road) < 0
    return one.side * (-other.side if turned else other.side)


def same_words(one: Plate, other: Plate) -> bool:
    """Whether most of what was read on the plate with fewer words is on the other too."""
    said = words(one.text), words(other.text)
    few, many = sorted(said, key=len)
    long = [each for each in few if len(each) > 2]
    found = sum(any(close(each, word) for word in many) for each in long)
    return len(long) > 0 and found >= 0.6 * len(long)


def alike(one: Plate, other: Plate) -> bool:
    """Whether two plates are of one kind, with the same number."""
    if one.sign != other.sign or one.sign in VAGUE:
        return False
    if one.value and other.value and one.value != other.value:
        return False
    if one.sign in WORDED | PLAIN and words(one.text) and words(other.text):
        return same_words(one, other)
    return one.sign not in PLAIN | {"street name"}


def worded(one: Plate, other: Plate) -> bool:
    """Whether two plates are known for one by their words."""
    kinds = WORDED | PLAIN
    return one.sign in kinds and other.sign in kinds and same_words(one, other)


def shares(one: Spot, other: Spot, test: Callable[[Plate, Plate], bool]) -> bool:
    return any(
        test(a, b) for mine in one.faces for yours in other.faces for a in mine for b in yours
    )


def one_sign(one: Spot, other: Spot) -> bool:
    """Whether two records are of one sign, going by where they are and what they say."""
    along, across = apart(one, other)
    if sides(one, other) < SIDED:
        return False
    if along <= ALONG and across <= ACROSS and shares(one, other, alike):
        return True
    return along <= WORDS_ALONG and across <= WORDS_ACROSS and shares(one, other, worded)


def maybe_one(one: Spot, other: Spot) -> bool:
    """Whether two records that were left apart could still be one sign."""
    along, across = apart(one, other)
    return (
        along <= NEAR_ALONG
        and across <= ACROSS
        and sides(one, other) > -SIDED
        and (shares(one, other, alike) or shares(one, other, worded))
    )


def merged(
    spots: Sequence[Spot], two: Callable[[Spot, Spot], bool], same: Callable[[Spot, Spot], bool]
) -> list[list[int]]:
    """Which records are one sign, nearest first. `two` says of two records that something shows
    them to be two signs. No record joins a lot that it is known to be apart from."""
    pairs = sorted(
        (sum(apart(one, spots[j])), i, j)
        for i, one in enumerate(spots)
        for j in range(i + 1, len(spots))
        if same(one, spots[j])
    )
    of = list(range(len(spots)))
    members = {each: [each] for each in of}
    for _, i, j in pairs:
        mine, yours = of[i], of[j]
        if mine == yours:
            continue
        # Each must be near enough to all of the other lot, so that a row of signs stays a row.
        if any(
            two(spots[a], spots[b]) or apart(spots[a], spots[b])[0] > WORDS_ALONG
            for a in members[mine]
            for b in members[yours]
        ):
            continue
        members[mine] += members.pop(yours)
        for each in members[mine]:
            of[each] = mine
    return sorted(members.values())


def belong(one: Sequence[Plate], other: Sequence[Plate]) -> bool:
    """Whether two faces that were both read can be the two sides of one post: a speed limit on
    each, or one sign on both. What only happens to be near is another thing."""
    kinds = [{plate.sign for plate in each} for each in (one, other)]
    if not kinds[0] - VAGUE or not kinds[1] - VAGUE:
        return not (kinds[0] and kinds[1])
    return bool(kinds[0] & kinds[1]) or all(each & LIMITS for each in kinds)
