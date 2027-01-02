"""A second look at each sign, with its best pictures side by side.

The first reading is of one crop at a time, and its mistakes are of a few kinds: words on the back
of a board read as its front, two things taken for one, and signs that look alike taken for each
other. Here the model is shown a few pictures that were taken to be of one sign, from different
drives, and is asked what they have in common. It is not told what was read before. Where it says
otherwise, the sign is for someone to look at.
"""

import base64
from collections.abc import Collection, Mapping, Sequence
from typing import Any

from cursus_pipeline.signs_reading import PRIVATE, SCHEMA, SIGNS, VAGUE, Plate, reading_from, words

# How many pictures of a face are shown together.
PICTURES = 3

INSTRUCTIONS = """\
You are shown up to three small pictures cut from street-level photographs taken in Britain. They \
are meant to show one and the same sign or board, near the middle of each, from different cars. \
That may be wrong. Go by what can be seen, and not by what such a sign usually says.

First decide what each picture shows near its middle, and whether it is the same thing in all.
same: "yes" if all show the same sign, "no" if one of them clearly shows another thing, such as \
another kind of sign or the board of a business, "cannot tell" if one is too dark or blurred.

Then look at the sign of the first picture, with the help of the others that show it.
side: "front", or "back" if what is seen is the plain grey back of a sign, with a post, rails or \
brackets across it. Paint, graffiti and stickers on a back do not make it a front. "edge" if it \
is seen from the side only, and "no sign" if it is no sign or board.
plates: one for each separate plate on the post, from the top, each once only. Empty for "back", \
"edge" and "no sign".
- sign: pick from the list, by shape and colour first and then by what is on it. Look closely at \
these, which are often taken for each other:
  A triangle with one person walking is "pedestrians", and so is one with a grown person who leads \
a child. Two children running or walking, of about one size, is "children".
  A triangle with a thick stem that turns at the top is "bend". One with a straight stem and a \
side arm is "side road".
  A direction sign has the names of places that it points to. A board about a site, a path or a \
place, with lines of print or a picture, is "other notice". A name by itself on a long low plate \
is "street name". A flag on a tall post at a stop is "bus stop".
  A wide board with V shapes on it is "chevron board".
  A red ring with a red bar across it and nothing else in it, over a red panel of words, is "range \
warning: barred red ring over a red panel". It is no road sign.
  A number in a red ring is "speed number", also on a yellow or grey square and with the name of a \
village below, which is a plate of its own. It is a "zone sign" only if it says ZONE.
  A lorry in a red ring is "lorry weight limit". A white disc with one black band is "national \
speed limit". Both may be on one post.
  A tall board of small print is "small print notice".
  Pick "unreadable" if you cannot see what it is, and "other" if it is not in the list.
- value: the digits on a speed, weight, width or height limit, or "". Only if you can read them.
- arrow: the way that the top of a bend, an arrow, a flag or the points of chevrons point, "left" \
or "right" as seen in the picture, or "ahead", "both" or "none".
- text: the words on it, as written, with " / " between lines and "..." for what you cannot read.
clear: "yes" if the shape, the colours and what is on it can be seen in one picture at least, \
"partly", or "no".
"""

ANSWER: dict[str, Any] = {
    **SCHEMA,
    "properties": {
        "same": {"type": "string", "enum": ["yes", "no", "cannot tell"]},
        **{key: SCHEMA["properties"][key] for key in ("side", "plates", "clear")},
    },
    "required": ["same", "side", "plates", "clear"],
}


def pictures_of(
    face: Mapping[str, Any], drive_of: Mapping[str, str], most: int = PICTURES
) -> list[str]:
    """The crops to show of a face: the largest of each drive, and then the next largest."""
    first: list[str] = []
    rest: list[str] = []
    seen: set[str] = set()
    for name in face["crops"]:
        (rest if drive_of[name] in seen else first).append(name)
        seen.add(drive_of[name])
    return (first + rest)[:most]


def key_of(names: Sequence[str]) -> str:
    return "|".join(names)


def faces_to_ask(
    features: Sequence[Mapping[str, Any]], drive_of: Mapping[str, str]
) -> list[list[str]]:
    """The pictures of every face that was read, of every sign that was not set aside."""
    return [
        pictures_of(face, drive_of)
        for feature in features
        if feature["properties"]["status"] != "aside"
        for face in feature["properties"]["faces"]
        if face["seen"] == "front" and face["plates"]
    ]


def request_for(images: Sequence[bytes], model: str, effort: str) -> dict[str, Any]:
    """One face's request: its pictures and a general instruction, and nothing else."""
    pictures = [
        {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/jpeg",
                "data": base64.b64encode(image).decode(),
            },
        }
        for image in images
    ]
    return {
        "model": model,
        "max_tokens": 4000,
        "system": [
            {"type": "text", "text": INSTRUCTIONS, "cache_control": {"type": "ephemeral"}},
        ],
        "output_config": {
            "effort": effort,
            "format": {"type": "json_schema", "schema": ANSWER},
        },
        "messages": [
            {
                "role": "user",
                "content": [*pictures, {"type": "text", "text": f"{len(images)} pictures."}],
            }
        ],
    }


def agree(one: Plate, other: Plate) -> bool:
    """Whether two readings name one kind of sign. What a notice is called matters little."""
    notices = {"other notice", "small print notice", "military notice", PRIVATE, "other"}
    return one.sign == other.sign or {one.sign, other.sign} <= notices


def differs(face: Mapping[str, Any], answer: Mapping[str, Any]) -> list[str]:
    """What a second look at a face says otherwise, in words for whoever checks it. Nothing if the
    two agree."""
    again = reading_from({**answer, "left": 0, "right": 0}, 1)
    if again.side == "back":
        return ["a second look sees only its back"]
    if again.side != "front":
        return ["a second look sees no front"]
    found = []
    first = [Plate(p["sign"], p["value"], p["arrow"], p["text"]) for p in face["plates"]]
    extra = "plate of words under a sign"
    for plate in first:
        if plate.sign in VAGUE or plate.sign == extra:
            continue
        like = [each for each in again.plates if agree(plate, each)]
        if not like:
            kinds = ", ".join(each.sign for each in again.plates) or "nothing"
            found.append(f"a second look reads {kinds}")
        elif plate.value and not any(each.value == plate.value for each in like):
            found.append("a second look reads another number")
        elif pointed(plate) and not any(each.arrow in (plate.arrow, "none") for each in like):
            found.append("a second look sees it point the other way")
    for plate in again.plates:
        if plate.sign in VAGUE or plate.sign == extra or not SIGNS.get(plate.sign):
            continue
        if not any(agree(plate, each) for each in first):
            found.append(f"a second look also sees {plate.sign}")
    return list(dict.fromkeys(found))


def pointed(plate: Plate) -> bool:
    return plate.arrow in ("left", "right") and plate.sign.startswith(
        ("chevron", "red triangle: bend", "red triangle: double", "red triangle: side")
    )


# Words on the signs of villages that are no part of a name.
GREETING = frozenset({"welcome", "to", "please", "drive", "carefully", "slowly", "village", "of"})
# Ways to write the same word on a street's name plate.
SHORT = {"rd": "road", "st": "street", "ln": "lane", "cl": "close", "ave": "avenue"}


def is_named(text: str, known: Collection[str]) -> bool:
    """Whether the words on a name plate are a name that the map has here. They may have more with
    them, but a street of another name is not near enough: New Road is not Nett Road."""
    said = [SHORT.get(each, each) for each in words(text) if each not in GREETING]
    for name in known:
        parts = [SHORT.get(each, each) for each in words(name)]
        if parts and max(map(len, parts)) > 3 and all(part in said for part in parts):
            return True
    return False


def unread(face: Mapping[str, Any], known: Collection[str]) -> list[str]:
    """What is wrong with a reading of a face by itself."""
    found = []
    for plate in face["plates"]:
        kind, text = plate["sign"], plate["text"]
        if kind in ("village or town name", "street name"):
            if not words(text):
                found.append("its name was not read")
            elif not is_named(text, known):
                found.append("the map has no such name here")
        elif kind.startswith("direction sign") and not words(text) and plate["arrow"] == "none":
            found.append("it does not say where it points")
        elif kind.startswith("red ring: speed") and not plate["value"]:
            found.append("its number was not read")
    if sum(plate["sign"] in VAGUE for plate in face["plates"]) > 2:
        found.append("it was read as several things")
    return found


def doubts(
    record: Mapping[str, Any],
    answers: Mapping[str, Any],
    drive_of: Mapping[str, str],
    known: Collection[str],
) -> list[str]:
    """Why someone should look at a sign. What the drives made of it is not in here, such as that
    its place is uncertain or that some views read otherwise: of the signs that someone did look
    at, those with only such doubts were nearly all right if the second look agreed."""
    found = []
    read = [face for face in record["faces"] if face["seen"] == "front" and face["plates"]]
    for face in read:
        answer = answers.get(key_of(pictures_of(face, drive_of)))
        found += ["no second look was taken"] if answer is None else differs(face, answer)
        found += unread(face, known)
    if record["drives"] == 1 and sum(len(face["crops"]) for face in read) < 2:
        found.append("only one photograph shows it")
    elif record["drives"] == 1 and all(
        plate["views"] < 2 for face in read for plate in face["plates"]
    ):
        found.append("only one photograph shows what it is")
    return list(dict.fromkeys(found))
