# Feature model, version 0

**Status:** Provisional. Written for phase 2 (the playable patch) and due to be frozen in phase 3 alongside the [terrain format](terrain.md). Until the freeze this specification can change.

This document defines the work-layer data model stored in the pipeline's `work` layer and the hand-made inputs kept in git under `authored/`. It does not cover what the browser loads; that is specified in the [published world format](world.md).

The columns of every table are fixed in one place in the code, `pipeline/src/cursus_pipeline/tables.py`, and the shapes of the authored files in `authored.py` beside it. Change those and this document together.

## Pinned sources

A build reads only pinned source snapshots. `authored/sources.json` names, for each [observation layer](#observation-layers), the single snapshot used across the whole area:

```json
{ "snapshots": { "osm": "2027-01-01", "habitat": "2026-09", "crops": "2025" } }
```

For OpenStreetMap the snapshot is `geofabrik-england-<date>`, after the region and date of the extract that it is made of, or only a date: the day that it was retrieved through Overpass. Snapshots of one source are never mixed across tiles. A tile that does not have the pinned snapshot counts as not mirrored, even if it has another one.

Lidar is the exception. Each tile was flown in its own year, so there is no one snapshot to name: a tile uses the most recent mirrored terrain survey, and the surface model of that same year.

Adopting a newer snapshot is a change to `authored/sources.json`, made together with an identity review (see [Identity](#identity)).

A build never evaluates the current date. Every date that affects output is written in an authored file.

## Observations

The Observe stage writes observations from the unmodified `source` layer, independent of any reconstruction.

Vector observations are stored per layer, snapshot and source tile at:

- `work/observe/<layer>/snapshot=<id>/tile=<tile>/observations.parquet`
- `work/observe/<layer>/snapshot=<id>/tile=<tile>/touches.parquet`

`<tile>` is always the Environment Agency name, such as `SU1040`.

Files use **GeoParquet** (Apache Parquet storing geometries as **well-known binary**, a compact standard encoding of points, lines and polygons) in British National Grid (`EPSG:27700`). Rows are in a fixed order, by `obs_id` and then `role`. Files in the work layer need not have the same bytes from one run to the next, only the same rows; it is [published files](world.md) that must be reproducible. All coordinate conversions into British National Grid go only through the pipeline's OSTN15 utility (`cursus_pipeline.osgb`).

### Observation layers

| Layer          | Source                                                | Scope in phase 2                                                                       |
| -------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `osm`          | OpenStreetMap                                         | Ways, buildings, woods, sites, barriers, water and land use.                           |
| `hedges`       | National LIDAR Programme                              | Hedges, found as narrow strips of vegetation: see [Barriers](#barriers).               |
| `hardstanding` | National LIDAR Programme, intensity                   | Hard ground beside buildings: see [Plots](#plots).                                     |
| `habitat`      | Natural England Priority Habitats Inventory           | Habitat polygons (chalk grassland).                                                    |
| `landcover`    | Natural England Living England                        | Broad land-cover polygons.                                                             |
| `crops`        | Rural Payments Agency Crop Map of England             | Hexagonal crop-map cells.                                                              |
| `woods_nfi`    | Forestry Commission National Forest Inventory England | Woodland polygons; attributes only (never identities).                                 |
| `monuments`    | Historic England, scheduled monuments                 | Sites, and ground that no way may shape.                                               |
| `listed`       | Historic England, listed buildings                    | Points; attributes of buildings only.                                                  |
| `aerial`       | Historic England, Aerial Investigation Mapping        | Banks, ditches and other marks of the past; attributes and outlines of sites only.     |
| `bareness`     | Copernicus Sentinel-2                                 | How bare the ground is. A raster, not rows: see [Observed rasters](#observed-rasters). |
| `species`      | Forest Research Tree Species Map England              | The species of each 10 m of woodland. Also a raster.                                   |
| `greenness`    | Copernicus Sentinel-2                                 | How much greenness each place loses in winter. Also a raster.                          |

Deferred beyond phase 2: Trees Outside Woodland.

The `hedges` layer has no pin, as lidar has none: a tile uses the survey that it uses for everything else. Its observations are at `work/observe/hedges/snapshot=<id>/tile=<tile>/observations.parquet`, where the snapshot is that of OpenStreetMap, which says where the buildings, roads, woods and mapped hedges are. There is no `touches` table. `hardstanding` is the same in both ways, at `work/observe/hardstanding/`.

In `osm`, elements tagged as proposed are dropped in Observe: those where `proposed` is the value of one of the keys that the mirror selects by, or that have `proposed=yes`. In `woods_nfi`, the clearings that the inventory draws inside woods (category `Non woodland`) are dropped. Both are counted in the task's record.

The `habitat`, `landcover`, `crops` and `woods_nfi` layers are read by `observe_cover.py` from the pages that `wfs.py` and `forest_inventory.py` mirror. A tile counts as mirrored only if every layer of the service was asked about it, and the task fails if a page is missing. `cursus observe cover` makes them.

The `monuments`, `listed` and `aerial` layers are read by `observe_heritage.py` from the pages that `historic_england.py` mirrors, which are for the whole area and not for a tile. `cursus world` and `cursus reconstruct` make them.

### Rows and columns

`observations.parquet` holds one row per source element and role. A single OpenStreetMap element can play more than one role (for example, a barrow that is also mapped as grass, or a building that is also military land), so it yields one row per role rather than being forced into one kind.

| Column           | Meaning                                                                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `obs_id`         | Source name plus the source's own identifier, such as `osm:way/123`.                                                                                                        |
| `role`           | The part the element plays: `way`, `building`, `wood`, `site`, `barrier`, `water`, `landuse`, `place`, `cover`, `crop`, `listing`, `trace`, `structure`, `thing` or `line`. |
| `source`         | Source name.                                                                                                                                                                |
| `source_version` | Release or snapshot identifier of the source.                                                                                                                               |
| `retrieved`      | When the source data was fetched, or null if the response does not say, as for `woods_nfi`. For an OpenStreetMap extract, the date of the extract.                          |
| `observed_from`  | Start of the period in which the source actually observed the feature, or null when unknown.                                                                                |
| `observed_to`    | End of the period in which the source actually observed the feature, or null when unknown.                                                                                  |
| `observed_basis` | Where `observed_from` and `observed_to` come from.                                                                                                                          |
| `class`          | Feature class from a fixed vocabulary, for example `way.track`, `way.road.minor`, `building`, `wood`, or `site.barrow`.                                                     |
| `attrs`          | Normalised attributes, as a JSON object in a string. Names are listed below; any may be absent.                                                                             |
| `tags`           | The source's raw properties, as a JSON object in a string.                                                                                                                  |
| `nodes`          | For ways and lines only: a list of `{id, easting, northing}` for every vertex, which distinguishes a junction from two ways that merely cross.                              |
| `geometry`       | Geometry as well-known binary in `EPSG:27700`.                                                                                                                              |
| `owner_tile`     | The source tile that owns this observation.                                                                                                                                 |

All other columns are strings. Dates are ISO 8601, and may be a year, a year and month, or a full date.

The vocabulary of classes so far:

| Role        | Classes                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `way`       | `way.road.major`, `way.road.minor`, `way.road.service`, `way.track`, `way.path`                                                                                                                                                                                                                                                                                                                           |
| `building`  | `building`                                                                                                                                                                                                                                                                                                                                                                                                |
| `wood`      | `wood`                                                                                                                                                                                                                                                                                                                                                                                                    |
| `site`      | `site.barrow`, `site.stone` (one standing or fallen stone), `site.monument` (the rest)                                                                                                                                                                                                                                                                                                                    |
| `barrier`   | `barrier.hedge`, `barrier.fence`, `barrier.wall`, and `barrier.gate` (a point: an opening in one of the others)                                                                                                                                                                                                                                                                                           |
| `water`     | `water.area`, `water.line`                                                                                                                                                                                                                                                                                                                                                                                |
| `landuse`   | `landuse`, with the kind of land in the attribute `value`, such as `landuse=meadow`                                                                                                                                                                                                                                                                                                                       |
| `place`     | `place`: a shop, a school or the like, as a point or an area, which is not a building itself                                                                                                                                                                                                                                                                                                              |
| `cover`     | `cover.arable`, `cover.bare_ground`, `cover.built_up`, `cover.fen`, `cover.grassland.chalk`, `cover.grassland.improved`, `cover.grassland.meadow`, `cover.grassland.rough`, `cover.grassland.wet`, `cover.heath`, `cover.orchard`, `cover.scrub`, `cover.water`, `cover.wood`, `cover.wood.broadleaved`, `cover.wood.conifer`, `cover.wood.felled`, `cover.wood.mixed`, `cover.wood.young`, `cover.other` |
| `crop`      | `crop.barley.spring`, `crop.barley.winter`, `crop.beans.spring`, `crop.beans.winter`, `crop.cover`, `crop.fallow`, `crop.grass.permanent`, `crop.grass.temporary`, `crop.maize`, `crop.none` (not farmed), `crop.oats.spring`, `crop.oats.winter`, `crop.oilseed.winter`, `crop.peas.spring`, `crop.potato`, `crop.wheat.spring`, `crop.wheat.winter`, `crop.other`                                       |
| `listing`   | `listing.building`, `listing.structure`                                                                                                                                                                                                                                                                                                                                                                   |
| `trace`     | `trace.bank`, `trace.ditch`, `trace.extent`, `trace.ridge_and_furrow`, `trace.slope`, `trace.structure`, `trace.other`                                                                                                                                                                                                                                                                                    |
| `structure` | `structure.mast`, `structure.pole`, `structure.pylon`, `structure.tower`: what OpenStreetMap has that is tall and thin                                                                                                                                                                                                                                                                                    |
| `thing`     | `thing.` and a word for what it is: a single object at a point, whose classes are those of the [families](#things)                                                                                                                                                                                                                                                                                        |
| `line`      | `line.power`: an overhead line for electricity                                                                                                                                                                                                                                                                                                                                                            |

The names in `attrs` are `name`, `reference`, `designation` (the public's right to use a way, as OpenStreetMap has it), `facing` and `variant` (of a [thing](#things)), `list_entry`, `listed_name` and `listed_grade` (of a [listed building](#listed-buildings); a site has the first of them if it is a scheduled monument), `site_type` and `period` (see [Periods and types](#periods-and-types)), `surface`, `grade` (1 to 5), `smoothness` (OpenStreetMap's word for it, such as `good`), `levels`, `height` (metres from the ground to the top), `min_height` (metres from the ground to the underside, for what is held up, such as a lintel), `top_level` and `underside_level` (see [Authored features](#authored-features)), `material` (of a stone: `sarsen`, `bluestone` or `sandstone`; of a wall or fence: `brick`, `chalk`, `cob`, `concrete`, `flint`, `metal`, `stone` or `wood`), `width` (metres), `form` (of a fence: `wire`, `mesh`, `rails`, `bars` or `boards`), `wall` and `cover` (what a building's walls and roof are seen to be made of: see [Roofs](#roofs)), `wall_colour` (of those walls, as seen), `wall_mapped` and `cover_mapped` (the same, from the source's tags), `use` (what a building is used for, as somebody saw it), `use_mapped` and `use_from` (the same, from the map, and the evidence: see [Uses](#uses)), `open` (whether a building is a roof on posts), `taper`, `lean_east`, `lean_north`, `slope_east` and `slope_north` (the shape of a stone, see [Stones](#stones)), `access`, `one_way` (`forward` or `backward`, along the way as it is drawn), `bridge`, `tunnel`, `layer`, `lanes`, `lane_markings` (`false` where the source says that there are none), `sidewalk` (`no`, `left`, `right` or `both`, along the way as it is drawn, and not counting a pavement that is mapped as a way of its own), `speed_limit` (in miles an hour), `roundabout`, `mark_start`, `mark_end`, `centre_line`, `mini_roundabouts` and `red_bands` (see [What is painted](#what-is-painted)), `value`, `reliability` and `probability`. `value` is the source's own word for what something is: for a building, such as `building=house` or `man_made=clarifier`, for a way, such as `highway=residential`, and for `cover` and `crop`, the value that gave the class, such as `AC66`. `reliability` is Living England's, and `probability` the crop map's. A source value that the code does not know gives `cover.other` or `crop.other`, and is counted in the task's record.

`habitat`, `landcover` and `woods_nfi` rows have the role `cover`, and never `wood`, which is a kind with an identity. The `landuse` role is recorded, but the phase 2 ground classes do not use it.

Node identifiers carry their source, such as `osm:node/123`. An element whose geometry does not suit a role, such as an archaeological site drawn as an open line, has no row for that role. It is counted in the task's record.

`observed_from` and `observed_to` are kept separate from `source_version` and `retrieved` because a release date is not an observation date. In the Priority Habitats Inventory's September 2026 release, some chalk grassland polygons rest on surveys from the 1990s and the 1970s. An OpenStreetMap edit timestamp records when tags were edited, not when the thing was seen, so for `osm` both are null and `observed_basis` is `unknown`. For `habitat` they are the years in the name of the survey, where it has any. For `landcover` and `crops` they are the years of the release, and for `woods_nfi` they are null.

### Ownership and coverage

Ownership and coverage are different things:

- `owner_tile` is the source tile that holds the **middle of the bounding box** of the feature's geometry, which need not be inside the geometry. Each tile includes its west and south edges, so a tie goes to the tile to the east or north.
- The middle is worked out in whole numbers: each coordinate is rounded to the nearest millimetre, and the lowest and highest are added. So every machine gives the same owner, which matters because the tables of one are used with those of another. A point that a geometry library picks, such as a representative point or a centroid, must not decide an owner, an order or an identifier: it can differ from one build of the library to another.
- Each feature is written once, in its owner's `observations.parquet`.
- `touches.parquet` holds, for a tile, every observation that intersects the tile or a margin of `64` m around it, wherever it is owned. It has the same columns as `observations.parquet` and whole rows, so that a later per-tile task needs no other file.
- A tile's source response has only what touches the tile itself, so Observe reads the responses of its neighbours too. They may be from different times on the same day; where they have different versions of an element, the latest counts.
- Observations owned by a tile that is not mirrored are left out of every reconstruction. The command line says how many, and each `touches` task records which.

### Observed rasters

Two rasters are observed from lidar, for each source tile:

- **Measured terrain**, at `work/terrain/measured/tile=<tile>/year=<year>/dtm.tif`: the bare-earth digital terrain model, with its [small gaps filled](terrain.md#source-tiles).
- **Canopy height model**, at `work/terrain/canopy/tile=<tile>/year=<year>/canopy.tif`: the first-return digital surface model minus the digital terrain model from the same flight, giving the height of trees, hedges and buildings above ground. Where noise puts the surface below the ground it is `0`.

One is observed from satellite images of spring, for each source tile: `work/observe/bareness/snapshot=<id>/tile=<tile>/bareness.tif`. Its values are `5` m apart, and each is the share of the `10` m around it that is bare, in percent, or `255` where that is not known. The image has pixels of `10` m, and the closer spacing only keeps what is lost by moving them onto the National Grid. It is never published.

- **The index.** NDVI, from the red and near-infrared bands. Ground is as green as it was in the greenest of three springs, because in any one spring many fields have only just been sown. Where any of the three has no data the share is unknown.
- **The share.** From `0` at the index of full turf to `1` at that of bare ground, allowing for bare ground being `1.17` times as bright. Turf is the median of `21` by `21` pixels around, kept from `0.75` to `0.9`. Bare ground is `0.23`.
- **Hidden.** The images cannot tell chalk from concrete. So the share is unknown within `8` m of sealed ways at their class width, buildings and water, and of anywhere that is mapped as barracks, residential, retail, commercial, industrial or a farmyard, whose yards are mostly sealed without the map saying so.

`snapshot` names the quarters, such as `2023-2025-q2`, and `sentinel2.py` lists them. The task also reads the pinned OpenStreetMap observations, for what is hidden. `cursus observe cover` makes this layer too.

Two more tell [what kinds of tree](#kinds-of-tree) are in woods. Both keep the pixels of the images, `10` m across in UTM zone 30N, because moving them onto the National Grid would blur the edges of woods. Positions are converted to look a pixel up. Each has the pixels of a tile and a margin around it, and neither is published. `cursus observe cover` makes them too.

- **Species**, at `work/observe/species/snapshot=<id>/tile=<tile>/species.tif`: two bands, with the code of the species in the Tree Species Map and its confidence in percent. Where there is no woodland both are `255`. `species_map.py` has the names of the codes.
- **Greenness**, at `work/observe/greenness/snapshot=<id>/tile=<tile>/drop.tif`: how much lower NDVI is in January to March than in July to September. Each season is the median of three years, and a pixel that is known in no more than one of them is not a number.

## Features and versions

Kinds with persistent identity are `way`, `building`, `wood`, `site`, `barrier`, `thing` and `line`. They take their identity from OpenStreetMap, and a `site` can also be founded on a [scheduled monument](#scheduled-monuments). Other sources contribute attributes, never identities: for example, the National Forest Inventory types a wood; it does not create one.

Where several observations stand for one feature, its `observed` version has what the most trusted of them says, in the order of `observations` in the [reconstruction](#reconstructions). The others add the attributes that it does not have, and an outline if it is only a point. `evidence` lists them all.

`field` is a reserved kind with no producer yet, because no open source of field boundaries exists. Habitat, land cover and crop polygons feed the ground classes and have no identity. Individual trees have no identity.

Hedges found in lidar are the exception. Each has a feature ID, minted from where its middle is, so that an override can name it. But the ID lasts only as long as the survey and the finder do, so such hedges are **not in the ledger**, nothing has to be decided when one goes, and a game must not keep anything against them.

A `way` feature is one OpenStreetMap way, which is a mapping segment rather than a whole road: The Packway in Larkhill is 32 of them on the first tile. Grouping segments into named roads is an open question; the model allows a feature to rest on several observations so that grouping can be added later.

### Version schema

A persistent feature has one or more versions. A change of state without a change of shape (such as a building becoming a ruin) is a new version with the same geometry.

| Field           | Meaning                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `feature`       | The persistent feature ID.                                                                                                          |
| `version`       | A stable label: `observed` for the version derived from a source, or an authored key.                                               |
| `revision`      | A digest of the version's content, which changes whenever anything in it changes.                                                   |
| `basis`         | `observed` (the feature existed when observed and nothing is claimed about its span) or `asserted` (carries a validity interval).   |
| `valid_from`    | Start bound of the validity interval (structured bound, below).                                                                     |
| `valid_to`      | End bound of the validity interval (structured bound, below).                                                                       |
| `observed_from` | Start of the period in which the feature was observed, if any.                                                                      |
| `observed_to`   | End of the period in which the feature was observed, if any.                                                                        |
| `kind`          | Feature kind (`way`, `building`, `wood`, `site`, `barrier`, `thing`, `line`, or reserved `field`).                                  |
| `class`         | Feature class from the fixed vocabulary.                                                                                            |
| `nodes`         | For ways only, as for observations. Without them there could be no way graph.                                                       |
| `owner_tile`    | The source tile that owns the version, after any override has moved it.                                                             |
| `state`         | Condition of the feature, for example `intact` or `ruin`. A stone is `standing`, `leaning`, `fallen` or `buried`, if that is known. |
| `attrs`         | Normalised attributes.                                                                                                              |
| `geometry`      | Geometry in `EPSG:27700`.                                                                                                           |
| `evidence`      | The observations or authored file the version rests on, and the [shift area](#shift-areas) that moved it, if any.                   |
| `confidence`    | One of `surveyed`, `mapped`, `inferred`, or `conjectural`.                                                                          |
| `patched_by`    | The overrides applied to this version, if any.                                                                                      |

`valid_from` and `valid_to` are structures, `attrs` is JSON in a string, and `evidence` and `patched_by` are lists of strings. `revision` covers the content and not where it came from: it leaves out `evidence`, `patched_by` and `owner_tile`. An observed version has both bounds `unknown` and the confidence `mapped`, or `inferred` if it is from the `hedges` layer.

### Validity bounds

Each validity bound (`valid_from` and `valid_to`) is a small structure rather than a nullable date, because "unknown" and "still standing" mean different things. The interval is **half-open** (includes the start, excludes the end, so consecutive versions do not overlap).

| `kind`        | Fields               | Meaning                                                 |
| ------------- | -------------------- | ------------------------------------------------------- |
| `known`       | `value`              | Exact date is known.                                    |
| `approximate` | `earliest`, `latest` | Date falls within an uncertain range.                   |
| `unknown`     | None                 | Date is not known.                                      |
| `open`        | None                 | No end (for `valid_to`) or no beginning (`valid_from`). |

A date that is just a year or a month stands for its first day, everywhere, so that a version that ends in `1890` and one that starts in `1890` meet without overlapping. Years have four digits, so nothing before the year 1 can be written as a date: use `open` or `unknown`.

### Authored features

Authored features live as GeoJSON under `authored/features/` (in `EPSG:27700`, named by a `crs` member, as in `authored/zones.geojson`). Each record names the feature it belongs to explicitly: either an existing feature ID, to add a version to something already known (for example, an observed building that is a ruin in an earlier reconstruction), or a new authored ID of the form `a_<name>`.

| Property                 | Meaning                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `feature`, `version`     | The feature ID, and the version's label. `observed` is taken.                                                                             |
| `kind`, `class`          | As above.                                                                                                                                 |
| `state`                  | Optional; `intact` by default.                                                                                                            |
| `attrs`                  | Optional object, with the names listed above.                                                                                             |
| `valid_from`, `valid_to` | Validity bounds, such as `{ "kind": "known", "value": "1841" }`.                                                                          |
| `confidence`             | As above.                                                                                                                                 |
| `evidence`               | Optional list of strings. The name of the file is added to it.                                                                            |
| `nodes`                  | Optional, for ways: a node identifier or null for each vertex. A way joins another only by naming its node; other vertices get their own. |

Where the values of a version rest on different things, `evidence` has an entry for each, which begins with the name of the value and its own confidence, such as `height (surveyed): …`. The version's `confidence` is then the lowest of those for its shape and state. A `min_height` needs a `height` above it.

Things that have to be level with each other, such as a lintel and the uprights below it, give levels above `ODN` in place of heights: `top_level` instead of `height`, and `underside_level` instead of `min_height`. Each then reaches exactly to its level from whatever ground is under it.

The geometry is always written out in full, even where it is the same as that of the observed feature. A reference to the observed geometry would make modern data an input of a historic reconstruction.

## Identity

A feature's ID is minted deterministically from its founding observation and role: `f_` followed by the first `16` hexadecimal characters of the SHA-256 of `<obs_id>#<role>`. The same source element therefore gets the same ID in any build, with nothing carried from run to run.

If an element comes to stand for something else, its replacement cannot have the ID that the element mints. It is founded on the same text with `#2` added (then `#3`, and so on): `osm:way/123#building#2`.

Deterministic minting alone is not enough, because sources change: an OpenStreetMap way can keep its identifier through a split, and a building's outline can be reused for its replacement. Identity therefore has a **ledger**, kept in git at `authored/identity/ledger.jsonl`. It has one JSON object a line, sorted by feature ID, for every feature of a persistent kind that has been published:

| Field             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `feature`         | The feature ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `kind`            | Feature kind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `founding`        | The observation and role that the ID was minted from, or null for an authored feature.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `observations`    | The observations and roles that stand for the feature now. At first this is just the founding one.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tile`            | Source tile that owned it when it was recorded.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `at`, `size`      | A coarse fingerprint: a position, and its area or length, to the nearest metre. The position is the middle of its bounding box if that is inside it, and otherwise the vertex nearest to that. Both are exact sums of whole millimetres, as for the [owner](#ownership-and-coverage), so every machine writes the same. An entry from before this rule has another point inside it, which is as good. It helps a person to recognise the feature, and shows when its observation has become unlike it. |
| `status`          | `retired` once it is in no pinned source and no authored file, and `active` until then.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `fate`, `into`    | What became of it, from the table below, and a list of the IDs that it went into. Every retired ID has them. An active one has them if it has left some reconstructions and is still in others.                                                                                                                                                                                                                                                                                                        |
| `reconstructions` | Only with a fate: the names of the reconstructions that had the feature and no longer do.                                                                                                                                                                                                                                                                                                                                                                                                              |

Decisions are edits to this file. There are two sorts:

- **The ID stays.** When a source renumbers an element, put the new observation in `observations` in place of the old one. The feature keeps its ID, and nothing else has to change. An authored feature that a source later records can be treated in the same way. When an observation has changed a lot but still stands for the same feature, bring `tile`, `at` and `size` up to date.
- **The ID goes,** with a fate:

| Fate        | Goes into   | Meaning                                                                                                            |
| ----------- | ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `continues` | One ID      | The same feature, now under another ID: for example, an authored feature that takes the ID of a later observation. |
| `merged`    | One ID      | Now part of another feature.                                                                                       |
| `split`     | Two or more | One feature became several. All the parts have new IDs, including one that kept the element's identifier.          |
| `gone`      | None        | The feature is no longer present.                                                                                  |

A replacement under a reused identifier is two rows: the old feature, which is `gone`, and the new one, founded on `#2`, with the element in its `observations`.

Every ID in `into` has a row of its own, and following them never leads back to the start.

A feature can go from the present and stay in the past, such as a demolished house that has an authored version. Its ID is not retired. Its `observations` become empty, and it has a fate for the reconstructions that it has left:

```json
{
	"feature": "f_e74d10d5413772a2",
	"kind": "building",
	"founding": "osm:way/9010#building",
	"observations": [],
	"tile": "SU1040",
	"at": [414876, 142204],
	"size": 96,
	"status": "active",
	"fate": "gone",
	"into": [],
	"reconstructions": ["present"]
}
```

An entry has one fate, so a feature cannot yet become different things in different reconstructions.

### Ledger rules

`cursus identity append` adds new IDs to the ledger, for review in git like any other change. It never changes what is there, and refuses while something has to be decided, because the new observation may be what stands for a missing feature. `cursus identity check` lists what has to be decided.

Publishing fails, and says what to do, if:

- an active ID is not present. Present means that the pinned snapshots or the authored files have the feature, in any version, and not that the reconstruction being published selects it: an ID may be absent from a reconstruction.
- nothing in the pinned snapshots stands for a feature that had an observation, even if the authored files still have the feature.
- a feature's observation no longer fits its fingerprint: it is more than `5` m from `at`, or its size is more than double or less than half. Otherwise a source that reuses an identifier would move saved state to another thing without anyone noticing.
- a feature is not in the ledger, a retired ID turns up again, or a feature's kind has changed.
- the reconstruction has a feature that the ledger says it has lost, or an override removes a feature that has no fate for that reconstruction.

The first three are not checked for an ID whose `tile` is not mirrored.

### Scheduled monuments

A scheduled monument can be a site that is on the map already. The build never decides that: the ledger does, by having both observations under one feature.

1. `cursus identity match --proposals <file>` proposes a row for each monument that looks like one site in the ledger, and lists those that only have sites in or near them.
2. Read every one, edit the file, and use `cursus identity apply <file>`. The site keeps its ID.
3. `cursus identity append` founds a feature on each monument that is left. It refuses while anything is still proposed, unless `--apart` says that what is left is new.

| The monument                                                                                 | Proposal                                                                                         |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Is one barrow by its name, and has one site in it, no more than `3` times its size           | The same. Their shapes need not agree, as the law leaves a margin and the map may have a point.  |
| Shares at least half of its area with a site that is not a barrow, and the site half with it | The same, whatever else is in the monument: The Cursus has three barrows in its ends.            |
| Has several sites in it, such as a barrow cemetery, or a name that is of several things      | A feature of its own. Each site in it stays as it is, and has the monument in its `evidence`.    |
| Is one of several that a site covers, such as an outline that the map draws around a group   | That site is left out of the count, so the monument can still be the one barrow that is in both. |
| Has no site in it                                                                            | A feature of its own. Sites up to `30` m away are listed, as points on the map can be misplaced. |

Stones are never matched. If a monument leaves the list, `cursus identity check` says that the feature rests on less than it did.

### Snapshot review

Before changing the pin in `authored/sources.json`, run `cursus identity review --to <snapshot> --proposals <file>` with the new snapshot mirrored. It compares the observations of active features in the pinned snapshot with the new one, over the tiles that have both, and reports:

- observations that are gone, with the new ones of the same kind that overlap them, and those that were there before but have grown over them
- observations that kept their identifier but changed suspiciously
- new observations that overlap an authored feature that no source had
- new observations that belong to a tile that is not mirrored

A change is suspicious if any of these holds. They are provisional:

| Change                | Threshold                                                                                                                                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Class                 | Any change.                                                                                                                                                                                                                         |
| Moved, or other shape | The old and new shapes share less than `60%` of the larger by area, or for ways less than `80%` by length, where a line counts as shared within `5` m of the other. Ways are held to more so that one cut in two is always noticed. |
| Fingerprint           | It no longer fits, as above.                                                                                                                                                                                                        |
| Owner                 | It now belongs to a tile that is not mirrored.                                                                                                                                                                                      |

For each, the report proposes rows for the ledger, which the file has in the ledger's own form. It never changes the ledger. Nothing is ever matched automatically by geometry: overlaps are evidence for a proposal, and a person or agent makes the decision. So:

1. Read the report, and edit the file until every row in it is right. The report shows the rows for choices that it does not propose, such as an authored feature that is the same as a new observation.
2. Put the rows into the ledger with `cursus identity apply <file>`.
3. Change the pin, and any authored files and overrides that name IDs which have gone. Propose the [shift areas](#shift-areas) again.
4. Run `cursus identity append` for what is wholly new, and then `cursus identity check`.
5. Commit all of it together.

Reviewing again with `--from` the old snapshot reports nothing that is settled, except a change of class, which leaves no trace in the ledger.

### Redirects

Each published world carries a [redirect table](world.md#redirect-table) of the IDs that it had once and no longer has, their fates and the IDs they went into, so that a game can read an old save. It is made from the ledger alone, out of the entries that name the reconstruction in `reconstructions`. Saved state is never carried automatically through a split, merge or replacement: the game decides what to do with it.

## Overrides

Hand corrections live under `authored/overrides/`, as JSON files:

```json
{
	"overrides": [
		{
			"feature": "f_e74d10d5413772a2",
			"version": "observed",
			"set": { "attrs.name": "Made-up Cottage" },
			"digest": "<sha256>",
			"note": "The source misspells it."
		}
	]
}
```

- `feature` and `version` say what it corrects.
- `set` has the new values, by `class`, `state`, `geometry` (a GeoJSON geometry) or `attrs.<name>`, where null removes the attribute. In its place, `"remove": true` removes the version.
- A way keeps the names of the nodes that its new geometry still goes through. Nothing joins it at its other vertices.
- `digest` is of those fields as they were when the override was written. For a removal it is the version's whole `revision`. To get it, write anything and read the right value from the conflict report.
- `revision` is optional: the version's whole `revision` at that time, so that changes elsewhere in it can be reported.
- `note` is optional.

An override conflicts only if the fields it changes have since changed upstream. A spelling fix to a name does not invalidate a hand-drawn footprint. Changes elsewhere in the version are reported, and the override is carried forward.

All conflicts are listed in one report, at `work/reconstruct/reconstruction=<name>/features/report.json`. The report also lists what was carried forward, and the features that were removed. A conflict blocks publishing, not the rest of the run. An override that conflicts is not applied. Naming a version that does not exist is a conflict too, unless the version is `observed` and the feature's tile is not mirrored. Overrides of `observed` versions are ignored by a reconstruction that admits no observations.

An override follows the feature and not the source's identifier. It still applies after the source renumbers the element, and conflicts if the element comes to stand for something else. A geometry that moves a feature to another tile changes its owner, and the old owner has nothing of it. Removing a feature from a reconstruction needs a [fate](#identity) for that reconstruction in the ledger, so that saved games are told.

## Shift areas

OpenStreetMap's buildings are out of place by a metre or so, and neighbours by nearly the same amount, because they were traced from the same photographs. So each area of them has one shift, which puts them where the lidar has them. The areas live as GeoJSON under `authored/registration/`, with a file for each source tile, such as `SU14SW.geojson`, in the same form as authored features. Each is a polygon with:

| Property        | Meaning                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------- |
| `name`          | A name that no other area has. A proposed one is named after its first cell, in units of `100` m. |
| `layer`         | The observation layer whose buildings it moves: `osm`.                                            |
| `east`, `north` | How far to move them, in metres. Over `3` m in all is refused.                                    |
| `fit`           | The evidence for the shift, below.                                                                |
| `note`          | Optional.                                                                                         |

| In `fit`    | Meaning                                                                                                                                                                                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildings` | How many buildings it was fitted from.                                                                                                                                                                                                                                                                                                        |
| `spread`    | How unlike each other their shifts are, east and north, in metres: `1.48` times the median distance from the median.                                                                                                                                                                                                                          |
| `snapshot`  | The snapshot of the buildings.                                                                                                                                                                                                                                                                                                                |
| `survey`    | The year of the lidar.                                                                                                                                                                                                                                                                                                                        |
| `held_out`  | Optional. How well a shift fitted to one half of the buildings does on the other half, each way round, as pairs of before and after: the median distance that they are `off` (m), the mean `share` of a footprint on samples over `1.5` m high, and the part of them whose share is `below` `0.8`. `good` and `standing` count the buildings. |
| `lean`      | Optional. How many metres further east and north a building needs to go for each metre of its height, where that shows. It means that roofs were traced from photographs taken at an angle. Nothing uses it yet.                                                                                                                              |

### How they apply

Reconstruct moves the `observed` version of each building as it builds the [selected versions](#version-selection), after the overrides. Everything after that, such as heights, ground classes and trees, sees only the moved footprint.

- **Which area:** the one that holds the middle of the building's bounding box, as the source has it. Areas of one layer may meet but not overlap. A point on a shared edge is in the first of the two by name.
- **Buildings that touch** move together, by the area of the largest of them. So an edge between two areas never pulls a pair of houses apart or pushes one into the other.
- **A building in no area** stays where it is.
- **What does not move:** ways, stones and every other kind; authored versions; and a version whose `geometry` an override sets, even to what it was.
- **Overrides** are checked against the geometry as the source gave it, so a new or changed area never makes one conflict.
- **Observations, IDs and the ledger** do not change. `at` in the ledger is where the source has the feature.
- **The version** has the file and name of the area at the end of its `evidence`, and its `revision` and `owner_tile` follow its new geometry. The features report counts what each area moved, in `shifted`.

A reconstruction that admits no observations never reads the areas, as they are fitted to modern lidar.

### Single buildings

An area's shift is right for most of its buildings, and leaves some plainly out of place. Those have a shift of their own, in `authored/building-shifts/<tile>.json`, which takes the place of the area's for that building and all that touch it:

```json
{
	"buildings": [
		{
			"feature": "f_8a91e061f5716b52",
			"layer": "osm",
			"east": -1.25,
			"north": 2.5,
			"fit": {
				"before": 0.61,
				"after": 0.88,
				"snapshot": "geofabrik-england-2026-12-31",
				"survey": 2021
			}
		}
	]
}
```

`east` and `north` are the whole of the shift, from where the source has the building, and not what is left after the area's. `before` and `after` are how well the footprint and the lidar agree, as a correlation, by the area's shift and by its own.

`cursus registration buildings --tile <tile> --into <directory>` proposes them. Each building, or row of buildings that touch, is slid up to `4` m each way from where it is now, over heights cut off at `3` m, with its neighbours left out of what is compared. It is given a shift only if that is `1` m or more, the correlation comes to at least `0.72` and is better by `0.08`, nothing over `2` m away does nearly as well, and `85%` of it is then on something that stands. A shift that would put it over more of a road or of another building than it is now is never proposed. Read the file before it goes among the hand-made inputs.

### Proposing and accepting

1. `cursus registration propose --tile <tile> --into <directory>` fits the buildings of a tile to its canopy height model, and writes a file of areas. It never writes to `authored/registration/`. The same inputs always give the same file.
2. Read it. Beside the areas it has a `review`: the held-out check of the whole tile, for which the areas are worked out again from each half; the groups that were refused, and why; and the shift that areas already in use leave over, which should be next to nothing. Take out any area that is not right.
3. `cursus registration accept <file>` checks the file and puts it under `authored/registration/`, without the review. If that would change areas that are in use, it lists the changes and stops, unless `--replace` is given. Run `pnpm fix` before committing.

Do this again for a tile when its pinned snapshot changes, because mappers may have put the buildings right.

Each building is slid up to `6` m each way over the heights, cut off at `3` m, with its neighbours moving along with it. Its fit is good if the correlation is at least `0.75`, the standard error is at most `0.6` m and nothing over `2` m away fits nearly as well. Cells of `500` m with at least three good fits are then joined to those next to them, the most alike first, while their shifts are within `0.5` m. Each shift is the median. A group is refused if:

- it has fewer than `10` good fits;
- the spread of its shifts is over `0.8` m either way;
- its shift is over `3` m;
- the shift does not bring held-out buildings any closer.

All of these numbers are provisional, and are in `registration.py`.

## Reconstructions

A reconstruction is an authored JSON file, `authored/reconstructions/<name>.json`:

```json
{
	"name": "present",
	"target": "2027-01-01",
	"dates": "possible",
	"observations": ["osm", "monuments", "habitat", "landcover", "crops", "woods_nfi"],
	"layers": {
		"classes": { "producer": "classified", "evidence": "observed", "fallback": "grassland" },
		"vegetation": { "producer": "detected", "evidence": "observed" },
		"buildings": { "producer": "measured", "evidence": "observed" },
		"decks": { "producer": "measured", "evidence": "observed" }
	}
}
```

- `target` is a fixed date.
- `observations` lists the observation layers that it admits, in order of precedence. The default is none. An observation is admitted by being in the pinned snapshot; the dates of observations are not looked at in this version.
- `dates` is the rule for bounds that are not exactly known. With `possible`, a version is selected if it may have existed on the target date: `approximate` bounds take their widest reading, and `unknown` counts as `open`. With `certain`, it is selected only if it must have: `approximate` bounds take their narrowest reading, and `unknown` never matches.
- `layers` declares a producer for each derived layer, and the evidence that it reads, which has to be right for that producer. A reconstruction that admits no observations cannot use a producer whose evidence is `observed`. Terrain is not listed, because every reconstruction makes it in the same way, other than the [decks](#gaps-under-decks) of bridges, which are.

| Derived layer    | Present-day reconstruction (`present`)                                | Historic reconstruction                                                                                                       |
| ---------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Terrain          | Measured terrain plus the reconstruction's edits.                     | Measured terrain plus the reconstruction's edits (the documented exception: measured terrain is every reconstruction's base). |
| Ground classes   | `classified` — from the habitat, crop, land cover and feature layers. | `polygons` — from authored cover polygons, with a named fallback class, so it never falls through to modern land cover.       |
| Vegetation       | `detected` — from the canopy height model.                            | `generated` — from authored cover polygons.                                                                                   |
| Building heights | `measured` — from the canopy height model.                            | `authored`.                                                                                                                   |
| Decks            | `measured` — from first returns and the map.                          | `spanned` — only from the crossings of the ways selected.                                                                     |

### Version selection

- At most one version of a feature is selected per reconstruction.
- An `asserted` version whose validity interval contains the target date beats an `observed` one.
- Two `asserted` versions that both match is an error, not a choice.
- Bounds that are not exactly known are resolved by the rule in the reconstruction file.
- `present` admits `observed`-basis versions from the pinned present-day snapshots, and `asserted` versions whose interval contains its target date.
- A historic reconstruction admits only `asserted` versions.

Two automated tests guard against modern data leaking into the past:

- No task of a non-present reconstruction may declare a present-day observation as an input, other than the measured terrain.
- Changing modern evidence that a reconstruction does not admit must leave its published manifest, and so every file that it refers to, the same.

Modern evidence can still stop a historic reconstruction from being published, because the identity ledger is checked for all of them together. Once the decisions are made, they leave its manifest the same: its redirect table has only features that it had itself.

Selected feature versions, after overrides, are written to:

- `work/reconstruct/reconstruction=<name>/features/<kind>/tile=<tile>/features.parquet`
- `work/reconstruct/reconstruction=<name>/features/<kind>/tile=<tile>/touches.parquet`

Ownership and coverage follow the same rules as observations. One task for the whole area writes them all, because an override can move a feature to another tile.

## The way graph

Each reconstruction has one **way graph** for the whole area, built from that reconstruction's `way` features in a task that reads only vectors.

- Nodes are the source's nodes, but only those where ways end or meet. An edge is the stretch of one way between two of them.
- Edges refer to `way` feature IDs and carry direction, access, surface and grade separation (bridge, tunnel, layer).
- Two ways join only where they share a node.

The graph is written as `nodes.parquet` and `edges.parquet`, for the whole area in `work/reconstruct/reconstruction=<name>/graph/area/` and for the ways that each tile owns in `graph/tile=<tile>/`, so that per-tile tasks can declare just what they read.

- `nodes`: `node`, `easting`, `northing` and `degree` (how many edges end there, in the whole area).
- `edges`: `way` (feature ID), `part` (position along its way, from 0), `from_node`, `to_node`, `class`, `one_way` (`no`, `forward` or `backward`), `access`, `surface`, `bridge`, `tunnel`, `layer`, `length` (metres), `nodes` (every vertex), `geometry` and `owner_tile` (of the way).

It is kept through to the published world ([world.md](world.md)), because a driving game needs it even though phase 2 only walks one track.

## Terrain edits

Every reconstruction starts from the measured terrain, in which [small gaps are filled](terrain.md#source-tiles). One that detects trees and admits OpenStreetMap first has the [feet of trees](#feet-of-trees) levelled. Edits apply in four classes, in order:

1. **Restorations** — undo modern works.
2. **Landforms** — rebuild lost earthworks, such as a ploughed-down barrow (a prehistoric burial mound).
3. **Gaps under decks** — carry roads and tracks over the places where the survey has taken out a bridge.
4. **Way profiles** — smooth the ground along roads and tracks.

The first two give the **shaped** terrain, at `work/reconstruct/reconstruction=<name>/shaped/tile=<tile>/shaped.tif`. The third is a table of height patches to lay over that, which is then called the **joined** surface. It is not stored as a raster, so the shaped terrain still has the ground beneath each deck. The fourth is worked out on the joined surface, which is then split: a [deck](#decks) has it over its gap, and the ground has it everywhere else. All four give the finished **ground**, as `ground.tif` in `ground/tile=<tile>/` beside it, with `coverage.json`, which lists the runtime tiles that it has data for. Bare terrain without any edits, which is what the version 0 viewer shows, stays under `work/terrain/reconstruction=present/`.

### Feet of trees

The survey's own sorting of returns leaves the foot of a tree in the terrain here and there, as a spike of earth up to `3` m high. A bump is taken for one, and replaced with the ground beside it, if all of these hold:

- It is narrow: at most `8` samples, and `4` across, that are `0.25` m or more above ground from which everything narrower than about `6` m has been taken off.
- Its highest sample is at least `0.5` m above that ground, and above a plane through the samples up to `2` m from the bump.
- Those samples are within `0.18` m of the plane, as a root mean square. On the lip of a bank, a pit or a wall they are not.
- It has a side of `45` degrees or more.
- The canopy over its highest sample is at least `3` m above the ground.
- No part of it is within `3` m of a building, a site or a scheduled monument, or within `20` m of a site that is only a point on the map.

A barrow is far too wide to be one, and so is any other earthwork. The result is `mended/tile=<tile>/terrain.tif`, beside `shaped/`, and the task's record lists each in `trunks`, with its position, its height and how many samples it had. What is left alone is as it was surveyed, smaller humps under trees included.

A reconstruction that admits no observations does not have this, because what tells a trunk from an earthwork is modern. An [authored edit](#authored-edits) can do the same there.

### Authored edits

Authored edits live as GeoJSON under `authored/terrain-edits/`. The geometry is the edit's shape, and the properties are:

| Property          | Meaning                                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | A name, unique among the edits of a reconstruction.                                                                                                       |
| `class`           | `restoration` or `landform`.                                                                                                                              |
| `operation`       | `fill` or `mound`.                                                                                                                                        |
| `params`          | The operation's parameters, in metres.                                                                                                                    |
| `samples_from`    | The surface that it starts from: `measured`, or `edited` by everything before it.                                                                         |
| `precedence`      | Optional whole number, `0` by default. Among edits of a class, the higher goes later. Two that overlap with the same precedence are an error (see below). |
| `reconstructions` | Names of the reconstructions that it applies to. In its place, `valid_from` and `valid_to` apply it wherever the target date is in between.               |
| `confidence`      | As for versions.                                                                                                                                          |
| `evidence`        | Optional list of strings.                                                                                                                                 |

| Operation                                                | Shape   | Parameters         | What it does                                                                                                        |
| -------------------------------------------------------- | ------- | ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `fill`                                                   | Polygon | `margin`           | Replaces the inside with the mean of the ground within `margin` outside it, weighted by inverse square distance.    |
| `mound`                                                  | Point   | `radius`, `height` | Raises a round mound, by `height` in the middle and by `height * (1 - (d / radius)^2)^2` at a distance `d` from it. |
| Cut to a profile; replace with an authored height patch. |         |                    | Reserved for later.                                                                                                 |

Each edit is worked out over its whole reach, whichever tile is being built, so the tiles that it crosses agree.

- **Overlap** is between what the edits change or read, so the `margin` of a fill counts. Edits of different classes never need a precedence, because every restoration goes before every landform.
- **Where two edits change the same ground**, the later one decides. A mound `edited` by what came before is added to it. A mound or fill from `measured` ground takes its place, which leaves a step at the edge of the later edit unless it covers the earlier one.
- **A fill reads earlier edits** in its margin only if it starts from `edited` ground. Nothing ever reads a later one.
- **Where there is no terrain**, a fill closes the gap inside its polygon, and a mound does nothing. A fill with no ground in its margin is an error.
- **A fill with more than `4000` samples in its margin** takes every second one, or every third, and so on.

### Gaps under decks

The terrain model has bridge decks taken out, so a road over a bridge falls into a trench. These edits find such gaps and close them, either with a deck, which is a surface apart from the ground, or by filling the ground. They are generated, not authored.

One task for each source tile finds the gaps that touch it, and writes them to `work/reconstruct/reconstruction=<name>/decks/tile=<tile>/decks.parquet`. What is found depends only on the terrain, the surface and the ways within `200` m, so neighbouring tiles find the same gaps.

**Finding them.** Every road and track that is not a tunnel is followed along its line, and on along the ways that continue it past its ends. At a dip in the shaped terrain, a curve is drawn through `15` m of the road on both sides. The gap is where the ground is more than `0.3` m below that curve, and at least `0.5` m somewhere. A dip alone is no evidence of a bridge, because roads go down into valleys. One of these also has to say that the way is carried across:

- **The map**, by a tag on either way: this one is a `bridge`, or it crosses a way with a lower `layer` or a `tunnel` without sharing a node. Maps are not exact, so the gap may be `15` m from the crossing, or reach `8` m past a mapped bridge.
- **The first returns**, where they stay within `0.35` m of the curve over at least `70%` of the gap while the ground falls away.

**Refusing them.** A gap that something speaks for is still left alone if:

- it is longer than `100` m, or `40` m if only first returns show it, or deeper than `15` m;
- the ground on both sides does not fit a curve to `0.15` m, or the deck would be steeper than `0.2`;
- first returns reach the ground in more than half of it, so nothing spans it;
- the map says that this way passes under another there.

**Closing them.** The gap is followed sideways, metre by metre, for as long as first returns show a deck, up to `30` m. One deck can carry two roads, so it can be much wider than its way, and it is never narrower. A shoulder of `2.5` m beside it is closed too, up to where first returns fall below the line of the road: open water beside a narrow bridge stays open. Each row has a curve of its own. The height is that of the first returns where they are within `0.15` m of the curve or run smoothly from side to side, and otherwise that of the curve. This patch only raises the ground, and blends into the road over `3` m at each end.

**Deck or fill.** Gaps are on one deck if they are in one place and each lists the other's way in `carries`. So the two carriageways of a main road can share a deck, and are decided together. The first of these that applies decides:

1. A way, or open water, passes beneath: a deck. Open water is an observed `water.area`, or a `water.line` that is neither in a tunnel nor a `ditch` or `drain`. As for ways, it may be `15` m from the gap. A way that only touches the shoulder does not pass beneath.
2. Water passes beneath in a culvert: a fill, whatever the length.
3. The gap is less than `1` m deep: a fill, as a deck would leave no opening.
4. The gap is longer than `5` m: a deck.
5. Otherwise a fill. Such a gap is taken for a culvert or a ditch that is not mapped.

A reconstruction that admits no observations has no water to go by.

**Where patches overlap** the higher counts, so they need no order. Each carriageway on a shared deck has a row and a patch of its own.

**Ways on and under a deck.** Centrelines and the cross-section of a way on a deck follow the joined surface. A way under a deck takes its heights from the ground beneath, and is smoothed like any other, even if the map has it as a tunnel. It does not shape the road above, nor the ends and shoulders of the road that the deck meets. A way on a deck does not shape the gap, under the deck or beside it.

| Column                                | Meaning                                                                                                                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `way`, `start`                        | The way that is carried, and the distance along it at which the gap begins, which is below `0` if that is before its first point. Together they name the row.                                                      |
| `length`, `depth`                     | Of the gap, along the way.                                                                                                                                                                                         |
| `left`, `right`                       | How far the deck reaches to each side of the way, without the shoulders.                                                                                                                                           |
| `treatment`                           | `deck`, `fill`, `refused`, or `none` for a mapped bridge over unbroken ground.                                                                                                                                     |
| `why`, `refused`                      | What speaks for a deck, and why it is left all the same.                                                                                                                                                           |
| `carries`, `under`                    | IDs of the ways that meet or run along the deck, and of those beneath it.                                                                                                                                          |
| `water`, `culverts`                   | IDs of the observations of water that cross there, in the open and in a culvert.                                                                                                                                   |
| `height_source`                       | `measured` if the heights are mostly first returns, and `inferred` if they are mostly a curve.                                                                                                                     |
| `misfit`, `off`                       | What the curve leaves over on both sides, as a root mean square, and the median height of first returns above it in the gap.                                                                                       |
| `west`, `south`, `columns`, `heights` | The patch, on the lattice: its first sample, the samples in a row, and the heights from south to north. NaN where the ground stays as it is.                                                                       |
| `beside`                              | For each of the same samples, whether it is in the open gap beside the fill.                                                                                                                                       |
| `overhang`                            | Likewise the heights that a deck would have up to `2` m past the sides of the patch, where its cells reach, and NaN elsewhere.                                                                                     |
| `outline`                             | The deck from side to side without its shoulders, and `8` m on along the road past each end of the gap. Null without a patch.                                                                                      |
| `geometry`, `owner_tile`              | What is closed between the ends of the gap, with its shoulders, and the tile that holds it. The table of a tile also has the gaps of its neighbours that touch it, and every gap on the same deck as one of those. |

The task's record lists every gap that is spanned by a deck, filled or refused, with where it is, its size, its ways and the reasons.

**Decks in other reconstructions.** The producer `measured` reads first returns, which are modern evidence. `spanned` reads none: it closes a gap only where the ways that the reconstruction selects have a mapped crossing, and with the curve alone. So a past without the road keeps the trench of the modern one, as it does any other modern cutting, until a restoration takes it out.

### Decks

A second task for each source tile finishes the surfaces of the decks that touch it, once the centrelines are there, and writes them to `slabs.parquet` beside `decks.parquet`. There is a row for each deck, and every tile that it touches has the same one.

1. The joined surface is shaped by the ways, as in [Way profiles](#way-profiles). Nothing is different where there is a deck.
2. A sample that the patch closes is **in the gap** if the shaped terrain is more than `0.3` m below that.
3. In the gap the deck has the joined surface. The ground there is the shaped terrain, which only the ways that pass beneath may change, by no more than their cap. Where there is no terrain at all the ground stays filled.
4. Everywhere else the ground has the joined surface. The deck has it too, where its outline goes on along the road. So where they meet they have the same numbers, and there is no joint.

Past its open sides a deck carries on at its own height for the samples that its outer cells need, and the outline cuts those cells.

| Column                                            | Meaning                                                                                                                                                                                      |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `way`, `part`                                     | The first, by ID, of the ways whose gaps it closes, and whole metres along that to the gap, or `0` if it begins before the way. Together they name the deck. It is not a feature of its own. |
| `class`, `name`, `state`, `version`, `confidence` | Those of that way.                                                                                                                                                                           |
| `carries`, `under`                                | As in `decks.parquet`, for all its gaps.                                                                                                                                                     |
| `thickness`                                       | `0.6` m for every deck. No survey shows it.                                                                                                                                                  |
| `height_source`                                   | `measured` if that is so of all its gaps, and otherwise `inferred`.                                                                                                                          |
| `west`, `south`, `columns`, `heights`             | Its surface, on the lattice. NaN where there is no terrain.                                                                                                                                  |
| `gap`, `open`                                     | For each of the same samples, whether it is in the gap, and whether the finished ground is lower than the deck for any reason.                                                               |
| `classes`                                         | The [ground class](#ground-classes) of the way at each sample, or `0` beside them.                                                                                                           |
| `geometry`, `owner_tile`                          | The outline, and the tile that holds it.                                                                                                                                                     |

If its gaps give different outlines it has the largest, unless together they are more than a tenth larger.

**Bridges that the survey has left in.** The terrain model keeps some bridges, mostly small ones, so there is no gap under them to find. If the map has a way as a bridge (`bridge` is set, and it is not in a tunnel), and it crosses [water](#water), and no deck found as above carries it, it has a deck all the same. That goes along the way from `1.5` m before the water to `1.5` m after it, and is `0.3` m wider than the way on each side. Paths count, which they do not for gaps.

- If the surface along the middle of the way is as high over the water as a bridge has to be (`0.35` m), the survey has the bridge. The deck of a road is then that surface, and that of a path a smooth line through it: `measured`.
- Otherwise it goes straight from one bank to the other: `inferred`.
- Either way it is at least `0.5` m above the water, and wherever it lies on the ground it has the ground's height.

A bridge over no water on the map is left as it is, and the record says so.

### Water

Two tasks work out the water, in `water_courses.py` and `waters.py`. Only a reconstruction that admits OpenStreetMap has any: in others, water is a class and no more.

**Where it runs.** `courses` is one task for the whole area, because a river only falls all the way if all of it is looked at together. It reads OpenStreetMap's water from the `touches` tables, and the shaped terrain.

1. Lines that are a `river`, `stream`, `canal`, `ditch` or `drain` are joined end to end, and divided where three or more meet. A ditch or drain that falls more than `1` in `100` holds no water and is left out.
2. Every `2` m along a line, the ground is read up to `5` m to either side. The channel is the lowest path along all of those that does not swerve, so a line that is a few metres out is moved into it.
3. The height along the channel is cleared of humps up to `36` m long, which are bridges, and then of holes up to `10` m.
4. The water can be no higher than anywhere upstream, and no lower than anywhere downstream. Its height is the mean of those two limits, so it never rises. Lines that meet agree there. Where water divides, the river goes by the lower way, and the other way is cut down to it.
5. The surface is `0.03` m above that.
6. A channel with no outline on the map is as wide as its section is low, within limits by kind.

An outline that no line goes through is still, and level at the 30th percentile of the ground in it. Living England's water, which is in squares of `10` m, adds what OpenStreetMap lacks if it is at least `300` m² and the lidar has it flat to `0.15` m.

A river is `seasonal` if it is on the list of winterbournes in `water_courses.py`, and so is all that flows into it. The Till is the only one so far. The world is as it is in spring, so they run like any other.

**What it does to the ground.** `waters` is one task for a source tile. Samples in a channel are water, unless a way covers them with no deck. In `ground` the bed is then cut, if the survey does not have it lower: `0.12` m below the surface next to the bank and deeper further in, down to between `0.22` and `0.9` m by the width. Ground within `2` samples of the water is raised to `0.06` m above it, if it is lower. This is last of all, after ways have shaped the ground. `classes` gives every one of those samples, and no other, the class `water`.

### Way profiles

Way profiles are generated, not authored, in four steps that keep every task local and leave no seams:

1. Build the way graph (see [The way graph](#the-way-graph)).
2. Per tile, compute the terrain after restorations and landforms, as its own output, and the [gaps under decks](#gaps-under-decks) that are laid over it.
3. Per owner tile, compute a height for each node as a fixed function of that terrain within a set radius, then smooth each edge between its two fixed ends so that no result depends on the whole network (see [Along a way](#along-a-way)). The result is a three-dimensional centreline for each way, at `centrelines/tile=<tile>/centrelines.parquet`.
4. Per tile, apply every centreline whose buffer touches the tile, including those owned by neighbouring tiles: flatten the cross-section across the [width](#widths) of the way, and blend back to the ground over a shoulder (see [Across a way](#across-a-way)).

`centrelines.parquet` has a row for each graph edge: `way`, `part`, `class`, `width`, `shapes_terrain` (false for what is not smoothed), `stations` (a list of `{easting, northing, height, node}`, where `height` is null without terrain and `node` is null for a point put in between two vertices), `geometry` and `owner_tile`. Ways that are not smoothed are there too, because the published world needs their heights. A tunnel that is not under a deck runs straight from one end to the other, and so does a bridge over a gap that was refused.

#### Along a way

- The height at a point is the plain mean of the terrain within the radius. That is the height of a node, and it is the same for every edge that ends there.
- Other points are smoothed along their edge. Each takes a weighted mean over the window on both sides, with weights `(1 - (d / window)^2)^2`. The window is in metres, so the result does not depend on how many vertices the way was drawn with.
- Near an end the window is cut short, alike on both sides. So the ends stay fixed, and a steady gradient comes through unchanged. With the default window, a wave `12` m long is all but gone, and one of `100` m keeps over `90%` of its height.
- Missing terrain is treated as an end, and so is ground steeper than the steepest gradient along the way. Such a place is a bank, or a gap under a bridge that was not filled. The ground there is not shaped, and the record of the centrelines task lists it under `too_steep`.

#### Across a way

- Each straight piece of a way puts forward a surface that slopes along the way and is level across it. A sample takes the mean of the surfaces in reach, and the change is the difference from the ground. This one rule serves bends, ends, and ways that join or run side by side.
- The weights are by distance: `(1 - (d / reach)^2)^2`, integrated along the piece, where the reach is half the width plus the shoulder. Pieces are always added in the same order, so there is no last writer.
- The change applies in full across the width, and fades over the shoulder along a curve that is level at both ends. Where several ways are in reach, the largest share counts.
- A sample depends only on its own position, so a tile built alone is the same as one built with its neighbours.

#### Widths

The same width shapes the ground, paints its class and is published. The first of these that applies:

| A way with                                                 | Width (m)              |
| ---------------------------------------------------------- | ---------------------- |
| `width`, from `1` to `20`                                  | As mapped              |
| A major road, `lanes` of 3 or more, or 2 if one-way        | `3.65` for each        |
| `trunk`                                                    | `7.8`, one-way `7.3`   |
| `primary`                                                  | `6.8`, one-way `4.5`   |
| `secondary`                                                | `6.5`, one-way `4.5`   |
| `tertiary` with two or more `lanes`                        | `6.8`                  |
| Any other `way.road.major`, and any other `way.road.minor` | `6.8` and `5.5`        |
| `way.road.service`, `way.track` and `way.path`             | `4.0`, `3.0` and `1.5` |

A roundabout is not one-way here, and a slip road is as the road it is of. Those for roads were measured in the intensity of the lidar on six tiles, as the width at half height of the dark strip that tarmac makes between grass: the medians were `7.8` m on the A303, `7.3` m on each side of it where it is a dual carriageway, which is what the standard for one is, `6.9` m on the A360, `6.4` m on B roads, and on `tertiary` roads `6.9` m with two lanes mapped and `5.6` m with none. Roads that are `unclassified` are from `3.7` to `6.5` m, and nothing that is mapped says which.

**Junctions.** Where three or more edges that shape the terrain end at a node, there is also a patch: a disc as wide as the widest way there plus the corner distance on each side. It goes through the height of the node, and slopes as near as possible to the ways that meet there, each counted by its width. It joins the mean like a piece of a way.

Limits that keep way smoothing honest:

- **Cap.** The height change is capped.
- **Shoulders.** A shoulder may add only so much to the gradient of the ground. As it is steepest in the middle, at `1.5` times the change over its width, this limits the change too: to the gradient times the width over `1.5`. The lower of this and the cap applies. With the defaults that is the cap, at `0.3` m.
- **Things on roads.** The survey's own filter leaves parts of cars and other things on roads, such as a lump of `0.66` m on the A303 east of Stonehenge. So on a road, out to its edge, whatever is above the cap is taken right off if the surface `5` to `10` m before it and after it is within the cap of the profile. The ground beside a road in a cutting is high all along, and keeps the cap. The record counts such samples as `lump_samples`.
- **Report.** The record of the ground task lists under `capped` each way that asked for more, with the number of samples across its width and on its shoulders, the most it asked for across its width, and where.
- **Sites.** Nothing changes inside a `site` polygon, so that banks and ditches of earthworks survive a track crossing them. The change fades out over a distance before the edge. The same holds inside every scheduled monument, if the reconstruction admits the `monuments` layer, whatever outline the site itself has.
- **Tunnels and any way on a non-zero layer** are skipped, unless they pass under a [deck](#decks), and so is a bridge over a gap that was [refused](#gaps-under-decks). Any other bridge is smoothed like the road on both sides of it, whether it has a deck or lies on the ground.
- **Footpaths** are not smoothed.

The defaults, which are all provisional and are parameters of the tasks:

| Parameter                             | Default                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------- |
| Width by class                        | Major road `7.5` m, minor road `5.5` m, service road `4` m, track `3` m, path `1.5` m |
| Radius for the height at a point      | `2` m, as a plain mean                                                                |
| Longest gap between stations          | `5` m                                                                                 |
| Smoothing window                      | `15` m each way                                                                       |
| Steepest gradient along a way         | `0.3`                                                                                 |
| Shoulder                              | `2.5` m                                                                               |
| Cap                                   | `0.3` m                                                                               |
| Most that a shoulder adds to gradient | `0.2`                                                                                 |
| Corner of a junction patch            | `1` m beyond the widest way                                                           |
| Distance over which it fades at sites | `5` m before the edge                                                                 |

Phase 2 needs one convincing track and adversarial seam tests, not a general road-engineering solver.

## Derived layers, present-day producers

These are the producers for phase 2. Every number here is provisional, and is a parameter of its task; they are expected to change in later phases. Each writes, for a source tile, under `work/reconstruct/reconstruction=<name>/`:

| Layer                | Path                                                  | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ground classes       | `classes/tile=<tile>/classes.tif`                     | Class codes, with the table in [world.md](world.md#ground-classes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|                      | `classes/tile=<tile>/counts.npz`                      | For each code, how many samples have it in each block of `8` by `8`, which is what the coarsest levels are made from.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
|                      | `classes/tile=<tile>/unexplained.geojson`             | What looks bare and no mapped way explains, for [review](#worn-ground-and-wide-tracks). Only with the `bareness` layer.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                      | `classes/tile=<tile>/coverage.json`                   | The runtime class tiles that it has data for.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Buildings and blocks | `solids/tile=<tile>/solids.parquet`                   | `record` (`building` or `block`), `feature`, `part` (which polygon of the feature), `base`, `height`, `min_height`, `height_source` (`measured`, `inferred` or `authored`), `material` (null unless it is a stone whose material is known), `taper`, `lean_east`, `lean_north`, `slope_east`, `slope_north` (all `0` for a building), `roofs`, `type`, `wall`, `wall_source`, `cover` and `cover_source` (see [Roofs](#roofs)), `class`, `name`, `list_entry`, `listed_name`, `listed_grade`, `state`, `version`, `confidence`, `geometry`, `owner_tile`. |
| Barriers             | `barriers/tile=<tile>/barriers.parquet`               | A row for each stretch between two gaps: `feature`, `part`, `class` (`barrier.hedge`, `barrier.fence` or `barrier.wall`), `name`, `state`, `version`, `confidence`, `form`, `material`, `height_source` (`measured`, `mapped`, `inferred` or `authored`), `grounds`, `heights` and `widths` (one for each vertex of the line), `geometry`, `owner_tile`. No two vertices are over `4` m apart.                                                                                                                                                            |
| Wires                | `wires/tile=<tile>/wires.parquet`, `supports.parquet` | A row for each span whose middle is in the tile: `feature`, `part`, `class`, `name`, `state`, `version`, `confidence`, `layout`, `ends`, `rises`, `sag`, `clear` and `above` (the least that the wires are above the ground and above what the lidar shows on it), `refused` (why it is left out, or null), `notes`, `geometry`, `owner_tile`. And a row for each pylon and pole that the tile owns: `feature`, `height`, `height_source`, `moved` (how far it is from where it is mapped), `attrs`, `geometry`, `owner_tile`.                            |
| Things               | `things/tile=<tile>/things.parquet`                   | A row for each: `feature`, `class` (as it is [published](world.md#things), without the kind), `name`, `state`, `version`, `confidence`, `ground`, `facing` and `facing_source` (`mapped` or `inferred`), `height` and `height_source` (`mapped`, `measured` or `inferred`), `attrs` (JSON), `geometry` (a point), `owner_tile`. Null where nothing says.                                                                                                                                                                                                  |
| Trees                | `trees/tile=<tile>/trees.parquet`                     | `easting`, `northing`, `ground`, `height`, `crown` (radius, `0` if unknown) and `type` (a code), in metres; `kind` (a code), `decided` and `overruled`, for which see [Kinds of tree](#kinds-of-tree). Plain Parquet, without a geometry column. A tree is in the tile that it stands in.                                                                                                                                                                                                                                                                 |

#### Ground classes

One class per sample of the terrain's lattice. Priority, highest first:

1. building footprints
2. ways at their class width, or wider for some tracks, by their surface (see [Worn ground and wide tracks](#worn-ground-and-wide-tracks))
3. (water is not put down here, but last of all: see [water](#water))
4. the ground that goes with buildings: see [Plots](#plots). It is under ways and buildings, and over everything below
5. woodland: the National Forest Inventory, over the woods of OpenStreetMap. Inventory woods that are felled or being prepared for planting are `rough_grassland`, and its shrub is `scrub`
6. Priority Habitats Inventory lowland calcareous grassland, as `chalk_grassland`
7. Living England's built-up land, which it copies from a survey map
8. Crop Map of England
9. the rest of Living England
10. the reconstruction's fallback class

Ground that is worn bare goes over grassland and scrub, and under everything from `1` to `5`.

Living England's built-up land is above the crop map because crop cells are `69` m across and do not stop at the edge of a village: below them, grass cells covered much of Larkhill. Parts of it with no building within `25` m, and parts narrower than `15` m, are left out, as they are the verges of roads.

**Crops.** Winter wheat, barley and oats are `winter_cereal`, and spring ones `spring_cereal`. Oilseed rape, temporary grass and permanent grass (`grassland`) have a class each, and anything else grown is `arable`. Cells that are not farmed (trees and scrub, non-vegetated land and water) are left to Living England. So are the classes that are mostly speckle (cover crop, maize and fallow), unless at least three of a cell's six neighbours agree on a class, which it then takes. Any other cell with fewer than two neighbours like it is treated in the same way, except that it keeps its own class if they do not agree.

**Living England.** Segments whose reliability is `Low` or `Very Low` are left out. "Unimproved grassland" and fen are `rough_grassland`, which is not a claim that it is chalk grassland.

**Edges.** The crop map has hexagonal edges and Living England has steps of `10` m, and neither is real. Both are smoothed: a sample takes the class with the most weight around it, where weight falls off in a straight line, each way, to nothing at `56` m for crops and `12` m for land cover. That is less than the margin of `touches`, so what each tile looks at reaches as far as it needs to. An edge that comes out smooth is no more accurate than before.

**Ways.** The first of these that applies:

| A way with                                                                                                                          | Is                           |
| ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| A sealed surface: `asphalt`, `concrete`, `paved`, `paving_stones`, `sett`, `chipseal` or `metal`                                    | Tarmac, of one of two grades |
| Surface `grass`, or track grade 5                                                                                                   | Grass                        |
| Track grade 4                                                                                                                       | `grassy_track`               |
| A loose surface: `gravel`, `fine_gravel`, `pebblestone`, `compacted`, `dirt`, `earth`, `ground`, `mud`, `rock`, `sand` or `unpaved` | `chalk_track`                |
| Track grade 2 or 3                                                                                                                  | `chalk_track`                |
| Track grade 1, or the class of a road                                                                                               | Tarmac, of one of two grades |
| The class of a path                                                                                                                 | `path`                       |
| Nothing else, which leaves tracks with no tags                                                                                      | `chalk_track`                |

**Verges.** Maps of crops go up to a road or across it, but farmed land stops short. So farmed classes (`arable`, the cereals, `oilseed_rape` and `temporary_grass`) are `grassland` within `5` m of the edge of a sealed `way.road.major`, within `2.5` m of that of a sealed `way.road.minor`, and within `1.5` m of that of a sealed `way.road.service`. Nothing else beside a road is changed.

**Paths that are only trodden.** A `way.path` with the class `path`, or whose `surface` is `dirt`, `earth`, `ground` or `mud`, is in the classes only where the land is `built_up`. Elsewhere it leaves the ground as it is: it is a line that feet have worn, narrower than a sample, and came out as a row of squares. A client draws it from the way.

Grass ways turn what is under them into `grassland`, apart from water and the classes that are grass already. A grade 4 track has grass between its wheels, but is `grassy_track` all the way across: lines `1` m wide would come and go on samples `1` m apart, in a pattern that depends on the angle of the track. Whatever draws it puts the grass down the middle. Tunnels, ways on another layer and bridges over a gap that is not filled do not mark the ground. Where a [gap under a deck](#gaps-under-decks) is filled, all of the fill between its ends has the class of the way on it, in place of the water or track beneath. Where ways meet, `tarmac` is on top, then `worn_tarmac`, then chalk, then paths, so the better road goes on unbroken through a junction.

**Grades of tarmac.** `tarmac` is in good repair, and `worn_tarmac` is cracked and patched. The map seldom says how good a surface is, so the grade mostly goes by who looks after the road. The first of these that applies:

| A sealed way with                                                                                                                         | Is            |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `smoothness` `excellent` or `good`                                                                                                        | `tarmac`      |
| `smoothness` `bad` or worse                                                                                                               | `worn_tarmac` |
| The class `way.road.major`, or `highway=residential` or `living_street`, whatever its access                                              | `tarmac`      |
| The class `way.road.minor`, unless its `access` is `private`, `no`, `military`, `permit`, `forestry` or `agricultural`                    | `tarmac`      |
| Anything else: service roads, car parks, drives, closed minor roads (which are military, farm or works roads), and sealed tracks or paths | `worn_tarmac` |

A `trunk` road or a motorway that is in good repair is `dark_tarmac`, a sort of `tarmac`. Photographs show the A303 darker and less brown than the A360, and in the intensity of the lidar it is the darkest of the roads on six tiles, and the most even: a median of `28`, where the A345 has `31`, the A360 `35` and the B390 `41`. OpenStreetMap has `surface=asphalt` for all of them.

#### What is painted

What is painted on a road is mostly for a client to decide, by rules. These attributes say what is known to be there, and then it is that:

| Attribute                | Values                                                                                                                                         | From the source                                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `mark_start`, `mark_end` | Across the way's first or last end: `double` or `single` broken lines, `kerb` (the kerb of the other road, laid flush, and no paint) or `none` | `double` for a node with `highway=give_way` within `30` m of that end, by its `direction`, or for the nearer end without one |
| `centre_line`            | Down its middle: `broken`, `double` (two solid lines), `hatched` (a hatched strip between two broken lines) or `none`                          | `double` for `overtaking=no`                                                                                                 |
| `mini_roundabouts`       | The nodes along it that are mini-roundabouts, with spaces between                                                                              | Each node with `highway=mini_roundabout`                                                                                     |
| `red_bands`              | Middles of bands of red surfacing in a lane, `east,north` each, with spaces between                                                            | Nothing: it is only from overrides                                                                                           |

A mini-roundabout is paint on a flat road, and has no island. Some are drawn on the map as a ring of road, as a true roundabout is. A ring of ways with `roundabout` is taken to be one if it goes round less than `201` m², which is `8` m from its middle, and all of it has a `speed_limit` of `30` or less: the ground inside it is `tarmac`. The island of any other is `grassland`. Of the 77 rings on the map within the area, one of `6.6` m with a limit of `40` is seen to have a kerbed island, which is why the limit counts.

What a photograph shows, and the map does not say, is an [override](#overrides) in `authored/overrides/roads.json`, with the photograph in its `note`. So are the widths of roads that measure much narrower than others of their type, with how they were measured. An override is for a whole way, so what is only along some of one cannot be said until the map divides it there.

`way.road.minor` has village streets, public lanes and some military roads in it, which is why a way keeps its `highway` tag in `value`. An unclassified road that is military, but is not tagged as closed, comes out as `tarmac`. Concrete has no class of its own.

Bare chalk is placed from the map in this way and no other. An experiment on the first tile showed that it cannot be told from lidar, and satellite images show only that ground is bare, not that it is chalk.

#### Worn ground and wide tracks

A reconstruction that admits the `bareness` layer uses it for three things, all of them in the ground classes task. Nothing else reads it, and nothing is published at its resolution. Every number here is a parameter in `worn.Wear`.

**Widths.** A track that is drawn as `chalk_track` or `grassy_track` is cut into pieces of about `50` m.

- The bare ground across each is added up, out to `18` m on each side. What counts is how much barer it is than the land from `24` to `46` m away, and only where no other unsealed way is nearer.
- A piece takes the median of itself and its two neighbours, rounded to `2` m, up to `12` m. None is narrower than its class, because a tree over a track hides it, and `3` m cannot be told from `2`. Where less than half can be seen, it is as its class.
- A wider piece narrows over `12` m to the next.
- A track stops at a sealed way that it joins. Its end is round, and would otherwise come out on the far side of the road.
- Two bare lines of `2` m and one strip of `4` m measure the same.

Only the painted class is widened. The `width` of the centreline is still that of the class, and so is the strip that [way profiles](#way-profiles) flatten: a width that is good to `2` or `3` m is no reason to level real ruts.

**Worn ground.** It is painted `bare_ground`, and never `chalk_track`.

- It is where a disc of `7.5` m radius fits into ground that is at least `50%` bare. That finds round patches from about `23` m across and strips from about `15` m.
- It has to be within `50` m of an unsealed track or road, or joined to such a place by no more than `100` m of the same. A bare block away from any track is usually a strip sown late for game birds.
- It then reaches up to `15` m further, as far as the ground is bare at all.
- The share says how much of it is bare, and finer data says where. In any `21` by `21` samples, the samples with the highest score are painted, as many as the share there. The score is noise that depends only on position, with bumps of `2`, `5` and `13` m, plus up to `0.3` for ground that is lower than the `21` m around it, as ruts are, and less up to `0.3` for a slope. Heights are those of the measured terrain, before tracks are smoothed.
- It shows only through `chalk_grassland`, `grassland`, `rough_grassland` and `scrub`. Crops, temporary grass, woodland and built-up land stay as they are.

The relief makes the pattern look like the ground that it lies on, but it is not evidence. On `SU04NW`, where nearly all the worn ground tried so far is, neither relief nor slope went with the lidar intensity that is lower over bare ground (rank correlations under `0.1`).

**For review.** `unexplained.geojson`, beside the class raster, lists what is at least `30%` bare, more than `20` m from any way and not painted, unless it is mostly on crops. Its `kind` is `line` if it is at least `50` m long and `4` times as long as it is wide. Otherwise it is `patch`, if it covers at least `300` m2. Each has its `length`, `width`, mean share (`bare`) and the `class` that it lies on. Good ones can be drawn in `authored/`, or added to OpenStreetMap from a source that it permits.

The task's record has what came of it all. `tracks` gives the length of track at each width, and for every widened piece where it starts along its way, its width and what was measured. `worn` gives how many samples were painted, and which classes worn ground fell on, painted or not. `unexplained` counts the list.

What a sample gets depends on nothing more than `250` m away, so a tile is the same whether it is built alone or with its neighbours, as long as their images, ways and terrain are there.

#### Buildings

The footprint comes from the feature, and the base is the lowest reconstructed ground under it. An authored version that gives a `height` has that, marked `authored`, whatever was measured. Otherwise the height is the `95`th percentile of the canopy height model within the footprint, and is marked `measured`. Samples on the fill under a [deck](#gaps-under-decks) are left out of it. The measurement is not used, or is corrected, if:

- it is under `2` m: the building is probably newer than the flight;
- the footprint is under `200` m2 and the height is over `1.6` times the median within it: a tree hangs over it, and the height is taken to be `1.25` times the median, which is what houses in the open have;
- the footprint is under `200` m2 and the height is still over `12` m: a tree covers it all. Towers, churches and silos are let off this rule and the last;
- it is a sewage works' clarifier (`man_made=clarifier`), which is level with the ground.

Where no height can be measured it is the version's `height`, or `3` m for each of its `levels`, or a default by kind, and is marked `inferred` (or `authored`):

| Kind, from `value`                                           | Default (m) |
| ------------------------------------------------------------ | ----------- |
| House, detached, semi-detached, terrace, residential, hangar | `7.5`       |
| Barn, farm building                                          | `6.5`       |
| Bungalow                                                     | `5`         |
| Garage, bunker, roof                                         | `4`         |
| Hut                                                          | `3.5`       |
| Row of garages, shed, greenhouse, static caravan             | `3`         |
| Church                                                       | `12`        |
| Clarifier                                                    | `1`         |
| Any other, with a footprint under `30` m2                    | `3`         |
| Any other                                                    | `6`         |

#### Uses

What a building is used for is one of a few words that a client can draw: `house`, `terrace`, `flats`, `bungalow`, `garage`, `outbuilding`, `barn`, `farm_shed`, `industrial_shed`, `shop`, `fuel_shop` (the shop of a petrol station), `pub` (or an inn or a hotel), `church`, `chapel`, `school`, `hall`, `office`, `barracks`, `hangar`, `canopy`, `shelter`, `utility` (such as a substation), `tank` (or a silo), `ruin`, `caravan` (one that stays where it is) and `hut` (a small round one with a thatched roof, such as the Neolithic houses at Stonehenge). They are in `tables.USES`, and the rules are in `uses.py`. The best evidence wins:

1. `seen`: an [override](#overrides) that sets `attrs.use`.
2. `mapped`: the building's own tags. What it was built as goes before what is done in it, so a barn with a shop in it is a barn. But `building=retail`, `commercial` and the like only say how it is used, and there what is in it goes first. The end of a name counts too, such as "Inn" or "Village Hall", unless it has "Old" in it.
   A building that says nothing of its use, but whose entry on the National Heritage List is called "Church of" something, is a church.
3. `point`: a place that is mapped as a point inside its footprint. A house stays a house if it only has an office or a small shop in it.
4. `land`: what it stands in, by the middle of its bounding box: a farmyard (`60` m2 or more), industrial land (`100`), a school's grounds (`60`), a petrol station's (`30`) or barracks (`150`). Smaller buildings there are left alone. Residential, retail and other military land say nothing: photographs show that retail land here is mostly the grounds of pubs.

With no evidence there is no use, and a client goes by size and shape. This is worked out where the source has everything, before buildings are [shifted](#shift-areas).

- **Petrol stations.** One is mapped as a single point or area. A building that it is in, and that has nothing else to say, is the `canopy` if its roof is level, and otherwise the `fuel_shop`. The nearest shop within `30` m of the pumps is a `fuel_shop` too.
- **Canopies.** A building is open, which is a roof on posts without walls, if its use is `canopy` or `attrs.open` says so. Its `min_height` is then `0.45` m below its eaves, or `2.1` m if that is more. One that is no higher than that is left as it is.

To say what was seen of a building, write an override of its `observed` version:

```json
{
	"feature": "f_80737246595149d4",
	"version": "observed",
	"set": { "attrs.use": "canopy", "attrs.open": true, "attrs.cover": "metal" },
	"digest": "<sha256>",
	"note": "What it is, and the photograph and its date."
}
```

- `attrs.details` is what was seen on the front of a building, such as `porch,chimney`: words from `tables.DETAILS` with commas between them. They are published as a list.
- `attrs.use` is one of the words above. `attrs.open` is a boolean, and is only needed where it is not what the use says, or to make a point of it. `attrs.levels` is how many storeys there are, where a half is rooms in the roof: `1.5` is one storey with dormers. `attrs.wall` and `attrs.cover` are below.
- No source sets `use`, `open`, `wall`, `cover` or `details`, so an override never conflicts over those, and its digest depends only on which of them it sets. `levels` can be mapped, so the digest covers what it was.

What `tests/fixtures/buildings-seen.json` says of `use` was seen in photographs, and `tests/building_checks.py` compares the map's evidence with it.

#### Roofs

A building whose height is measured also gets roofs, from the same first returns with the ground added back. Every number is in `roofs.py`. Each roof in `solids.parquet` has a `form`, a `direction`, `hip_start`, `hip_end`, `eaves` and `ridge` (both above the base), an `outline`, a `source`, and an `error`: the root mean square, in metres, of what the fit leaves of the samples that it explains, or null if the roof is `inferred`.

1. **Where it is.** An area's [shift](#shift-areas) leaves many footprints out by a metre or two, and one that goes on past its roof makes a gable look like a hip. So every footprint is first slid up to `3` m each way to where it agrees best with what is high and what is not, as a correlation, with `0.01` taken off for each metre. Only the shape is read there: the building stays where it is. Where a part still goes over `1.4` m past its roof, the roof is fitted to what it covers.
2. **Parts.** A footprint that fills at least `88%` of the rectangle around it is one part. Another is cut into up to four rectangles along its walls, the largest first, and smaller bits go with what they touch. Where walls run in directions that are `8` degrees apart or more, each rectangle can also go by walls of its own, and that is used if it gives at least `1.1` times as much measured roof. One that is not made of rectangles stays whole.
3. **Forms.** Each part is compared with a level top, one slope, and two slopes with a ridge along the middle, each way round, with a hip at neither end, either or both. The worst `15%` of samples are left out of the heights, for chimneys, dormers and boughs, but still count, up to `1` m each, towards which form is best. A less simple form has to be better by `15%`.
4. **Is it good enough?** The error has to be at most `0.35` m (or `6%` of the rise, if more) and at most `60%` of that of a level top. A level top is believed up to `0.22` m. Eaves are at least `1.6` m up, and slopes are from `0.09` to `1.8`, or `0.6` for a single slope.
5. **Sheds with several ridges.** A rectangle that still has no roof is cut into `2` to `4` equal strips, if every one of them is a gable.
6. **Rough fits.** Large old houses have valleys, several ridges and trees over them, and no simple form fits them well. Each part then takes the form that is the least badly out, if that explains `70%` of its samples to within `0.9` m. It is never one slope, and is level only if that is nearly right or the part is over `400` m2. These are `inferred`.
7. **Guesses.** If the largest part fits, a wing that does not has a gable about the height of what is over it. If nothing fits at all, but the largest part is from `3.5` to `13` m wide and its top is not level, it is taken to be a house with a gable along it. These are `inferred` too.
8. **Limits on both.** No roof that is `inferred` is over `1.15` times the building's height. Where somebody has said how many storeys there are, its eaves are at most `2.7` m for each, and `0.6` m more. That does not hold for a church or a chapel.

Two kinds of building are read in another way:

- **Towers.** In the footprint of a `church`, squares from `3.5` to `8` m wide are tried everywhere, and the one that stands the furthest over all that is around it is the tower, if that is `1.5` m or more. It is a part of its own with a level top, or comes to a point if its heights differ by over `2.5` m. What is left is cut into nave, chancel, aisles and porch, and none of those has a hip.
- **What is round,** which is a footprint of eight or more sides with at least `93%` of the area of a circle as long around, and every `hut`. It has a `conical` roof, or a level one if that rises by less than `0.4` m.

Anything else has no roofs, and is drawn level.

A building of `200` m2 or more whose height is over `1.6` times its median, and over `8` m more than it, has a tree over it, and is taken to be `1.25` times the median. Smaller ones need not be that far over.

**What was seen.** What a building is made of cannot be measured. An [override](#overrides) can say it, by `attrs.wall`, `attrs.wall_colour` (such as `white` or `cream` for render, or `buff` for brick: see `tables.WALL_COLOURS`) and `attrs.cover`, with what it was seen in as its `note`. It is then published as `seen`, and clients use it in place of their own choice. The words are in `tables.FABRIC`.

**What is mapped.** OpenStreetMap's `building:material` and `roof:material` become `wall_mapped` and `cover_mapped`, where there is a word for them, and are published as `mapped` unless something was seen. Few buildings have either. The `type` of a building is its `value` without the key, or null for `building=yes`. A building of that sort with `amenity=place_of_worship` takes that as its `value`.

`tests/fixtures/buildings-seen.json` has buildings that were looked at in street-level photographs. `tests/building_checks.py` compares the forms of their roofs with these.

#### Barriers

Hedges, fences and walls are lines. They come from two places:

- **OpenStreetMap**: ways with `barrier=hedge`, `fence` or `wall`, other than those drawn as areas (`area=yes`), and nodes for gates, stiles and the like (`barrier.gate`). They are `mapped`.
- **Lidar**, for hedges only (`hedges.py`): `inferred`.

Along roads, most fences and walls are not on the map (see [what the photographs say](#what-the-photographs-say)), and in open country the world does without them. Around the plots of buildings they are made up, and marked: see [Plots](#plots).

A hedge is found in the canopy height model as a place with vegetation of at least `0.7` m along three quarters of a `13` m line, and, `3` to `5` m to each side, almost none. Those places are thinned to lines. Lines are joined across gaps of up to `3` m, and up to `20` m where vegetation goes on between them, as under a tree that stands in the hedge; a wider gap in the open is a gateway. What is left has to be at least `25` m long, with a middle height of `0.9` to `5.5` m and a middle width of up to `6` m, and not wander as the shrubs of a garden do. Anything over `3.5` m high also has to be even along its top, as the crowns of separate trees in a row are not.

Left out are buildings, what is within `1.2` m of the middle of a road, the inside of mapped woods, and whatever is within `4` m of a mapped hedge or wall, which is the same thing. What is left of a line has to be `10` m long: anything shorter is a bush beside a gap. The work is done in cells of `1` km, and lines are cut at their edges, so that a hedge is the same from whichever tile it is found. Where that would leave less than `10` m of one in a cell, the hedge is not cut, and belongs to the cell that its middle is in.

`barriers.py` then puts each line on the finished ground:

- **Gaps.** It is open where a way crosses it at `25` degrees or more, by the width of the way and `0.5` m on each side, and at each mapped gate within `3` m, by the width of the [gate](#gates-and-what-else-opens-a-barrier). A way that goes through a gate opens no more than the gate does, and a path no more than `3` m either side of one is as narrow as the gate. This opens nothing for a way on a bridge or in a tunnel; see **Surfaces** for bridges.
- **Roads.** Lidar shows the branches that hang over a road, and the map can be a metre or two out. So a line that stands beside a road is moved away from it, by up to `3` m, until there is `0.3` m of verge, and then made narrower, to no less than `0.8` m. What is still on the road is left out.
- **Tracks.** They are drawn roughly, often along the hedge itself, on one side of it and then the other. So where a track runs along a barrier (within `25` degrees), that stretch is moved to the side that most of it is on already, by up to `4.5` m, and is then narrowed in the same way. It is the track that is more often out of place, so this keeps the track clear at the cost of the hedge's own position. An authored barrier stays where it was drawn.
- **Paths.** A barrier is kept off a path that runs along it in the same way as off a track.
- **Surfaces.** Whatever is still on the surface of a way after all that is cut out, bridges too, so that the only things across a way are its own gates. Lidar sees just the top of a bridge, with its parapets and the growth on the banks beside it, so a hedge that was found in lidar also ends `3` m before one. A piece of such a hedge that is under `10` m long once all its gaps are cut is left out. What somebody mapped is kept down to `1` m. What is in a tunnel cuts nothing, and nor does the last `2` m of a track or path that ends at the barrier.
- **Buildings.** What is in a building is cut out too, where the building is once it has been [shifted](#shift-areas). Lidar cannot tell the edge of a roof from a hedge, so a hedge that was found in it ends `0.5` m from the walls.
- **Heights.** A hedge is as high at each vertex as the middle of the highest samples across it for `12` m each way, which passes over trees that stand in it. Where lidar shows no vegetation along half of a hedge or more, its height is what the map says, or `1.8` m. Fences are `1.2` m and walls `1.5` m unless the map says, and fences of mesh or boards `1.8` m.
- **Widths.** Measured for a hedge, from `1` to `4` m. Otherwise `1.6` m for a hedge, `0.1` m for a fence and `0.4` m for a wall, if the map does not say.

A tree whose top is no more than one and a half times as high as a hedge that it stands in is the hedge, and is not published as a tree.

##### What the photographs say

`pipeline/tests/fixtures/hedge-checks.json` has 104 stretches of public road, `30` m long, on `SU04SE`, `SU04NW` and `SU14SW`, picked at random: half where the finder says that there is a hedge on one side and half where it says that there is none. Each was looked at in a street-level photograph before the answer was seen. The entry has what was there and how high it looked, the photograph's identifier and month, and the canopy for `60` m around the place, from which a test runs the finder again. That is less than it has in a real run, so it finds a few fewer. No image is kept.

| Sample                                 | Said hedge, and was one | Said none, and was right |
| -------------------------------------- | ----------------------- | ------------------------ |
| First, `54`, from which rules were set | `21` of `26`            | `24` of `27`             |
| Second, `50`, looked at afterwards     | `17` of `21`            | `25` of `27`             |

The second row is the fair measure, and it is on few places. In `3` stretches the photograph did not show the right side of the road. What was taken for a hedge was a fence, a wall, a crash barrier, bushes or trees. The hedges that were missed were mostly too low in `2021` to tell from a fence.

- **Only what is beside a public road has been checked**, and only where lidar is from April 2021. Hedges in fields and gardens, and tiles flown in the winters of 2018 and 2019, have not.
- **Heights are low.** The hedges looked about 3 m high in photographs from 2020 to 2026 where lidar has 1.8 m, and by 0.7 m at the middle one: the laser goes into the top of a hedge without leaves, and many have grown.
- **Coverage of the map.** Of `14` fences seen in the two samples OpenStreetMap has `2`, and of `3` walls none. Most of the fences are post and wire.

#### Things

A **thing** is a single object that stands at a point, such as a gate, a guidepost or a pylon. `things.py` puts each one on the finished ground, once the barriers are there. A reconstruction that does not admit `osm` has none.

Things come in **families**, each a module that `thing_registry.py` lists. A family has its classes, a function that says which elements of OpenStreetMap are things of them, with their attributes, and one that says how each stands, given what is around it: where it is, which way it faces, how high it is, and the attributes that are [published](world.md#things). It may put a thing somewhere other than where it is mapped, if the lidar shows it there. To add a class, add it to a family and to `tables.CLASSES`.

An element that is mapped as a line or an area is at the middle of its bounding box.

| Family   | Classes                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paths`  | `gate`, `kissing_gate`, `stile`, `cattle_grid`, `lift_gate` (openings in barriers), `bollard`, `cycle_barrier`, `guidepost`, `board`, `bench`, `picnic_table` |
| `power`  | `pylon`, `power_pole`, `telephone_pole`, `mast`, `tower`, `substation_kit`                                                                                    |
| `ranges` | `hulk`, `bunker`, `flagpole`, `marker_post`                                                                                                                   |

##### The ranges

OpenStreetMap has these as points, and little more than what they are. So where the middle of one is, which way it lies and how high it is are measured. In the canopy height model each is a **lump**: the square metres over `0.7` m high that touch one another, from the one that is nearest to the point, if that is within `2` m. Fewer than `6` of them are no lump.

- **`hulk`** (`historic=tank`) is what is left of a tracked vehicle, if it is inside a danger area (`military=danger_area`). Anywhere else it is one that is kept for show, and is left out. It is at the middle of its lump, weighted by height, along the way that the lump is longest. Nothing says which end is the front. Its `variant` is `large` if the lump is more than `28` m3, and otherwise `small`. What sort of vehicle it was is not known. One without a lump is left out, and of points on the same lump only the nearest to its middle is there.
- **`bunker`** (`military=bunker`) is only for a point, as one that is drawn around is a building. A `pillbox` is at the middle of its lump, and its `width` is that of a circle with the area of the lump. One without a lump is left out. One with `location=underground` has the `variant` `underground` and is where it is mapped: only the way in to it shows. Any other kind is left out, as nothing says what it is like.
- **`flagpole`** (`man_made=flagpole`) has the `variant` `warning`, for the red flag of the ranges, if it is within `64` m of the edge of a danger area. That is inferred from where it is, and its `variantSource` says so: the map does not say what any of them is for.
- **`marker_post`** (`historic=marker` with `marker=post`) is one of the concrete posts that stand where the timbers of a timber circle did. They are no range markers. Its `ring` is worked out from all of them: how far each is from their middle, if the rings are ovals that are `1.16` times as long as they are wide, along `35` degrees. Where that leaves more than `0.9` m between one post and the next, another ring begins. If there are not six, no post has one.

##### Gates and what else opens a barrier

Nodes that open a barrier were features of the kind `barrier` and the class `barrier.gate` before there were things. They keep that kind and their IDs, and are things as well: what one is comes from its `value`, such as `barrier=stile`. An `entrance` is only an opening, with nothing in it. One that is mapped as a line of up to `11` m, from post to post, is at the middle of it, with its length as its `width` and its direction as its `facing`. If a point on that line is a gate too, the two are one gate, and the point is the one that counts.

- **The way through it.** A way goes through a gate if the gate is one of its nodes, or within `1.5` m of it.
- **Width.** What the map says, if that is `0.8` to `11` m. Otherwise it is for the widest way that goes through: `1.2` m for a footpath and `1.6` m for a bridleway; for a track or a road the first of `3.6`, `4.2` and `4.8` m with `0.4` m to spare, and for a wider road its width and `0.7` m. With no way through, a gate is `3.6` m, the usual size for a field. A stile is `1.2` m and a kissing gate `1.6` m.
- **Where.** In the middle of the gap that it closes: between the nearest ends of what is left of the nearest barrier within `3` m, on each side of it. If either end is not in the same tile's table, it is at the nearest point of the barrier as it is drawn. With no barrier near, it stands where it is mapped, across its way.

**Other things on paths.** A bollard or a cycle barrier is across its path. A bench has its back to a barrier or a building within `6` m, or else looks at a way within `15` m, or else down the slope if the ground falls by `0.4` m in `12` m. A board looks at the nearest way within `15` m. What `direction` says counts before any of that. A guidepost has up to four fingers, along the ways within `12` m that are not roads, and only those with a recorded right of way if any has one. Where three or more major and minor roads leave within `15` m it is the signpost of their junction, and its fingers go along those.

##### Overhead lines

Lines of `power=line` and `minor_line` are features of the kind `line`, through the nodes that hold them up. Cables in the ground and the bars of a substation are not. `wires.py` hangs the wires of each span and works out how high its supports are, because each depends on the other, and `things.py` then places the supports. The rules are in `power.py`.

- **Which wires.** By `voltage` and `cables`. Most lines on poles have no voltage in the map: one whose middle span is under `55` m is the low-voltage cable of a village, and any other is of `11,000` volts with three wires.
- **Where a pylon is.** In the middle of what the lidar shows of it, if any of that is within `8` m of where it is mapped and it can be told from what is around it. This was checked by where pylons are between their neighbours on the same straight line: the mapped ones are a median of `1.24` m to one side of it, and the measured ones `0.35` m. Of `275` pylons that the lidar shows, `139` are over `3` m from where they are mapped.
- **How high.** What the map says; then the highest return, if it is at least `78%` of the usual height for the voltage; then the usual height. Of `24` pylons with a mapped height of `39` to `53` m, the lidar's highest return is from `7.5` to `38.5` m, so a low one says nothing. The lidar shows about one pole in twenty, and no wires at all.
- **Made higher.** A support whose height is not mapped is raised, as far as its sort goes, until its wires are clear of the ground (`5.2` to `7.6` m, by voltage) and of what the lidar shows beneath them. What lidar shows of a height is overruled only if the wires would be under `75%` of that. What a support needs comes from its own spans at their usual heights, so it does not depend on what else is built.
- **A span with a support missing** is one that is longer than its sort ever is, or that bends by over `2.5` m at a node that holds nothing. It is drawn if it is clear of everything, and its poles are not raised for it. Otherwise it is left out. No support is ever made up.
- **Sag** is that of a wire at its usual tension: `length² / (8 × curve)`, where the curve is `1,750` and `1,930` m for pylons, about `1,100` m for poles and `260` m for a cable.

The record of each `reconstruct-wires` task lists the spans that were left out and why, and those that go through something.

##### Masts, towers and substations

A mast or a tower is as high as the lidar's highest return within `5` m, where that stands `3` m clear of what is around it. Towers are only those for radio, and water towers: churches and lookouts are not things. A mast within `9` m of a pylon is the aerials on the pylon, and is left out. A utility pole that is a street lamp too is not one of these. Of a substation, each transformer that is mapped is there, and a small one that is no building is a kiosk.

#### Plots

What surrounds a building: its land, what bounds it, and the hard ground and the flower beds in it. `plots.py` works them out and `gardens.py` puts the boundaries on the ground. They are for a reconstruction that admits both `osm` and `hardstanding`, and no other has any. The best evidence comes first.

1. **`seen`**: what an override of the building says. See [Saying what was seen](#saying-what-was-seen).
2. **`mapped`**: car parks (`amenity=parking`) and the grounds of churches (`amenity=grave_yard`, `landuse=churchyard`, `cemetery` or `religious`) in OpenStreetMap. Drives that are mapped as ways are ways. Barriers that are mapped are barriers, and nothing is made up within `1.6` m of one.
3. **`measured`**: hard ground that lidar shows (`hardstanding.py`). Grass gives back the laser strongly, tarmac about a third as much, and concrete and gravel about two thirds. So within `26` m of a building and off every way, what gives back less than `0.72` of the middle value there, and has nothing over `0.3` m standing on it, is hard. Holes the size of a vehicle are filled, and pieces under `14` m2 left out. What gives back less than half is tarmac. Lidar does not tell concrete from gravel or blocks, so which of those it is is made up. Dug ground is dark too, so a piece under `60` m2 that is in no plot and beside no road is left out.
4. **`inferred`**: everything else here.

**Homes.** A plot is for a `house`, `terrace`, `bungalow` or `flats`, and for a building with no use of `44` to `420` m2 that is on residential land, or that has two others like it within `70` m and a road within `42` m. Farm buildings, barracks and what is alone in a field have none.

**The plot** is the land nearer to a home than to any other building with land of its own, from the edge of the road that it fronts to `26` m behind it (`15` m on an estate), and up to `9` m beside it (`5` m). The line between two neighbours is half way between their walls, straight back from the road. It is worked out from the corners of both buildings and not by a geometry library, and is the same from whichever tile it is asked for. A plot stops at water, woods, mapped farmland and any barrier that there is already. In front there is room for a pavement wherever the client draws one.

**Sorts.** A home on `highway=residential` or `living_street` is on an `estate`, unless it is listed. One on any other road is `old`, and one on military land is `quarters`. Nothing else says how old a building is.

**Boundaries.** What is along the front of a home, by the first of these that applies:

1. What an override says.
2. Nothing, if `60%` of the ground between the home and the road is hard, which is where cars stand. Nothing on military land or along a service road either.
3. A hedge, if something from `0.8` to `3.2` m high grows along half of the front or more, within `3` m of it. This finds hedges that are too short for the hedge finder, which needs `25` m.
4. A wall: `0.55` to `0.7` m on an estate and `0.85` to `1.05` m elsewhere, of brick, or rendered if the home is.

A wall goes back along the sides as far as the front of the house. Where a home stands out past the front of its plot, the wall is only beside it. Behind that the sides and the back have a hedge where lidar shows one, and otherwise close boards `1.7` to `1.8` m high. The front is open where a drive or a path goes through, with a gate across some of them.

Rule 4 is the plainest boundary there is, and on purpose: see [How often the front is right](#how-often-the-front-is-right).

**Inside.** A drive goes to the garage, or beside the house, or in front of it, if no drive is mapped or measured and there is room for one. A path goes to the front of the house. Beds are along the inside of the front and the foot of the house. Shops, pubs, petrol stations, halls, offices and schools have tarmac between them and the road, and farm buildings in a mapped farmyard have concrete or gravel around them. A church has a churchyard with a wall of brick and flint.

**On the ground.** A boundary is cut wherever it would be on a way, in a building, on hard ground, within `0.7` m of another barrier, or within `0.45` m of another plot's.

These are derived and not observed, so they are **not in the identity ledger**. Each has an ID that comes from the building's and from which part of its plot it is, so the same inputs give the same IDs, but a game must not keep anything against them.

##### How often the front is right

A survey of 316 buildings in Tilshead, Shrewton and Winterbourne Stoke has what stands along the front of 175 of them: a wall before 73, a hedge before 64, a fence before 32, and nothing before the rest. The rules were set on about half of those and then scored once on the others, without the overrides that the survey gave:

| Homes                    | Whether there is anything | What kind it is |
| ------------------------ | ------------------------- | --------------- |
| `95` that set the rules  | `82%`                     | `39%`           |
| `74` that were held back | `74%`                     | `30%`           |

**The kind cannot be told.** The use of the home, its walls, its size, whether it is listed, the kind of road, how far back it stands, how much of the front has something growing on it, and what the nearest neighbour has were each tried, and then together in a fitted model. The best got `45%` of the homes held back, and so does saying that every one of them is a wall. A home has what its nearest neighbour has in `24` of `50` cases. So a street is not made varied by chance, as nothing supports it. Fences are never guessed, although one home in five has one.

Of `12` homes on old streets for which the survey records nothing, photographs showed that most have only hard ground before them, so how often there is nothing is understated above.

##### Saying what was seen

Nothing names a boundary or a drive. To say what is really there, override the `observed` version of the **building** whose plot it is:

```json
{
	"feature": "f_b9ddf7680f131434",
	"version": "observed",
	"set": {
		"attrs.front": "wall",
		"attrs.front_material": "flint",
		"attrs.front_form": "banded",
		"attrs.front_height": 0.9,
		"attrs.front_over": "hedge",
		"attrs.drive": "gravel"
	},
	"digest": "<sha256>",
	"note": "What is there, and the photograph and its date."
}
```

| Attribute        | Values                                                                                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `front`          | What is along the front: `wall`, `hedge`, `fence`, `open` (a lawn or a yard that goes on to the road) or `none` (the building is at the edge of the road)                          |
| `front_form`     | Of a wall, `banded` (brick with bands of flint). Of a hedge, `privet`, `beech`, `laurel`, `conifer` or `mixed`. Of a fence, `boards`, `pickets`, `rails`, `bars`, `wire` or `mesh` |
| `front_material` | One of `tables.BARRIER_MATERIALS`: `brick`, `flint`, `stone`, `render`, `cob`, `chalk`, `concrete`, `wood` or `metal`                                                              |
| `front_height`   | In metres                                                                                                                                                                          |
| `front_over`     | What stands on a wall, or right behind it: `hedge`, `boards`, `pickets` or `bars`                                                                                                  |
| `drive`          | What the drive, or a shop's forecourt, is made of: `tarmac`, `concrete`, `gravel` or `paving`, or `none` if there is none                                                          |

- Each is optional, and what is not said is made up as before. No source sets any of them, so such an override never conflicts, and its digest depends only on which of them it sets.
- It moves nothing. Where the plot is, and where the drive goes, come from the building and the evidence, so to put a wall exactly where it is, map it in OpenStreetMap or write an [authored](#authored-features) barrier.
- A front that was seen is published as `surveyed`, with its height as `authored`.

`authored/overrides/fronts-seen.json` has the 175 fronts that the survey recorded, and 6 that later photographs showed to be open.

#### Listed buildings

A reconstruction that admits the `listed` layer gives each listing to the building that its point lies on, or to the nearest within `2` m. The building gets `list_entry`, `listed_name` and `listed_grade`, and the listed name as its `name` if it has none. No other building gets anything from it. A listing of a wall, a tomb, a milestone or the like has the class `listing.structure`, and is given to nothing.

It is done before the overrides, so one of those can put a wrong one right, or give a listing that is of several houses to the others.

`authored/features/listed-buildings.geojson` has listed buildings that OpenStreetMap lacks, with outlines from OS OpenMap Local. Each is valid from the day that it was listed, as nothing here says when it was built.

#### Periods and types

A site that is archaeological gets a `site_type` and a `period`, each a list in one string with `; ` between its terms, in the words of Historic England's thesaurus. Nothing published has them. They are there for reconstructions of the past. Each has an entry in `evidence` that says where it is from:

1. **The name of its entry on the list,** if it is a scheduled monument: "Disc barrow 220m south west of Stonehenge" is a `disc barrow`.
2. **The aerial mapping.** For one barrow, the barrow drawn within `5` m whose middle is the nearest. For anything else, what covers the most ground in it, if at least `1%` of the site is drawn.

A record has the terms of all that was ever there. So a barrow takes only the types that are of barrows, and only prehistoric periods if it has any. Other sites keep every term apart from `uncertain`.

A barrow that is only a point, and is no monument of its own, takes the outline around what was drawn there, if that holds no other barrow.

A past reconstruction cannot read these, as they are attributes of `observed` versions. To use one, assert a version of the feature that gives it as evidence.

#### Trees

Tree tops are the local maxima of a canopy height model that has been smoothed over `3` by `3` samples. A top has to be the highest within a distance that grows with its height, because a tall tree has a wide crown: `1.5` m, or `2.5` m from `8` m high, `3.5` m from `14` m and `4.5` m from `20` m. Its height is the highest measurement within one sample of the top, and has to be from `3` to `45` m.

The crown is followed from the top in eight directions, until the canopy falls below half the tree's height or has risen by `1` m towards another tree, for up to `8` m. The radius is the median of the eight.

Tops are not trees if they are:

- where a [gap under a way is closed](#gaps-under-decks), by a deck or a fill, because the deck is in the first returns and not in the terrain, so it looks as high as the gap is deep;
- on a way, or within `2` m of a building or of a site with standing structures (`site.stone`). Without that mask the detector plants trees on Stonehenge, where the canopy height model reaches `6.5` m over the stones;
- the top of a [hedge](#barriers);
- a pole or a wire: fewer than `4` of the `9` samples at the top are above half its height;
- a [pylon, a mast or a pole](#pylons-and-masts);
- a flat roof that the map does not have: the `25` samples around the top are within `0.5` m of a plane, or the `9` within `0.1` m, as a root mean square.

A tree stands where its top is, unless that is over water or the surface of a way, going by the finished [ground classes](#ground-classes), which have tracks at the width that they are worn to and not only that of their class. Such a tree leans out from the side, so it is moved to the nearest sample that it can stand on, within `1.5` times the radius of its crown, and two trees never share one. A tree with no such ground is left out. Its height, its crown and its kind are as they were. The task's record has how many were `moved` and how many had `nowhere_to_stand`.

The type is that of the National Forest Inventory wood that the tree stands in, if the inventory calls it broadleaved, conifer or mixed, and otherwise `unknown`. It stays as the inventory has it, even where the kind of the tree says otherwise. A building demolished since the flight, which has a pitched roof, can still read as trees.

##### Pylons and masts

A pylon is a narrow column of first returns, which looks like a tall thin tree. OpenStreetMap's pylons, masts, towers and poles are observations with the role `structure`, which have no identity and are not published. Something that was found as a tree is one of them if the radius of its crown is at most `2.5` m and it is within reach of one that is mapped: `8` m for a pylon, `5` m for a mast or a tower, and `2.5` m for a pole. So a wood keeps the trees around its mast.

One that is not on the map is known by its shape alone if it is at least `20` m high and `9` times as high as the radius of its crown, and at most `3%` of what is from `4` to `12` m away is as high as a tree. The trees' task lists each in `structures`, with its position, its height in the lidar, and the observation if there is one.

##### Kinds of tree

A reconstruction that admits the `species` layer also gives trees in woods a **kind**: a habit (`evergreen`, `deciduous`, or `mixed` where it could be either), a genus where there is evidence for one, and a confidence in each. Without the `greenness` layer no kind is more than conjectural. Trees outside woods get none, because nothing says what they are. The rule and its numbers are in `genera.py`.

A tree is in a wood if it stands in a wood of the forest inventory that has not been felled, on a pixel that the species map covers. Its drop in greenness is taken between the four pixels around it, and only in parts of woods at least `30` m wide. The first of these that fits decides:

| Step                    | Evidence                                                                                                                      | Habit                                                                                                                                              | Genus                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `map tag`               | OpenStreetMap names a genus or species for the wood                                                                           | That of the genus, `mapped`                                                                                                                        | `mapped`                                                                                   |
| `stays green`           | The drop is under `0.05`, and the inventory calls the wood neither broadleaved nor mainly broadleaved                         | Evergreen, `inferred`                                                                                                                              | The species map's conifer there, or else the wood's commonest, or else pine. `conjectural` |
| `broadleaved but green` | The drop is under `0.05`, and the inventory calls the wood broadleaved, or mixed and mainly broadleaved                       | Mixed, `conjectural`                                                                                                                               | None                                                                                       |
| `beech`                 | The drop is over `0.13`, the species map says beech with a confidence of `60` or more, and beech is the commonest in the wood | Deciduous, `inferred`                                                                                                                              | Beech, `inferred`                                                                          |
| `loses leaves`          | The drop is over `0.13`                                                                                                       | Deciduous, `inferred`                                                                                                                              | The species map's broadleaf there, or else the wood's commonest. `conjectural`             |
| `map and inventory`     | Any other tree in a wood                                                                                                      | Deciduous if the inventory says broadleaved. Otherwise as the species map says, or else the inventory, or else the rest of the wood. `conjectural` | As in the steps above, `conjectural`                                                       |

- **Ivy** keeps bare broadleaved woods green. Of the places looked at where a wood that the inventory calls broadleaved or mainly broadleaved stays green, some were bare trees full of ivy, and some had real evergreens that it says nothing of. So a tree there could be either.
- **Larch** on the species map counts as no evidence, of genus or of habit: see [the register](../sources.md#forest-research-tree-species-map-england). No tree is given it unless OpenStreetMap does.
- **Conifers that lose their leaves.** Where the inventory calls a wood conifer, or mixed and mainly conifer, and its trees are not evergreen, their genus is left open. One such wood that was looked at is larch, which the species map calls beech. Most of the others were broadleaves that the inventory has wrong, and neither the heights of the trees, the shapes of their crowns, how far apart they are nor how green they get tells the two apart. The task counts these trees as `could_be_larch`.
- **The commonest genus** is that of the trees of the wood in the same source tile whose greenness does not speak against it, if there are `15` or more.
- **Mixed woods.** Each tree goes by the pixels that it stands in and not by its wood, so one wood can have both habits. A mixture finer than a pixel comes out as whichever there is more of.
- **No genus** is given where a conifer wood loses its leaves, where the species map says only "other broadleaf", or where nothing in a wood that loses its leaves has one.

`decided` is the position of the step in `DECIDED`, and `0` is a tree without a kind. `overruled` has a bit for each source that says another habit: `1` for the inventory and `2` for the species map. `4` marks larch that was set aside. The task's record counts all of these, and how many conifers of the inventory became deciduous.

`pipeline/tests/fixtures/spot-checks.json` has trees that someone has looked at in photographs. Nineteen are in places where the sources disagree, and a test holds the rule to all of them. Another 123, wherever a street-level photograph shows the trees of a wood, measure it: the habit agrees with the photograph at 100 of them. It is right at 87 of the 90 that are all deciduous, but at only 3 of the 20 that have evergreens and deciduous trees together, as it calls most of those deciduous. A test sets the least share of each that it has to get right, and lists the places that it gets wrong. `spot_checks.py` beside the fixture says how to add one.

#### Stones

Each stone is a `site` feature of class `site.stone`, and also gives a `block` record with the same feature ID, unless its state is `buried`. The base is found as for buildings. A `min_height` or an `underside_level` lifts the underside off the ground.

A stone is its outline raised straight up, unless its attributes give it a shape:

| Attribute                   | Value                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| `taper`                     | Share by which the top is smaller than the outline at the ground, from `0` to `0.9`.          |
| `lean_east`, `lean_north`   | Metres that the middle of the top is from above the middle of the outline at the ground.      |
| `slope_east`, `slope_north` | Metres that the top rises for each metre east and north, for a stone that does not lie level. |

Each is `0` if it is not given. The `height` or `top_level` is that of the highest corner of the top. A slope that would take the lowest corner below the ground, or below the underside, is an error. The [published format](world.md#record-types) says exactly how they combine. An upright that carries a lintel can taper and lean, but must not slope.

At Stonehenge these come from W. M. F. Petrie's book and plan of 1880 where he gives them, and from the lidar for the slopes of some fallen stones. Most tapers are only typical, and the evidence of each stone says which is which. Stones that were straightened after he drew their lean are upright. Stones that he draws with no arrow did not lean.

The stones of Stonehenge are authored, in `authored/features/stonehenge.geojson`. Most have the outline that W. M. F. Petrie surveyed in 1877. The lintels of the circle share one level, and so do the parts of each trilithon. They take the place of OpenStreetMap's in two ways:

- Where it has an outline for a stone, the authored version belongs to the same feature, and is selected over the observed one. The ID stays, so a saved game needs nothing.
- It has seven outlines that each cover a whole group of uprights and lintels. An override removes each from `present`, and its fate in the ledger is `split` into the stones of the group, which have IDs of their own.

They are valid from 1964, when the last stone was put back up, so an earlier reconstruction needs versions of its own.

A stone that only a source has is marked `conjectural`. Its height is from the canopy height model where that reads at least `0.5` m. The lidar misses most stones, which are narrower than the gaps between its points. Those are `0.5` m high if they cover `5` m2 or more, as that is a stone lying down, and `1.5` m if they are smaller.

### Producers for other reconstructions

`polygons` classes and `generated` vegetation both read authored cover polygons, which live as GeoJSON under `authored/cover/`. Their properties are `name`, `class` (a ground class), `precedence`, `confidence`, `evidence`, and either `reconstructions` or a validity interval, all as for terrain edits. Where polygons overlap, the later one covers the other. A polygon may also have `trees`:

```json
{ "per_hectare": 150, "lowest": 8, "highest": 16, "type": "broadleaved" }
```

There is one tree at random in each square of a grid that gives that density. Where it stands and how high it is depend only on the square and the polygon's name, so they are the same from any tile. Ways and building footprints are painted over cover polygons as they are in the present, and no tree stands on either.

`authored` building heights come from the version's `height` attribute. Without one, the default is used as above and marked `inferred`.

Barriers are only authored ones, lines of kind `barrier`, in a reconstruction that does not admit the `hedges` and `osm` layers, and no height is measured without `hedges`.

## Dependencies and implementation

Within a reconstruction, derivation runs in a fixed acyclic order:

1. identities, versions, overrides and shifts of buildings
2. outlines and the way graph
3. terrain after restorations and landforms
4. gaps under decks
5. way profiles
6. buildings, and barriers
7. plots, and then their boundaries
8. ground classes
9. vegetation

Building height is measured against the measured surfaces; placement uses the reconstructed ground.

Each step is a task, or one for each source tile. `World` in `world.py` works out the tasks and runs what each one needs first. Steps 1 and 2 always cover every source tile that has terrain, whatever is being built, because the ways of one tile shape the ground of the next.

Libraries added for this work are `Shapely` for geometry and `pyarrow` for Parquet. DuckDB, which the plan previously named, is not needed for phase 2.

## Open questions

To be settled before the model is frozen in phase 3:

- Whether to group `way` mapping segments into named roads (for example, The Packway in Larkhill is 32 OpenStreetMap ways on the first tile).
- At full extent the identity ledger holds tens of thousands of rows: whether it stays in git or moves to an object whose hash is pinned in git.
- Whether ways should keep some of their crossfall and camber, and be moved onto the track that the lidar shows where the map is a metre or two out. On the three ways looked at on the first tile, levelling them changes the ground more than smoothing along the way does.
- Whether anything can tell bare chalk from other bare ground away from mapped tracks. Lidar and Sentinel-2 cannot.
