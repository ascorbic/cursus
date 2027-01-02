# Cursus data pipeline

A command-line tool, `cursus`, that turns open data into the world Cursus is built from. So far it has the foundations, the first stage, ingest (mirroring lidar, habitat, crop, tree and map data into the `source` layer), the terrain path from mirrored lidar to published height tiles, and a first thin version of everything else in a [published world](../docs/formats/world.md): features, ground classes, buildings and trees. The [plan](../docs/plan.md) describes the stages still to come, and the [source register](../docs/sources.md) describes the data.

## Setup

Install [uv](https://docs.astral.sh/uv/), then, from this directory:

```sh
uv sync
uv run cursus --help
```

uv fetches Python 3.12 if it is missing and installs exactly what `uv.lock` lists. GDAL comes bundled with `rasterio`, and the correction grid for coordinates is in the package, so nothing else is needed.

## Commands

| Command                                                      | What it does                                                         |
| ------------------------------------------------------------ | -------------------------------------------------------------------- |
| `cursus tiles`                                               | Lists the 45 tiles of the area, with both names and their bounds.    |
| `cursus ingest ea-lidar --product dtm --tile SU14SW`         | Mirrors lidar rasters. Takes several products and several tiles.     |
| `cursus ingest crop-map --tile SU14SW`                       | Mirrors another source. `cursus ingest --help` lists them.           |
| `cursus ingest openstreetmap`                                | Mirrors OpenStreetMap for the whole area, as of one day.             |
| `cursus ingest all --tile SU14SW`                            | Mirrors every source, lidar included. `--except` leaves some out.    |
| `cursus status`                                              | Counts what is in each layer, locally and remotely.                  |
| `cursus store push source/ea`                                | Copies local objects to the remote, skipping those that match.       |
| `cursus store pull source/ea`                                | Copies remote objects to the local store, skipping those that match. |
| `cursus terrain --tile SU14SW`                               | Runs the four terrain stages below, for tiles already mirrored.      |
| `cursus observe terrain`                                     | Writes measured terrain as cloud-optimised GeoTIFFs.                 |
| `cursus reconstruct terrain`                                 | Makes the bare terrain of a reconstruction, which is as measured.    |
| `cursus bake terrain`                                        | Bakes height tiles for a game and style.                             |
| `cursus publish terrain`                                     | Writes a finished bake to `public/` in the data directory.           |
| `cursus publish terrain --to-bucket`                         | Uploads a finished bake to the bucket, for serving to browsers.      |
| `cursus check terrain`                                       | Compares the bucket with the local bake, and looks for holes in it.  |
| `cursus world --tile SU14SW`                                 | Builds and publishes a whole world: every layer, in every stage.     |
| `cursus identity append`                                     | Adds new features to the identity ledger, for review in git.         |
| `cursus identity match --proposals rows.jsonl`               | Finds scheduled monuments that are sites the ledger has already.     |
| `cursus identity review --to 2027-06-01`                     | Compares two snapshots, and proposes what to put in the ledger.      |
| `cursus registration propose --tile SU14SW --into proposals` | Proposes areas whose buildings to shift, to fit the lidar.           |
| `cursus registration accept proposals/SU14SW.geojson`        | Puts a reviewed proposal into `authored/`.                           |

Every command has `--help`. The commands for single stages of a [whole world](#whole-worlds) are listed with it. A command that fails prints the reason and exits with a non-zero status.

### Lidar

The products are `dtm` (bare earth), `dsm` (first-return surface), `intensity` and `vom` (the Vegetation Object Model).

Which survey is used:

- With `--year`, a survey that is already mirrored is used without asking the service.
- Without it, the most recent year is used, out of those the service lists and those already mirrored. Mirrored tiles keep working if the service is down or stops listing them.

The command says what it chose. If one tile or product fails the rest still run, and the command exits with status 1. A failure of the store itself, such as refused credentials, stops it.

The service builds ZIPs on request and can answer 404 until one is ready, so a 404 for a ZIP that it lists is retried for about two and a half minutes. Downloads also have limits on size, total time and slowness.

Before a ZIP enters the store it is checked:

- It is undamaged, unencrypted and within limits on size and number of files, with plain file names.
- It holds the rasters expected of that product and tile, going by their names, and no others. The vegetation model has two: canopy height, and a hillshade of it that may be missing.
- Every raster is a GeoTIFF in EPSG:27700 with 1 m pixels and the tile's bounds, to within a millimetre.

The share of missing pixels and the lowest and highest values of each raster go into the record.

### Other sources

| Source                   | Stored as                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `priority-habitats`      | `source/ne/priority_habitats_inventory/2026-09/<layer>/<tile>/<start>.json`                                  |
| `living-england`         | `source/ne/living_england/2022-23/<layer>/<tile>/<start>.json`                                               |
| `crop-map`               | `source/rpa/crop_map_of_england/2025/<layer>/<tile>/<start>.json`                                            |
| `trees-outside-woodland` | `source/fr/trees_outside_woodland/v2/<layer>/<tile>/<start>.json`                                            |
| `forest-inventory`       | `source/fc/national_forest_inventory_england/2025-20260909/<tile>/<start>.json`                              |
| `os-openmap-local`       | `source/os/openmap_local/2026-10/shapefile/<square>.zip`, for the whole 100 km square                        |
| `os-terrain-50`          | `source/os/terrain50/2026-07/ascii-grid/GB.zip`, for the whole of Great Britain                              |
| `sentinel-2`             | `source/copernicus/sentinel2_quarterly_mosaics/<quarter>/30UWB_0_0/<band>/<part>.bin`, parts of larger files |
| `tree-species`           | `source/fr/tree_species_map_england/2019-2022/<part>.bin`, parts of a larger file, for the whole area        |
| `historic-england`       | `source/he/<product>/<date>/<start>.json`, for the whole area                                                |
| `openstreetmap`          | `source/osm/geofabrik/<date>/england.osm.pbf`, with its boundary in `england.poly`                           |
| `overpass`               | `source/osm/overpass/features-v1/<date>/<tile>.json`, in longitude and latitude                              |

Each object is a response exactly as it arrived. For a source that is fetched by tile, it holds every feature that touches the tile, whole, so a feature on an edge is in both tiles. The services match by bounding box, so a few features are just outside the tile.

- **Pages.** `<start>` is the position of a page's first feature. Each page starts where the last one ended, until the service's own total is reached, so a service that cuts an answer short is still read to the end. Pages that overlap, or a total that changes part of the way, are errors.
- **Empty answers are kept.** All 13 zones of Living England and both regions of Trees Outside Woodland are asked about each tile. An answer of no features is stored too, which shows that the layer was asked.
- **Releases are fixed in the code.** Where a response names its release, a different one is refused. To take a new release, add it to the code. It gets new keys, and the old objects stay.
- **Sentinel-2 comes in parts of files**, asked for as ranges of bytes, whose squares neighbouring tiles share. `sentinel2.py` puts them back in place to read them. The requests carry a name that does not say who is asking.
- **So does the species map**, whose rows are as wide as England. Two parts do for the whole area, and `species_map.py` puts them back.
- **Historic England's layers are fetched whole**, for the area, under the day that they were fetched, because its list changes daily and has no releases. That snapshot is used from then on unless `--refresh` is given. It cannot be fetched again, so keep it.
- **OpenStreetMap comes from one extract**, of all of England, whatever the tiles. It is 1.7 GB, and needs twice that free while it is stored. It is kept under the date in its name, never as "latest". An extract already in the store is used unless `--refresh` asks for the latest, or `--date` for that of a certain day, such as the one that is pinned. Geofabrik deletes most daily files after about a week.
- **Every tile must be inside the extract.** It is cut along a boundary, which is mirrored with it. A tile that the boundary leaves part of uncovered, margin included, counts as not mirrored, and building it is refused. All 45 tiles are covered.
- **County extracts are no longer read.** Some stores have `wiltshire.osm.pbf` and `hampshire.osm.pbf` under the same dates, from before. They stay, as everything under `source/` does, but no snapshot is made of them.
- **`overpass` is for a look at one tile** as it is today, and `cursus ingest all` leaves it out. Overpass is a shared service for small queries. Each request waits 15 seconds and then asks the service for a free slot, so a loop cannot hammer it. The key has the retrieval date, and a tile keeps the snapshot it has unless `--refresh` is given. `features-v1` names the query, which selects by tag.

### Terrain

The output is described in the [terrain format](../docs/formats/terrain.md). Each stage skips what is up to date, and without `--tile` covers every tile whose terrain is mirrored.

| Stage       | One task per              | Reads                                                   | Writes                                                                                        |
| ----------- | ------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Observe     | Source tile               | The most recent mirrored ZIP                            | `work/terrain/measured/tile=…/year=…/dtm.tif`                                                 |
| Reconstruct | Source tile               | The measured terrain                                    | `ground.tif` and `coverage.json` under `work/terrain/reconstruction=…/tile=…/`                |
| Bake        | Block: a level 4 tile     | The ground of the source tiles it touches, at most four | Levels 0 to 4 of that block, under `runtime/…/heights/`                                       |
| Bake        | Whole area, levels 5 to 8 | The level 4 tiles                                       | Levels 5 to 8                                                                                 |
| Bake        | Whole area, the backdrop  | OS Terrain 50, and the ground along the edge            | The [land beyond the world](../docs/formats/terrain.md#backdrop), under `runtime/…/backdrop/` |
| Publish     | Not a task                | Every baked tile                                        | Blobs, the manifest and then the pointer. Files already there with that content are kept      |

- **Blocks** nest exactly in the quadtree, so each runtime tile belongs to one. Source tiles do not: a runtime tile can straddle four.
- **Coverage** lists the runtime tiles that a source tile has data for. Bake reads it to know which files to declare, because a tile without data is not written.
- **Missing source tiles** are no data. When one arrives, the blocks it touches have a new input and are baked again, then the coarse levels are, and the rest is skipped.
- **Stale work is refused.** Bake and publish stop if the terrain they would use is not what the current code and sources give, and say what to run. After a change to code that the terrain tasks' [keys](#tasks) cover, that means running without `--tile`.
- **The backdrop** is baked with the coarse levels, and only if OS Terrain 50 is mirrored (`cursus ingest os-terrain-50`). Without it a world is published with no backdrop. Two smaller tasks come first: one crops OS Terrain 50 to the land around the area, and one for each source tile at the edge keeps the ground along it. It is in `backdrop.py`, which the keys of the other terrain tasks do not cover.
- **Tiles that lose their data** stay in the `runtime` layer, which has no deletion, but are left out of the next manifest.

To split a bake into jobs, reconstruct every tile, run `cursus bake terrain --block X,Y` for each block (x from 0 to 10, y from 0 to 6), and then `cursus bake terrain --coarse` and `cursus publish terrain`. A block with no terrain does nothing. If the jobs are on different machines, run `cursus store push runtime` after each, and `cursus store pull runtime` before baking the coarse levels.

Blobs are named by the start of the hash of their compressed bytes, so `brotli` is pinned to an exact version and a test fixes the hash of one tile. Changing either renames every published file.

- **A change to a module that the keys cover**, such as `heights.py` or `rasters.py`, makes every terrain task run again once. `heights.py` is covered by the baking tasks of every other layer too, and by those that make the ground and its classes. If the output is the same, publishing uploads nothing.
- **The change of height encoding** to `uint16-delta-planes` was one of these. The next run bakes every height tile again and publishes it under a new name, so first deploy a viewer that reads the [new form](../docs/formats/terrain.md#the-older-form).
- **Names are short**, so publishing first checks that no two different files of the release share one, and stops if they do.

### Whole worlds

`cursus world` makes a world with every layer, as the [feature model](../docs/formats/features.md) and the [published world format](../docs/formats/world.md) describe. It publishes under the game name `patch`, as manifest version 1. `viewer` is refused, because the live viewer reads version 0, which is what `cursus terrain` publishes.

```sh
cursus world --tile SU14SW           # every layer, into public/ in the data directory
cursus world --to-bucket             # for every tile whose terrain is mirrored, to the bucket
```

It needs, for each tile, terrain and surface lidar of the same year, and the OpenStreetMap snapshot that `authored/sources.json` pins. A snapshot made of an extract is named `geofabrik-england-<date>`, and one from Overpass is only a date.

To observe an extract, one task (`osm_elements.py`) first cuts it into a file of elements for each tile, using [pyosmium](https://osmcode.org/pyosmium/). It runs once for a snapshot, and its output is in the `work` layer, so other machines need not download the extract or cut it again. The extract must still be in the store they share: a world is not built from a snapshot whose source is not mirrored, and the cut's key is worked out from the extract. It has two steps:

1. **Narrow** the extract to what has a node within 5 km of the tiles. This reads all of England, but never holds a position for what is further away. Ways that are kept have all of their nodes, and relations have all of their ways, however far away those are. For England on an M1 with 8 GB, the whole task takes five minutes and 1.0 GB of memory.
2. **Cut** the small file that is left. Each tile gets every element whose bounding box reaches it or the margin around it, whole.

The names of villages, downs and woods that a map is labelled with come from the same extract, in `place_names.py`. One task finds every named place as far as the land of the backdrop goes, once for a snapshot, which takes half a minute to two minutes, and another bakes those that a world is published with. A reconstruction that does not admit OpenStreetMap has none, and nor does a world made from Overpass.

A way with no node within 5 km is not found, even if its bounding box reaches a tile. That could only matter for a single straight stretch of more than 10 km, or for an area that encloses every tile.

Any part can be run alone. Each command first runs whatever it needs, and skips what is up to date:

| Command                                                                                                              | Module                                                          |
| -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `cursus observe osm`                                                                                                 | `observe_osm.py`                                                |
| `cursus observe cover`                                                                                               | `observe_cover.py`                                              |
| `cursus observe canopy`                                                                                              | `canopy.py`                                                     |
| `cursus observe hedges`                                                                                              | `hedges.py`                                                     |
| `cursus reconstruct features`                                                                                        | `versions.py`                                                   |
| `cursus reconstruct graph`                                                                                           | `waygraph.py`                                                   |
| `cursus reconstruct shaped`                                                                                          | `terrain_edits.py`, `mending.py`                                |
| `cursus reconstruct decks`                                                                                           | `decks.py`                                                      |
| `cursus reconstruct slabs`                                                                                           | `slabs.py`                                                      |
| `cursus reconstruct centrelines`, `cursus reconstruct ground`                                                        | `way_profiles.py`                                               |
| `cursus reconstruct solids`                                                                                          | `solids.py`                                                     |
| `cursus reconstruct barriers`                                                                                        | `barriers.py`                                                   |
| `cursus reconstruct wires`                                                                                           | `wires.py`, `power.py`                                          |
| `cursus reconstruct things`                                                                                          | `things.py`, `thing_registry.py` and the families that it lists |
| `cursus reconstruct plots`                                                                                           | `plots.py`, `gardens.py`                                        |
| `cursus reconstruct classes`                                                                                         | `classes.py`                                                    |
| `cursus reconstruct trees`                                                                                           | `trees.py`                                                      |
| `cursus bake world`, with `--layer` for some of `heights`, `classes`, `vectors`, `trees`, `backdrop` and `redirects` | `classes.py`, `vectors.py`                                      |
| `cursus publish world`, `cursus check world`                                                                         | `world.py`, `publish.py`                                        |
| `cursus identity append`, `cursus identity check`, `cursus identity apply`                                           | `identity.py`                                                   |
| `cursus identity match`                                                                                              | `heritage.py`                                                   |
| `cursus identity review`                                                                                             | `review.py`                                                     |
| `cursus registration propose`, `cursus registration accept`                                                          | `registration.py`                                               |

- **`--reconstruction`** names a file in `authored/reconstructions/`. `--authored-dir` uses another directory in place of `authored/`.
- **`--tile`** chooses the source tiles to build and release. Features and the way graph always cover every mirrored tile, and neighbours' terrain is made where a way or an edit needs it, so a tile's terrain is the same whether it is built alone or with others.
- **Publishing is refused** while an override conflicts, or while the identity ledger does not account for a feature that has appeared, gone or become something else. The message lists everything there is to settle. Before the first release, run `cursus identity append` and commit the ledger. Only features of the tiles of the release have to be in it, so for a release of some tiles give both commands the same `--tile`.
- **To adopt a newer snapshot** of OpenStreetMap, mirror it and follow the steps under [Snapshot review](../docs/formats/features.md#snapshot-review).
- **Gaps under bridges** get a deck or are filled, as [Gaps under decks](../docs/formats/features.md#gaps-under-decks) explains. The record of each `reconstruct-decks` task, in `work/_records/`, lists what was spanned, what was filled and what was refused, and why.
- **Buildings are shifted** area by area to fit the lidar, as [Shift areas](../docs/formats/features.md#shift-areas) explains. Proposing areas for a tile needs only its OpenStreetMap snapshot, and its terrain and surface lidar.
- **Nothing is deleted from the store.** A file that a build no longer makes stays in `runtime/`, and is left out of the next release.

`World` in `world.py` is the place to see how the tasks fit together. `tables.py` has the columns of every table, and `authored.py` the shapes of the hand-made files.

### Publishing to the bucket

`--to-bucket` publishes under `public/` in the bucket of the remote store, with the same credentials. This is not a layer of the store: the layout in the [terrain format](../docs/formats/terrain.md) starts directly below it. `--prefix` chooses another place, which cannot be inside a layer.

```sh
cursus publish terrain --to-bucket
cursus check terrain
```

- **The bake is taken from the local store**, where baking leaves it, and each file is uploaded once, to `public/`. `--local` also leaves the `work` layer out of the remote store.
- **If the bake is out of date**, as it is after a change to code that its tasks' [keys](#tasks) cover, `cursus terrain --to-bucket` bakes and publishes in one go.
- **Headers** are stored with each object, for a web server to pass on. They are defined once, by `LAYOUT` in `publish.py`:

  | Files        | Content-Type                                                                     | Content-Encoding | Cache-Control                         |
  | ------------ | -------------------------------------------------------------------------------- | ---------------- | ------------------------------------- |
  | `blobs/`     | `application/octet-stream`, or `application/json` if the name ends in `.json.br` | `br`             | `public, max-age=31536000, immutable` |
  | `manifests/` | `application/json`                                                               |                  | `public, max-age=31536000, immutable` |
  | `current/`   | `application/json`                                                               |                  | `no-cache`                            |

- **Files already there** are kept, going by the sha256 in their metadata. Headers are not compared, so if those are wrong, delete the object and publish again.
- **Blobs and manifests never change.** They are uploaded on condition that the key is free. One that exists with different content, or with no recorded hash, is an error. Only the pointer is replaced.
- **Blobs are uploaded 16 at a time**, or as many as `--workers` says. The manifest is uploaded once all are in place, and then the pointer. If an upload fails, no more are started and the command fails. Run it again to upload what is missing.

`cursus check terrain` lists the prefix and compares sizes, recorded hashes and headers, without downloading files. It always uses the local bake, and exits with status 1 if anything is missing or wrong, or if the ground has a hole in it: a gap with ground all around. Files that are not part of the release are listed as extra, which is not a failure: they may belong to an earlier release or another build. It cannot notice an object whose bytes do not match its recorded hash, unless the size differs.

### Surveys

`cursus survey` reads facts from [Mapillary's](../docs/sources.md) photographs: road signs, and the name plates of streets. It is not part of a build, and nothing in a build reads what it writes.

```sh
uv run --group survey cursus survey signs --work /tmp/signs --tile SU0045 \
  --from 403624 147327 --to 401500 149600 --batch --out signs.geojson
uv run --group survey cursus survey review --work /tmp/signs signs.geojson
uv run cursus survey verdicts signs.geojson /tmp/signs/review/verdicts.csv --out checked.geojson
uv run --group survey cursus survey plates --work /tmp/plates --tile SU0045 --out plates.json
uv run --group survey cursus survey fingers --work /tmp/fingers --tile SU0045 --out fingers.json
uv run --group survey cursus survey give-ways --work /tmp/gives --tile SU0045 --out gives.json
uv run cursus survey signs clean --work /tmp/signs
```

Without `--from` and `--to`, `signs` takes every public road of the tiles, which have to be built as far as `centrelines`, `classes`, `solids` and `barriers`. Each stage leaves files in `--work`, and can be run again by name:

| Stage        | What it does                                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `candidates` | Asks Mapillary for the photographs along the roads, and for the boxes where its detector saw something like a sign                                      |
| `group`      | Chooses a few good drives that look both ways along every road, and works out which boxes of each are one thing                                         |
| `crops`      | Cuts a small square around each, from up to four photographs of each drive. Whole photographs are only ever in memory                                   |
| `read`       | A small model answers a closed question about each crop: which of a fixed list of signs, which digits, which arrow, which words                         |
| `again`      | Shows the model the best pictures of each sign together, and asks once more what it is. It is not told what was read before                             |
| `place`      | Matches what the drives saw, finds how far each drive was out, takes what the drives agree on, and puts each post where one could stand (`signs_verge`) |

- **Every record has a `status`.** `accepted` is for signs that nothing speaks against, `check` for those that someone should look at, and `aside` for what is too poor to ask about. `doubts` says what someone should look at, and `notes` what is only worth knowing, such as that a place is uncertain.
- **Look at the accepted ones too before anything is published.** On the 3 km that were held back while the rules were chosen, 23 of 28 were right.
- **Two records of one kind on one side of the road, within 30 m along it, are one sign** (`signs_same.py`), unless a photograph has both in it or one drive puts them well apart. The side is the one that the cars saw it on, as a place can be metres out across the road. At crowded junctions this also joins some signs that are two.
- **`review` makes sheets** of the signs to check. Each has a map of the road with the signs around it, the pictures that it rests on, and a wider picture below each. There is a table to fill in: `y` right, `n` no sign, `r` a repeat, `w` read wrongly. With `--all` it shows every sign, and it can take the files of several surveys at once. `--tile` names the tiles whose roads the maps show. It does not write over a table that has verdicts in it.
- **`look` is for roads that were never searched for signs.** Mapillary has looked for signs only in photographs from about 2022 on. Where the good drives are older, the stage has Haiku find the signs in the whole photographs, which costs more than reading the signs does.
- **`plates` needs no detections.** It looks at the mouth of every named street, and checks what a plate says against the names that the map has there. A nearby name never changes what was read.
- **`fingers` and `give-ways` work in the same way**, at the places where a path or track leaves a public road and where one road gives way to another. What a finger says is kept only if two views agree, as the word is a few pixels high.
- **Mapillary's detections are only an index** of where to look, as its terms do not let them be published. Neither they nor any part of a photograph may be kept: remove the working directory. It cannot be inside the repository or the data directory.
- **The model is sent a crop and a general instruction**, with nothing about where it is or what it is for. What each run cost is in `spending.jsonl`. `--limit` stops a stage that has spent that many dollars, but not a batch that has been sent.
- **Credentials** are `MAPILLARY_ACCESS_TOKEN`, and for the Claude API whatever the `anthropic` package finds: `ANTHROPIC_API_KEY`, or the profile that `ant auth login` makes.

## Coordinates

`cursus_pipeline.osgb` converts between longitude and latitude and British National Grid, always with the Ordnance Survey's OSTN15 grid. The grid is a 3 MB file in `src/cursus_pipeline/grids/`, checked against a fixed hash, so conversion works offline. If the grid is missing or a point is outside it, conversion fails.

Do not convert coordinates any other way. GDAL and PROJ fall back to an approximation without warning, which is about 0.9 m out here. The linter refuses `pyproj`, `rasterio.warp` and `rasterio.vrt` everywhere else.

## Environment variables

| Variable                      | Meaning                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| `CURSUS_DATA_DIR`             | Local data directory. Defaults to `data/` in the repository.              |
| `CURSUS_R2_BUCKET`            | Bucket of the remote store. Without it, everything is local.              |
| `CLOUDFLARE_API_TOKEN`        | Cloudflare API token that can read and write objects in the bucket.       |
| `CLOUDFLARE_ACCOUNT_ID`       | Cloudflare account that owns the bucket.                                  |
| `CURSUS_R2_ACCESS_KEY_ID`     | S3 access key id, instead of a token.                                     |
| `CURSUS_R2_SECRET_ACCESS_KEY` | S3 secret access key, instead of a token.                                 |
| `CURSUS_R2_ENDPOINT`          | S3 endpoint. Defaults to `https://<account id>.r2.cloudflarestorage.com`. |
| `MAPILLARY_ACCESS_TOKEN`      | Mapillary's client token, for [surveys](#surveys) only.                   |

The remote store needs the bucket and one set of credentials: either the API token and account id, or the S3 key pair with an endpoint or account id. The S3 key pair wins if both are set. A bucket with an EU or FedRAMP jurisdiction has a different endpoint, so set `CURSUS_R2_ENDPOINT` for it.

An API token on its own does not turn the remote store on, because it may be there for other tools. Set `CURSUS_R2_BUCKET` as well, and check with `cursus status`.

[Cloudflare documents](https://developers.cloudflare.com/r2/api/tokens/) how a token becomes S3 credentials: the access key id is the token's id, and the secret is the SHA-256 digest of its value. The tool gets the id from Cloudflare's token verification endpoint, so this route makes one or two extra requests each time a command opens the store.

Credentials are only ever read from the environment. Do not put them in files in this repository.

## The store

Objects have keys such as `source/ea/national_lidar_programme_dtm/2021/SU1040.zip`. The first part is the layer: `source` (raw downloads), `work` (the world database) or `runtime` (tiles for the browser). Locally a key is a path under the data directory; remotely it is an object in the bucket.

When there is a remote store it is authoritative for `source` and `work`, which machines share, and local files are copies of it. `runtime` is different: baked files stay on the machine that makes them, because they are many, small and quick to make again, and what browsers read is what publishing puts under `public/`. Only `cursus store push runtime` and `cursus store pull runtime` copy them. For the other two:

- **Reads** use the local copy if its hash matches the remote's. Otherwise the object is pulled, checked against its hash and kept.
- **Writes** go to the remote first and then to the local store, so a failed upload leaves nothing behind to be mistaken for a finished one.
- **Source objects never change.** Writing different content to an existing `source/` key is an error, as is a local copy that differs from the remote. Uploads to `source/` are conditional on the key being free, so two machines cannot overwrite each other.
- **Hashes** are sha256. The remote keeps each one as object metadata, so comparing does not mean downloading.
- **Links are refused.** The store does not follow symbolic links below the data directory, or touch anything there that is not a regular file. The data directory itself may be a link.

## Tasks

A task declares:

- **A name and a version.** Raise the version when the output changes for a reason that the key does not cover, as explained below.
- **Inputs**, each under a name of its own. An input is a store key, including any neighbouring tile that is read, or a file from the repository such as an override. Order never matters. If precedence does, make it a parameter.
- **Modules**, if code outside the task's own module computes part of its output. Terrain's bake, for example, names `heights.py`.
- **Parameters.** `1` and `1.0` are the same; NaN and infinity are refused.
- **A scope**: which build the outputs belong to, such as the reconstruction, game, style or tile.
- **Outputs**, as store keys.

**Output keys must contain every part of the scope** as a `name=value` segment, for example `work/ground/reconstruction=present/tile=SU1040/classes.tif`. Two builds that are both valid then never share a key. The runner refuses a key that leaves one out, and refuses `reconstruction`, `game`, `style` or `tile` as a parameter. It cannot know about other dimensions, so put any new one in the scope, not in the parameters.

The task's key is a sha256 over all of that, with the content hash of each input and the hash of the source of each module it covers: the one its `run` function is defined in, and any it names. Any edit to those files, even to a comment, makes the task run again. Changes to other modules and to `uv.lock` do not.

The key does not follow imports, so it cannot see a change to a helper in a module that is not named, or a library upgrade that changes the output. Raise the task's version for those. If in doubt, run with `--force`.

Keys used to cover the whole package and `uv.lock`, so anything built before that changed is out of date once and is built again on the next run; published worlds are not affected.

Inputs are pulled to the local store to be hashed, even if the task is then skipped. The terrain commands first compare the hashes that the remote has recorded, so what they skip is not pulled. A task that runs is given private copies of its inputs, and the key is taken from those copies, so the key always describes the bytes that were read.

After a run, a record is written to `<layer>/_records/<task>/<key>.json`. It lists the outputs with their hashes, the timings and, for reference only, the package versions and git commit. A task is skipped when there is a valid record for its key and every output still has the recorded content. With a remote store, the remote must have it, unless it is a baked file: if only the local copy is good, it is uploaded.

- `force` runs the task again regardless.
- `verify` reads the remote's bytes instead of trusting its stored hash. A damaged derived output is replaced, from the local copy or by running the task again, and read back. A damaged source object is an error.

Records are in the store too, so a machine that has only the remote skips the same work. They have their own prefix, so after pushing or pulling `source/ea`, do the same for `source/_records`, or transfer the whole of `source`.

### Ingest tasks

These have no inputs to hash, so their key is the identity of what they fetch: source, product, year, resolution and tile. It does not depend on the code. Where the object is stored follows from the same identity. The record also holds the URL, retrieval time and response headers.

A source object is never fetched twice, and there is no option to force it. The Environment Agency's ZIPs get fresh timestamps each time they are built, so a second download of the same data has a different hash.

## Development

```sh
uv run ruff format
uv run ruff check
uv run mypy
uv run pytest
```

The tests do not use the network. `tests/test_world.py` runs every stage on [a small invented world](tests/fixtures/world/README.md), and compares the result with the copy that the client's tests read. Markdown here is formatted by the repository's root tooling: run `pnpm fix` from the root.
