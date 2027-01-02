# Data source register

Every dataset Cursus uses or has considered, with its licence, what it covers and how to get it. The [plan](plan.md) says how each one is used.

First checked against the publishers' own pages on 1 January 2027; the entries marked as measured were then fetched and inspected over the first tile the same day. "Tested" means the live service was queried or a file was downloaded that day. Anything else was read from the publisher's page and not exercised. Licence readings are a developer's reading, not legal advice.

The area of interest is British National Grid (EPSG:27700) eastings 385000–430000, northings 135000–160000: 45 tiles of 5 km. The first tile is `SU14SW`, which the Environment Agency's download service calls `SU1040`. Areas below are given in hectares (ha).

## Summary

| Source                                   | Publisher                    | Licence                     | Status                                                                                      |
| ---------------------------------------- | ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------- |
| National LIDAR Programme (per survey)    | Environment Agency           | OGL                         | Used. All 45 tiles mirrored (one broken intensity file at source).                          |
| LIDAR Composite 1 m                      | Environment Agency           | OGL                         | Not used; mixes surveys.                                                                    |
| Vegetation Object Model                  | Environment Agency           | OGL                         | Used as a cross-check.                                                                      |
| Vertical Aerial Photography              | Environment Agency           | OGL                         | Barely covers the area.                                                                     |
| OS Terrain 50, OpenMap Local, Open Roads | Ordnance Survey              | OGL                         | Used (Terrain 50 for backdrop; OpenMap Local to fill OpenStreetMap building gaps).          |
| Living England 2022-23                   | Natural England              | OGL                         | Fallback only; measured.                                                                    |
| Priority Habitats Inventory              | Natural England              | OGL                         | Used: the chalk grassland source; measured.                                                 |
| Crop Map of England 2025                 | Rural Payments Agency        | OGL                         | Used for crop type and grass split; measured.                                               |
| Trees Outside Woodland v2                | Forest Research              | OGL                         | Used as a cross-check, paired with the forest inventory; measured.                          |
| National Forest Inventory England 2025   | Forestry Commission          | OGL                         | Used for woodland type; tested.                                                             |
| Tree Species Map England                 | Forest Research              | OGL                         | Used for the genera of trees in woods; measured.                                            |
| OpenStreetMap                            | OpenStreetMap                | ODbL                        | Used for roads, tracks, paths and buildings; measured.                                      |
| Survey of Stonehenge, 1877               | W. M. F. Petrie (1880)       | Out of copyright            | Used for the outlines, heights and numbers of the stones.                                   |
| Books on Stonehenge, 1876 and 1895       | W. Long; E. Barclay          | Out of copyright            | Used for the heights of a few stones.                                                       |
| Copernicus Sentinel-2                    | Copernicus                   | Open (credit required)      | Used for the widths of tracks, for worn ground and for which woods are evergreen; measured. |
| Land Cover Map 2025                      | UKCEH                        | Non-commercial, restrictive | Rejected.                                                                                   |
| National Heritage List for England       | Historic England             | OGL                         | Used: scheduled monuments and listed buildings; measured.                                   |
| Aerial Investigation Mapping             | Historic England             | OGL                         | Used for the periods, types and outlines of ancient sites; measured.                        |
| Mapillary                                | Mapillary                    | CC BY-SA (images)           | Used for facts, at scale, and as a reference for appearance; no image kept or published.    |
| Historic Ordnance Survey maps            | National Library of Scotland | Varies by layer             | Later; check each layer.                                                                    |

OGL is the Open Government Licence, which allows reuse and derived data with attribution. ODbL is the Open Database Licence, which adds share-alike terms. Required attribution statements for all sources are collected in [ATTRIBUTION.md](../ATTRIBUTION.md).

## Environment Agency spatial data downloads

The habitat, crop and tree datasets hosted on the Environment Agency portal can be fetched by bounding box (tested) from `https://environment.data.gov.uk/spatialdata/<service>/wfs` using a standard WFS 2.0 (Web Feature Service, an HTTP interface for querying vector map features) `GetFeature` request with `srsName=EPSG:27700`, a `bbox` in the same system and `outputFormat=application/json`. Results are not clipped to the box. The service matches on each feature's bounding box, not its shape, so a few features come back that lie wholly outside the tile, by up to 134 m in the tiles checked.

One quirk: the host that the dataset pages link to for full files did not resolve; the same documents were available under <https://environment.data.gov.uk/file-management-open/data-sets/>.

## Elevation

### Environment Agency National LIDAR Programme

The per-survey products: DTM (digital terrain model, bare earth), first-return DSM (digital surface model, including trees and buildings), last-return DSM, intensity, the Vegetation Object Model, and a classified point cloud.

- **Licence:** OGL. Attribution: "© Environment Agency copyright and/or database right 2022. All rights reserved."
- **Format:** 1 m GeoTIFF in 5 km tiles. Heights are in metres above Ordnance Datum Newlyn. Vertical accuracy is stated as ±15 cm RMSE for the surveys that feed the composite.
- **Coverage (mirrored 1 January 2027):** every product exists for all 45 tiles, totalling 8.05 GB (terrain 2.71 GB, first-return surface 2.80 GB, intensity 1.55 GB, vegetation object model 0.98 GB). No mirrored raster has more than 1% missing pixels (inside the first tile, the terrain model has none and the first-return surface model is missing 0.11%).
- **Known gap at source:** the 2021 intensity raster for tile `SU24NE` (`SU2545`) is broken at the Environment Agency: a valid ZIP containing a TIFF of zero bytes. Hard ground beside buildings is found in intensity (see [plots](formats/features.md#plots)), so that tile has none that is measured.
- **Survey dates and years (tested, from the index and mirrored tiles):**
  - West (9 tiles, survey year 2018): 25 February 2018.
  - North and centre (16 tiles, survey year 2019): 10 December 2018 to 9 January 2019, with one block flown 25–29 April 2019, which may have some leaf on.
  - South and east (20 tiles, survey year 2021): 4–5 April 2021.
  - `SU14SW` was flown on a single day, 4 April 2021.
  - Nationally the programme ran from January 2017 to February 2023, with no plan for a full repeat.
- **Point cloud for `SU14SW` (tested):** one 188 MB LAZ file, 65.8 million points, about 2.6 points per square metre. Too sparse for detail on buildings or the stones.
- **Download (tested):** scriptable, no key.
  - Search: POST a GeoJSON polygon to `https://environment.data.gov.uk/tiles/collections/survey/search` with `Content-Type: application/geo+json`.
  - Direct ZIP, by product, year, resolution and tile: `https://environment.data.gov.uk/tiles/collections/survey/national_lidar_programme_dtm/2021/1/SU1040`.
  - ZIPs appear to be built on request, so they start slowly. HEAD requests return 405 and responses carry no `Content-Length`. The DTM and DSM are about 72 MB each.
  - No official documentation was found for this endpoint. Treat it as unstable and mirror everything once.
- **Page:** <https://environment.data.gov.uk/dataset/2e8d0733-4f43-48b4-9e51-631c25d1b0a9>

### Environment Agency LIDAR Composite 1 m

A merged national product (2022): DTM, first-return DSM and last-return DSM. Not used, because one composite tile can mix surveys from 2000 to 2022, and subtracting a surface from a terrain model only works cleanly when both come from the same flight.

- No 50 cm or 25 cm composite is offered for this area. Older 50 cm per-survey tiles exist for 10 of the 45 tiles, all on the west or north edge, and none cover `SU14SW`.
- **Pages:** <https://environment.data.gov.uk/dataset/13787b9a-26a4-4775-8523-806d13af58fc> (DTM), <https://environment.data.gov.uk/dataset/df4e3ec3-315e-48aa-aaaf-b5ae74d7b2bb> (first-return DSM)

### Ordnance Survey OS Terrain 50

A 50 m height grid of bare ground for Great Britain, used as the backdrop beyond the area of interest. OGL. See the Ordnance Survey section for download.

- **Registration (measured):** the text grids give the corner of a tile, and each height is at the **centre** of its 50 m cell. The GML beside them gives the corner as the origin of the grid, which reads as if heights were there. Against lidar over `SU14SW`, heights taken at centres differ with a standard deviation of 0.40 m, and at corners 1.4 m.
- **Vertical datum (measured):** the same as the lidar's, Ordnance Datum Newlyn. The mean difference over `SU14SW` is -0.002 m and the largest 7.4 m.
- **Range:** heights are to 0.1 m. Tidal flats are below zero, and tiles that are all sea are left out.

## Vegetation

### Environment Agency Vegetation Object Model

- **What it is:** a 1 m raster from the National LIDAR Programme where each pixel is canopy height above ground.
- **Caveats:** anything under 2.5 m is excluded, so low scrub and most trimmed hedges are missing. It is fully automated, and the publisher warns that containers, large tents and new buildings can be classified as vegetation, which matters around Larkhill.
- **Licence, coverage, download:** OGL; all 45 tiles (tested); same URL pattern as the lidar with product `national_lidar_programme_vom`.
- **Page:** <https://environment.data.gov.uk/dataset/ecae3bef-1e1d-4051-887b-9dc613c928ec>

### Forest Research National Trees Outside Woodland Map, version 2

- **What it is:** polygons for four feature types — lone trees, groups of trees, small woodlands and "NFI OHC" (overhanging canopy connected to a wood in the National Forest Inventory) — for canopy over 3 m tall and 5 square metres. Attributes are an ID, type, area, mean, minimum, maximum and standard deviation of height, and lidar year; there is no species or leaf type. Report dated 26 August 2026. Version 1 (April 2025) is superseded.
- **Measured on the first tile:** 2,044 lone trees, 814 groups, 632 overhang pieces and 81 small woodlands. 34 geometries on the first tile are invalid and need repair.
- **Caveats:**
  - Used as a cross-check for trees detected from the project's own canopy height model (the National Forest Inventory gives woodland type). By design this map leaves out woods that are in the National Forest Inventory, so it is paired with the forest inventory when checking belts, clumps and lone trees.
  - Version 2 deliberately removes hedgerows, using a national hedgerow map that is not openly published.
  - It drops canopy that looked felled by summer 2023.
  - OpenStreetMap and OS MasterMap were used to mask out non-trees.
  - The publisher warns of false positives such as caravans and power lines.
  - It is derived from the same lidar as everything else here, so it is not independent evidence that a tree exists.
- **Licence, download (tested):** OGL; bounding-box download works via the Environment Agency WFS pattern above. Regional ZIPs (`South_West_Trees_Outside_Woodlands_v2.zip`) and WMS are also listed.
- **Page:** <https://environment.data.gov.uk/dataset/bcf02d42-7467-44f2-aa23-43819c9a3526>

### Forestry Commission National Forest Inventory England 2025

- **What it is:** woodland of 0.5 ha and over, classed as conifer, broadleaved, mixed, coppice, shrub, young trees, felled and others. Updated yearly.
- **Measured across the area:** 3,167 features in total: broadleaved 5,693 ha, conifer 1,389 ha, mixed 746 ha, young trees 501 ha, felled 471 ha and shrub 233 ha. No coppice class appears in this area.
- **Caveats:**
  - Small woods and lone trees are below its threshold and get no type from it.
  - The layer also holds clearings inside woods marked "Non woodland", so filter on the woodland category.
- **Licence, download (tested):** OGL. Scripted bounding-box download works with no key by paging an ArcGIS feature service query at `https://services2.arcgis.com/mHXjwgl3OARRqqD4/arcgis/rest/services/National_Forest_Inventory_England_2025/FeatureServer/0/query`, using an envelope in EPSG:27700 and `resultOffset` paging, 1,000 features at a time.
- **Pages:** <https://data-forestry.opendata.arcgis.com/datasets/4687c9a05d75479c882aa6c49cbf932b/about>, <https://www.data.gov.uk/dataset/00dff3fe-048e-48ef-b898-541709c43560/national-forest-inventory-england-2025>

### Forest Research Tree Species Map England

- **What it is:** one of 35 species, and a confidence in percent, for each 10 m pixel of woodland in England. It was made by machine learning from Sentinel-2 images of late spring and autumn, 2019 to 2022. Woodland is that of the 2020 National Forest Inventory.
- **Measured:** it has a species for 55% of the trees on `SU14SW` and `SU04NW`, and 64% on `SU14NW`. It has nothing outside woods.
- **How far to trust it:**
  - Its publisher gives an accuracy of 89%, and calls that optimistic, because it was tested on pixels from the stands that it was trained on. Against field squares of the inventory, 83% of what it called beech was beech, but only 56% of what it called oak was oak.
  - **Its larch is not believed.** About half of it on the first two tiles stands where woods stay green all winter. In all five places that were looked at in photographs where larch was its main call, there was none.
  - It agrees with 89% of the inventory's broadleaved woods, but with only 57% of its conifer woods. Where they disagree, greenness in winter mostly backs the species map.
- **Licence:** OGL, with the credit "© Forestry Commission copyright and/or database right 2024. All rights reserved.", both from the publisher's page on 1 January 2027.
- **Download (tested):** one GeoTIFF of 287 MB. The address ending `/files/Tree%20Species%20Map%20England.tif/download` answers requests for part of it, by way of a signed address. Each row of pixels is as wide as England and is compressed on its own.
  - **Mirrored by `cursus ingest tree-species`:** byte for byte, under `source/fr/tree_species_map_england/2019-2022/`. `start.bin` is everything before the first row, and `area.bin` is the rows that cross the area: 26 MB, in one request.
  - Its metadata says British National Grid, but the file is in UTM zone 30N.
  - The codes of the species are in the methodology report beside it, and not in the file.
- **Page:** <https://environment.data.gov.uk/dataset/0c7a4e86-5fb2-4e13-867b-3d24c332f257>

## Land cover and land use

### Natural England Living England 2022-23

- **What it is:** broad habitat polygons predicted by machine learning from 10 m satellite imagery, with a minimum mapped area of 300 square metres. It is served in zones; the area falls in zone 12.
- **Measured on the first tile:** 2,428 polygons across ten broad classes, led by arable and horticultural (1,191 ha), unimproved grassland (893 ha), built-up areas and gardens (161 ha) and broadleaved woodland (148 ha).
- **Caveats:**
  - It has no chalk (calcareous) grassland class at all: it separates "unimproved" from "improved and semi-improved" grassland only.
  - Polygons are image segments, not fields: median 0.72 ha, with every vertex on a 10 m grid, so edges are stepped.
  - Its arable class is copied from an earlier crop map rather than modelled: 37% of crop-map cells inside it are grass in the 2025 crop map.
  - Each polygon carries a five-step reliability field and, where modelled, candidate classes with probabilities.
  - Conclusion: a fallback for broad classes, not a ground map on its own.
- **Licence:** OGL. Its required attribution is long and includes OpenStreetMap, which was one of its inputs, though the publisher nonetheless releases the dataset under OGL (see [ATTRIBUTION.md](../ATTRIBUTION.md)).
- **Download (tested):** bounding-box WFS via the Environment Agency pattern above; GeoPackage, shapefile, GeoJSON, WMS and direct ZIPs are also offered.
- **Page:** <https://environment.data.gov.uk/dataset/042f14b2-3076-420d-b604-9657c0398fae>

### Natural England Priority Habitats Inventory (England)

- **What it is:** polygons of priority habitats, including lowland calcareous grassland, which is the chalk grassland source here. Revised 15 September 2026. The publisher's page contradicts itself on updates: its summary says twice a year, while its metadata says none planned.
- **Measured:** 176 features on the first tile and 9,042 across the area. Lowland calcareous grassland covers 574 ha of the first tile and 22,490 ha of the area, with sharp edges. Other habitats in the area include deciduous woodland (5,631 ha), good quality semi-improved grassland (743 ha), grazing marsh (562 ha) and lowland meadows (176 ha).
- **Comparison with Living England (first tile):** where the two overlap, 83% of the inventory's chalk grassland is "unimproved grassland" in Living England, but only 53% of Living England's unimproved grassland is chalk grassland in the inventory, so "unimproved" must not be read as "chalk".
- **Caveat:** each polygon names the survey behind it, and the evidence varies in age.
- **Licence, download (tested):** OGL (some content from Cumbria is CC BY 4.0, which does not affect this area); bounding-box WFS via the Environment Agency pattern above.
- **Page:** <https://environment.data.gov.uk/dataset/92b43165-0dd0-4e69-a712-1e49bb5aa0d0>

### Rural Payments Agency Crop Map of England 2025

- **What it is:** about 32 million regular hexagonal cells for England (40 m sides, 0.416 ha each, centres 69.3 m apart), each classed as one of 15 or more crops, grassland or non-farmed cover, using Sentinel-1 radar refined with Sentinel-2 optical imagery. Updated annually.
- **Measured on the first tile:** 6,248 cells. The commonest classes are grass, temporary grassland, winter wheat, trees and scrub, winter barley and cover crop.
- **Caveats:**
  - Large fields of wheat, barley, oats and temporary grass show as clear blocks; cover crop, maize and fallow are mostly speckle along edges and should be filtered.
  - Because cells are 0.416 ha hexagons, field edges come out jagged. It gives crop type, not field boundaries; no open source of field boundaries has been identified.
  - Each cell carries a probability (median 0.56). The publisher states 97% accuracy when taken as the majority class per land parcel, so single cells are less reliable.
- **Licence, download (tested):** OGL. The area needs Hampshire as well as Wiltshire; the WFS service's "Prediction" layer returns both in one query using the Environment Agency pattern above. County downloads and WMS are also listed.
- **Page:** <https://environment.data.gov.uk/dataset/04dc895b-e25d-485d-9b0c-d912a0259da8>

### UKCEH Land Cover Map 2025: rejected

Free for non-commercial use, but derived products may only be published under a licence that permits non-commercial use only, the data may not be put on any website, and derived datasets must be deleted if the licence ends. That conflicts with publishing Cursus under open terms, and it adds little over Living England and the crop map.

- **Page:** <https://eidc.ac.uk/licences/lcm-raster/plain>

## Roads, buildings and other features

### Ordnance Survey OpenData

OS Terrain 50 (July 2026), OS OpenMap Local (October 2026) and OS Open Roads (October 2026).

- **Licence:** OGL. Attribution: "Contains OS data © Crown copyright and database right 2026".
- **Caveats for OpenMap Local and open products:**
  - Building outlines are generalised and may merge several buildings into one. There is no height attribute.
  - Woodland polygons have no conifer or broadleaf attribute, and small woods are omitted.
  - Nothing in the open products names Bulford Camp; OS Open Names records only the village of Bulford, with an extent that takes in the camp.
- **Coverage:** Great Britain, in 100 km squares. The area of interest needs both `SU` and `ST`.
- **Download (tested):** a keyless API at `https://api.os.uk/downloads/v1/products/OpenMapLocal/downloads`, which lists the files on offer with their MD5 hashes. Ask for `area=SU` with the shapefile format; asking for GeoPackage by area returns not found. By area, OpenMap Local comes as shapefile (139 MB for `SU`), GML or GeoTIFF; GeoPackage is only offered for the whole of Great Britain (3.5 GB). Responses include MD5 hashes.
- **OS Terrain 50 (tested):** the same API, under `Terrain50`, only offers the whole of Great Britain. The text grid is 162 MB: 2,858 ZIPs of 10 km tiles in one ZIP.
- **Pages:** <https://api.os.uk/downloads/v1/products>, <https://www.ordnancesurvey.co.uk/opendata>

### OpenStreetMap

Measured comparison against the Ordnance Survey open products over the first tile (`SU14SW`):

| Feature          | Ordnance Survey open data | OpenStreetMap                              | Result                                                                                              |
| ---------------- | ------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Public roads     | 65 km                     | 34 km of roads plus 42 km of service roads | Equivalent: 100% mutual match within 15 m, median offset about 1 m                                  |
| Tracks and paths | No such class             | 61 km                                      | 72% of OpenStreetMap track and path length has no Ordnance Survey counterpart                       |
| Buildings        | 1,249 polygons, 29.0 ha   | 1,619 polygons, 30.0 ha                    | Equal completeness (each lacks 2–3% of the other's area); OpenStreetMap separates individual houses |

Notes from the comparison:

- About half the Ordnance Survey network is restricted access roads, which OpenStreetMap records as service roads or tracks, so roads and tracks cannot be taken from different sources without duplicated ways and broken junctions.
- 21% of Ordnance Survey building polygons contain two or more OpenStreetMap buildings (whole terraces merged).
- Neither source gives usable building heights or road widths; OpenStreetMap has surface on about half of road and path length and track grade on about half of track length.
- OpenStreetMap also maps things the Ordnance Survey open products lack on this tile: 116 barrows as polygons, the individual stones, 50.5 km of fences, 4.3 km of hedges, field and meadow polygons of mixed quality (many parcel-sized, some undivided blocks of 50 to 150 ha), and the military boundaries.

Cautions:

- A count-only check across the 23 five-kilometre squares that are at least half core suggests OpenStreetMap buildings are clearly incomplete in three of them; together those three squares hold about 3% of the core's buildings by Ordnance Survey count.
- It contains 9.2 km of proposed road for the A303 tunnel scheme, which must be excluded.
- The first tile is unusually well mapped, so completeness elsewhere is unmeasured.
- Converting its coordinates to British National Grid without OSTN15 (the Ordnance Survey's official coordinate correction grid) was 0.9 m out, silently.

OpenStreetMap is adopted for roads, tracks, paths and buildings (see [Decisions made](plan.md#decisions-made) in the plan).

Its licence, ODbL, has share-alike terms. What the OpenStreetMap Foundation's guidance says:

- Share-alike does not reach other data if, within an area, each feature type comes entirely from OpenStreetMap or entirely from elsewhere.
- It does apply if both are mixed within one feature type, for example filling gaps in Ordnance Survey buildings with OpenStreetMap buildings. Keeping them in separate layers does not avoid this.
- A published result that is intended for extracting the original data is a database, not an image. The guidance does not mention 3D meshes or game tiles; semantic vector tiles look more like a database.

Cursus publishes its world data — the work-layer database, the baked runtime tiles, and the hand-made inputs in `authored/` — under the [Open Database Licence (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/), with its individual contents under the [Database Contents Licence (DbCL) 1.0](https://opendatacommons.org/licenses/dbcl/1-0/), credited to Matt Kane and to every source. Because the whole dataset is under ODbL, sources may be combined within a feature type; in particular, squares where OpenStreetMap is short of buildings can be filled from Ordnance Survey data. Anyone who publishes a database built from the Cursus world data must share it under the same terms and keep the credits, while game code and art are unaffected.

- **Download for the whole area (tested):** the daily extract of England that Geofabrik publishes for bulk download, such as `https://download.geofabrik.de/europe/united-kingdom/england/england-261231.osm.pbf` (1.7 GB), with an MD5 beside it. No key is needed.
  - The dated files never change, and the date is the snapshot. The `-latest` name redirects to the newest. Geofabrik keeps those of about the last week, of the first day of the last few months and of each 1 January, so mirror a snapshot when it is chosen. The file of a day appears soon after midnight on the next.
  - **Licence:** the same as all OpenStreetMap data, ODbL. Geofabrik asks for no credit of its own.
  - **Left out:** user names, user numbers and changeset numbers, which are in personal data that Geofabrik only gives to people with an OpenStreetMap account. Versions and timestamps are there. The pipeline uses none of what is missing.
  - **Edges:** ways and multipolygons that cross a boundary are whole. Other relations, such as long routes, can lack members.
  - **Why not counties (measured):** Wiltshire and Hampshire have extracts of their own (35 and 63 MB), but they are cut along simplified boundaries that do not meet. 795 ha of this area is in neither: a strip by Tidworth in `SU24NW` (639 ha) and `SU24NE` (127 ha), and 29 ha of `SU24SW`. England is the smallest extract that has all of it, and its boundary covers all 45 tiles.
  - **Compared (measured):** all with the extract of 31 December 2026. Over the 42 tiles that the two counties cover, England gives exactly the same 94,083 observations. On the three tiles by Tidworth, it gives exactly the 6,160 that the Overpass snapshot of 1 January 2027 does. Over the 43 tiles that Overpass has, 99,224 of 99,234 are identical. The other ten, all in `SU14NW`, were edited or added in the hours between.
- **Download of a single tile (tested):** through the Overpass API at `https://overpass-api.de/api/interpreter`, for small ad hoc queries only. It refused connections after 43 large queries in a row. Its `/api/status` page says whether it has a slot free. The service can return a partial result with a success status and a `remark`; the pipeline refuses those. Each snapshot is stored under its retrieval date.
- **Pages of the extracts:** <https://download.geofabrik.de/europe/united-kingdom/england.html>, <https://download.geofabrik.de/technical.html>
- **Pages:** <https://osmfoundation.org/wiki/Licence/Community_Guidelines/Collective_Database_Guideline_Guideline>, <https://osmfoundation.org/wiki/Licence/Community_Guidelines/Horizontal_Map_Layers_-_Guideline>, <https://osmfoundation.org/wiki/Licence/Community_Guidelines/Produced_Work_-_Guideline>

## Heritage

### Historic England

Two datasets, from one ArcGIS service at `https://services-eu1.arcgis.com/ZOdPfBS3aqqDYPUQ/arcgis/rest/services`, which needs no key.

- **National Heritage List for England:** points for listed buildings, and outlines for scheduled monuments, registered parks and battlefields, and World Heritage Sites. Each has a name, an entry number and, for some, a grade. It is corrected daily.
- **Aerial Investigation Mapping:** each bank, ditch and other mark of the past that shows in aerial photographs or lidar, with its period, its type and whether it was an earthwork or a cropmark. Pieces of one thing share a record number.
- **Measured across the area:** 3,105 listed entries, 709 scheduled monuments (2,761 ha), 9 parks, one World Heritage Site and no battlefield. The mapping has 3,626 pieces, and covers 31% of the area and 67% of the six tiles built so far. For most of the rest there is only an older survey, drawn by hand, which the service has as pictures.
- **How far to trust it:**
  - A scheduled outline is that of the law. It wraps the earthworks with a margin, can hold many barrows, and can cut across a field system that goes on. What is not scheduled is not therefore unimportant.
  - A listing's point lies on its building: 106 of 116 on the six tiles fall within 2 m of a footprint. It marks one building, even where its name is of several. Walls, tombs and milestones are on the list too, and stand against buildings that are not.
  - A record of the mapping has the periods and types of all that was ever there, in no order that ties one to the other, such as `BRONZE AGE\20TH CENTURY` and `GUNPOST\ROUND BARROW`.
  - The dates on the list are those of decisions, not of when a thing was built.
- **Licence:** OGL, as the service and the catalogue pages of both datasets say. They also point to Historic England's "Open Data Hub Terms and Conditions". **That page could not be read** on 1 January 2027, because the site answers programs with a challenge. Others who use the data quote a longer statement from it, which asks for the date that the data was obtained and for a pointer to Historic England's site for the latest. Someone should read the page in a browser and put its exact words in [ATTRIBUTION.md](../ATTRIBUTION.md).
- **Mirrored by `cursus ingest historic-england`** (tested): each layer whole, for the whole area, about 50 MB in all, under `source/he/<product>/<date>/`. The date is that of retrieval, because the list has no releases. So a snapshot that is lost cannot be fetched again. Parks, battlefields and the World Heritage Site are mirrored, but nothing uses them yet.
- **What is not in it:** the descriptions of listed buildings, which say what each is made of. They are only on the page of each entry. Those pages say that their text is under the OGL, but the site's challenge stopped an attempt to read them in a browser on 1 January 2027, and it was not tried again. Asking Historic England for the text as data is the better way.
- **Pages:** <https://historicengland.org.uk/listing/the-list/data-downloads/>, <https://opendata-historicengland.hub.arcgis.com/>

## Imagery and reference

### Copernicus Sentinel-2

10 m satellite imagery. It is used to find ground that is never green: how wide unsealed tracks are, and where the ground around them is worn bare (see [Worn ground and wide tracks](formats/features.md#worn-ground-and-wide-tracks)). It also tells woods that lose their leaves from those that do not (see [Kinds of tree](formats/features.md#kinds-of-tree)). It is not used for general ground classification, because its pixels are too coarse. An optional, heavily smoothed low-frequency ground tint from the spring mosaics is still to come.

- **Used:** red (`B04`) and near-infrared (`B08`) of the spring quarters (`Q2`) of 2023, 2024 and 2025, which the snapshot `2023-2025-q2` names. Also the winters (`Q1`) and summers (`Q3`) of the same years, which `2023-2025-q1-q3` names.
- **What it can tell (measured on `SU04NW`):** with the greenest of three springs, 59% of the pixels on tracks stand out at a level that 2% of farmland reaches. With all the quarters of 2025 alone, 36% of farmland does. Bare strips are found from about 2 m wide and patches from about 15 to 20 m across. Widths are good to 2 or 3 m.
- **Woods:** those that lose their leaves are much less green in winter than in summer. Of 13 places where the sources disagree that were looked at in photographs, it was right in 9 and wrong in 2, both of them bare trees full of ivy. It says nothing of lone trees, hedges or belts narrower than about 30 m.
- **What it cannot:** it does not tell chalk from gravel, concrete or tarmac.
- **Licence:** free and open, allowing adaptation and redistribution, with the credit "Contains modified Copernicus Sentinel data 2023-2025" for what is used here.
- **Download (Source Cooperative tested):** keyless access routes:
  - Quarterly cloud-free mosaics mirrored at Source Cooperative (<https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/>): cloud-optimised GeoTIFFs in UTM zone 30N (Universal Transverse Mercator, a metric map projection), so they need reprojecting into British National Grid via OSTN15. Tile `30UWB_0_0` alone covers the whole area of interest (the area's easternmost UTM easting is 599,899 m, inside the tile edge at 600,060 m); `30UXB` is not needed. Windowed reads cost about 3.3 MB per 2025–2026 quarter on the first tile (22 MB for 2024 windows), and about 21 MB per quarter for the whole area at 20 m across four bands.
  - **Mirrored by `cursus ingest sentinel-2`:** parts of the files, byte for byte, under `source/copernicus/sentinel2_quarterly_mosaics/<quarter>/30UWB_0_0/<band>/`. `start.bin` is the first 64 KiB, which says where the blocks are. `<row>-<column>.bin` has the blocks of a square of 1,024 by 1,024 pixels, end to end: one range of bytes for each row of blocks. Each square is about 1.5 MB, and the area needs 15 of them for each band of each quarter: about 130 MB for the springs, and 260 MB for the winters and summers. The server answers range requests with the file's `ETag`, so a file that changes half way is noticed.
  - Single dates through the Earth Search catalogue at <https://earth-search.aws.element84.com/v1/search> (pixel reads not tested).
- **Inspected (1 January 2027):** 2024–2026 Source Cooperative quarterly mosaics over the first tile and the whole area. No mosaic seam columns were found (an apparent north–south line near easting 410000 is a straight road). Some fields show ragged compositing artefacts in 2024 and 2025 Q2–Q3, and grey-blue fields appear in Q2 2025; heavy smoothing suppresses these for a low-frequency tint. Applying the tint as a ratio to ground-class colour and rendering it in the 3D client have not been tested yet.
- **Page:** <https://sentinels.copernicus.eu/documents/247904/690755/Sentinel_Data_Legal_Notice>

### Environment Agency Vertical Aerial Photography

Open, but it barely covers the area and does not cover the first tile.

- **Licence, format:** OGL. 20 cm and 25 cm here, in ECW, a proprietary format that needs a conversion step.
- **Coverage (tested, from the index):** at most about 349 of the 1,125 square kilometres, as an upper bound from file footprints.

| Date              | Type                   | Resolution | Footprint                                                         |
| ----------------- | ---------------------- | ---------- | ----------------------------------------------------------------- |
| 13 September 2020 | RGB and near infra-red | 25 cm      | About 130 square kilometres, north and centre, including `SU14NW` |
| 14 January 2014   | Three-band             | 20 cm      | About 198 square kilometres                                       |
| 27 February 2014  | RGB and near infra-red | 20 cm      | About 30 square kilometres                                        |
| 1 May 2012        | RGB and near infra-red | 20 cm      | About 10 square kilometres                                        |
| 10 February 2009  | Three-band             | 20 cm      | About 13 square kilometres                                        |

- The three-band sets are labelled for incident response, meaning flown during flooding, possibly in poor light.
- `SU14SW` has a single sliver from January 2014. Nothing covering Stonehenge was found.
- No other openly licensed aerial imagery at 25 cm or better was found for this area. This rests on searches, not a definitive list.
- **Page:** <https://environment.data.gov.uk/dataset/dae203a8-ba24-4c54-bab0-866b9faadb58>

### Mapillary

Street-level photographs contributed by users, under CC BY-SA. Used in two ways, decided on 1 January 2027:

- **For facts, at any scale.** What a photograph shows (needles or broad leaves, bare in winter, brick or flint, a centre line or none) is recorded with the photograph's date and who looked. Nothing of the image goes into the published world. Another was 104 stretches of road, looked at for hedges, fences and walls: see `pipeline/tests/fixtures/hedge-checks.json`. The first use was 19 places where sources disagreed about trees: see `pipeline/tests/fixtures/spot-checks.json`.
- **As a reference for appearance.** What a road, a verge or a wall looks like here, to aim the invented surfaces at.

No image is kept, copied into the repository or published, and no texture or close reconstruction is taken from one: that would make the result a derivative under the same licence. Mapillary's own detections (traffic signs and other map features) are not used in published data. Its terms of use, read on 1 January 2027, treat them differently from the photographs:

- **Photographs** and other content from its users are under CC BY-SA.
- **Data that Mapillary extracts from the photographs** is its own, offered under a limited licence that cannot be passed on. An application may show it, through the API or the vector tiles, if it displays the Mapillary logo and links to Mapillary. That is not a licence to republish it as open data, under any licence.
- **OpenStreetMap and Overture** are an exception: the terms allow the service and everything in it to be used to contribute to them, and what is contributed is then under their terms.
- Access must be through the published interfaces; data mining or scraping by other means is not allowed. Nothing may be done to unblur or identify people or number plates. Commercial use has further conditions, which do not apply here.

So real signs could reach the published world in two ways: as facts we read from the photographs ourselves, or through OpenStreetMap once they have been mapped there. A viewer could also show Mapillary's detections straight from its tiles, with its logo, without their ever being part of the world data.

- **Access:** a documented API (`https://graph.mapillary.com` for images, searched by area, date and direction; `https://tiles.mapillary.com` for coverage), which needs a client token from Mapillary's developer dashboard. Limits are 10,000 searches a minute for an application. The terms ban unapproved scraping, so photographs are fetched through the API only.
- **Coverage:** the public roads carry photographs, many from winter; military roads and tracks do not. Of 23 places looked for near disputed trees, 16 had photographs within 60 m.

- **Pages:** <https://www.mapillary.com/terms>, <https://www.mapillary.com/osm>

### Stonehenge

The stones are authored features. Each value in `authored/features/stonehenge.geojson` names its source in `evidence`.

- **W. M. Flinders Petrie, _Stonehenge: Plans, Description, and Theories_, 1880.** Out of copyright. Plate I is his survey of 1877, at 1:200. The scan is the British Library's, with no known copyright restrictions. The text is the British Library's machine reading of the book (record 002889646), under CC0. Taken from it: the outlines of 79 stones, the numbers, the states of stones that have not been touched since, which are sarsen and which bluestone, the heights and levels of their tops, and the average sizes of lintels. The plan was put on the National Grid by fitting its uprights to the lidar. Of the outlines, those of Stones 57 and 58 are from John Wood's plan of 1747, which Petrie copied for the two that had fallen.
- **What has moved since 1877.** About 20 stones have been straightened, or put back up, since he surveyed them. The lidar places a single stone to about 0.4 m, which was measured on stones that have never moved. Only Stone 56 and the trilithon 57 and 58 are out by more than that on good evidence, and they were moved to fit it.
- **National LIDAR Programme**, flown 4 April 2021, gives the heights of large fallen stones and the top of Stone 158, and checks the other lintels. It reads single uprights up to a metre too low, as they are narrower than the gaps between its points.
- **Levels.** The lintels of the circle are from 106.52 to 107.23 m above `ODN`. That is the mean of Petrie's levels, with the bench mark on the Heel Stone that he measured from at 101.15 m. The lidar's highest sample on each lintel is from 107.13 to 107.23 m.
- **OpenStreetMap** has 50 outlines of stones and groups of them, which are about 2.5 m from where the lidar sees the stones. They give the features their IDs. Only the four outlying stones (91, 93, 95 and 96) still have its outlines, moved 1.82 m east and 1.65 m south, or 1.00 m and 1.50 m for the Heel Stone and the Slaughter Stone. Within the circle its low stones are another 0.4 m too far south.
- **W. Long, _Stonehenge and its Barrows_, 1876.** Out of copyright. The typical height of a bluestone, for the four upright ones that Petrie gives no height for.
- **E. Barclay, _Stonehenge and its Earth-Works_, 1895.** Out of copyright. The Heel Stone and the Slaughter Stone.
- The dates of restorations are single facts from secondary sources: <https://www.silentearth.net/restorations-at-stonehenge-2/>. What was done to Stones 27, 28, 53, 54 and 60 could not be confirmed.
- **Anthony Johnson, _Stone Plan_, 2008** (CC BY 3.0) is no longer used. It is the only source found for the places of 12 buried stumps, which were taken out with it.

### Historic Ordnance Survey maps, National Library of Scotland

For later period settings. Out of copyright does not mean free of terms: many scans are CC BY with credit to the library, some collections have other terms, and each layer has to be checked. The library intends its georeferenced layers for desktop use; public websites are pointed at a separate keyed service. Tracing locally with credit looks fine. The game must not load tiles from the library's servers. The licence for the six-inch and 25-inch Wiltshire layers was not confirmed.

- **Pages:** <https://maps.nls.uk/copyright.html>, <https://maps.nls.uk/guides/georeferencing/>

### Drones and site photography

- Public drone use over Salisbury Plain Training Area is prohibited by the Ministry of Defence, across the whole air danger area. Drone capture is ruled out.
- English Heritage does not allow flights over Stonehenge, and its terms make visitor photographs for private use only. Check those terms before using photographs of the site for more than private reference.
- **Pages:** <https://insidedio.blog.gov.uk/2020/08/03/eye-in-the-sky-drones-at-salisbury-plain/>, <https://www.english-heritage.org.uk/visit/places/stonehenge/things-to-do/stone-circle-access-visits/stone-circle-access-terms-and-conditions/>

## Not yet verified

- The exact credit that Historic England asks for (noted in [that entry](#historic-england)).
- OpenStreetMap completeness away from the first tile, especially the three squares that look short of buildings.
- Whether any track is missing from both sources.
- The reuse terms of the historic map scans (noted in that entry above).
