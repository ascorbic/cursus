# Runbook: the whole area as a full world

How to build and publish a world of the whole area with every layer, from the sources mirrored in the bucket. It is written for a machine with a fast connection, at least 40 GB of free disk and 15 GB of memory, running Linux.

Read "What you need" and "If something is broken" in [the first whole-area runbook](whole-area.md): they apply here unchanged. In particular, never print the token, never push to `main`, and never delete or overwrite anything under `source/` in the bucket.

This has been done once, on 1 January 2027, from a much earlier state of the pipeline: see "What the first run found". Since then the pipeline has gained worn ground, bridge decks, leaf habit and genus for trees, roofs and uses for buildings, hedges, scheduled monuments and listed buildings, measured road widths and more, all built so far on six tiles only. Expect to find things that only show at scale, and report them: that is half of what a run is for.

## Steps

All commands run from `pipeline/`.

### 1. Set up, and run the tests

```sh
git clone https://github.com/ascorbic/cursus.git
cd cursus/pipeline
uv sync --locked
uv run cursus status
uv run ruff check && uv run mypy && uv run pytest -q
```

`status` should say `remote: configured`. Note the commit you cloned, and stay on it.

Every test must pass. The pipeline is developed on macOS and this is its first run on Linux after a fault that made the two disagree about which tile owns a feature, so a failure here is news: report it, with the output, before going on, and do not build on a tree whose tests fail.

### 2. Mirror what is new

Nearly everything is already in the bucket. Two sources are needed for every tile and so far mirrored for only six:

```sh
uv run cursus tiles | awk 'NR>1 {print $1}' | xargs uv run cursus ingest sentinel-2 --tile
uv run cursus tiles | awk 'NR>1 {print $1}' | xargs uv run cursus ingest tree-species --tile
```

- Sentinel-2 mosaics for the winters, springs and summers of 2023 to 2025 (a few hundred megabytes for the whole area, fetched as parts of larger files). They show worn ground and tell evergreen trees from deciduous.
- Forest Research's Tree Species Map.

A present-day world stops if a tile lacks either.

Do **not** fetch Historic England's layers or OpenStreetMap again. `authored/sources.json` pins the copies of 1 January 2027 and of 31 December 2026, which are in the bucket for the whole area; their publishers keep no past versions, so a new fetch would be a different snapshot that nothing reads.

If a source cannot be reached from the machine, say which and stop: someone else can mirror it from another network.

### 3. Bring the ledger up to date

The ledger (`authored/identity/ledger.jsonl`) lists every published feature. The copy in the repository holds the six development tiles. A world cannot be published with features that are missing from it, and nothing in a build decides that two observations are the same feature: that is proposed by a command and recorded here.

```sh
git checkout -b cloud/whole-world-2
uv run cursus identity match --proposals ../proposals/monuments.jsonl
uv run cursus identity apply ../proposals/monuments.jsonl
uv run cursus identity append
uv run cursus identity check
```

`match` proposes which scheduled monuments are sites that OpenStreetMap already has. Read what it proposes before applying it: on the six tiles it proposed 78 pairs and a reviewer added 8 by hand, so expect several hundred here. Apply the pairs that are plainly one thing (a single barrow by name with one site inside it; a monument and a site that mostly cover each other), leave out and list the ones that are not, and say how many of each. `append` then observes every source for every tile, which cuts the England extract once, and adds rows for every feature not yet listed. The check must report 0 problems. Commit the ledger and `proposals/monuments.jsonl` on the branch and push it.

The ledger written by the first run, on the branch `cloud/whole-world`, is not used: it predates barriers, monuments and the rule for which tile owns a feature. Feature IDs are made from each source's own identifiers, so the same features get the same IDs.

### 4. Build and publish the world

```sh
uv run cursus world --game world --to-bucket --local
uv run cursus check world --game world
```

`--local` keeps every lookup on the machine's disk and uploads only the published files; without it most of the time goes on checking the bucket one request at a time. It needs the sources on disk first: `uv run cursus store pull source` (about 15 GB), unless they are there already.

If the machine limits how long one command may run, build in stages: the stages are separate tasks and a later run picks up what an earlier one made. Running `cursus world` for a few tiles at a time with `--tile`, in several processes, makes the per-tile layers side by side; a final run without `--tile` bakes and publishes.

Shift areas for buildings are already accepted in `authored/registration/` for 36 tiles; nothing needs proposing.

- If a tile fails, find out why, and if it cannot be fixed quickly, build the others by naming them with `--tile`, and report the failure.
- A fix goes on a branch named `cloud/<topic>`, with tests, pushed for review; say if the world was built with it.
- The command prints notices as it goes: values with no ground class, heights that are neither measured nor authored, ways that reach the cap on how far they may change the ground, observations left out, gaps filled in the terrain, spikes levelled, trees moved or dropped. Keep them all.

Then:

```sh
curl -s https://cursus.mk.gg/world/current/world/plain/present.json
```

should name the manifest the command printed, and the world is at <https://cursus.mk.gg/?game=world>. Open it, if the machine has a browser, at three or four places away from the middle, and say what you saw.

## What to report

- The commit, and the time each step took.
- Step 1: the result of the tests on Linux.
- Step 2: what was fetched and anything that failed.
- Step 3: rows in the ledger before and after; the monument pairs proposed, applied and left out; the output of the check.
- Step 4: time for each stage, peak memory, total published bytes, the manifest's hash and size, every notice with its count for each tile, and the output of the check.
- For each tile: features by kind; kilometres of hedge found; buildings with a measured roof, with a use, with a listed status; sites, and how many came from scheduled monuments; trees with a leaf habit and with a genus; trees moved or dropped; gaps filled and spikes levelled in the terrain.
- **The gaps under decks,** as the first run listed them: every gap filled or refused, where, how long, how deep, and why, marking any longer than 30 m or deeper than 5 m and any that looks like something other than a bridge.
- Anything that surprised you, and anything that took far longer than its share.
- The branches you pushed.

## What the first run found

The first run, on 1 January 2027, took about seven hours, most of it waiting on the bucket, and published 48,296 files (855 MB) for 45 tiles. What it learned, so that the next run need not learn it again:

- **Chunks past the edge.** Ways and buildings at the edge of the area run on beyond it, which made chunks that do not start on the lattice; the store refused them. They are now left out, and the run says how many.
- **The publisher of the OpenStreetMap extract could not be reached** from the machine that ran it. The extract was mirrored from another network.
- **Memory was no trouble:** the steps that read every tile at once (features, the way graph) peaked under 700 MB, and the whole run under 1.1 GB.
- **Four tests failed on Linux and passed on macOS,** because a geometry library broke ties differently in its two builds when choosing which tile owns a feature. Ownership is now plain arithmetic on the feature's bounding box.
- **Gaps under decks:** 261 filled and 18 refused. Of the filled ones, 88 are longer than 30 m or deeper than 5 m, and 55 have no crossing mapped; at least 16 of those have no water mapped nearby either and may not be bridges. They have not been reviewed.
- **The cap on how far a way may change the ground** is reached somewhere along 14,509 of 28,336 ways, over half of them only on the shoulder. The most wanted across a way was 7.82 m.
- **Values with no ground class** turned up in number: solar farms, bracken, bare sand, and one crop code.
