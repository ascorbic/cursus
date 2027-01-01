# Runbook: mirror and bake the whole area

How to mirror every source for all 45 tiles and publish bare terrain for the whole area. It is written for a machine with a fast connection and plenty of disk, such as a cloud machine, because the transfers are tens of gigabytes. The [pipeline README](../../pipeline/README.md) explains the commands; this page gives the order, what to expect and what to report.

Nothing here changes code. Every step is safe to run again: anything already mirrored or built is skipped.

## What you need

- About 30 GB of free disk, `git` and [`uv`](https://docs.astral.sh/uv/). Node is not needed.
- Three environment variables:
  - `CURSUS_R2_BUCKET=cursus-data`
  - `CLOUDFLARE_ACCOUNT_ID`, the account that owns the bucket
  - `CLOUDFLARE_API_TOKEN`, a token that can read and write objects in that bucket
- Never print the token, write it to a file in the repository, or put it in a commit, a log or a report.

## Steps

### 1. Set up

```sh
git clone https://github.com/ascorbic/cursus.git
cd cursus/pipeline
uv sync --locked
```

Stay on the commit you cloned for the whole run if you can, so that one version of the code made everything. Pulling an unrelated commit part-way does not discard finished work: a task runs again only if its version, its inputs or parameters, or the modules its key covers have changed.

### 2. Check access to the bucket

```sh
uv run cursus status
```

It should say `remote: configured` and show objects under `source/ea` in the remote column. The pipeline derives its storage credentials from the Cloudflare token, and **that path has not been used against the real bucket before**. If this step fails with an authentication or signature error, stop and report the message: the token probably lacks permission on the bucket.

### 3. Mirror every source

```sh
uv run cursus tiles | awk 'NR>1 {print $1}' | xargs uv run cursus ingest all --tile
```

- It fetches four lidar products for each of the 45 tiles (about 9 GB), the two Ordnance Survey squares (about 255 MB), OS Terrain 50 (162 MB), the OpenStreetMap extract of England (1.7 GB), and the habitat, crop, tree and woodland data for each tile.
- The lidar service builds each ZIP on request, so first requests are slow and sometimes answer "not found" before succeeding. The pipeline retries these.
- OpenStreetMap is one file for the whole area, the extract of England, and its boundary. The file is 1.7 GB, and the machine needs twice that free while it is stored. To get the day that `authored/sources.json` pins rather than the latest, add `--date` with its date: for `geofabrik-england-2026-12-31`, that is `--date 2026-12-31`. Geofabrik deletes most days after about a week, so mirror a day soon after it is chosen. Do not use `cursus ingest overpass` for this: that service is for small queries, and blocks machines that send it many.
- One failed source or tile does not stop the rest, but the command then exits with status 1. Run the same command again; only what is missing is fetched. Report anything that still fails after three runs, with the message.

### 4. Build and publish the terrain

```sh
uv run cursus terrain --to-bucket
```

With no `--tile`, it takes every tile whose terrain is mirrored through observe, reconstruct and bake, then publishes to `public/` in the bucket. Expect roughly 23,000 height tiles and a manifest of about 0.6 MB. The moment the pointer is written, <https://cursus.mk.gg> serves the new world, so the viewer deployed there must already read the form that this commit writes: see [the older form](../formats/terrain.md#the-older-form).

### 5. Check what was published

```sh
uv run cursus check terrain
uv run cursus status
```

The check must exit with status 0. Files listed as "extra" belong to earlier releases and are not a failure.

Then confirm the live site serves it, away from the first tile:

```sh
curl -s https://cursus.mk.gg/world/current/viewer/plain/present.json
```

The manifest it names should be the one step 4 printed.

## What to report

- For each source: tiles mirrored, tiles that failed and why, and total bytes.
- For the lidar: the survey year chosen for each tile, and any tile where a product was missing or failed validation, including the share of missing pixels where it is above 1%.
- For the terrain: time for each stage, tiles per level, total published bytes, and the manifest's hash and size.
- The output of the check.
- Anything that surprised you: a service behaving differently from the [source register](../sources.md), a tile that took much longer than the rest, or memory or disk running short.

## If something is broken

- Do not push to `main`. If a bug in the pipeline blocks the run, fix it on a branch named `cloud/<topic>`, push the branch and describe it in the report. Keep the fix small and keep the tests passing (`uv run pytest`, `uv run ruff check`, `uv run mypy`).
- Never delete or overwrite anything under `source/` in the bucket. It is immutable by design.
- If in doubt, stop and report what you found. A partial run loses nothing.
