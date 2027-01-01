# Data source register

Every dataset Cursus uses or has considered, with its licence, what it covers and how to get it. The [plan](plan.md) says how each one is used.

Checked against the publishers' own pages on 1 January 2027. "Tested" means the live service was queried or a file was downloaded that day. Anything else was read from the publisher's page and not exercised. Licence readings are a developer's reading, not legal advice.

The area of interest is British National Grid eastings 385000–430000, northings 135000–160000: 45 tiles of 5 km. The first tile is `SU14SW`, which the Environment Agency's download service calls `SU1040`.

## Summary

| Source                                   | Publisher                    | Licence                     | Status                          |
| ---------------------------------------- | ---------------------------- | --------------------------- | ------------------------------- |
| National LIDAR Programme (per survey)    | Environment Agency           | OGL                         | Used. All 45 tiles, tested.     |
| LIDAR Composite 1 m                      | Environment Agency           | OGL                         | Not used; mixes surveys.        |
| Vegetation Object Model                  | Environment Agency           | OGL                         | Used as a cross-check.          |
| Vertical Aerial Photography              | Environment Agency           | OGL                         | Barely covers the area.         |
| OS Terrain 50, OpenMap Local, Open Roads | Ordnance Survey              | OGL                         | Used.                           |
| Living England 2022-23                   | Natural England              | OGL                         | Used.                           |
| Priority Habitats Inventory              | Natural England              | OGL                         | Used.                           |
| Crop Map of England 2025                 | Rural Payments Agency        | OGL                         | Used for crop type only.        |
| Trees Outside Woodland v2                | Forest Research              | OGL                         | Used as a cross-check.          |
| National Forest Inventory England 2025   | Forestry Commission          | OGL                         | Used for woodland type.         |
| OpenStreetMap                            | OpenStreetMap                | ODbL                        | Candidate; one source per type. |
| Land Cover Map 2025                      | UKCEH                        | Non-commercial, restrictive | Rejected.                       |
| Mapillary                                | Mapillary                    | CC BY-SA (images)           | Reference for facts only.       |
| Historic Ordnance Survey maps            | National Library of Scotland | Varies by layer             | Later; check each layer.        |

OGL is the Open Government Licence, which allows reuse and derived data with attribution. ODbL is the Open Database Licence, which adds share-alike terms.

## Elevation

### Environment Agency National LIDAR Programme

The per-survey products: DTM (digital terrain model, bare earth), first-return DSM (digital surface model, including trees and buildings), last-return DSM, intensity, the Vegetation Object Model, and a classified point cloud.

- **Licence:** OGL. Attribution: "© Environment Agency copyright and/or database right 2022. All rights reserved."
- **Format:** 1 m GeoTIFF in 5 km tiles. Heights are in metres above Ordnance Datum Newlyn. Vertical accuracy is stated as ±15 cm RMSE for the surveys that feed the composite.
- **Coverage (tested):** every product exists for all 45 tiles. This was checked per tile; gaps inside tiles were not checked.
- **Survey dates (tested, from the index):**
  - West: 25 February 2018.
  - North and centre: 10 December 2018 to 9 January 2019, with one block flown 25–29 April 2019, which may have some leaf on.
  - South and east: 4–5 April 2021.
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

A 50 m height grid for Great Britain, used as the backdrop beyond the area of interest. OGL. See the Ordnance Survey section for download.

## Vegetation

### Environment Agency Vegetation Object Model

- **What it is:** a 1 m raster from the National LIDAR Programme where each pixel is canopy height above ground.
- **Caveats:** anything under 2.5 m is excluded, so low scrub and most trimmed hedges are missing. It is fully automated, and the publisher warns that containers, large tents and new buildings can be classified as vegetation, which matters around Larkhill.
- **Licence, coverage, download:** OGL; all 45 tiles (tested); same URL pattern as the lidar with product `national_lidar_programme_vom`.
- **Page:** <https://environment.data.gov.uk/dataset/ecae3bef-1e1d-4051-887b-9dc613c928ec>

### Forest Research National Trees Outside Woodland Map, version 2

- **What it is:** polygons for lone trees, groups of trees and small woodlands, for canopy over 3 m tall and 5 square metres, with mean, minimum, maximum and standard deviation of height. Report dated 26 August 2026. Version 1 (April 2025) is superseded.
- **Caveats:**
  - Version 2 deliberately removes hedgerows, using a national hedgerow map that is not openly published.
  - It drops canopy that looked felled by summer 2023.
  - No species or broadleaf-versus-conifer attribute was seen.
  - It is derived from the same lidar as everything else here, so it is not independent evidence that a tree exists.
- **Licence, download:** OGL; regional ZIPs (`South_West_Trees_Outside_Woodlands_v2.zip`), WMS, WFS.
- **Page:** <https://environment.data.gov.uk/dataset/bcf02d42-7467-44f2-aa23-43819c9a3526>

### Forestry Commission National Forest Inventory England 2025

- **What it is:** woodland of 0.5 hectares and over, classed as conifer, broadleaved, mixed, coppice, shrub, young trees, felled and others. Updated yearly.
- **Caveat:** small woods and lone trees are below its threshold and get no type from it.
- **Licence, download:** OGL; an ArcGIS Open Data portal. Scripted download was not tested.
- **Page:** <https://www.data.gov.uk/dataset/00dff3fe-048e-48ef-b898-541709c43560/national-forest-inventory-england-2025>

## Land cover and land use

### Natural England Living England 2022-23

- **What it is:** broad habitat polygons predicted by machine learning from 10 m satellite imagery, with a minimum mapped area of 300 square metres.
- **Licence:** OGL, with a long mandatory attribution string naming many third parties.
- **Download:** GeoPackage, shapefile, GeoJSON, WMS, WFS, and direct ZIPs.
- **Not checked:** its content over the Plain.
- **Page:** <https://environment.data.gov.uk/dataset/042f14b2-3076-420d-b604-9657c0398fae>

### Natural England Priority Habitats Inventory (England)

- **What it is:** polygons of priority habitats, including lowland calcareous grassland, the key class here. Revised 15 September 2026 and updated twice a year.
- **Licence:** OGL. Some content from Cumbria is CC BY 4.0, which does not affect this area.
- **Not checked:** its content over the Plain.
- **Page:** <https://environment.data.gov.uk/dataset/92b43165-0dd0-4e69-a712-1e49bb5aa0d0>

### Rural Payments Agency Crop Map of England 2025

- **What it is:** about 32 million hexagonal cells for England, each classed as one of 15 or more crops, grassland or non-farmed cover, from satellite radar. Updated annually.
- **Caveat:** cells are roughly 0.4 hectares, so field edges come out jagged. It gives crop type, not field boundaries. No open source of field boundaries has been identified.
- **Licence, download:** OGL; by county (Wiltshire), WMS, WFS.
- **Page:** <https://environment.data.gov.uk/dataset/04dc895b-e25d-485d-9b0c-d912a0259da8>

### UKCEH Land Cover Map 2025: rejected

Free for non-commercial use, but derived products may only be published under a licence that permits non-commercial use only, the data may not be put on any website, and derived datasets must be deleted if the licence ends. That conflicts with publishing Cursus under open terms, and it adds little over Living England and the crop map.

- **Page:** <https://eidc.ac.uk/licences/lcm-raster/plain>

## Roads, buildings and other features

### Ordnance Survey OpenData

OS Terrain 50 (July 2026), OS OpenMap Local (October 2026) and OS Open Roads (October 2026).

- **Licence:** OGL. Attribution: "Contains OS data © Crown copyright and database right (year)".
- **Caveats for OpenMap Local:**
  - Building outlines are generalised and may merge several buildings into one. There is no height attribute.
  - Woodland polygons have no conifer or broadleaf attribute, and small woods are omitted.
- **Coverage:** Great Britain, in 100 km squares. The area of interest needs both `SU` and `ST`.
- **Download (tested):** a keyless API, for example `https://api.os.uk/downloads/v1/products/OpenMapLocal/downloads?area=SU&format=GeoPackage&redirect`. By area, OpenMap Local comes as shapefile (139 MB for `SU`), GML or GeoTIFF; GeoPackage is only offered for the whole of Great Britain (3.5 GB). Responses include MD5 hashes.
- **Pages:** <https://api.os.uk/downloads/v1/products>, <https://www.ordnancesurvey.co.uk/opendata>

### OpenStreetMap

A candidate source for roads, tracks and individual buildings. Its licence, ODbL, has share-alike terms. What the OpenStreetMap Foundation's guidance says:

- Share-alike does not reach other data if, within an area, each feature type comes entirely from OpenStreetMap or entirely from elsewhere.
- It does apply if both are mixed within one feature type, for example filling gaps in Ordnance Survey buildings with OpenStreetMap buildings. Keeping them in separate layers does not avoid this.
- A published result that is intended for extracting the original data is a database, not an image. The guidance does not mention 3D meshes or game tiles; semantic vector tiles look more like a database.

So the rule is one source per feature type, and any layer that comes from OpenStreetMap is published under ODbL.

- **Pages:** <https://osmfoundation.org/wiki/Licence/Community_Guidelines/Collective_Database_Guideline_Guideline>, <https://osmfoundation.org/wiki/Licence/Community_Guidelines/Horizontal_Map_Layers_-_Guideline>, <https://osmfoundation.org/wiki/Licence/Community_Guidelines/Produced_Work_-_Guideline>

## Imagery and reference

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

Street-level photographs contributed by users, under CC BY-SA. Nothing was found that addresses using them as reference for hand-made 3D models. The cautious reading: looking at photographs to learn facts such as storeys and materials is low risk; taking textures or close reconstructions from them would make the result a derivative under the same licence. The terms also ban unapproved scraping. Image coverage of the area was not checked.

- **Pages:** <https://www.mapillary.com/terms>, <https://www.mapillary.com/osm>

### Historic Ordnance Survey maps, National Library of Scotland

For later period settings. Out of copyright does not mean free of terms: many scans are CC BY with credit to the library, some collections have other terms, and each layer has to be checked. The library intends its georeferenced layers for desktop use; public websites are pointed at a separate keyed service. Tracing locally with credit looks fine. The game must not load tiles from the library's servers. The licence for the six-inch and 25-inch Wiltshire layers was not confirmed.

- **Pages:** <https://maps.nls.uk/copyright.html>, <https://maps.nls.uk/guides/georeferencing/>

### Drones and site photography

- Public drone use over Salisbury Plain Training Area is prohibited by the Ministry of Defence, across the whole air danger area. Drone capture is ruled out.
- English Heritage does not allow flights over Stonehenge, and its terms make visitor photographs for private use only. Check those terms before using photographs of the site for more than private reference.
- **Pages:** <https://insidedio.blog.gov.uk/2020/08/03/eye-in-the-sky-drones-at-salisbury-plain/>, <https://www.english-heritage.org.uk/visit/places/stonehenge/things-to-do/stone-circle-access-visits/stone-circle-access-terms-and-conditions/>

## Not yet verified

- Content of Living England and the Priority Habitats Inventory over the Plain.
- Gaps inside lidar tiles.
- Scripted download of the National Forest Inventory.
- How well OpenStreetMap maps tracks and individual buildings in the area, compared with the Ordnance Survey products.
- Any satellite source for ground colour, such as Sentinel-2. None has been checked.
