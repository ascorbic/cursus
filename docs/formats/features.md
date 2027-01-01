# Feature model, version 0

**Status:** Provisional. Written for phase 2 (the playable patch) and due to be frozen in phase 3 alongside the [terrain format](terrain.md). Until the freeze this specification can change.

This document defines the work-layer data model stored in the pipeline's `work` layer and the hand-made inputs kept in git under `authored/`. It does not cover what the browser loads; that is specified in the [published world format](world.md).

## Pinned sources

A build reads only pinned source snapshots. `authored/sources.json` names, for each source, the single snapshot used across the whole area (for example, an OpenStreetMap retrieval date, the Priority Habitats Inventory's `2026-09` release, or the crop map's `2025` edition). Snapshots of one source are never mixed across tiles; a build that would mix them is refused.

Adopting a newer snapshot is a change to `authored/sources.json`, made together with an identity review (see [Identity](#identity)).

A build never evaluates the current date. Every date that affects output is written in an authored file.

## Observations

The Observe stage writes observations from the unmodified `source` layer, independent of any reconstruction.

Vector observations are stored per layer, snapshot and source tile at:

- `work/observe/<layer>/snapshot=<id>/tile=<tile>/observations.parquet`
- `work/observe/<layer>/snapshot=<id>/tile=<tile>/touches.parquet`

Files use **GeoParquet** (Apache Parquet storing geometries as **well-known binary**, a compact standard encoding of points, lines and polygons) in British National Grid (`EPSG:27700`). They are written with fixed row order and fixed writer settings so that identical input gives identical bytes. All coordinate conversions into British National Grid go only through the pipeline's OSTN15 utility (`cursus_pipeline.osgb`).

### Observation layers

| Layer       | Source                                                | Scope in phase 2                                       |
| ----------- | ----------------------------------------------------- | ------------------------------------------------------ |
| `osm`       | OpenStreetMap                                         | Ways, buildings, woods, sites, water and land use.     |
| `habitat`   | Natural England Priority Habitats Inventory           | Habitat polygons (chalk grassland).                    |
| `landcover` | Natural England Living England                        | Broad land-cover polygons.                             |
| `crops`     | Rural Payments Agency Crop Map of England             | Hexagonal crop-map cells.                              |
| `woods_nfi` | Forestry Commission National Forest Inventory England | Woodland polygons; attributes only (never identities). |

Deferred beyond phase 2: Trees Outside Woodland, and barriers (fences, hedges and walls).

Elements tagged as proposed are dropped in Observe.

### Rows and columns

`observations.parquet` holds one row per source element and role. A single OpenStreetMap element can play more than one role (for example, a barrow that is also mapped as grass, or a building that is also military land), so it yields one row per role rather than being forced into one kind.

| Column           | Meaning                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `obs_id`         | Source name plus the source's own identifier, such as `osm:way/123`.                                                                             |
| `role`           | The part the element plays: `way`, `building`, `wood`, `site`, `water`, `landuse`, `cover`, or `crop`.                                           |
| `source`         | Source name.                                                                                                                                     |
| `source_version` | Release or snapshot identifier of the source.                                                                                                    |
| `retrieved`      | When the source data was fetched.                                                                                                                |
| `observed_from`  | Start of the period in which the source actually observed the feature, or null when unknown.                                                     |
| `observed_to`    | End of the period in which the source actually observed the feature, or null when unknown.                                                       |
| `observed_basis` | Where `observed_from` and `observed_to` come from.                                                                                               |
| `class`          | Feature class from a fixed vocabulary, for example `way.track`, `way.road.minor`, `building`, `wood`, or `site.barrow`.                          |
| `attrs`          | Normalised attributes: name, reference, surface, grade, levels, access, one-way, bridge, tunnel, layer.                                          |
| `tags`           | The source's raw properties.                                                                                                                     |
| `nodes`          | For ways only: the ordered list of the source's node identifiers with positions, which distinguishes a junction from two ways that merely cross. |
| `geometry`       | Geometry as well-known binary in `EPSG:27700`.                                                                                                   |
| `owner_tile`     | The source tile that owns this observation.                                                                                                      |

`observed_from` and `observed_to` are kept separate from `source_version` and `retrieved` because a release date is not an observation date. In the Priority Habitats Inventory's September 2026 release, some chalk grassland polygons rest on surveys from the 1990s and the 1970s. An OpenStreetMap edit timestamp records when tags were edited, not when the thing was seen.

### Ownership and coverage

Ownership and coverage are different things:

- `owner_tile` is the source tile containing the feature's **representative point** (a fixed point guaranteed to lie inside its geometry), with ties on a tile boundary going to the tile to the east or north (each tile includes its west and south edges).
- Each feature is written once, in its owner's `observations.parquet`.
- `touches.parquet` lists, for a tile, every observation that intersects the tile plus a margin, wherever it is owned. Later per-tile tasks declare `touches.parquet` as their input.
- Observations owned by a tile that is not mirrored are reported, not silently dropped.

### Observed rasters

Two rasters are observed from lidar:

- **Measured terrain:** the bare-earth digital terrain model, which already exists in the `work` layer.
- **Canopy height model:** the first-return digital surface model minus the digital terrain model from the same flight, giving the height of trees, hedges and buildings above ground.

## Features and versions

Kinds with persistent identity are `way`, `building`, `wood` and `site`. Each kind takes its identity from one source — OpenStreetMap in phase 2. Other sources contribute attributes, never identities: for example, the National Forest Inventory types a wood; it does not create one.

`field` is a reserved kind with no producer yet, because no open source of field boundaries exists. Habitat, land cover and crop polygons feed the ground classes and have no identity. Individual trees have no identity.

A `way` feature is one OpenStreetMap way, which is a mapping segment rather than a whole road: The Packway in Larkhill is 32 of them on the first tile. Grouping segments into named roads is an open question; the model allows a feature to rest on several observations so that grouping can be added later.

### Version schema

A persistent feature has one or more versions. A change of state without a change of shape (such as a building becoming a ruin) is a new version with the same geometry.

| Field           | Meaning                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `feature`       | The persistent feature ID.                                                                                                        |
| `version`       | A stable label: `observed` for the version derived from a source, or an authored key.                                             |
| `revision`      | A digest of the version's content, which changes whenever anything in it changes.                                                 |
| `basis`         | `observed` (the feature existed when observed and nothing is claimed about its span) or `asserted` (carries a validity interval). |
| `valid_from`    | Start bound of the validity interval (structured bound, below).                                                                   |
| `valid_to`      | End bound of the validity interval (structured bound, below).                                                                     |
| `observed_from` | Start of the period in which the feature was observed, if any.                                                                    |
| `observed_to`   | End of the period in which the feature was observed, if any.                                                                      |
| `kind`          | Feature kind (`way`, `building`, `wood`, `site`, or reserved `field`).                                                            |
| `class`         | Feature class from the fixed vocabulary.                                                                                          |
| `state`         | Condition of the feature, for example `intact` or `ruin`.                                                                         |
| `attrs`         | Normalised attributes.                                                                                                            |
| `geometry`      | Geometry in `EPSG:27700`.                                                                                                         |
| `evidence`      | The observations or authored file the version rests on.                                                                           |
| `confidence`    | One of `surveyed`, `mapped`, `inferred`, or `conjectural`.                                                                        |
| `patched_by`    | The overrides applied to this version, if any.                                                                                    |

### Validity bounds

Each validity bound (`valid_from` and `valid_to`) is a small structure rather than a nullable date, because "unknown" and "still standing" mean different things. The interval is **half-open** (includes the start, excludes the end, so consecutive versions do not overlap).

| `kind`        | Fields              | Meaning                                                 |
| ------------- | ------------------- | ------------------------------------------------------- |
| `known`       | Value               | Exact date is known.                                    |
| `approximate` | Earliest and latest | Date falls within an uncertain range.                   |
| `unknown`     | None                | Date is not known.                                      |
| `open`        | None                | No end (for `valid_to`) or no beginning (`valid_from`). |

### Authored features

Authored features live as GeoJSON under `authored/features/` (in `EPSG:27700`). Each record names the feature it belongs to explicitly: either an existing feature ID, to add a version to something already known (for example, an observed building that is a ruin in an earlier reconstruction), or a new authored ID of the form `a_<name>`.

## Identity

A feature's ID is minted deterministically from its founding observation and role: `f_` followed by the first `16` hexadecimal characters of the SHA-256 of `<obs_id>#<role>`. The same source element therefore gets the same ID in any build, with nothing carried from run to run.

Deterministic minting alone is not enough, because sources change: an OpenStreetMap way can keep its identifier through a split, and a building's outline can be reused for its replacement. Identity therefore has a **ledger**, kept in git at `authored/identity/`. It records every published feature ID with its founding observation, its kind, a coarse geometry fingerprint and its status, together with the explicit decisions that connect old IDs to new ones:

| Decision    | Meaning                                           |
| ----------- | ------------------------------------------------- |
| `continues` | A new observation carries on an existing feature. |
| `split`     | One feature became several.                       |
| `merged`    | Several features became one.                      |
| `gone`      | The feature is no longer present.                 |

### Ledger rules and snapshot review

- New IDs are appended to the ledger by a command and reviewed in git like any other change.
- Publishing fails if an active ledger ID is neither present in the build nor covered by a decision.
- Nothing is ever matched automatically by geometry.
- Adopting a new source snapshot runs a review that compares the two snapshots and reports:
  - observations that disappeared
  - new observations overlapping disappeared ones
  - observations that kept their identifier but changed suspiciously (moved, changed class, or changed shape beyond a threshold)
- The review report proposes decisions; a person or agent writes them.

A published world carries a **redirect table** of retired IDs and what became of them (merged into, split into, or gone), so a game can read an old save. Saved state is never carried automatically through a split, merge or replacement: the game decides what to do with it.

## Overrides

Hand corrections live under `authored/overrides/`. Each override names:

- a feature ID
- a version label
- the fields it changes (attributes, geometry, or removal)
- a digest of those fields as they were when the override was written

An override conflicts only if the fields it changes have since changed upstream. A spelling fix to a name does not invalidate a hand-drawn footprint. Changes elsewhere in the version are reported, and the override is carried forward.

All conflicts are listed in one report. A conflict blocks publishing, not the rest of the run.

## Reconstructions

A reconstruction is an authored JSON file, `authored/reconstructions/<name>.json`. It holds:

- the reconstruction name
- a fixed target date
- which observation layers it admits, with the window of observation dates and the precedence between sources (the default is to admit none)
- the rule for resolving approximate validity bounds
- for each derived layer, which producer and which evidence it uses

| Derived layer    | Present-day reconstruction (`present`)                                | Historic reconstruction                                                                                                       |
| ---------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Terrain          | Measured terrain plus the reconstruction's edits.                     | Measured terrain plus the reconstruction's edits (the documented exception: measured terrain is every reconstruction's base). |
| Ground classes   | `classified` — from the habitat, crop, land cover and feature layers. | `polygons` — from authored cover polygons, with a named fallback class, so it never falls through to modern land cover.       |
| Vegetation       | `detected` — from the canopy height model.                            | `generated` — from authored cover polygons.                                                                                   |
| Building heights | `measured` — from the canopy height model.                            | `authored`.                                                                                                                   |

### Version selection

- At most one version of a feature is selected per reconstruction.
- An `asserted` version whose validity interval contains the target date beats an `observed` one.
- Two `asserted` versions that both match is an error, not a choice.
- Approximate bounds are resolved by the rule recorded in the reconstruction file.
- `present` admits `observed`-basis versions from the pinned present-day snapshots, and `asserted` versions whose interval contains its target date.
- A historic reconstruction admits only `asserted` versions.

Two automated tests guard against modern data leaking into the past:

- No task of a non-present reconstruction may declare a present-day observation as an input, other than the measured terrain.
- Changing modern evidence that a reconstruction does not admit must leave its outputs byte-for-byte identical.

Selected feature versions, after overrides, are written to:

- `work/reconstruct/reconstruction=<name>/features/<kind>/tile=<tile>/features.parquet`
- `work/reconstruct/reconstruction=<name>/features/<kind>/tile=<tile>/touches.parquet`

Ownership and coverage follow the same rules as observations.

## The way graph

Each reconstruction has one **way graph** for the whole area, built from that reconstruction's `way` features in a task that reads only vectors.

- Nodes are the source's nodes.
- Edges refer to `way` feature IDs and carry direction, access, surface and grade separation (bridge, tunnel, layer).
- Two ways join only where they share a node.

The graph is written under `work/reconstruct/reconstruction=<name>/graph/` and cut into per-tile pieces so that per-tile tasks can declare just what they read. It is kept through to the published world ([world.md](world.md)), because a driving game needs it even though phase 2 only walks one track.

## Terrain edits

Every reconstruction starts from the measured terrain. Edits apply in three classes, in order:

1. **Restorations** — undo modern works.
2. **Landforms** — rebuild lost earthworks, such as a ploughed-down barrow (a prehistoric burial mound).
3. **Way profiles** — smooth the ground along roads and tracks.

### Authored edits

Authored edits live as GeoJSON under `authored/terrain-edits/`. Each carries a shape, an operation, parameters, the reconstructions or validity interval it applies to, which surface its samples are taken from, and an explicit precedence where it overlaps another edit of its class. An unresolved overlap is an error.

| Status             | Operations                                               |
| ------------------ | -------------------------------------------------------- |
| Phase 2            | Fill to the surrounding surface; add a mound.            |
| Reserved for later | Cut to a profile; replace with an authored height patch. |

### Way profiles

Way profiles are generated, not authored, in four steps that keep every task local and leave no seams:

1. Build the way graph (see [The way graph](#the-way-graph)).
2. Per tile, compute the terrain after restorations and landforms, as its own output.
3. Per owner tile, compute a height for each node as a fixed function of that terrain within a set radius, then smooth each edge between its two fixed ends so that no result depends on the whole network. The result is a three-dimensional centreline for each way.
4. Per tile, apply every centreline whose buffer touches the tile, including those owned by neighbouring tiles: flatten the cross-section across a width taken from the way's class (no width data exists), and blend back to the ground over a shoulder.

Limits that keep way smoothing honest:

- The height change is capped, starting at `0.3` m (a provisional first guess, to be tuned).
- The edit fades to zero inside `site` polygons, so that banks and ditches of earthworks survive a track crossing them.
- Where two ways run side by side, they are blended by distance-weighted average in a fixed order, not last writer wins.
- The shoulder gradient is limited, and the places where the cap is hit are reported.
- Bridges, tunnels and any way on a non-zero layer are skipped.
- Footpaths are not smoothed.

Phase 2 needs one convincing track and adversarial seam tests, not a general road-engineering solver.

## Derived layers, present-day producers

These are the first crude producers for phase 2; they are expected to change in later phases.

- **Ground classes:** one class per sample of the terrain's lattice. Priority, highest first:
  1. building footprints
  2. ways at their class width (tarmac, or bare chalk for unsurfaced tracks)
  3. water
  4. woodland
  5. Priority Habitats Inventory chalk grassland
  6. Crop Map of England (arable by crop, temporary and permanent grass, with speckle classes dropped)
  7. Living England as fallback

  Finding bare chalk away from mapped tracks, from lidar intensity and rut relief, is a side experiment in phase 2, not a dependency.

- **Buildings:** the footprint comes from the feature, the base from the reconstructed terrain, and the height from a high percentile of the canopy height model within the footprint. Where that reads implausibly low (on the first tile `15` of `1,619` buildings read under `2` m, probably built after the 2021 flight), a default by class is used and the height is marked `inferred`.

- **Trees:** local maxima of the canopy height model, after masking building footprints, ways and sites with standing structures. Without the site mask the detector plants trees on Stonehenge, where the canopy height model reaches `6.5` m over the stones. Type comes from the National Forest Inventory where the point falls in a wood. There is no species yet. A building demolished since the flight will read as a tree.

- **Placeholder landmark:** the individual stones of Stonehenge are polygons in OpenStreetMap. Each is extruded as a block, with its height from the canopy height model where plausible and a default otherwise, marked `conjectural`.

## Dependencies and implementation

Within a reconstruction, derivation runs in a fixed acyclic order:

1. identities, versions and overrides
2. outlines and the way graph
3. terrain after restorations and landforms
4. way profiles
5. buildings
6. ground classes
7. vegetation

Building height is measured against the measured surfaces; placement uses the reconstructed ground.

Libraries added for this work are `Shapely` for geometry and `pyarrow` for Parquet. DuckDB, which the plan previously named, is not needed for phase 2.

## Open questions

To be settled before the model is frozen in phase 3:

- Whether to group `way` mapping segments into named roads (for example, The Packway in Larkhill is 32 OpenStreetMap ways on the first tile).
- At full extent the identity ledger holds tens of thousands of rows: whether it stays in git or moves to an object whose hash is pinned in git.
- Tuning the way-profile height-change cap (starting at `0.3` m) and whether bare chalk away from mapped tracks can be classified from lidar intensity and rut relief.
