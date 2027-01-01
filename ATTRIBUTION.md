# Attribution

Cursus is derived from the datasets listed below. Each is used under the licence shown and credited in the publisher's required words. See [docs/sources.md](docs/sources.md) for what each dataset is and how it is used.

## Licence and credit for Cursus itself

The Cursus world data — the work-layer database, the baked runtime tiles, and the hand-made inputs in `authored/` — is © 2027 Matt Kane, published under the [Open Database Licence (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/), with its individual contents under the [Database Contents Licence (DbCL) 1.0](https://opendatacommons.org/licenses/dbcl/1-0/). Code in this repository is MIT licensed; see [LICENSE](LICENSE).

Anyone who publishes a database built from the Cursus world data must share it under the same terms and keep the credits. Game code and art are unaffected.

Games and other works that use the data can use this short credit line:

> Cursus world data © Matt Kane, ODbL 1.0. Contains OpenStreetMap data © OpenStreetMap contributors, and public sector information from the Environment Agency, Ordnance Survey, Natural England, the Rural Payments Agency, the Forestry Commission and Historic England, licensed under the Open Government Licence v3.0.

Link that credit to this file, which carries each publisher's full required statement (the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) allows linking to a list of statements where listing them all is impractical).

## Datasets

Most sources are used under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) (OGL); OpenStreetMap is used under the Open Database Licence (ODbL) 1.0.

### Environment Agency National LIDAR Programme and LIDAR Vegetation Object Model

- **Publisher:** Environment Agency
- **Licence:** Open Government Licence v3.0 (OGL)
- **Pages:** <https://environment.data.gov.uk/dataset/2e8d0733-4f43-48b4-9e51-631c25d1b0a9>, <https://environment.data.gov.uk/dataset/ecae3bef-1e1d-4051-887b-9dc613c928ec>

> © Environment Agency copyright and/or database right 2022. All rights reserved.

### Ordnance Survey OpenData (OS Terrain 50, OS OpenMap Local, OS Open Roads)

July and October 2026 releases.

- **Publisher:** Ordnance Survey
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://www.ordnancesurvey.co.uk/products/product-support#product-support-open-data-support>

> Contains OS data © Crown copyright and database right 2026

The pipeline also carries the Ordnance Survey's OSTN15 correction grid, used to convert coordinates into British National Grid, in the form distributed with the PROJ library:

> © Copyright and database rights Ordnance Survey Limited 2016. All rights reserved.

### Natural England Priority Habitats Inventory (England)

September 2026 version.

- **Publisher:** Natural England
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://environment.data.gov.uk/dataset/92b43165-0dd0-4e69-a712-1e49bb5aa0d0>

> © Natural England copyright. Contains Ordnance Survey data © Crown copyright and database right 2026.

### Natural England Living England 2022-23

- **Publisher:** Natural England
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://environment.data.gov.uk/dataset/042f14b2-3076-420d-b604-9657c0398fae>

> © Natural England 2024. Contains: OS data © Crown copyright and database rights 2023 OS AC0000851168; Natural England Licence No. 2011/052 British Geological Survey © NERC. All rights reserved; © Environment Agency 2023. All rights reserved; © Rural Payments Agency 2022; NERC EDS Environmental Information Data Centre; National Plant Monitoring Scheme and survey data (2015-2023) organised and funded by the UKCEH, BSBI, Plantlife and JNCC, indebted to all volunteers who contribute data to the scheme; Modified Copernicus Sentinel data 2023; © Forestry Commission 2022; Soils Data © Cranfield University (NSRI) and for the Controller of HMSO 2005; © Carlos Bedson & Manchester Metropolitan University 2019; British Geological Survey materials © UKRI 2016; HadUK-Grid data © Met Office 2018; Modified Copernicus Climate Change Service information 2023; © Bluesky International Ltd 2024; Map services and data available from U.S. Geological Survey, National Geospatial Program; © Department for Energy Security and Net Zero; © OpenStreetMap 2024.

### Rural Payments Agency Crop Map of England (CROME) 2025

- **Publisher:** Rural Payments Agency
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://environment.data.gov.uk/dataset/04dc895b-e25d-485d-9b0c-d912a0259da8>

> © Rural Payments Agency copyright and/or database right 2024. All rights reserved.

Note: the year 2024 is the publisher's own wording for the 2025 product.

### Forest Research National Trees Outside Woodland Map, version 2

- **Publisher:** Forest Research
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://environment.data.gov.uk/dataset/bcf02d42-7467-44f2-aa23-43819c9a3526>

> © Forestry Commission copyright. Contains Ordnance Survey data © Crown copyright and database right 2026.

Note: the statement names the Forestry Commission although Forest Research publishes the map.

### Forestry Commission National Forest Inventory England 2025

- **Publisher:** Forestry Commission
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://data-forestry.opendata.arcgis.com/datasets/4687c9a05d75479c882aa6c49cbf932b/about>

> © Forestry Commission copyright. Contains Ordnance Survey data © Crown copyright and database right 2026.

### Forest Research Tree Species Map England

Used for the genera of trees in woods.

- **Publisher:** Forestry Commission (made by Forest Research)
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://environment.data.gov.uk/dataset/0c7a4e86-5fb2-4e13-867b-3d24c332f257>

> © Forestry Commission copyright and/or database right 2024. All rights reserved.

### Historic England: National Heritage List for England

Scheduled monuments and listed buildings, as they were on 1 January 2027: the outlines and names of monuments, and the names, grades and entry numbers of buildings.

- **Publisher:** Historic England
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://historicengland.org.uk/listing/the-list/data-downloads/>

> © Crown Copyright 2026. Contains Ordnance Survey data © Crown copyright and database right 2026. Released under OGL.
>
> Contains Historic England information licensed under the Open Government Licence v3.0. The data was obtained on 1 January 2027.

Note: the first line is the publisher's own, from the data service. The wording in its separate terms page could not be read, and is [still to be confirmed](docs/sources.md#historic-england).

### Historic England: Aerial Investigation Mapping

The outlines, types and periods of earthworks and cropmarks drawn from aerial photographs and lidar, as they were on 1 January 2027.

- **Publisher:** Historic England
- **Licence:** Open Government Licence v3.0 (OGL)
- **Page:** <https://historicengland.org.uk/listing/the-list/data-downloads/>

> © Historic England 2026. Released under OGL.
>
> Contains Historic England information licensed under the Open Government Licence v3.0. The data was obtained on 1 January 2027.

The same note applies.

### OpenStreetMap

Used for roads, tracks, paths, buildings and the stones of Stonehenge.

- **Licence:** [Open Database Licence (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/)
- **Page:** <https://www.openstreetmap.org/copyright>

> [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)

### Books on Stonehenge that are out of copyright

Outlines, sizes, heights and numbers of stones, and which of them are bluestones. No credit is required.

- W. M. Flinders Petrie, _Stonehenge: Plans, Description, and Theories_, 1880. Plate I is from [a scan by the British Library](<https://commons.wikimedia.org/wiki/File:47_of_%27Stonehenge-_plans,_descriptions_and_theories%27_(11135894643).jpg>), which has no known copyright restrictions. The text is from the British Library's [machine-read books](https://huggingface.co/datasets/TheBritishLibrary/blbooks), which are CC0.
- W. Long, _Stonehenge and its Barrows_, 1876
- E. Barclay, _Stonehenge and its Earth-Works_, 1895

### Copernicus Sentinel-2

Widths of tracks, ground worn bare around them, and which woods lose their leaves. Adapted from quarterly mosaics mirrored by Taylor Geospatial Engine at [Source Cooperative](https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics/), which adds no terms of its own.

- **Licence:** Free and open, allowing adaptation and redistribution
- **Page:** <https://sentinels.copernicus.eu/documents/247904/690755/Sentinel_Data_Legal_Notice>

> Contains modified Copernicus Sentinel data 2023-2025
