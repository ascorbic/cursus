# Cursus project plan

Cursus is a faithful, open-data 3D model of Salisbury Plain (the chalk plateau in Wiltshire, England), built as a shared base world on top of which several different browser games can be made. It is a non-commercial, personal project, hosted at [github.com/ascorbic/cursus](https://github.com/ascorbic/cursus). It is named after the Stonehenge Cursus, a roughly three-kilometre Neolithic earthwork on the Plain; the word means "course".

Phase 0 is complete. Phase 1 is built and live at <https://cursus.mk.gg>: on a phone (120 Hz, WebGL 2), an automatic walk measured a median frame time of 8.3 ms, a 95th percentile of 8.4 ms and a worst frame of 25 ms over 2,414 frames, with none over 50 ms, meeting the exit numbers; the run on the development machine is still to do. Phase 2's provisional format specifications are written in [formats/features.md](formats/features.md) and [formats/world.md](formats/world.md).

## Principles

- **Real data decides placement; procedural generation decides close-up detail.** Airborne lidar at 1 m resolution captures the landform but nothing a player sees within ten metres of their feet, so close-up detail is synthesised, driven by data for placement.
- **Faithful in layout, plausible in appearance.** Faithful means faithful to evidence: landform and feature placement (roads, buildings, woods, hedges, monuments) follow the best available evidence, every feature version carries a confidence class, and conjecture is labelled as conjecture. Appearance is plausible rather than surveyed; a few dozen landmarks are modelled by hand. Matching the real appearance of every building does not scale and is out of scope.
- **Retained semantics.** The world is stored as data with its meaning kept, not only as finished art. The source of truth is a layered world database (heights, material classes, road and track graph, building footprints with attributes, tree points with species and height). Each game is a separate bake of that data for a chosen reconstruction, at its own extent, resolution and visual style.
- **Time is part of the data.** The world database records when each feature existed and on what evidence. A reconstruction is a named, reproducible input to the pipeline, and the present day is one reconstruction among others. The browser still just loads an ordinary static world.
- **Persistent IDs for stateful features.** Features that carry game state or hand edits (buildings, roads and tracks, fields, woods, landmarks) have persistent IDs that survive pipeline re-runs and reconstructions, so a game can attach its own state without forking the map. Mass-generated objects such as individual trees and grass do not get that guarantee and are only addressable within one bake.
- **The Plain itself.** Full detail and play are limited to a core zone; the towns and surroundings are scenery seen from it.
- **Static files only.** Everything the browser loads is a static file on a CDN. No application server is needed to serve the world.
- **A playable game early, expensive choices right from the start.** A small playable game exists from phase 2 and grows with the world, so the architecture is frozen only after a game has used it. At the same time, get the expensive-to-change decisions right early: coordinates and tile scheme, retained semantics, versioned features and reconstructions, and persistent IDs.
- **Scripted, re-runnable pipeline with separate overrides.** The pipeline is scripted end to end and re-runnable. Hand corrections live in separate override files that the pipeline applies on top, so a re-bake never destroys manual work.
- **Measured against samples, not judged from screenshots.** Each layer is checked against hand-annotated samples and numerical measures rather than judged from screenshots alone.

## Scope

- **Area of interest:** British National Grid (EPSG:27700, the Ordnance Survey's metric, planar national coordinate system) eastings 385000–430000, northings 135000–160000. That is 45 km by 25 km, covering 45 of the Environment Agency's 5 km lidar tiles. It runs from Warminster and Westbury in the west to Tidworth and Ludgershall in the east, and from the Wylye valley and Amesbury in the south to the scarp above the Vale of Pewsey in the north. The Plain itself is about 780 square kilometres; the box includes a margin.
- **Coordinates:** Everything stays in British National Grid (EPSG:27700). Because it is metric and planar, its coordinates are used directly as game coordinates.
- **First tile:** Ordnance Survey 5 km square `SU14SW` (eastings 410000–415000, northings 140000–145000), which the Environment Agency's download service calls `SU1040`. It lies in the core zone and contains Stonehenge, the Cursus itself, and Larkhill garrison, giving monuments, military housing, tree belts, arable land and chalk grassland in one tile. Phases 1 and 2 work on this tile only, and every detail layer is developed here first.

### Detail zones

Zones are areas with a detail tier, stored as polygons in the `work` layer:

| Zone     | Area                                                                                      | Detail                                                                                                                               | Playable                                |
| -------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| Core     | The Plain itself, including the villages and camps on it and the villages along its edge. | Full detail: ground, individual buildings, trees and hedges.                                                                         | Yes.                                    |
| Fringe   | The rest of the area-of-interest box, including the towns.                                | Terrain on the same grid, coarse ground classes including an urban class, woodland as massed canopy, roads as surface. No buildings. | No (scenery only in the first release). |
| Backdrop | Outside the area-of-interest box.                                                         | Low-resolution terrain only.                                                                                                         | No.                                     |

Zone rules:

- The core boundary is a hand-drawn, editable polygon. In the north and west it runs beyond the foot of the chalk scarp (the steep edge of the chalk plateau), so that the villages strung along the foot of it are inside. In the south and east it follows the valleys and takes in the villages in them. South of Stonehenge it dips about 3 km below the A303, to take in the Stonehenge landscape and the Avon valley as far as Lake. It states production scope, not a claim about geography, which is why it is not taken from an official dataset. A first draft is in [`authored/zones.geojson`](../authored/zones.geojson): 582 square kilometres, about half the box, drawn from Ordnance Survey open data.
- Villages and camps on the Plain, and the villages along its edge, are core. Towns such as Westbury, Warminster and Amesbury are fringe even where they touch the Plain.
- Terrain and road geometry are continuous across a zone boundary. Vegetation representations blend across a buffer. Each building belongs wholly to one zone.
- The pipeline reads the tier from the zone, so moving a boundary is a data change, not a code change.
- The fringe exists for the view: from the scarp you look out over the vale (the surrounding lowland valley) and its towns. If distant views prove to need more than an urban ground class, a coarse settlement silhouette can be added later; individual town buildings are out of scope.

## Architecture

The system is organised into three data layers, followed by the browser clients:

| Layer     | Role                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------------- |
| `source`  | Raw downloads, mirrored once and never modified.                                                               |
| `work`    | Source-of-truth world database, in GIS formats readable by both the pipeline and desktop GIS tools (QGIS).     |
| `runtime` | Baked tiles for the browser, one set per game, style and reconstruction.                                       |
| `clients` | Shared TypeScript package that streams and renders the runtime tiles, plus the games and demos that import it. |

### Data sources

The full register, with licences, attribution, coverage, download methods and what was and was not tested or measured, is in [sources.md](sources.md). Everything was checked against the publishers' pages on 1 January 2027, and key sources were measured over the first tile the same day.

| Layer                               | Source                                                                                            | What it provides                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ground heights                      | Environment Agency National LIDAR Programme, 1 m DTM (digital terrain model: bare earth)          | Ground elevation in metres above Ordnance Datum Newlyn. All 45 tiles exist.                                                                                                                                                                                                                                                         |
| Surface heights                     | The same programme's 1 m first-return DSM (digital surface model: including trees and buildings)  | DSM minus DTM gives a canopy height model: the height of trees, hedges and buildings above ground.                                                                                                                                                                                                                                  |
| Lidar intensity                     | The same programme's intensity raster                                                             | How strongly the ground reflected the laser. A candidate for finding bare chalk; untested.                                                                                                                                                                                                                                          |
| Point clouds                        | The same programme's classified lidar points                                                      | About 2.6 points per square metre on the first tile, which is too sparse for building or monument detail. Deferred.                                                                                                                                                                                                                 |
| Backdrop terrain                    | Ordnance Survey OS Terrain 50                                                                     | Lower-resolution terrain beyond the area of interest.                                                                                                                                                                                                                                                                               |
| Roads, tracks and building outlines | OpenStreetMap, with Ordnance Survey OS OpenMap Local filling building gaps                        | OpenStreetMap is used for roads, tracks, paths and buildings (see [sources.md](sources.md) for the measured comparison on the first tile). Because the whole world dataset is under ODbL, Ordnance Survey data can fill squares where OpenStreetMap is short of buildings.                                                          |
| Habitat                             | Natural England Priority Habitats Inventory and Living England                                    | The Priority Habitats Inventory is the chalk grassland source; Living England is a fallback for broad classes only, because it has no chalk class and has stepped 10 m edges.                                                                                                                                                       |
| Crops                               | Rural Payments Agency Crop Map of England                                                         | Hexagonal cells of 0.416 hectares; gives crop type and separates arable from grass. Speckle classes are filtered. It does not give field boundaries.                                                                                                                                                                                |
| Woodland type                       | Forestry Commission National Forest Inventory                                                     | Supplies woods of 0.5 hectares and over with their type (broadleaved, conifer, mixed, shrub, young trees and felled).                                                                                                                                                                                                               |
| Tree cross-checks                   | Forest Research Trees Outside Woodland map, version 2; Environment Agency Vegetation Object Model | Cross-checks for trees detected from the project's own canopy height model: the Trees Outside Woodland map covers belts, clumps and lone trees (paired with the forest inventory, which gives woodland type), and the Vegetation Object Model is a canopy raster. Neither is independent of the lidar, and neither includes hedges. |
| Aerial imagery                      | Environment Agency Vertical Aerial Photography                                                    | Covers at most about a third of the area and almost none of the first tile. Not relied on.                                                                                                                                                                                                                                          |
| Historic layers (later)             | Historic Ordnance Survey maps                                                                     | Evidence for historic reconstructions. Reuse terms of the scans are unverified and vary by layer.                                                                                                                                                                                                                                   |

Six things the verification changed:

- **One flight per tile.** The plan uses the programme's per-survey products, not the merged national composite, so that the terrain and surface models being subtracted come from the same flight. The first tile was flown on a single day, 4 April 2021. Neighbouring blocks were flown in 2018, 2018–19 and 2021, so seams between blocks are expected. Most flights were in winter or early spring with leaves off, so deciduous tree crowns read thinner than they are.
- **No aerial imagery to lean on.** Ground classification and ground colour come from the habitat, crop, road and lidar layers plus procedural texturing, not from photographs.
- **No single layer gives the ground material.** Three datasets are combined: the Priority Habitats Inventory for chalk grassland, the crop map for arable and the grass split, and Living England as a fallback for broad classes.
- **Hedges have no ready-made source.** The Vegetation Object Model leaves out anything under 2.5 m, and the Trees Outside Woodland map removes hedgerows. Hedges are derived here from the canopy height model.
- **Field boundaries have no open source.** The crop map gives crop type in coarse cells only. This is an open decision.
- **Coordinate conversion needs the official correction grid.** Converting coordinates into British National Grid without OSTN15 (the Ordnance Survey's correction grid) was measured 0.9 m out and fails silently.

**Licensing and capture notes:**

- The Open Government Licence sources require attribution, and some of the required wording is long. An attribution file listing every source is in [ATTRIBUTION.md](../ATTRIBUTION.md) at the repository root.
- OpenStreetMap is adopted for roads, tracks, paths and buildings. In the measured comparison on the first tile, OpenStreetMap matched Ordnance Survey on roads, was the only source of tracks and paths, and separated houses that Ordnance Survey merges; roads and tracks cannot be split between sources without duplicated ways and broken junctions.
- The Cursus world data — the work-layer database, the baked runtime tiles, and the hand-made inputs in `authored/` — is published under the [Open Database Licence (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/), with its individual contents under the [Database Contents Licence (DbCL) 1.0](https://opendatacommons.org/licenses/dbcl/1-0/), credited to Matt Kane and to every source. Code stays MIT licensed (see [LICENSE](../LICENSE)). Because the whole dataset is under ODbL, sources may be combined within a feature type, so squares where OpenStreetMap is short of buildings can be filled from Ordnance Survey data. Anyone who publishes a database built from the Cursus world data must share it under the same terms and keep the credits; game code and art are unaffected.
- The UKCEH Land Cover Map was considered and rejected: its terms would force a non-commercial-only licence onto anything derived from it.
- Google Street View and Google Earth are not licensed for extracting assets and are not used.
- Public drone flights over the military training area are prohibited, so drone capture is ruled out. Reference comes from the author's own photographs and from street-level photographs used only to learn facts such as storeys and materials, never as textures.

### Formats

**Work layer** (source of truth, British National Grid throughout; holds both reconstruction-independent observations and each reconstruction's derived outputs; specified provisionally in [formats/features.md](formats/features.md)):

| Data                                                 | Format                        | Notes                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Heights, canopy height, material classes             | Cloud-optimised GeoTIFF (COG) | A GeoTIFF laid out so tools can read parts of it over HTTP without downloading the whole file. Covers both measured observations and each reconstruction's derived rasters.                                                                                                                     |
| Roads, buildings, woods, sites, terrain edits, zones | GeoParquet                    | A columnar file format for geographic features. Persistent features (`way`, `building`, `wood`, `site`; `field` is reserved in principle with no producer yet) are stored as versions with validity bounds, observation dates, evidence and confidence; stateful features carry persistent IDs. |

**Runtime layer** (one quadtree tile scheme shared by everything — a nested grid where each tile splits into four at finer detail; heights are in [formats/terrain.md](formats/terrain.md) and the full version 1 world format is in [formats/world.md](formats/world.md)):

| Data                            | Format                                                                                                 | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terrain heights                 | Raw 16-bit binary tiles, Brotli-compressed                                                             | Browser image decoding does not reliably return exact 16-bit values, so raw arrays are simpler and exact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Material classes                | Raw 8-bit binary tiles, Brotli-compressed                                                              | Same lattice, levels and apron as heights. Browsers decoding an indexed PNG expose colours rather than palette indices, so class IDs cannot be read back reliably. Coarse levels are built by area coverage rather than decimation, so narrow tracks do not turn into dots.                                                                                                                                                                                                                                                                                                 |
| Textures and tree impostors     | KTX2 with Basis compression                                                                            | Stays compressed on the GPU. Impostors are flat stand-ins for distant trees.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Building kit, trees, landmarks  | Binary glTF with meshopt compression                                                                   | Compact runtime geometry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Tree placements                 | Fixed-size binary records per chunk, Brotli-compressed                                                 | 16-byte little-endian records per level-2 chunk (`1,024` m across), with no persistent IDs. The client builds its own GPU buffers from them; the file layout is not the GPU layout.                                                                                                                                                                                                                                                                                                                                                                                         |
| Vectors and semantics           | Per-chunk JSON in phase 2, Brotli-compressed, plus a world-level redirect table; PMTiles archive later | Buildings, ways (cut at chunk edges), sites and placeholder landmark blocks live as JSON per chunk in phase 2, with binary placement records deferred to the phase 3 decision. One PMTiles archive serves the in-game 2D map later.                                                                                                                                                                                                                                                                                                                                         |
| Tile index and release metadata | Immutable JSON manifest and release pointer                                                            | Manifests are keyed by game, style and reconstruction. Each release is an immutable manifest pointing at content-hashed files, describing the tile scheme, origin, height quantisation, class table and layer indices; byte-for-byte identical files are shared across reconstructions. Files are uploaded before the manifest that references them, and a small pointer file names the current release for each key. A running session stays on the release it started with, and old releases are kept so existing sessions keep working and a release can be rolled back. |

3D Tiles (the formal standard for streamed 3D worlds) was considered and rejected: it is built around globe-scale geospatial viewers, and a custom quadtree is simpler when the project owns the terrain renderer.

#### Terrain grid specification

Raw 16-bit heights are only exact if every tile agrees on what a sample means. The terrain grid specification is written provisionally in phase 1 and frozen in phase 3. Version 0 is written in [formats/terrain.md](formats/terrain.md). It must define:

- One global sampling lattice (regular grid of sample positions) for the whole area.
- Samples as vertices placed on the centres of the source raster's 1 m cells, so heights are never resampled.
- Edge sharing: each tile carries the samples along its edges and shares them with its neighbours.
- The vertical datum (the reference surface from which heights are measured): Ordnance Datum Newlyn, as the source data is supplied.
- How missing data is filled.
- Quantisation into 16 bits (mapping continuous heights onto discrete integer steps, with the offset and step recorded in the manifest).
- The extra border needed to compute surface normals (surface directions used for lighting).
- How coarser levels of detail are downsampled (reduced in resolution) from finer ones.
- How adjacent tiles at different levels of detail are stitched.
- How the 5 km source tiles map onto the runtime quadtree.

The specification comes with automated boundary tests checking that neighbouring tiles agree exactly along shared edges, at corners where four tiles meet, and between mixed levels of detail.

### Time and reconstructions

Historic versions of the world are supported natively: time is part of the `work` database and a reconstruction is an input to the pipeline, not something bolted on afterwards. A reconstruction is one named version of the world at a target date; the present day is the first reconstruction, and historic ones come later. The full work-layer data model is specified provisionally in [formats/features.md](formats/features.md).

#### Features and versions

Persistent kinds are `way`, `building`, `wood` and `site`, with `field` reserved in principle (no producer yet). A persistent feature has an identity and one or more versions. Each version carries:

- A validity interval, half-open (from a start bound up to, but not including, an end bound, so consecutive versions do not overlap), where each bound distinguishes `known`, `approximate`, `unknown` and `open`.
- Geometry.
- Attributes, including state.
- Evidence (the observations or authored file it rests on) and observation dates where observed.
- A confidence class: `surveyed`, `mapped`, `inferred` or `conjectural`.

A change of state without a change of shape, such as a house becoming a ruin, is recorded as a new version with the same geometry.

#### Observed is not the same as always existed

The date at which a source observed a feature is recorded separately from the period the feature is asserted to have existed, and separately from the source's release or retrieval date. An unknown construction date does not mean the feature has always been there.

Features ingested from present-day data are `observed`-basis and belong to the present-day reconstruction only. They appear in another reconstruction only where an authored `asserted` version carries them there.

Source revisions and immutable releases provide the audit trail. Full querying by both "when it was true" and "when it was recorded" is not built.

#### Reconstructions

A reconstruction is an authored file (`authored/reconstructions/<name>.json`) specifying a fixed target date, which observation layers it admits (in order of precedence; the default is to admit none), its deterministic rule for bounds that are not exactly known, and which producer and evidence each derived layer uses (so a historic reconstruction never falls through to modern land cover or vegetation). Two automated isolation tests enforce that non-present reconstructions cannot read present-day observations other than the measured terrain. The present day (`present`) is the first reconstruction. See [formats/features.md](formats/features.md#reconstructions) for the full rules.

#### Identity across reconstructions

Feature IDs are minted deterministically from their founding observation and role (or named explicitly as `a_<name>` for authored features), and tracked by feature — not by version — in an **identity ledger** kept in git at `authored/identity/`. Because sources renumber, split, merge or reuse identifiers, the ledger records every published feature ID alongside explicit decisions (`continues`, `split`, `merged`, `gone`). Adopting a new source snapshot runs a snapshot review reporting disappearances, overlapping new observations and suspicious changes; a person or agent writes the decisions, and nothing is matched automatically by geometry. Publishing fails if an active ledger ID is neither in the pinned sources or authored files, in any version, nor covered by a decision, and published worlds carry a redirect table of retired IDs so games can handle old saves without silently moving state. See [formats/features.md](formats/features.md#identity).

An ID may be absent in a given reconstruction, and queries must allow for that.

Override files live under `authored/overrides/`, refer to a feature ID and version label (so correcting a modern roof cannot alter its predecessor), and record a digest of the specific fields they change. An override conflicts only when those fields change upstream; changes elsewhere are reported and the override is carried forward. All conflicts are listed in one report and block publishing, not the rest of the run. See [formats/features.md](formats/features.md#overrides).

Game saves are scoped to a game and a reconstruction. Carrying state from one reconstruction to another is the game's business.

#### Terrain

The measured terrain model is immutable, and every reconstruction starts from it. It has modern cuttings, embankments, quarries and shell craters in it.

Authored terrain edits live as GeoJSON under `authored/terrain-edits/`, each with a shape, an operation (fill to the surrounding surface and add a mound in phase 2; cut to a profile and authored height patches reserved for later), parameters, the reconstructions or validity interval it applies to, and which surface its samples come from.

Edits apply in a fixed order of classes:

1. Broad restorations that undo modern works.
2. Reconstructed landforms, such as a ploughed-down barrow (a prehistoric burial mound).
3. Way profiles, generated from the reconstruction's way graph in four local steps (way graph, terrain after restorations and landforms, per-owner-tile node heights and smoothed centrelines, then per-tile cross-section flattening) so every task stays local and leaves no seams.

Overlapping edits of the same class need an explicit precedence; an unresolved overlap is reported as an error. Where a parametric edit cannot do the job, an authored height patch replaces the area. See [formats/features.md](formats/features.md#terrain-edits) for the limits and details.

Local restoration is workable, but the ground surface of remote periods cannot be recovered from modern lidar. Anything that far back is conjectural and labelled so.

#### Vegetation and cover

Two producers write one output format. For the present day, vegetation is detected from lidar; canopy measurements stay tied to the measured surface and terrain models from the same flight, even where the reconstructed ground differs. Other reconstructions have no lidar, so vegetation is generated from evidence polygons (woods and hedges drawn from historic maps) plus the reconstruction's rules.

Both producers write the same placement records and ground class map, and both give identity within one bake only. Generated vegetation is validated against the extent, density and exclusions of its evidence, not against individual-tree accuracy.

#### Sharing between reconstructions

All reconstructions share one coordinate frame and one terrain grid. Runtime files are content-hashed, so files that are byte-for-byte identical between reconstructions are stored once.

Sharing only happens if output is deterministic:

- The same height quantisation across reconstructions.
- Stable asset identifiers.
- Randomness seeded from position.
- A canonical order for records.
- Reconstruction metadata kept out of tile payloads.
- Each layer hashed separately.

A local terrain edit legitimately changes neighbouring borders, normals and the coarser levels of detail above it. Reuse is measured, not assumed.

#### Not built yet

- Switching reconstruction within a running session.
- A full library of terrain operations.
- Production-quality historic vegetation.
- A full historic reconstruction of the Plain.

### Pipeline

Selecting features by date only at bake time would leave present-day road smoothing, building masks and crop patterns underneath a historic world, so the reconstruction is chosen before dependent layers are derived. The pipeline has six stages:

1. **Ingest:** Fetch each source once into the `source` layer, clipped to the area of interest plus a margin. The Environment Agency's download endpoint is scriptable but undocumented, so everything is mirrored once and later runs never depend on it.
2. **Observe:** From the pinned source snapshots named in `authored/sources.json`, compute per-tile outputs that do not depend on any reconstruction: measured terrain, the canopy height model, and normalised vector observations (`observations.parquet` and `touches.parquet`) in the `work` layer. Tree detection is not done here: it runs in Reconstruct, because it needs that reconstruction's buildings, ways and standing-structure sites masked out first. In this stage and the next, each tile is processed in windows with a margin sized for each operation: a height difference needs no margin, surface normals need one sample, and tree crown segmentation needs tens of metres. A full border of neighbouring tiles would make each job a 15 km square (about 900 MB per raster held in memory), which does not fit an 8 GB machine once several rasters are loaded.
3. **Reconstruct:** For one reconstruction, resolve feature identities, versions and overrides; build the way graph once for the whole area from that reconstruction's ways and cut it into per-tile pieces; apply terrain restorations and landforms, then generate way profiles in four local steps; and derive buildings, ground classes and vegetation using the reconstruction's declared producers and evidence. Detail tier rules are read from the zone polygons in the `work` layer.
4. **Bake:** Per game and style, from one reconstruction, produce quadtree heights, ground classes, vector chunks, tree chunks, the redirect table and the manifest into the `runtime` layer (see [formats/world.md](formats/world.md)).
5. **Assets:** Convert the hand-made building kit and landmarks (authored in Blender) to glTF and KTX2.
6. **Publish:** Upload content-hashed files, then the immutable manifest that references them (keyed by game, style and reconstruction), then update the current-release pointer file for that key.

**Coordinates and ingest rules:** Every conversion into British National Grid must use OSTN15 (the Ordnance Survey's correction grid), and the pipeline refuses to convert without it, because the fallback transform was measured 0.9 m out and fails silently. Features tagged as proposed, such as the A303 tunnel scheme in OpenStreetMap, are mirrored with everything else, because the `source` layer is kept exactly as received, and are dropped when features are read out of it in Observe. A build reads only the pinned snapshots listed in `authored/sources.json`, never mixes snapshots of one source across tiles, and never evaluates the current date.

**Order of derivation and boundary ownership:** Within a reconstruction, derivation runs in a fixed acyclic order: identities, versions and overrides; outlines and the way graph; terrain after restorations and landforms; way profiles; buildings (height measured against the measured surfaces, placement on the reconstructed ground); ground classes; and vegetation. The canopy height model includes buildings and standing structures as well as trees, so building footprints, ways and sites with standing structures must be masked before trees are detected. Every observation and feature has one `owner_tile` (the tile containing its representative point, ties going east or north) and is written once there, while `touches.parquet` lists every record intersecting a tile plus a margin for per-tile tasks to declare as input. The way graph is built once for the whole area per reconstruction and cut into per-tile pieces. See [formats/features.md](formats/features.md) for the full model.

**Identity and overrides:** Persistent IDs, the identity ledger, snapshot review and field-scoped overrides are summarised under [Identity across reconstructions](#identity-across-reconstructions) and specified in [formats/features.md](formats/features.md).

**Implementation:** A plain Python command-line tool rather than a workflow framework. Libraries are `rasterio` (which bundles GDAL), `pyarrow` for Parquet (nothing in phase 2 needs SQL, so DuckDB is not used), `Shapely` for geometry, and `scikit-image` for tree detection. Each task is keyed by a hash covering every real input (including the reconstruction, the neighbouring windows a task reads, override files, the asset catalogue, parameters, the source of the modules the task names and its version) and skipped if its output already exists in storage, so runs are incremental and the same command works locally and in the cloud. An automated test checks that an incremental build publishes the same manifest as a clean rebuild, and so the same files. The store itself is append-only: outputs that are no longer produced stay in `runtime/`, but no release refers to them. The Python environment is locked (using `uv`) and lives in `pipeline/`, outside the pnpm workspace. Point-cloud tooling (`PDAL`) is not pip-installable in the same way and is deferred along with point clouds.

**How derived layers are made:**

- **Ground material map:** In the core zone, each square metre is classified by combining four inputs: chalk grassland from the Priority Habitats Inventory; arable by crop, and temporary versus permanent grass, from the crop map after filtering speckle; everything else (scrub, built-up land, bare ground, water) from Living England, weighted by its reliability field; and roads and tracks from OpenStreetMap. Bare chalk matters because the white tank-track scars are the Plain's signature. With no aerial imagery to classify from, the candidates for finding it are the mapped track network, the lidar intensity raster and the small-scale relief of ruts in the terrain model; which combination works is an open decision, tested in phase 2. In the fringe, coarse ground classes including an urban class are used. In the client, each class gets a tiling material, with grass and flowers GPU-instanced from a density map.
- **Trees and hedges:** This describes the present-day producer; other reconstructions generate vegetation from evidence polygons and rules (see [Vegetation and cover](#vegetation-and-cover)). Trees are detected from the project's own canopy height model: local maxima and watershed segmentation (splitting the canopy surface into individual crowns) give position, height and crown width per tree. Hedges are the long, narrow, low features in the same model. The forest inventory gives woodland type for woods of 0.5 hectares and over; smaller woods and lone trees are typed by local rules (hilltop beech clumps, hawthorn and juniper scrub, pine shelterbelts). The Trees Outside Woodland map (paired with the forest inventory) and the Vegetation Object Model are cross-checks. Trees are rendered from a small library of procedural species, instanced, with impostors at distance; in the fringe, woodland is represented as massed canopy.
- **Buildings:** In the core zone, footprints come from OpenStreetMap, with Ordnance Survey data filling squares where OpenStreetMap is short of buildings (permitted because the whole world dataset is under ODbL), and heights from the canopy height model. The first pass is simple extruded footprints (building outlines raised vertically to their roof height) with a handful of roof types and wall materials. After the first release, a procedural generator will dress buildings from a local vernacular kit (modular parts matching local building styles): flint-and-brick banding, thatch, thatch-capped cob walls, and red-brick garrison housing (such as Larkhill, and Bulford and Tidworth if included in the core). Individual town buildings in the fringe are out of scope.
- **Landmarks:** Hand-modelled landmarks start with Stonehenge for the first release; Imber church, Copehill Down (the Army's training village) and the Westbury White Horse follow after the first release.

### Infrastructure

**Storage:** All bulk data lives in Cloudflare R2 (object storage with no egress charges), in one private bucket, `cursus-data`, which exists in Western Europe. Nothing in it is reachable directly. Published world data is under `public/`, and a Cloudflare Worker, `cursus-viewer` (in `demos/viewer`), serves that prefix and nothing else, on the same origin as the viewer. A separate public bucket was planned, because public access in R2 is set per bucket; the Worker makes it unnecessary for now. The storage layer accepts either R2 access keys or a Cloudflare API token as its credential. Sizes below are estimates or unmeasured:

| Bucket                  | Prefix     | Contents                                   | Estimated size                                                                                                                                                  |
| ----------------------- | ---------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cursus-data` (private) | `source/`  | Raw downloads                              | About 20 GB (about 50 GB with point clouds)                                                                                                                     |
| `cursus-data` (private) | `work/`    | COGs and GeoParquet                        | About 10–15 GB                                                                                                                                                  |
| `cursus-data` (private) | `runtime/` | Baked game tiles                           | Unmeasured. Heights and classes for the whole area are about 4.5 GB uncompressed including the level-of-detail pyramid; compressed size is measured in phase 3. |
| `cursus-data` (private) | `public/`  | Published world data, served by the Worker | About the size of the published part of `runtime/`                                                                                                              |

Locally, only the tile being worked on is kept, in a gitignored `data/` directory. Because the formats support HTTP range requests, QGIS and Python tools can read directly from the bucket.

**Compute:** This is a storage and organisation problem more than a compute one. The work splits cleanly per 5 km tile.

- **The development machine:** Pipeline development against one tile, QGIS inspection and overrides, Blender, and the game dev server. It is short of disk as well as memory, so it handles one tile at a time with windowed processing (a single height tile is about 100 MB in memory; several in parallel or point clouds would swap).
- **A cloud machine:** Mirroring the whole area in phase 3 is tens of gigabytes and runs on a cloud machine with more disk, using the same command.
- **GitHub Actions:** Whole-area bakes run as a GitHub Actions matrix, one job per tile, which is free because the repository is public. Each runner has 4 CPUs, 16 GB of memory and 14 GB of disk, which is enough for one tile per job.
- **GPU:** Only needed if machine-learning classification of imagery or roof types proves necessary; the plan is to try rule-based methods first. If it is needed, GPUs are rented by the hour.

### Client

The client uses three.js with its WebGPU renderer (falling back to WebGL2) and Rapier for physics. The hard parts (streaming terrain, instanced vegetation, custom tile formats) are custom in any engine, so the thinnest layer with the biggest ecosystem wins, and a shared TypeScript package suits several games. Babylon.js is the alternative if more built-in tooling is wanted. Godot and Unity were rejected because their web exports are large downloads and a poor fit for streaming a world from custom tile formats.

#### Coordinates and physics

British National Grid coordinates are in the hundreds of thousands of metres, which 32-bit floats cannot hold precisely: at an easting of 410,000, neighbouring representable values are 3.125 cm apart. World positions are kept in 64-bit numbers, rendering is camera-relative, and physics runs in a local frame whose origin moves with the player.

Collision uses its own full-resolution height surface near the player, independent of the level of detail being drawn, so a change in rendered detail never moves the ground under a stationary player, and height queries agree with the collision surface. Buildings, trees and hedges get simplified colliders. Collision exists in the core zone only, so the playable area is the core; the rule that the player cannot move into an area whose collision is not loaded enforces this. Overlapping walkable surfaces such as bridges need a decision before roads are generated.

#### Streaming

Loading is designed rather than left to the renderer: a bounded request queue with priorities and cancellation, decoding in web workers, a per-frame budget for uploads to the GPU, and eviction under a memory budget. Terrain, vegetation and buildings each have their own loading and level-of-detail policy on the shared grid. Trees switch between mesh and impostor one at a time, not a whole tile at once.

Performance is measured as frame-time percentiles, peak memory, cold-start time and recovery after fast travel under a stated network profile, on both the WebGPU and WebGL2 renderers, on the target machines. Average frame rate is not the measure, because stalls hide inside it.

#### Visual target

The look to aim for in the ground, road and tree phases is stylised realism, not photo textures:

- Ground whose colour shifts from green to gold in patches, with tufts of long grass, clumps of flowers and low shrubs near the camera.
- Roads of cracked, patched tarmac with a faded centre line and a soft dirt edge blending into the verge, and white chalk tracks.
- Trees that read as masses with clear silhouettes, beech clumps and hawthorn scrub.
- A bright, slightly painterly sky.

#### Package boundary

One package, `@ascorbic/cursus` (in `packages/cursus`), exposes separate entry points for world data and queries (with no rendering or physics dependency), streaming, rendering, and physics, so a game that only needs to query a field does not have to load a renderer. The world API takes a reconstruction, and switching reconstruction means loading a different manifest; switching within a running session is possible in principle because reconstructions share one grid, and is not built yet. Games own their save state (scoped to a game and a reconstruction), objectives, audio and navigation. Games and demos are separate apps that import it; the first is `demos/viewer`, a walkable viewer.

## Repository layout

| Path              | Purpose                                                                                                                                                                      | Status                                                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/cursus` | Shared TypeScript world client (published name `@ascorbic/cursus`)                                                                                                           | Streams, renders and collides on published height tiles. Reads manifest versions 0 and 1, but the layers of version 1 only as data so far                |
| `demos/viewer`    | Walkable viewer app, and the Worker that serves it with its world data                                                                                                       | Walkable viewer live at <https://cursus.mk.gg>, with the Worker serving world data                                                                       |
| `pipeline/`       | Python data pipeline, outside the pnpm workspace                                                                                                                             | Storage, hash-keyed task runner, ingest for every source, coordinate conversion terrain through publish, and a thin version of every other phase 2 layer |
| `docs/`           | This plan and the [data source register](sources.md)                                                                                                                         | Contains plan and source register                                                                                                                        |
| `docs/formats/`   | Format specifications                                                                                                                                                        | Contains [terrain.md](formats/terrain.md) (v0), [features.md](formats/features.md) (v0) and [world.md](formats/world.md) (v1)                            |
| `docs/runbooks/`  | Operational runbooks                                                                                                                                                         | Contains [whole-area.md](runbooks/whole-area.md)                                                                                                         |
| `ATTRIBUTION.md`  | Data licence and required attribution statements for every source ([ATTRIBUTION.md](../ATTRIBUTION.md))                                                                      | Exists                                                                                                                                                   |
| `authored/`       | Hand-made inputs kept in git: zone boundaries, pinned sources, features, identity ledger, overrides, reconstructions and terrain edits. Text files in British National Grid. | Holds the draft core zone boundary, the pinned sources and the `present` reconstruction                                                                  |
| `data/`           | Local data cache, gitignored; never committed                                                                                                                                | Local only                                                                                                                                               |

## Validation

Five validation patches, each one square kilometre and all in the core zone, are chosen in phase 3 for being difficult: a village, a river crossing, dense woodland, open downland and military training terrain. Samples in each are annotated by hand from site visits, the author's photographs and the lidar itself. Where possible the patches are chosen inside the area that the September 2020 aerial photography covers, so that there is a photograph to annotate from. Fixed camera positions give repeatable views for visual comparison between runs.

One further check covers a stretch of the core boundary, checking for seams in terrain, roads and vegetation where the core meets the fringe.

The measures are ground class accuracy, feature displacement, false detections, omissions, hedge continuity, and buildings intersecting the ground. Targets for each measure are set at the start of the phase that introduces the layer. Every detail layer must pass on the validation patches as well as on the first tile before it is rolled out, because one tile cannot show that the rules generalise.

## Phases

The order is chosen to test the expensive-to-change decisions early. A small game is playable in phase 2, before anything is frozen; bare terrain covers the whole area-of-interest box in phase 3; detail layers are developed on the first tile and the validation patches, then rolled out across the core.

### Phase 0: foundations (complete)

Completed on 1 January 2027. The first tile's four lidar products are in the private bucket, validated, and every other source is mirrored for the first tile.

- **Goal:** Verified sources, storage and pipeline scaffolding.
- **Tasks:** Close the items listed as not yet verified in the [source register](sources.md); mirror the first tile's lidar products into the `source` layer; review the first draft of the core zone boundary; create the private data bucket; create the pipeline skeleton with a locked Python environment and the hash-keyed task runner; settle the open decisions marked phase 0.
- **Exit criterion:** The source register has no unverified items that the first tile depends on, the attribution file exists, and the DTM and DSM for `SU14SW` are in the `source` layer.

### Phase 1: a walkable tile (built; development-machine run pending)

Built and live at <https://cursus.mk.gg>. On a phone (120 Hz, WebGL 2), an automatic walk measured a median frame time of 8.3 ms, a 95th percentile of 8.4 ms and a worst frame of 25 ms over 2,414 frames, with none over 50 ms, which meets the exit numbers. The measurement run on the development machine is still to do.

- **Goal:** Stream and walk across the bare terrain of `SU14SW`.
- **Tasks:** Publish the baked tiles and serve them with the viewer from a Cloudflare Worker; run the `SU14SW` DTM through ingest, observe, reconstruct and bake; write the provisional terrain grid specification and its boundary tests; build the viewer with level of detail, a first-person walk, the local physics frame and collision surface, and a sky.
- **Exit criterion:** On a walk across the whole tile on the development machine, 95% of frames take no longer than 16.7 ms (60 frames per second) and none takes longer than 50 ms, and the boundary tests pass.

### Phase 2: a playable patch

- **Goal:** A crude version of every layer on about one square kilometre of the first tile, proving the data model and formats before anything is frozen. The patch is the strip from King Barrow Ridge to Stonehenge (about 1.6 km by 1 km), chosen because it has the stones, the Avenue, a tree clump, cottages and a stretch of byway. The game is deliberately minimal: point at a building, way, site or stone to see what it is, mark it visited, and complete a short checklist with a finish condition (all listed features visited); the model is the point.
- **Tasks:**
  1. Write the two provisional specifications: the [feature model](formats/features.md) and the [published world format](formats/world.md).
  2. Build a thin end-to-end slice on a small synthetic work layer committed to the repository (one building, one track, one site), which also becomes the test fixture. **Done:** every stage and format exists in its simplest form, and runs on [the synthetic world](../pipeline/tests/fixtures/world/README.md).
  3. Build in parallel:
     - **Observation and identity:** pinned snapshots (`authored/sources.json`), Observe outputs (`observations.parquet`, `touches.parquet`, canopy height model), deterministic feature IDs, the identity ledger (`authored/identity/`), snapshot review, field-scoped overrides (`authored/overrides/`), reconstructions (`authored/reconstructions/`) and the way graph.
     - **Terrain edits:** restorations, landforms and four-step local way profiles with adversarial seam tests.
     - **Derived layers:** crude present-day ground classes (with bare chalk from lidar intensity and rut relief as a side experiment), extruded buildings, detected trees, Stonehenge placeholder blocks, and baking to published world format version 1 under game name `patch`.
     - **Client:** support both manifest version 0 and version 1 (deployed before any version 1 world is published), render the crude layers, collide against terrain, buildings and trees, and implement the inspect-and-visit checklist and save file.

  The test fixture is invented data, clearly labelled as such, living in an isolated test `work` layer rather than the real one. It covers: a road crossing a tile boundary and a zone boundary; a terrain restoration overlapping another edit; a building that survives with a changed state; a former building site now under vegetation; and, from a synthetic second snapshot, a source renumbering a feature, a feature replaced under the same source identifier, a split, a merge, a deletion, an authored feature later observed, an override that moves a feature across a tile boundary, and a feature whose owner lies outside the loaded patch.

- **Exit criterion:** Someone other than the author can complete the checklist in a browser; after a rebuild from the second snapshot the save file still loads with its marks on the right features, and retired ones are reported rather than silently moved; both reconstructions bake from the one isolated test `work` layer and the automated checks agree; an incremental rebuild publishes the same manifest as a clean one, without anything that is no longer produced (the store itself deletes nothing); changing modern evidence leaves the invented reconstruction's published manifest the same; and the share of published files the two reconstructions have in common is measured.

### Phase 3: the whole Plain as bare terrain

The whole-area mirror and bare-terrain bake for all 45 tiles is being run early on a cloud machine, following [runbooks/whole-area.md](runbooks/whole-area.md).

- **Goal:** Prove the pipeline, the terrain grid and streaming at full extent.
- **Tasks:** Run the whole-area mirror and bare-terrain bake for all 45 tiles (the whole area-of-interest box) on a cloud machine; add the OS Terrain 50 backdrop so the horizon does not end in a cliff; build the streaming design described under Client and measure streaming performance; set performance targets, then stress-test with synthetic dense vegetation and buildings; freeze the terrain grid specification ([formats/terrain.md](formats/terrain.md)), the feature model ([formats/features.md](formats/features.md)), the reconstruction key, and the published world format ([formats/world.md](formats/world.md)); choose the five validation patches in the core zone and the stretch of core boundary for validation.
- **Exit criterion:** You can fly a free camera from one side of the box to the other, and walk across the first tile, without a loading break, the stress test meets its targets on both renderers, and the specifications are frozen.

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

### Phase 7: detail across the core

- **Goal:** Roll the ground, building and tree layers out to every tile that touches the core zone, and give the fringe its coarse treatment.
- **Tasks:** Finalise the core zone boundary; run the full pipeline over every tile in the cloud, giving core tiles full detail and fringe tiles their coarse treatment (terrain, coarse ground classes, massed woodland, roads as surface); fix what breaks in terrain the first tile does not have.
- **Exit criterion:** Every core tile has ground, buildings and trees, the fringe has its coarse layers, the validation measures and the boundary check hold, the phase 3 camera flight still passes with full content, and you can walk from one side of the core to the other without a loading break.

### Phase 8: first release

- **Goal:** The playable patch grown into a small finished game over the core zone, which is the playable area.
- **Tasks:** Extend the game from phase 2 across the core zone and finish it.
- **Exit criterion:** It is at a public URL and a stranger can play it.

## After the first release

Work deferred until after the first game ships:

- **A second bake in a different visual style:** The proof that the world is reusable across games; deferred so it does not delay the first game.
- **Detailed vernacular building kit:** Flint-and-brick banding, thatch, thatch-capped cob walls and red-brick garrison housing; deferred so simple extrusions keep the first release tractable.
- **Driving-quality roads:** Surface tracks and basic smoothing suffice for walking; driving-grade road geometry waits until a driving game needs it.
- **Further landmarks:** Imber church, Copehill Down (the Army's training village) and the Westbury White Horse; Stonehenge is enough for the first release, so further hand-modelling waits.
- **Point clouds and roof-shape fitting:** The point cloud is about 2.6 points per square metre, which is thin for fitting roof shapes, and it needs `PDAL` (which is not pip-installable in the same way), so this waits until extruded roofs are not enough.
- **A first full historic reconstruction:** Digitising evidence from historic Ordnance Survey maps, georeferenced (aligned to British National Grid coordinates) and traced locally. The natural target is the Plain before military use. The War Office began buying land in 1897 and training was under way by 1899, so "about 1900" and "before the Army" are different targets; the target date is set from the actual survey and revision dates of the map sheets, recorded sheet by sheet. It must not be assumed that every boundary was surveyed or that a feature missing from a sheet was absent. The reuse terms of the map scans are still unverified in the [source register](sources.md) and must be settled first.
- **Switching reconstruction within a running session:** Possible in principle because reconstructions share one terrain grid, but deferred until a game needs it.
- **Settlement silhouettes for the fringe:** Coarse silhouettes for the fringe towns if distant views from the scarp prove to need more than an urban ground class.
- **Making the fringe playable:** Extending full detail and collision beyond the core zone; the first release treats the fringe as scenery only.
- **Navigation meshes:** Walkable surfaces for AI pathfinding; games own navigation, and the first exploration game does not need them.
- **Machine-learning classification:** Rule-based classification is tried first; machine learning (and rented GPUs) wait unless rules prove insufficient.
- **Publishing `@ascorbic/cursus` to npm:** Deferred until a second project outside this repository needs to import the package.

## Open decisions

| Decision                                                 | Notes                                                                                                                                                                                                                                                                                                                                                                                               | Recommendation                                                                                                                                                                                                                                                                                                                                                                                            | Settle by                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Core zone boundary, and which settlements count as towns | Hand-drawn polygon separating the playable core from the fringe, and which settlements are placed in the fringe as towns.                                                                                                                                                                                                                                                                           | Villages and camps on the Plain, and the villages along its edge, are core. Westbury, Warminster, Amesbury, Tidworth and Ludgershall are fringe, along with the barracks and camps that adjoin them. Bulford Camp is confirmed inside the draft boundary; the Ordnance Survey does not name it, so it was identified from its road names, and its western limit, where it runs into the village, is soft. | Draft reviewed in phase 0, fixed before phase 7 |
| Which feature types get persistent IDs                   | Which features are tracked across pipeline re-runs, source updates and reconstructions versus objects addressable only within one bake.                                                                                                                                                                                                                                                             | Provisional in [formats/features.md](formats/features.md): `way`, `building`, `wood` and `site`, with `field` reserved (no producer yet); not individual trees or ground cover.                                                                                                                                                                                                                           | Phase 3 (freeze)                                |
| Rule for uncertain dates                                 | How a reconstruction decides whether a feature with approximate dates is included.                                                                                                                                                                                                                                                                                                                  | Provisional in [formats/features.md](formats/features.md): one deterministic rule recorded in each reconstruction file.                                                                                                                                                                                                                                                                                   | Phase 3 (freeze)                                |
| How to find bare chalk                                   | No aerial imagery covers most of the area. Candidates: the mapped track network, lidar intensity, and rut relief in the terrain model.                                                                                                                                                                                                                                                              | Test as a side experiment on the playable patch and keep the simplest combination that works.                                                                                                                                                                                                                                                                                                             | Phase 2                                         |
| Terrain grid, feature model and published world format   | Global lattice, height encoding, identity ledger storage at full extent, chunk size, JSON versus binary vectors, coarse-level class representation and manifest scaling.                                                                                                                                                                                                                            | Provisional in [formats/terrain.md](formats/terrain.md), [formats/features.md](formats/features.md) and [formats/world.md](formats/world.md); frozen after the full-extent test and stress test.                                                                                                                                                                                                          | Phase 3                                         |
| Performance targets                                      | Frame-time percentiles, peak memory budget, cold-start time, fast-travel recovery, network profile and target machines.                                                                                                                                                                                                                                                                             | Define before the phase 3 stress test.                                                                                                                                                                                                                                                                                                                                                                    | Start of phase 3                                |
| Overlapping walkable surfaces such as bridges            | How bridges and similar overlapping walkable surfaces are represented in terrain, collision and the road graph.                                                                                                                                                                                                                                                                                     | Decide before roads are generated.                                                                                                                                                                                                                                                                                                                                                                        | Before phase 4                                  |
| Field boundaries                                         | No open dataset of field boundaries has been identified. `field` is reserved as a persistent kind in principle with no producer yet. On the first tile OpenStreetMap has 50.5 km of fences against 4.3 km of hedges, and field polygons of mixed quality, so it is a candidate source. Other candidates: boundaries inferred from hedges, tracks and crop changes, or doing without field features. | Do without until a game needs fields; the material map does not need them.                                                                                                                                                                                                                                                                                                                                | Before phase 4                                  |
| Target date of the first historic reconstruction         | Target date for the first full historic reconstruction of the Plain.                                                                                                                                                                                                                                                                                                                                | Set from the survey and revision dates of the map sheets, not assumed.                                                                                                                                                                                                                                                                                                                                    | After the first release                         |

### Decisions made

| Decision                     | Outcome                                                                                                                 | Date           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------- |
| Repository visibility        | Public                                                                                                                  | 1 January 2027 |
| Area-of-interest box         | Kept as drawn, with its outer rows and columns as fringe                                                                | 1 January 2027 |
| Python environment tool      | `uv`                                                                                                                    | 1 January 2027 |
| First game                   | Walking and exploration, starting as the phase 2 playable patch                                                         | 1 January 2027 |
| Storage                      | One private R2 bucket (`cursus-data`), with a Cloudflare Worker serving its `public/` prefix                            | 1 January 2027 |
| Viewer hosting               | Served at <https://cursus.mk.gg>                                                                                        | 1 January 2027 |
| World data caching           | Cached at Cloudflare's edge (Workers Cache)                                                                             | 1 January 2027 |
| Source for each feature type | OpenStreetMap for roads, tracks, paths and buildings; world data under ODbL 1.0, credited to Matt Kane and every source | 1 January 2027 |

## Risks

| Risk                                                                                                                                                               | Mitigation                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The lidar download endpoint is undocumented and may change                                                                                                         | Mirror every input once into the `source` layer, so later runs do not depend on it.                                                                                                                                                                                      |
| Data sources are revised or withdrawn                                                                                                                              | The source register records what was checked and when; one publisher's download host already failed to resolve and an alternative path had to be used. Mirrored inputs keep working; re-check the register before each whole-area bake.                                  |
| Seams between lidar blocks flown in different years                                                                                                                | Expect visible steps in vegetation and ground between the 2018, 2018–19 and 2021 blocks; measure them in phase 3 and blend in the pipeline if needed.                                                                                                                    |
| No aerial imagery for ground classification                                                                                                                        | Classify from habitat, crop, road and lidar layers; test bare chalk detection early, in phase 2.                                                                                                                                                                         |
| Hedges have no ready-made source                                                                                                                                   | Derive them from the canopy height model and measure hedge continuity on the validation patches.                                                                                                                                                                         |
| Leaf-off lidar under-reads deciduous trees                                                                                                                         | Compensate in crown sizing and check against site photographs.                                                                                                                                                                                                           |
| Raw 1 m lidar is too bumpy along roads and tracks                                                                                                                  | Smooth road and track profiles in the pipeline, well enough for walking (phase 4). Driving quality waits until after the first release.                                                                                                                                  |
| The whole dataset is published under ODbL, and anything built from it must follow the same terms                                                                   | Say so prominently in [ATTRIBUTION.md](../ATTRIBUTION.md) and the README.                                                                                                                                                                                                |
| Three of the 23 core squares are short of OpenStreetMap buildings, and together those three squares hold about 3% of the core's buildings by Ordnance Survey count | Measure completeness per square before relying on it, and fill them from Ordnance Survey data, which the licence now allows.                                                                                                                                             |
| A coordinate conversion silently uses an approximate transform                                                                                                     | The pipeline requires the OSTN15 correction grid and fails without it.                                                                                                                                                                                                   |
| Appearance scope creep                                                                                                                                             | Hold to the definition of faithful: faithful to evidence in layout, plausible in appearance, and only a few dozen hand-modelled landmarks.                                                                                                                               |
| Development machine memory and disk limits                                                                                                                         | Windowed processing with small per-operation margins, one tile at a time locally; whole-area mirroring runs on a cloud machine.                                                                                                                                          |
| The architecture is frozen before a game has used it                                                                                                               | Build the playable patch in phase 2 before the freeze in phase 3.                                                                                                                                                                                                        |
| Derivation rules tuned on one tile do not generalise                                                                                                               | Measure every detail layer on the validation patches before rolling it out.                                                                                                                                                                                              |
| Detail work on buildings and roads balloons                                                                                                                        | Simple extrusions and surface tracks first; the detailed kit and driving-quality roads wait until after the first release.                                                                                                                                               |
| Loading stalls hidden by a good average frame rate                                                                                                                 | Measure frame-time percentiles and run a stress test with synthetic dense content in phase 3.                                                                                                                                                                            |
| Feature IDs shift when data or code changes                                                                                                                        | Mint IDs deterministically from the founding observation and role, track them by identity in the ledger (`authored/identity/`) with explicit decisions, scope overrides to a version and changed fields, and produce conflict reports when those fields change upstream. |
| A source changes identifiers or reuses them, and saved state attaches to the wrong thing                                                                           | Tracked by the identity ledger, snapshot review when adopting a new snapshot, and publishing that refuses unexplained disappearances; published worlds carry a redirect table of retired IDs.                                                                            |
| Present-day features leak into historic reconstructions                                                                                                            | Keep observation date separate from validity; present-day data belongs to the present-day reconstruction unless evidence or an explicit rule carries it further.                                                                                                         |
| Terrain edits compose wrongly where they overlap                                                                                                                   | Apply edits in a fixed order of classes with explicit precedence, report unresolved overlaps as errors, and use authored height patches as a fallback.                                                                                                                   |
| Historic reconstruction work balloons                                                                                                                              | Build only the mechanism and a synthetic fixture before the first release; a full historic reconstruction waits.                                                                                                                                                         |
| Seams at the core boundary                                                                                                                                         | Enforce continuity rules for terrain and roads, blend vegetation representations across a buffer, and run a boundary check in validation.                                                                                                                                |
| Less file sharing between reconstructions than hoped                                                                                                               | Enforce deterministic output rules across reconstructions and measure reuse in phase 2.                                                                                                                                                                                  |
| Remote periods cannot be reconstructed faithfully from modern lidar                                                                                                | Label remote reconstructions as conjectural, not presented as surveyed.                                                                                                                                                                                                  |
