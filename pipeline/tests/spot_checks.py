"""Trees that someone has looked at, and what the sources say where they stand.

`fixtures/spot-checks.json` has a place for each. To add one, put in where it is in British National
Grid, the date of the photograph, and what was seen: `evergreen`, `deciduous` or `mixed`. Give a
`genus` only if that is sure, as then no other may be given there. Then run this file where the
sources are mirrored and the trees of its tile are built, which fills in the trees within 30 m and
what each source says of them. `test_genera.py` checks the rule against them.

There are two sets. The first were chosen because the sources disagree there, and the rule was made
to agree with all of them, so they say nothing of how often it is right. Those with `sampled`
measure it: they are where street-level photographs show the trees of six tiles, whatever the rule
says of them, and all but five were looked at without knowing that. They are only what a road goes
by. Their `photo` is the identifier of a photograph on Mapillary, of which nothing is kept, `genus`
is what the trees looked like, and `evergreens` the same for those of a mixed place.
"""

import json
from pathlib import Path
from typing import Any

import numpy as np

from cursus_pipeline import genera, greenness, species_map, tables
from cursus_pipeline.authored import DIRECTORY, Authored
from cursus_pipeline.config import open_store
from cursus_pipeline.genera import INVENTORY, RULE, Evidence
from cursus_pipeline.observe_osm import table_key
from cursus_pipeline.pixels import Pixels
from cursus_pipeline.species_map import NO_SPECIES, SPECIES
from cursus_pipeline.tables import DECIDUOUS, EVERGREEN, MIXED, Observation
from cursus_pipeline.tiles import TILE_SIZE, Tile
from cursus_pipeline.trees import kinds_at, trees_key
from cursus_pipeline.world import World

CHECKS = Path(__file__).parent / "fixtures" / "spot-checks.json"
REACH = 30.0


def read() -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = json.loads(CHECKS.read_text())
    return found


def verdict(habits: list[str]) -> str:
    """What the rule says of a place, given the habits that it gives the trees: one habit if at
    least four in five have it, and otherwise mixed."""
    for habit in (EVERGREEN, DECIDUOUS):
        if habits.count(habit) >= 0.8 * len(habits):
            return habit
    return MIXED


def evidence_of(check: dict[str, Any]) -> Evidence:
    """What the sources say of the trees at a place, as `decide` takes it."""
    species, confidence, drop, inventory, wood = zip(*check["trees"], strict=True)
    return Evidence(
        species=np.array([SPECIES.index(each) if each else NO_SPECIES for each in species], "u1"),
        confidence=np.array(confidence, dtype=np.uint8),
        drop=np.array([np.nan if each is None else each for each in drop]),
        inventory=np.array([INVENTORY.index(each) for each in inventory], "u1"),
        wood=np.array(wood, dtype=np.int64),
        tagged=np.full(len(species), genera.NONE),
    )


def main() -> None:
    store = open_store(None)
    authored = Authored(DIRECTORY)
    pins = authored.pins()
    checks = read()
    observed = set()
    for check in checks:
        place = check["easting"], check["northing"]
        tile = Tile(*(each // TILE_SIZE * TILE_SIZE for each in place))
        if tile not in observed:
            World(store, authored, "present", lambda *_: None, tiles=[tile]).observe_leaves(tile)
            observed.add(tile)
        trees = tables.read_trees(store.local_path(trees_key("present", tile)))
        near = np.hypot(trees["easting"] - place[0], trees["northing"] - place[1]) < REACH
        woods, mapped = (
            tables.read(store.local_path(table_key(name, pins[name], tile, "touches")), Observation)
            for name in ("woods_nfi", "osm")
        )
        species_pixels, greenness_pixels = (
            Pixels.read(store.local_path(key))
            for key in (
                species_map.species_key(pins["species"], tile),
                greenness.greenness_key(pins["greenness"], tile),
            )
        )
        _, found = kinds_at(
            (trees["easting"][near], trees["northing"][near], trees["height"][near]),
            woods,
            species_pixels,
            greenness_pixels,
            mapped,
            RULE,
        )
        check["trees"] = [
            [
                SPECIES[species] if species != NO_SPECIES else None,
                int(confidence) if species != NO_SPECIES else 0,
                None if np.isnan(drop) else round(float(drop), 3),
                INVENTORY[inventory],
                int(wood),
            ]
            for species, confidence, drop, inventory, wood in zip(
                found.species,
                found.confidence,
                found.drop,
                found.inventory,
                found.wood,
                strict=True,
            )
        ]
    CHECKS.write_text(_text(checks))


def _text(checks: list[dict[str, Any]]) -> str:
    """With a line for each tree."""
    parts = []
    for check in checks:
        rows = ",\n".join(f"\t\t\t{json.dumps(each)}" for each in check["trees"])
        rest = "".join(
            f"\t\t{json.dumps(name)}: {json.dumps(value)},\n"
            for name, value in check.items()
            if name != "trees"
        )
        parts.append(f'\t{{\n{rest}\t\t"trees": [\n{rows}\n\t\t]\n\t}}')
    return "[\n" + ",\n".join(parts) + "\n]\n"


if __name__ == "__main__":
    main()
