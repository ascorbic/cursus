"""Buildings that someone has looked at in a street-level photograph, and what is made of them.

`fixtures/buildings-seen.json` has one a line: the feature and where it is, the photograph's
Mapillary id and date, how sure it is that the photograph shows that building, and what was seen:
the `wall` and `cover` in the words of `tables.FABRIC`, the `form` of the roof in those of
`tables.ROOFS`, and the `storeys`. What could not be seen is null. `roof` is what the pipeline
makes of it: the form, whether that is measured or inferred, and the heights of its eaves and ridge.

To add one, put in what was seen, and then run this file where the solids of its tile are built,
which fills in the roofs and says how often they are right. They were chosen because a photograph
shows them, so they are all beside public roads. No photograph is kept.
"""

import json
from collections import Counter
from pathlib import Path
from typing import Any

from cursus_pipeline import tables
from cursus_pipeline.config import open_store
from cursus_pipeline.solids import solids_key
from cursus_pipeline.tiles import TILE_SIZE, Tile

CHECKS = Path(__file__).parent / "fixtures" / "buildings-seen.json"


def read() -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = json.loads(CHECKS.read_text())
    return found


def agreement(checks: list[dict[str, Any]]) -> Counter[str]:
    """How many of the roofs whose form was seen are `right` and `wrong`, and how many `unknown`."""
    return Counter(
        "unknown" if not each["roof"] else "right" if each["roof"][0] == each["form"] else "wrong"
        for each in checks
        if each["form"]
    )


def main() -> None:
    store = open_store(None)
    checks = read()
    solids: dict[str, tables.Solid] = {}
    for tile in {
        Tile(each["easting"] // TILE_SIZE * TILE_SIZE, each["northing"] // TILE_SIZE * TILE_SIZE)
        for each in checks
    }:
        path = store.local_path(solids_key("present", tile))
        solids |= {each.feature: each for each in tables.read(path, tables.Solid) if not each.part}
    for check in checks:
        roofs = solids[check["feature"]].roofs
        check["roof"] = (
            [roofs[0].form, roofs[0].source, round(roofs[0].eaves, 1), round(roofs[0].ridge, 1)]
            if roofs
            else None
        )
    lines = ",\n".join("\t" + json.dumps(each) for each in checks)
    CHECKS.write_text(f"[\n{lines}\n]\n")
    print(dict(agreement(checks)))


if __name__ == "__main__":
    main()
