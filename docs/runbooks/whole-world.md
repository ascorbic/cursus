# Runbook: the whole area as a full world

How to take the whole area from bare terrain to a world with every layer: ground classes, ways, buildings, trees and the land beyond the edge. It follows [the first whole-area run](whole-area.md), which mirrored the sources and published bare terrain, and it is written for the same kind of machine: a fast connection, at least 40 GB of free disk and 15 GB of memory.

Read the first runbook's "What you need" and "If something is broken" sections: they apply here unchanged. In particular, never print the token, never push to `main`, and never delete or overwrite anything under `source/` in the bucket.

This run has never been done for more than two tiles. Expect to find things that only show at scale, and report them: that is half of what the run is for.

## Steps

All commands run from `pipeline/`.

### 1. Set up

```sh
git clone https://github.com/ascorbic/cursus.git
cd cursus/pipeline
uv sync --locked
uv run cursus status
```

`status` should say `remote: configured`. Note the commit you cloned, and stay on it.

### 2. Mirror what is new

```sh
uv run cursus tiles | awk 'NR>1 {print $1}' | xargs uv run cursus ingest all --date 2026-12-31 --tile
```

Nearly everything is already in the bucket and is skipped. Three things are new:

- the OpenStreetMap extract of England for 31 December 2026 (1.7 GB), which `authored/sources.json` pins. The publisher deletes daily files after about a week, so this step matters: once it is in the bucket the project no longer depends on them;
- OS Terrain 50 for Great Britain (162 MB), for the land beyond the edge.
- Sentinel-2 mosaics for three springs (about 120 MB for the whole area, fetched as parts of larger files), which show worn ground. A present-day world stops if a tile lacks them.

The command will exit with status 1 because of one known fault at the source: the 2021 intensity raster for `SU24NE` (`SU2545`) is a file of zeros. Nothing needs it. Any other failure is news: run the command again, and report what still fails.

### 3. Bake and publish the terrain again

```sh
uv run cursus terrain --to-bucket
uv run cursus check terrain
```

This publishes the same heights in the smaller encoding, with the backdrop, under game `viewer`. Expect about 23,000 height tiles and well under 1 GB in all, against 1.5 GB before. The live viewer already reads both encodings. Baked files stay on the machine's disk and are uploaded once, when published.

Then:

```sh
curl -s https://cursus.mk.gg/world/current/viewer/plain/present.json
```

should name the manifest the command printed.

### 4. Add every feature to the identity ledger

The ledger (`authored/identity/ledger.jsonl`) lists every published feature, and so far holds two tiles' worth. A world cannot be published with features that are missing from it.

```sh
git checkout -b cloud/whole-world
uv run cursus identity append
uv run cursus identity check
```

The first command observes OpenStreetMap for every tile, which cuts the England extract once (about five minutes, about 1 GB of memory), and then adds tens of thousands of rows. The check must report 0 problems. Commit the ledger on the branch.

### 5. Propose where buildings should move

OpenStreetMap's building outlines are a metre or so from where the lidar has the buildings. The shift for each area is proposed by a tool and accepted by review, so only propose:

```sh
uv run cursus registration propose --into ../proposals
```

Do not run `registration accept`. Commit the `proposals/` directory on the branch (it is not read by anything), push the branch, and carry on: the world is built with buildings as mapped, except on the two tiles whose areas are already accepted.

### 6. Build and publish the world

```sh
uv run cursus world --game world --to-bucket
uv run cursus check world --game world
```

This is the long step and the untried one. For every tile it observes the cover layers and the canopy, reconstructs features, the way graph, terrain edits, the gaps under bridge decks, way profiles, ground classes, buildings and trees, then bakes and publishes under game `world`, which nothing else uses. On a small machine one tile takes about a minute and publishes about 20 MB, so expect most of an hour and about 1 GB.

- If a tile fails, find out why, and if it cannot be fixed quickly, build the others by naming them with `--tile`, and report the failure.
- If memory runs short in a step that reads every tile at once (features, the way graph), report which step and how much it reached.
- The command prints notices as it goes: values with no ground class, heights that are neither measured nor authored, ways that reach the cap on how far they may change the ground. Keep them all.

Then:

```sh
curl -s https://cursus.mk.gg/world/current/world/plain/present.json
```

and the world is at <https://cursus.mk.gg/?game=world>.

## What to report

- The commit, and the time each step took.
- Step 2: what was fetched and anything that failed.
- Step 3: tiles per level, total published bytes, the manifest's hash and size, and the output of the check.
- Step 4: rows in the ledger before and after, and the output of the check.
- Step 5: for each tile, areas proposed and refused, and the held-out figures the proposal gives.
- Step 6: time for each stage, peak memory, total published bytes, the manifest's hash and size, every notice with its count for each tile, and the output of the check.
- **The gaps under decks.** The filler has only been tried on two tiles. From the record of the `decks` task for each tile, list every gap it filled or refused: where, how long, how deep, and why. Mark any longer than 30 m or deeper than 5 m, and any that looks like something other than a bridge (a cutting, a ford, a quarry edge, a railway).
- Anything that surprised you.
- The branch you pushed, and any `cloud/<topic>` branch with a fix.
