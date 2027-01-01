# Cursus project plan

Cursus is a faithful, open-data 3D model of Salisbury Plain (the chalk plateau in Wiltshire, England), built as a shared base world on top of which several different browser games can be made. It is a non-commercial, personal project, hosted at [github.com/ascorbic/cursus](https://github.com/ascorbic/cursus). It is named after the Stonehenge Cursus, a roughly three-kilometre Neolithic earthwork on the Plain; the word means "course".

Nothing is implemented yet. The repository has been created with its TypeScript tooling and a stub package, and this plan is the first real content.

## Principles

- **Real data decides placement; procedural generation decides close-up detail.** Airborne lidar at 1 m resolution captures the landform but nothing a player sees within ten metres of their feet, so close-up detail is synthesised, driven by data for placement.
- **Faithful in layout, plausible in appearance.** Landform and feature placement (roads, buildings, woods, hedges, monuments) are exact; appearance is plausible rather than surveyed; a few dozen landmarks are modelled by hand. Matching the real appearance of every building does not scale and is out of scope.
- **Retained semantics.** The world is stored as data with its meaning kept, not only as finished art. The source of truth is a layered world database (heights, material classes, road and track graph, building footprints with attributes, tree points with species and height). Each game is a separate bake of that data at its own extent, resolution and visual style.
- **Persistent IDs for stateful features.** Features that carry game state or hand edits (buildings, roads and tracks, fields, woods, landmarks) have persistent IDs that survive re-runs of the pipeline, so a game can attach its own state without forking the map. Mass-generated objects such as individual trees and grass do not get that guarantee and are only addressable within one bake.
- **Static files only.** Everything the browser loads is a static file on a CDN. No application server is needed to serve the world.
- **A playable game early, expensive choices right from the start.** A small playable game exists from phase 2 and grows with the world, so the architecture is frozen only after a game has used it. At the same time, get the expensive-to-change decisions right early: coordinates and tile scheme, retained semantics, and persistent IDs.
- **Scripted, re-runnable pipeline with separate overrides.** The pipeline is scripted end to end and re-runnable. Hand corrections live in separate override files that the pipeline applies on top, so a re-bake never destroys manual work.
- **Measured against samples, not judged from screenshots.** Each layer is checked against hand-annotated samples and numerical measures rather than judged from screenshots alone.

## Scope

- **Area of interest (provisional, to be confirmed in phase 0):** British National Grid (EPSG:27700, the Ordnance Survey's metric, planar national coordinate system) eastings 385000–430000, northings 135000–160000. That is 45 km by 25 km, covering 45 of the Environment Agency's 5 km lidar tiles. It runs from Warminster and Westbury in the west to Tidworth and Ludgershall in the east, and from the Wylye valley and Amesbury in the south to the scarp above the Vale of Pewsey in the north. The Plain itself is about 780 square kilometres; the box includes a margin.
- **Coordinates:** Everything stays in British National Grid (EPSG:27700). Because it is metric and planar, its coordinates are used directly as game coordinates.
- **First tile:** Ordnance Survey 5 km square `SU14SW` (eastings 410000–415000, northings 140000–145000), which the Environment Agency's download service calls `SU1040`. It contains Stonehenge, the Cursus itself, and Larkhill garrison, giving monuments, military housing, tree belts, arable land and chalk grassland in one tile. Phases 1 and 2 work on this tile only, and every detail layer is developed here first.

## Architecture

The system is organised into three data layers, followed by the browser clients:

| Layer     | Role                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------------- |
| `source`  | Raw downloads, mirrored once and never modified.                                                               |
| `work`    | Source-of-truth world database, in GIS formats readable by both the pipeline and desktop GIS tools (QGIS).     |
| `runtime` | Baked tiles for the browser, one set per game and style.                                                       |
| `clients` | Shared TypeScript package that streams and renders the runtime tiles, plus the games and demos that import it. |

### Data sources

The full register, with licences, attribution, coverage, download methods and what was and was not tested, is in [sources.md](sources.md). Everything was checked against the publishers' pages on 1 January 2027.

| Layer                               | Source                                                                                            | What it provides                                                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ground heights                      | Environment Agency National LIDAR Programme, 1 m DTM (digital terrain model: bare earth)          | Ground elevation in metres above Ordnance Datum Newlyn. All 45 tiles exist.                                                                      |
| Surface heights                     | The same programme's 1 m first-return DSM (digital surface model: including trees and buildings)  | DSM minus DTM gives a canopy height model: the height of trees, hedges and buildings above ground.                                               |
| Lidar intensity                     | The same programme's intensity raster                                                             | How strongly the ground reflected the laser. A candidate for finding bare chalk; untested.                                                       |
| Point clouds                        | The same programme's classified lidar points                                                      | About 2.6 points per square metre on the first tile, which is too sparse for building or monument detail. Deferred.                              |
| Backdrop terrain                    | Ordnance Survey OS Terrain 50                                                                     | Lower-resolution terrain beyond the area of interest.                                                                                            |
| Roads, tracks and building outlines | Ordnance Survey OS OpenMap Local and OS Open Roads, or OpenStreetMap                              | One source per feature type, chosen in phase 0. Ordnance Survey building outlines are generalised and may merge several buildings.               |
| Habitat                             | Natural England Living England and Priority Habitats Inventory                                    | Habitat classes, used to separate chalk grassland from improved pasture.                                                                         |
| Crops                               | Rural Payments Agency Crop Map of England                                                         | Crop type, in cells of roughly 0.4 hectares. It does not give field boundaries.                                                                  |
| Woodland type                       | Forestry Commission National Forest Inventory                                                     | Broadleaf, conifer or mixed, for woods of 0.5 hectares and over.                                                                                 |
| Tree cross-checks                   | Environment Agency Vegetation Object Model; Forest Research Trees Outside Woodland map, version 2 | Ready-made canopy products to compare against. Both come from the same lidar, so they are not independent evidence, and neither includes hedges. |
| Aerial imagery                      | Environment Agency Vertical Aerial Photography                                                    | Covers at most about a third of the area and almost none of the first tile. Not relied on.                                                       |
| Historic layers (later)             | Historic Ordnance Survey maps                                                                     | Reference for period settings. Terms vary by layer.                                                                                              |

Four things the verification changed:

- **One flight per tile.** The plan uses the programme's per-survey products, not the merged national composite, so that the terrain and surface models being subtracted come from the same flight. The first tile was flown on a single day, 4 April 2021. Neighbouring blocks were flown in 2018, 2018–19 and 2021, so seams between blocks are expected. Most flights were in winter or early spring with leaves off, so deciduous tree crowns read thinner than they are.
- **No aerial imagery to lean on.** Ground classification and ground colour come from the habitat, crop, road and lidar layers plus procedural texturing, not from photographs.
- **Hedges have no ready-made source.** The Vegetation Object Model leaves out anything under 2.5 m, and the Trees Outside Woodland map removes hedgerows. Hedges are derived here from the canopy height model.
- **Field boundaries have no open source.** The crop map gives crop type in coarse cells only. This is an open decision.

**Licensing and capture notes:**

- The Open Government Licence sources require attribution, and some of the required wording is long. An attribution file listing every source is a phase 0 deliverable.
- OpenStreetMap's licence (ODbL) has share-alike terms. Following the OpenStreetMap Foundation's guidance, each feature type comes entirely from OpenStreetMap or entirely from elsewhere, never a mixture, and any layer that comes from OpenStreetMap is published under ODbL.
- The UKCEH Land Cover Map was considered and rejected: its terms would force a non-commercial-only licence onto anything derived from it.
- Google Street View and Google Earth are not licensed for extracting assets and are not used.
- Public drone flights over the military training area are prohibited, so drone capture is ruled out. Reference comes from the author's own photographs and from street-level photographs used only to learn facts such as storeys and materials, never as textures.

### Formats

**Work layer** (source of truth, British National Grid throughout):

| Data                                     | Format                        | Notes                                                                                          |
| ---------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------- |
| Heights, canopy height, material classes | Cloud-optimised GeoTIFF (COG) | A GeoTIFF laid out so tools can read parts of it over HTTP without downloading the whole file. |
| Roads, buildings, fields, tree points    | GeoParquet                    | A columnar file format for geographic features. Stateful features carry persistent IDs.        |

**Runtime layer** (one quadtree tile scheme shared by everything — a nested grid where each tile splits into four at finer detail):

| Data                              | Format                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terrain heights                   | Raw 16-bit binary tiles, Brotli-compressed      | Browser image decoding does not reliably return exact 16-bit values, so raw arrays are simpler and exact.                                                                                                                                                                                                                                                                                                            |
| Material classes                  | Raw 8-bit binary tiles, Brotli-compressed       | Same container as heights. Browsers decoding an indexed PNG expose colours rather than palette indices, so class IDs cannot be read back reliably.                                                                                                                                                                                                                                                                   |
| Textures and tree impostors       | KTX2 with Basis compression                     | Stays compressed on the GPU. Impostors are flat stand-ins for distant trees.                                                                                                                                                                                                                                                                                                                                         |
| Building kit, trees, landmarks    | Binary glTF with meshopt compression            | Compact runtime geometry.                                                                                                                                                                                                                                                                                                                                                                                            |
| Tree and building placements      | Versioned binary transport records per tile     | Position, rotation, scale, type, and the persistent ID where the feature has one. The client builds its own GPU buffers from them; the file layout is not the GPU layout.                                                                                                                                                                                                                                            |
| Roads, fields and other semantics | Per-tile vector files, plus one PMTiles archive | Vector files for game logic; one PMTiles archive for the in-game 2D map.                                                                                                                                                                                                                                                                                                                                             |
| Tile index and release metadata   | Immutable JSON manifest and release pointer     | Each release is an immutable manifest pointing at content-hashed files, describing the tile scheme, origin, height quantisation and versions. Files are uploaded before the manifest that references them, and a small pointer file names the current release. A running session stays on the release it started with, and old releases are kept so existing sessions keep working and a release can be rolled back. |

3D Tiles (the formal standard for streamed 3D worlds) was considered and rejected: it is built around globe-scale geospatial viewers, and a custom quadtree is simpler when the project owns the terrain renderer.

#### Terrain grid specification

Raw 16-bit heights are only exact if every tile agrees on what a sample means. The terrain grid specification is written provisionally in phase 1 and frozen in phase 3. It must define:

- One global sampling lattice (regular grid of sample positions) for the whole area.
- Samples as vertices placed on the centres of the source raster's 1 m cells, so heights are never resampled.
- Edge sharing: each tile carries the samples along its edges and shares them with its neighbours.
- The vertical datum (the reference surface from which heights are measured): Ordnance Datum Newlyn, as the source data is supplied.
- How missing data is filled.
- Quantisation into 16 bits (mapping continuous heights onto discrete integer steps, with the offset and step recorded in the manifest).
- The extra border needed to compute surface normals.
- How coarser levels of detail are downsampled (reduced in resolution) from finer ones.
- How adjacent tiles at different levels of detail are stitched.
- How the 5 km source tiles map onto the runtime quadtree.

The specification comes with automated boundary tests checking that neighbouring tiles agree exactly along shared edges, at corners where four tiles meet, and between mixed levels of detail.

### Pipeline

The pipeline has six stages:

1. **Ingest:** Fetch each source once into the `source` layer, clipped to the area of interest plus a margin. The Environment Agency's download endpoint is scriptable but undocumented, so everything is mirrored once and later runs never depend on it.
2. **Derive:** Process each tile in windows with a margin sized for each operation, computing terrain modifications, building heights, material classes, canopy height and tree points into the `work` layer. A height difference needs no margin, surface normals need one sample, and tree crown segmentation needs tens of metres. A full border of neighbouring tiles would make each job a 15 km square (about 900 MB per raster held in memory), which does not fit an 8 GB machine once several rasters are loaded.
3. **Override:** Apply hand fixes (made in QGIS, stored as separate override files) on top.
4. **Bake:** Per game and style, produce quadtree heights, class maps, placement records, vector semantics and the manifest into the `runtime` layer.
5. **Assets:** Convert the hand-made building kit and landmarks (authored in Blender) to glTF and KTX2.
6. **Publish:** Upload content-hashed files, then the immutable manifest that references them, then update the current-release pointer file.

**Order of derivation and boundary ownership:** Within a tile, derivation runs in a fixed order: terrain modification (such as road smoothing) first, then built features, then material classes, then vegetation. Building and road outlines come straight from the source data, so the material map in phase 4 can use them before building heights and roofs are generated in phase 5. The canopy height model includes buildings as well as trees, so building footprints must be masked before trees are detected, and trees must not be placed on roads or buildings. Every feature belongs to exactly one tile by a fixed rule (the tile containing its representative point, a single fixed point inside the feature's geometry) and is processed whole by that tile. The road and track graph is built once for the whole area, not per tile.

**Identity and overrides:** A small identity registry in the `work` layer maps persistent IDs to features. On each run, features are matched to existing IDs using the source's own identifiers and geometry fingerprints as evidence; replaced, split, merged and deleted features are handled explicitly rather than by re-hashing geometry. Override files refer to persistent IDs and record the revision of the data they were made against. When the underlying data changes, the pipeline produces a conflict report instead of silently applying or dropping an override.

**Implementation:** A plain Python command-line tool rather than a workflow framework. Intended libraries are `rasterio` (which bundles GDAL), DuckDB with its spatial extension, `Shapely` for geometry validation and matching, and `scikit-image` for tree detection. Each task is keyed by a hash covering every real input (including the neighbouring windows a task reads, override files, the asset catalogue, parameters and code version) and skipped if its output already exists in storage, so runs are incremental and the same command works locally and in the cloud. An automated test checks that an incremental build gives identical output to a clean rebuild. The Python environment is locked (`uv` is proposed) and lives in `pipeline/`, outside the pnpm workspace. Point-cloud tooling (`PDAL`) is not pip-installable in the same way and is deferred along with point clouds.

**How derived layers are made:**

- **Ground material map:** Each square metre is classified into classes such as chalk grassland, improved pasture, arable by crop, bare chalk, scrub, woodland floor and tarmac, using the habitat, crop and road layers. Bare chalk matters because the white tank-track scars are the Plain's signature. With no aerial imagery to classify from, the candidates for finding it are the mapped track network, the lidar intensity raster and the small-scale relief of ruts in the terrain model; which combination works is an open decision, tested in phase 2. In the client, each class gets a tiling material, with grass and flowers GPU-instanced from a density map.
- **Trees and hedges:** Local maxima in the canopy height model and watershed segmentation (splitting the canopy surface into individual crowns) give position, height and crown width per tree. Hedges are the long, narrow, low features in the same model. Broadleaf versus conifer comes from the forest inventory for woods of 0.5 hectares and over; smaller woods and lone trees are typed by local rules (hilltop beech clumps, hawthorn and juniper scrub, pine shelterbelts). The two ready-made canopy products are used to cross-check the result. Trees are rendered from a small library of procedural species, instanced, with impostors at distance.
- **Buildings:** Footprints come from either OS OpenMap Local or OpenStreetMap, whichever is chosen for buildings in phase 0, and heights from the canopy height model. The first pass is simple extruded footprints (building outlines raised vertically to their roof height) with a handful of roof types and wall materials. After the first release, a procedural generator will dress buildings from a local vernacular kit (modular parts matching local building styles): flint-and-brick banding, thatch, thatch-capped cob walls, and red-brick garrison housing for Larkhill, Bulford and Tidworth.
- **Landmarks:** Hand-modelled landmarks start with Stonehenge for the first release; Imber church, Copehill Down (the Army's training village) and the Westbury White Horse follow after the first release.

### Infrastructure

**Storage:** All bulk data lives in Cloudflare R2 (object storage with no egress charges), under three prefixes. Sizes below are estimates or unmeasured:

| Prefix     | Contents                              | Estimated size                                                                                                                                                  |
| ---------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source/`  | Raw downloads                         | About 20 GB (about 50 GB with point clouds)                                                                                                                     |
| `work/`    | COGs and GeoParquet                   | About 10–15 GB                                                                                                                                                  |
| `runtime/` | Baked game tiles, public behind a CDN | Unmeasured. Heights and classes for the whole area are about 4.5 GB uncompressed including the level-of-detail pyramid; compressed size is measured in phase 3. |

Locally, only the tile being worked on is kept, in a gitignored `data/` directory. Because the formats support HTTP range requests, QGIS and DuckDB can read directly from the bucket.

**Compute:** This is a storage and organisation problem more than a compute one. The work splits cleanly per 5 km tile.

- **The development laptop:** Pipeline development against one tile, QGIS inspection and overrides, Blender, and the game dev server.
- **An 8 GB machine:** Not essential. A single height tile is about 100 MB in memory, so one tile at a time with windowed processing is fine there, but several in parallel or point clouds would swap.
- **Cloud:** Whole-area bakes run as a GitHub Actions matrix, one job per tile, which is free because the repository is public. Each runner has 4 CPUs, 16 GB of memory and 14 GB of disk, which is enough for one tile per job.
- **GPU:** Only needed if machine-learning classification of imagery or roof types proves necessary; the plan is to try rule-based methods first. If it is needed, GPUs are rented by the hour.

### Client

The client uses three.js with its WebGPU renderer (falling back to WebGL2) and Rapier for physics. The hard parts (streaming terrain, instanced vegetation, custom tile formats) are custom in any engine, so the thinnest layer with the biggest ecosystem wins, and a shared TypeScript package suits several games. Babylon.js is the alternative if more built-in tooling is wanted. Godot and Unity were rejected because their web exports are large downloads and a poor fit for streaming a world from custom tile formats.

#### Coordinates and physics

British National Grid coordinates are in the hundreds of thousands of metres, which 32-bit floats cannot hold precisely: at an easting of 410,000, neighbouring representable values are 3.125 cm apart. World positions are kept in 64-bit numbers, rendering is camera-relative, and physics runs in a local frame whose origin moves with the player.

Collision uses its own full-resolution height surface near the player, independent of the level of detail being drawn, so a change in rendered detail never moves the ground under a stationary player, and height queries agree with the collision surface. Buildings, trees and hedges get simplified colliders. The player cannot move into an area whose collision is not loaded. Overlapping walkable surfaces such as bridges need a decision before roads are generated.

#### Streaming

Loading is designed rather than left to the renderer: a bounded request queue with priorities and cancellation, decoding in web workers, a per-frame budget for uploads to the GPU, and eviction under a memory budget. Terrain, vegetation and buildings each have their own loading and level-of-detail policy on the shared grid. Trees switch between mesh and impostor one at a time, not a whole tile at once.

Performance is measured as frame-time percentiles, peak memory, cold-start time and recovery after fast travel under a stated network profile, on both the WebGPU and WebGL2 renderers, on the target machines. Average frame rate is not the measure, because stalls hide inside it.

#### Package boundary

One package, `@ascorbic/cursus` (in `packages/cursus`), exposes separate entry points for world data and queries (with no rendering or physics dependency), streaming, rendering, and physics, so a game that only needs to query a field does not have to load a renderer. Games own their save state, objectives, audio and navigation. Games and demos are separate apps that import it; the first is `demos/viewer`, a walkable viewer.

## Repository layout

| Path              | Purpose                                                                               | Status                     |
| ----------------- | ------------------------------------------------------------------------------------- | -------------------------- |
| `packages/cursus` | Shared TypeScript world client (published name `@ascorbic/cursus`)                    | Exists as a stub           |
| `demos/viewer`    | Walkable viewer app                                                                   | Exists as an empty package |
| `pipeline/`       | Python data pipeline, outside the pnpm workspace                                      | Not created yet (phase 0)  |
| `docs/`           | This plan and the [data source register](sources.md); later the format specifications | Contains both              |
| `data/`           | Local data cache, gitignored; never committed                                         | Local only                 |

## Validation

Five validation patches, each one square kilometre, are chosen in phase 3 for being difficult: a village, a river crossing, dense woodland, open downland and military training terrain. Samples in each are annotated by hand from site visits, the author's photographs and the lidar itself. Where possible the patches are chosen inside the area that the September 2020 aerial photography covers, so that there is a photograph to annotate from. Fixed camera positions give repeatable views for visual comparison between runs.

The measures are ground class accuracy, feature displacement, false detections, omissions, hedge continuity, and buildings intersecting the ground. Targets for each measure are set at the start of the phase that introduces the layer. Every detail layer must pass on the validation patches as well as on the first tile before it is rolled out, because one tile cannot show that the rules generalise.

## Phases

The order is chosen to test the expensive-to-change decisions early. A small game is playable in phase 2, before anything is frozen; bare terrain covers the whole Plain in phase 3; detail layers are developed on the first tile and the validation patches, then rolled out.

### Phase 0: foundations

- **Goal:** Verified sources, storage and pipeline scaffolding.
- **Tasks:** Close the items listed as not yet verified in the [source register](sources.md) and write the attribution file; mirror the first tile's lidar products into the `source` layer; confirm the area-of-interest box; create the R2 bucket and prefixes; create the pipeline skeleton with a locked Python environment and the hash-keyed task runner; settle the open decisions marked phase 0.
- **Exit criterion:** The source register has no unverified items that the first tile depends on, the attribution file exists, and the DTM and DSM for `SU14SW` are in the `source` layer.

### Phase 1: a walkable tile

- **Goal:** Stream and walk across the bare terrain of `SU14SW`.
- **Tasks:** Run the `SU14SW` DTM through ingest, derive and bake; write the provisional terrain grid specification and its boundary tests; build the viewer with level of detail, a first-person walk, the local physics frame and collision surface, and a sky.
- **Exit criterion:** On a walk across the whole tile on the development laptop, 95% of frames take no longer than 16.7 ms (60 frames per second) and none takes longer than 50 ms, and the boundary tests pass.

### Phase 2: a playable patch

- **Goal:** A fifteen-minute exploration game on about one square kilometre of the first tile, with a crude version of every layer.
- **Tasks:** Add crude ground classes, including a first test of how to find bare chalk without aerial imagery; add extruded buildings, a track with terrain smoothing, simple trees and a placeholder landmark; add collision against terrain, buildings and trees; build an objective, an interaction with a feature, and a save file; create the first version of the identity registry and override files.
- **Exit criterion:** Someone other than the author can play it from start to finish in a browser, and after the pipeline is re-run with a changed parameter the save file still loads with its state attached to the right features.

### Phase 3: the whole Plain as bare terrain

- **Goal:** Prove the pipeline, the terrain grid and streaming at full extent.
- **Tasks:** Run the DTM for all 45 tiles in the cloud; add the OS Terrain 50 backdrop so the horizon does not end in a cliff; build the streaming design described under Client; set performance targets, then stress-test with synthetic dense vegetation and buildings; freeze the terrain grid specification and the manifest and release format and write them up in `docs/`; choose the five validation patches.
- **Exit criterion:** You can travel from one side of the area to the other without a loading break, the stress test meets its targets on both renderers, and the specifications are frozen.

### Phase 4: ground and ways

- **Goal:** Ground surfaces, roads and tracks that are distinct and plausible at eye level.
- **Tasks:** Add road and track terrain smoothing; build the material class map including roads and tracks; run bare chalk classification; add tiling materials and instanced grass.
- **Exit criterion:** Class accuracy against the annotated samples meets its target on the first tile and the validation patches.

### Phase 5: buildings and a landmark

- **Goal:** Built features, and the first hand-modelled landmark.
- **Tasks:** Generate extruded footprints with a handful of roof types and wall materials; model Stonehenge by hand.
- **Exit criterion:** No building intersects the ground beyond tolerance on the first tile and the validation patches, and Larkhill and Stonehenge are recognisable from the fixed camera positions to someone who knows them.

### Phase 6: trees and hedges

- **Goal:** Trees and hedges in their real positions at roughly their real sizes.
- **Tasks:** Compute the canopy height model with buildings masked; run tree detection; apply species rules; create tree models and distant impostors.
- **Exit criterion:** Omission rate, false detection rate and hedge continuity against the annotated samples meet their targets.

### Phase 7: detail across the Plain

- **Goal:** Roll the ground, building and tree layers out to all 45 tiles.
- **Tasks:** Run the full pipeline over every tile in the cloud; fix what breaks in terrain the first tile does not have.
- **Exit criterion:** Every tile has ground, buildings and trees, the validation measures still hold, and the phase 3 travel test still passes with full content.

### Phase 8: first release

- **Goal:** The playable patch grown into a small finished game over the whole area.
- **Tasks:** Extend the game from phase 2 across the Plain and finish it.
- **Exit criterion:** It is at a public URL and a stranger can play it.

## After the first release

Work deferred until after the first game ships:

- **A second bake in a different visual style:** The proof that the world is reusable across games; deferred so it does not delay the first game.
- **Detailed vernacular building kit:** Flint-and-brick banding, thatch, thatch-capped cob walls and red-brick garrison housing; deferred so simple extrusions keep the first release tractable.
- **Driving-quality roads:** Surface tracks and basic smoothing suffice for walking; driving-grade road geometry waits until a driving game needs it.
- **Further landmarks:** Imber church, Copehill Down (the Army's training village) and the Westbury White Horse; Stonehenge is enough for the first release, so further hand-modelling waits.
- **Point clouds and roof-shape fitting:** The point cloud is about 2.6 points per square metre, which is thin for fitting roof shapes, and it needs `PDAL` (which is not pip-installable in the same way), so this waits until extruded roofs are not enough.
- **Historical settings:** Historical settings need the most work because the lidar has modern road cuttings, embankments and shell craters baked in, so a period version means swapping feature layers and patching the terrain.
- **Navigation meshes:** Walkable surfaces for AI pathfinding; games own navigation, and the first exploration game does not need them.
- **Machine-learning classification:** Rule-based classification is tried first; machine learning (and rented GPUs) wait unless rules prove insufficient.
- **Publishing `@ascorbic/cursus` to npm:** Deferred until a second project outside this repository needs to import the package.

## Open decisions

| Decision                                      | Notes                                                                                                                                                                                                                                          | Recommendation                                                                                                                                    | Settle by        |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Area-of-interest box                          | Confirm the provisional 45 km by 25 km box (eastings 385000–430000, northings 135000–160000).                                                                                                                                                  | Confirm the provisional box.                                                                                                                      | Phase 0          |
| Python environment tool                       | Tooling to lock the `pipeline/` Python environment.                                                                                                                                                                                            | `uv`.                                                                                                                                             | Phase 0          |
| First game                                    | Candidates: walking or exploration; driving on the byways and tank tracks; tactics or strategy; gliding or flight; farming or management; historical settings.                                                                                 | Walking and exploration, starting as the phase 2 playable patch; it needs the least beyond the base plan and gives the world a real client early. | Phase 0          |
| Source for each feature type                  | Roads, tracks and buildings each come wholly from the Ordnance Survey products or wholly from OpenStreetMap. Ordnance Survey buildings are generalised; how well OpenStreetMap maps tracks and individual buildings here has not been checked. | Compare both over the first tile, then choose per feature type. Layers from OpenStreetMap are published under ODbL.                               | Phase 0          |
| Which feature types get persistent IDs        | Which features are tracked across pipeline re-runs and source updates versus objects addressable only within one bake.                                                                                                                         | Buildings, roads and tracks, fields, woods and landmarks; not individual trees or grass.                                                          | Phase 2          |
| How to find bare chalk                        | No aerial imagery covers most of the area. Candidates: the mapped track network, lidar intensity, and rut relief in the terrain model.                                                                                                         | Test all three on the playable patch and keep the simplest combination that works.                                                                | Phase 2          |
| Terrain grid and height encoding              | Global sampling lattice, edge sharing, missing-data fill, 16-bit quantisation, normal border, downsampling, level-of-detail stitching and source-to-quadtree mapping.                                                                          | Provisional in phase 1, frozen after the full-extent test.                                                                                        | Phase 3          |
| Performance targets                           | Frame-time percentiles, peak memory budget, cold-start time, fast-travel recovery, network profile and target machines.                                                                                                                        | Define before the phase 3 stress test.                                                                                                            | Start of phase 3 |
| Overlapping walkable surfaces such as bridges | How bridges and similar overlapping walkable surfaces are represented in terrain, collision and the road graph.                                                                                                                                | Decide before roads are generated.                                                                                                                | Before phase 4   |
| Field boundaries                              | No open dataset of field boundaries has been identified. Candidates: farmland polygons in OpenStreetMap, boundaries inferred from hedges, tracks and crop changes, or doing without field features.                                            | Do without until a game needs fields; the material map does not need them.                                                                        | Before phase 4   |

## Risks

| Risk                                                       | Mitigation                                                                                                                                            |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| The lidar download endpoint is undocumented and may change | Mirror every input once into the `source` layer, so later runs do not depend on it.                                                                   |
| Data sources are revised or withdrawn                      | The source register records what was checked and when. Mirrored inputs keep working; re-check the register before each whole-area bake.               |
| Seams between lidar blocks flown in different years        | Expect visible steps in vegetation and ground between the 2018, 2018–19 and 2021 blocks; measure them in phase 3 and blend in the pipeline if needed. |
| No aerial imagery for ground classification                | Classify from habitat, crop, road and lidar layers; test bare chalk detection early, in phase 2.                                                      |
| Hedges have no ready-made source                           | Derive them from the canopy height model and measure hedge continuity on the validation patches.                                                      |
| Leaf-off lidar under-reads deciduous trees                 | Compensate in crown sizing and check against site photographs.                                                                                        |
| Raw 1 m lidar is too bumpy along roads and tracks          | Smooth road and track profiles in the pipeline, well enough for walking (phase 4). Driving quality waits until after the first release.               |
| OpenStreetMap share-alike terms (ODbL)                     | One source per feature type; publish any OpenStreetMap-derived layer under ODbL.                                                                      |
| Appearance scope creep                                     | Hold to the definition of faithful: exact placement, plausible appearance, and only a few dozen hand-modelled landmarks.                              |
| 8 GB machine memory limit                                  | Windowed processing with small per-operation margins, one tile at a time.                                                                             |
| The architecture is frozen before a game has used it       | Build the playable patch in phase 2 before the freeze in phase 3.                                                                                     |
| Derivation rules tuned on one tile do not generalise       | Measure every detail layer on the validation patches before rolling it out.                                                                           |
| Detail work on buildings and roads balloons                | Simple extrusions and surface tracks first; the detailed kit and driving-quality roads wait until after the first release.                            |
| Loading stalls hidden by a good average frame rate         | Measure frame-time percentiles and run a stress test with synthetic dense content in phase 3.                                                         |
| Feature IDs shift when data or code changes                | Track features in an identity registry and produce conflict reports for overrides.                                                                    |
