"""What a sign says: the closed question that a model is asked of a crop, and how its answers about
several crops are made into one.

The model is asked only what can be seen: which of a fixed set of signs each plate is, by shape and
colour and then by what is on it, and the digits, arrow and words. Diagram numbers, in the Traffic
Signs Regulations and General Directions 2016, are looked up here. One answer is never relied on:
what several photographs agree on is taken, line by line, and only what they contradict each other
about, or what one poor view alone shows, is left for someone to check.
"""

import re
from collections import defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from typing import Any

# What the model picks from: a family, and a member of it, with the diagram number if it has one.
# Where a number or words are part of the sign they are asked for separately.
TRIANGLES: Mapping[str, str] = {
    "crossroads": "504.1",
    "T-junction": "505.1",
    "side road": "506.1",
    "staggered junction": "507.1",
    "roundabout": "510",
    "bend": "512",
    "junction on a bend": "512.1",
    "double bend": "513",
    "road narrows both sides": "516",
    "road narrows one side": "517",
    "dual carriageway ends": "520",
    "two-way traffic": "521",
    "steep hill down": "523.1",
    "steep hill up": "524.1",
    "hump bridge": "528",
    "height in a triangle": "530",
    "traffic signals": "543",
    "zebra crossing": "544",
    "pedestrians": "544.1",
    "children": "545",
    "cattle": "548",
    "sheep": "549",
    "horse without rider": "550",
    "horse and rider": "550.1",
    "deer": "551",
    "cattle grid": "552",
    "words in a triangle": "554",
    "uneven road": "556",
    "skidding car": "557",
    "road humps": "557.1",
    "falling rocks": "559",
    "exclamation mark": "562",
    "tank": "582",
    "lorry on a slope": "583",
    "bicycle": "950",
}
RINGS: Mapping[str, str] = {
    "speed number": "670",
    "lorry weight limit": "622.1A",
    "weight limit": "626.2A",
    "width limit": "629A",
    "height limit": "629.2A",
    "car and motorcycle": "619",
    "no right turn": "612",
    "no left turn": "613",
    "no U-turn": "614",
    "give way to oncoming": "615",
}
SIGNS: Mapping[str, str] = {
    **{f"red triangle: {name}": number for name, number in TRIANGLES.items()},
    "red triangle: other": "",
    **{f"red ring: {name}": number for name, number in RINGS.items()},
    "red ring: other": "",
    "red disc with white bar: no entry": "616",
    "white disc with black diagonal: national speed limit": "671",
    "triangle point down: give way": "602",
    "octagon: stop": "601.1",
    "chevron board": "515",
    "blue disc: turn": "606",
    "blue disc: keep left or right": "610",
    "blue disc: mini-roundabout": "611.1",
    "blue disc: other": "",
    "zone sign: 20 zone": "674",
    "zone sign: end of 20 zone": "675",
    "blue square: parking": "801",
    "blue square: no through road": "816",
    "blue square: other": "",
    "no waiting or clearway": "642",
    "direction sign: white": "",
    "direction sign: green": "",
    "direction sign: brown tourist": "",
    "direction sign: military, red border": "",
    "finger post: footpath, bridleway or byway": "",
    "village or town name": "",
    "plate of words under a sign": "",
    "street name": "",
    "bus stop": "",
    "range warning: barred red ring over a red panel": "",
    "range warning: yellow danger board": "",
    "military notice": "",
    "small print notice": "",
    "other notice": "",
    "speed watch": "",
    "speed display": "",
    "business, farm, house or advertisement": "",
    "other": "",
    "unreadable": "",
}
NOTICES = frozenset(
    {
        "street name",
        "range warning: barred red ring over a red panel",
        "range warning: yellow danger board",
        "military notice",
        "small print notice",
        "other notice",
    }
)
# The speed limits, of which one is on the back of another where it changes.
LIMITS = frozenset(
    {"red ring: speed number", "white disc with black diagonal: national speed limit"}
)
PRIVATE = "business, farm, house or advertisement"
# Those that say nothing of what a sign is.
VAGUE = frozenset({"unreadable", "other", "red triangle: other", "red ring: other"})
# Those whose words are what they are. For others, words are an extra.
WORDED = frozenset(
    {
        "direction sign: white",
        "direction sign: green",
        "direction sign: brown tourist",
        "direction sign: military, red border",
        "village or town name",
        "street name",
    }
)
SIDES = ("front", "back", "edge", "no sign")

INSTRUCTIONS = """\
You are shown one small square cut from a street-level photograph taken in Britain. Look at the \
sign or board on a post, wall or frame nearest to its middle, with everything that is on the same \
post. Say only what you can see in this picture. Do not say what such a sign usually says.

side: "front" if there is anything on it: a symbol, a band, stripes, digits or words. Many faces \
are on a plain grey or yellow square, and may look dark against the sky. "back" if it is plain all \
over, with a post or brackets across it, "edge" if it is too side-on to tell, "no sign" if what \
is in the middle is no sign or board: a bare post, tree, fence, gate, bin, lamp, vehicle, window, \
road marking, a marker post with no board.

plates: one for each plate on the post, from the top. Leave it empty for "back", "edge" and "no \
sign", but for a back that is an octagon or a triangle pointing down give that one plate.
- sign: pick by shape and colour first, and then by what is on it.
  A red-edged white triangle pointing up is a "red triangle". A white disc with a red edge is a \
"red ring". A white disc with one black diagonal band and no red is the national speed limit, \
often above a red ring. A wide board with nothing on it but thick V-shaped stripes, lying on their \
side, black and white, is a chevron board: only if you can see the V shapes.
  A red ring with a red bar across it and nothing else in it, on a tall white board with a red \
panel of words below, is a range warning. It is no road sign.
  A solid red disc with a level white bar in it is "no entry", also on a white board with words \
below it.
  A tall white board of small print is a "small print notice".
  A flag-shaped or rectangular sign with place names and arrows is a direction sign, by its \
background colour. A name alone on a board at the edge of a place is a village name.
  Pick "unreadable" if you see that there is a plate but not what it is, and "other" if you see \
what it is and it is not in the list. Never pick the nearest thing because nothing fits.
- value: the digits on it, for a speed, weight, width or height limit, as "30" or "18T". Otherwise \
"".
- arrow: the way that an arrow, chevrons, a flag or a bend points first, or "none".
- text: the words on it, exactly as written, with " / " between lines and "..." for what you \
cannot read. "" if it has none.
left, right: the columns of the picture, in pixels from its left, where the sign begins and ends.
clear: "yes" if you can see its shape, its colours and what is on it, "partly", or "no".
"""

SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "side": {"type": "string", "enum": list(SIDES)},
        "plates": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "sign": {"type": "string", "enum": list(SIGNS)},
                    "value": {"type": "string"},
                    "arrow": {
                        "type": "string",
                        "enum": ["left", "right", "ahead", "both", "none"],
                    },
                    "text": {"type": "string"},
                },
                "required": ["sign", "value", "arrow", "text"],
                "additionalProperties": False,
            },
        },
        "left": {"type": "integer"},
        "right": {"type": "integer"},
        "clear": {"type": "string", "enum": ["yes", "partly", "no"]},
    },
    "required": ["side", "plates", "left", "right", "clear"],
    "additionalProperties": False,
}


@dataclass(frozen=True)
class Plate:
    """One plate of those on a post, as it was seen."""

    sign: str  # one of SIGNS
    value: str = ""
    arrow: str = "none"
    text: str = ""

    @property
    def diagram(self) -> str:
        return SIGNS.get(self.sign, "")


@dataclass(frozen=True)
class Reading:
    """What a model said of one crop."""

    side: str  # one of SIDES
    plates: tuple[Plate, ...]
    left: float  # the sign's edges in the crop, in its pixels
    right: float
    clear: str = "yes"  # "yes", "partly" or "no"

    @property
    def is_sign(self) -> bool:
        return self.side != "no sign"

    @property
    def what(self) -> str:
        """Whose sign it is, by the first plate that says."""
        for plate in self.plates:
            if plate.sign not in VAGUE:
                return sort_of(plate.sign)
        return "unknown"


def sort_of(sign: str) -> str:
    return "notice" if sign in NOTICES else "private sign" if sign == PRIVATE else "road sign"


def reading_from(answer: Mapping[str, Any], size: int) -> Reading:
    left, right = sorted((float(answer["left"]), float(answer["right"])))
    return Reading(
        side=answer["side"],
        plates=tuple(
            Plate(
                each["sign"],
                re.sub(r"[^0-9A-Z'\".]", "", each["value"].upper()),
                each["arrow"],
                each["text"].strip(),
            )
            for each in answer["plates"]
        ),
        left=min(max(left, 0), size),
        right=min(max(right, 0), size),
        clear=answer["clear"],
    )


# Whether two answers can be about one sign


def words(text: str) -> list[str]:
    """The words of a text, without what could not be read."""
    return [each for each in re.findall(r"[a-z0-9&']+", text.lower()) if len(each) > 1]


def close(one: str, other: str) -> bool:
    """Whether two words are one that was read a little differently. Numbers are not guessed at."""
    if one == other:
        return True
    if any(map(str.isdigit, one + other)) or min(len(one), len(other)) < 4:
        return False
    return SequenceMatcher(None, one, other).ratio() >= 0.75


def alike(one: Plate, other: Plate) -> float:
    """How well two plates go together, from 0 for two that cannot be one thing to 1."""
    if one.sign in VAGUE or other.sign in VAGUE:
        return 0.4
    if one.sign == other.sign:
        if one.value and other.value and one.value != other.value:
            return 0.0
        said = words(one.text), words(other.text)
        if one.sign in WORDED and all(said):
            return 1.0 if any(close(a, b) for a in said[0] for b in said[1]) else 0.1
        return 0.7 if one.sign in ("other notice", PRIVATE) else 1.0
    if sort_of(one.sign) == sort_of(other.sign) != "road sign":
        return 0.6
    directions = [each.sign.startswith(("direction sign", "village")) for each in (one, other)]
    return 0.5 if all(directions) else 0.0


# What is easily taken for another when it is small, and so says little against it.
CONFUSED = (
    frozenset(
        {
            "range warning: barred red ring over a red panel",
            "red ring: other",
            "red disc with white bar: no entry",
        }
    ),
    frozenset({"red ring: lorry weight limit", "red ring: weight limit", "red ring: other"}),
    frozenset(name for name in SIGNS if name.startswith("red triangle")),
    frozenset({"small print notice", "military notice", "other notice", "street name"}),
)


def likeness(one: Reading, other: Reading, same_side: bool) -> float:
    """How well two readings go together as one thing, from 0, for two that cannot, to 1.

    From opposite sides of a post two different faces are seen, so almost anything goes. And a poor
    view that reads otherwise says little: only two clear ones that differ are two things.
    """
    if not same_side:
        return 0.5
    clear = one.clear == other.clear == "yes"
    if one.side != other.side and "edge" not in (one.side, other.side):
        return 0.1 if clear else 0.4
    if not one.plates or not other.plates:
        return 0.5
    best = max(alike(a, b) for a in one.plates for b in other.plates)
    if best >= 0.4:
        return best
    signs = [{plate.sign for plate in each.plates} for each in (one, other)]
    if signs[0] & signs[1]:
        # Of one kind, and they say different things: two name plates with two names are two.
        return best
    if any(signs[0] & group and signs[1] & group for group in CONFUSED):
        return 0.5
    return 0.0 if clear else 0.35


# One answer from many


@dataclass(frozen=True)
class View:
    """A reading, with what makes it worth more or less."""

    name: str
    reading: Reading
    drive: str
    # How many pixels of the photograph the sign was across.
    size: float

    @property
    def weight(self) -> float:
        clear = {"yes": 1.0, "partly": 0.6, "no": 0.25}[self.reading.clear]
        return clear * min(1.0, 0.3 + self.size / 60)


@dataclass
class Agreed:
    """What the views of one face have in common, and what is left to settle."""

    side: str
    plates: list[Plate] = field(default_factory=list)
    # How many drives, and how many photographs, showed each plate.
    support: list[tuple[int, int]] = field(default_factory=list)
    doubts: list[str] = field(default_factory=list)


def from_behind(views: Sequence[View]) -> bool:
    """Whether a face is a back, by what most of the drives that saw it say. What is written on a
    back is no sign."""
    votes: dict[str, dict[str, float]] = defaultdict(dict)
    for view in views:
        said = votes[view.reading.side]
        said[view.drive] = max(said.get(view.drive, 0.0), view.weight)
    return sum(votes["back"].values()) >= sum(votes["front"].values())


# A view counts as a good one from this weight.
GOOD = 0.6


def agree(views: Sequence[View], known: Collection[str] = ()) -> Agreed:
    """One answer from the views of one face.

    Each plate is settled by itself: a view that does not show one says nothing against it, as it
    may be hidden or too far off. What counts is what a view says instead. A drive is one witness,
    however many of its photographs are looked at, and it takes two witnesses, or two good
    photographs where only one drive passed, to settle a plate.
    """
    fronts = [each for each in views if each.reading.side == "front" and each.reading.plates]
    if not fronts or from_behind(views):
        backs = [each for each in views if each.reading.side == "back"]
        shapes = [p for each in backs for p in each.reading.plates if p.diagram in ("601.1", "602")]
        found = Agreed("back" if backs else "edge")
        if len(shapes) > 1:
            found.plates, found.support = [Plate(shapes[0].sign)], [(1, len(shapes))]
        return found

    # A row for each plate that any view saw, in the order that they are on the post.
    rows: list[list[tuple[View, Plate, float]]] = []
    for view in sorted(fronts, key=lambda each: (-each.weight, each.name)):
        taken: set[int] = set()
        count = len(view.reading.plates)
        for number, plate in enumerate(view.reading.plates):
            if plate.sign == "unreadable":
                continue
            fits = [
                (max(alike(plate, other) for _, other, _ in row), -at)
                for at, row in enumerate(rows)
                if at not in taken
            ]
            best = max(fits, default=(0.0, 0))
            place = (number + 0.5) / count
            if best[0] >= 0.5:
                rows[-best[1]].append((view, plate, place))
                taken.add(-best[1])
            else:
                rows.append([(view, plate, place)])
                taken.add(len(rows) - 1)

    def drives(row: Iterable[tuple[View, Plate, float]]) -> dict[str, float]:
        """The best view that each drive has of a plate."""
        best: dict[str, float] = defaultdict(float)
        for view, _, _ in row:
            best[view.drive] = max(best[view.drive], view.weight)
        return best

    found = Agreed("front")
    total = sum(drives([(view, view.reading.plates[0], 0.0) for view in fronts]).values())
    settled = []
    for row in rows:
        witness = drives(row)
        good = sum(view.weight >= GOOD for view, _, _ in row)
        strength = sum(witness.values())
        enough = len(witness) > 1 or good > 1
        # A main sign that hardly any view shows is a mistake, or another post's.
        if strength < 0.2 * total and len(witness) < 2:
            continue
        settled.append((row, strength, enough))
    if not settled:
        found.doubts.append("no two views agree")
        return found
    settled.sort(key=lambda each: sum(place for _, _, place in each[0]) / len(each[0]))
    shown = []
    for row, strength, enough in settled:
        plate, doubts = one_plate(row, known)
        # Rows that no view has together are rival answers for one plate.
        names = {view.name for view, _, _ in row}
        rivals = [
            drives(other)
            for other, _, _ in settled
            if other is not row and not names & {view.name for view, _, _ in other}
        ]
        rival = max(rivals, key=lambda each: sum(each.values()), default={})
        beaten = sum(rival.values())
        if beaten > 1.8 * strength or (beaten > strength and not enough):
            continue
        # One drive that reads otherwise is no reason to doubt what several agree on.
        if beaten > 0.6 * strength and (len(rival) > 1 or len(drives(row)) < 3):
            doubts.append(f"some views show another sign: {plate.sign}")
        shown.append((plate, (len(drives(row)), len(row)), doubts, enough))
    # A plate that one view alone shows is left out if there is another that several do.
    if any(enough for _, _, _, enough in shown):
        shown = [each for each in shown if each[3]]
    for plate, support, doubts, enough in shown:
        found.plates.append(plate)
        found.support.append(support)
        found.doubts += doubts if enough else [*doubts, "only one good view shows it"]
    return found


def one_plate(
    row: Sequence[tuple[View, Plate, float]], known: Collection[str]
) -> tuple[Plate, list[str]]:
    """What the views of one plate agree that it is, its digits, arrow and words each by itself."""
    doubts = []

    def vote(pick: Any) -> tuple[str, float, float]:  # noqa: ANN401
        votes: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
        for view, plate, _ in row:
            said = pick(plate)
            if said:
                votes[said][view.drive] = max(votes[said][view.drive], view.weight)
        ranked = sorted(((sum(each.values()), said) for said, each in votes.items()), reverse=True)
        if not ranked:
            return "", 0.0, 0.0
        return ranked[0][1], ranked[0][0], ranked[1][0] if len(ranked) > 1 else 0.0

    sign, strength, other = vote(lambda plate: "" if plate.sign in VAGUE else plate.sign)
    if not sign:
        sign = row[0][1].sign
    elif other > 0.6 * strength and sort_of(sign) == "road sign":
        doubts.append(f"views disagree about what it is: {sign}")
    same = [(view, plate, at) for view, plate, at in row if plate.sign == sign]
    value, strength, other = vote(lambda plate: plate.value if plate.sign == sign else "")
    if SIGNS.get(sign) in ("670", "622.1A", "626.2A", "629A", "629.2A"):
        if not value:
            doubts.append("its number was not read")
        elif other > 0:
            doubts.append("views disagree about its number")
    else:
        value = ""
    arrow, strength, other = vote(lambda plate: "" if plate.arrow == "none" else plate.arrow)
    pointing = sign.startswith(("direction", "chevron", "finger", "blue disc", "red triangle"))
    if not pointing:
        arrow = "none"
    elif other > 0.6 * strength and not sign.startswith("red triangle"):
        doubts.append("views disagree about which way it points")
    text, sure = one_text([(v, p.text) for v, p, _ in (same or row)], known)
    if not sure and sign in WORDED:
        doubts.append("its words are not settled")
    return Plate(sign, value, arrow or "none", text), doubts


def one_text(said: Sequence[tuple[View, str]], known: Collection[str]) -> tuple[str, bool]:
    """The words that views agree on, and whether that is enough of them.

    The fullest reading is gone through word by word. A word stays if another drive or another
    photograph has it too, or if it is in the name of something near here. The rest become gaps.
    """
    texts = [(view, text) for view, text in said if words(text)]
    if not texts:
        return "", True
    names = {word for each in known for word in words(each)}
    everything = [(view, word) for view, text in texts for word in words(text)]

    def backing(word: str, own: str) -> int:
        return len({view.name for view, each in everything if close(word, each)} - {own})

    def score(item: tuple[View, str]) -> float:
        view, text = item
        return view.weight * sum(
            1.0 if w in names or backing(w, view.name) else -0.3 for w in words(text)
        ) + (0.01 * view.size)

    view, text = max(texts, key=score)
    lines, kept, lost = [], 0, 0
    for line in text.split("/"):
        words_out = []
        for word in line.split():
            plain = "".join(words(word))
            if not plain:
                words_out.append(word)
                continue
            # A name near here backs what was read. It never changes it: Rose is not Rise.
            if plain in names or backing(plain, view.name):
                words_out.append(word)
                kept += 1
            else:
                words_out.append("...")
                lost += 1
        lines.append(re.sub(r"(\.\.\. ?)+", "... ", " ".join(words_out)).strip())
    found = re.sub(r"(\.\.\. / )+\.\.\.", "...", " / ".join(line for line in lines if line))
    # Words that no one could read are a gap and not a doubt. Words that were read differently are.
    return found, kept >= lost or len(texts) < 2
