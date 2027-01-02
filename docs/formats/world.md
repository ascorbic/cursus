# Published world format, version 1

**Status:** Provisional. Written for phase 2 and due to be frozen in phase 3 alongside the [terrain format](terrain.md) and the [feature model](features.md). Until the freeze this specification can change; the manifest's `version` field identifies which version a world uses.

This document extends [version 0](terrain.md) with three more layers — ground classes, vectors and trees — plus a world-level redirect table for feature IDs that the world no longer has. Terrain heights, the global lattice, coordinate reference system (`EPSG:27700`), vertical datum (`ODN`), deterministic JSON serialisation and hashing rules are unchanged and are not repeated here.

The pipeline writes these formats in `classes.py`, `vectors.py` and `world.py`, and the client reads them in `packages/cursus/src/data/`. A small invented world in `packages/cursus/test/fixtures/synthetic-world` is written by the one and read by the other in their tests.

## Versions and the live site

The deployed viewer reads only manifest version `0` and rejects any other version. Version `1` worlds are therefore published under a new game name (`patch`), leaving `viewer/plain` at version `0`. The client is updated to read both version `0` and version `1` manifests and deployed before any version `1` world is published.

The [older form](terrain.md#the-older-form) of height tiles and hashes exists in version `1` as well as version `0`, and the same order applies: deploy a client that reads the new form before publishing a world in it.

## Published layout

The published layout is unchanged from [version 0](terrain.md#storage-and-published-layout): content-addressed blobs under `blobs/<first two characters of the hash>/<hash><suffix>`, an immutable manifest under `manifests/<game>/<style>/<reconstruction>/<hash>.json`, and a release pointer at `current/<game>/<style>/<reconstruction>.json`. Publishing writes blobs first, then the manifest, then the pointer. In every layer, as for the manifest, the hash is the first `16` hexadecimal characters of the SHA-256 of the file's bytes.

All the layers of a world are in one release, so they always change together. Blobs carry a suffix per layer:

| Layer          | Blob suffix | Contents                                                                                              | `Content-Type`             |
| -------------- | ----------- | ----------------------------------------------------------------------------------------------------- | -------------------------- |
| Heights        | `.u16.br`   | 16-bit height tiles, as differences in byte planes, Brotli-compressed (see [terrain.md](terrain.md)). | `application/octet-stream` |
| Ground classes | `.u8.br`    | Raw 8-bit ground class tiles, Brotli-compressed.                                                      | `application/octet-stream` |
| Vectors        | `.json.br`  | Per-chunk vector records as JSON, Brotli-compressed.                                                  | `application/json`         |
| Trees          | `.trees.br` | Per-chunk fixed-size binary tree records, Brotli-compressed.                                          | `application/octet-stream` |
| Backdrop       | `.u16.br`   | Heights of the [land beyond the area](terrain.md#backdrop), if the world has it.                      | `application/octet-stream` |
| Places         | `.json.br`  | The [names of places](#places), if the world has them, Brotli-compressed.                             | `application/json`         |
| Redirects      | `.json.br`  | The [redirect table](#redirect-table), Brotli-compressed.                                             | `application/json`         |

Every blob is served with `Content-Encoding: br` and is cacheable forever.

In the pipeline's data store the baked files are in `runtime/game=<game>/style=<style>/reconstruction=<name>/`, at `heights/<L>/<x>/<y>.u16.br`, `classes/<L>/<x>/<y>.u8.br`, `vectors/<x>/<y>.json.br`, `trees/<x>/<y>.trees.br`, `backdrop/<edge or land>.u16.br`, `places.json.br` and `redirects.json.br`.

A world covers a set of source tiles. It has their ground, and the features that they [own](features.md#ownership-and-coverage), whole, wherever those reach.

## Ground classes

Ground classes use the terrain's exact lattice, levels (`0` to `8`), tile size (`256` intervals, `257` by `257` samples), `1`-sample apron and tile numbering `(L, x, y)`.

Each tile file holds `259` by `259` unsigned 8-bit integers (`uint8`, `67,081` raw bytes), Brotli-compressed, in the same row order as heights (`south-to-north`, `b` ascending from `-1` to `257`, and west-to-east within each row, `a` ascending from `-1` to `257`).

- The value `0` means no data. A tile is not written when none of its `257` by `257` samples has data; the apron does not count.
- Class codes are stable: one append-only table is shared by every reconstruction, and carried in the manifest as a map from code to name and priority.
- Coarser levels are not made by decimation (dropping samples) as heights are, because dropping samples turns a three-metre track into dots. Instead, each coarse sample takes the class that covers most of the area it stands for, computed on the global lattice so that neighbouring tiles agree. For a level `L` sample at lattice position `(i, j)`, that is the level-`0` samples from `i - 2^(L-1)` up to but not including `i + 2^(L-1)`, and the same for `j`: a square of side `2^L` around it, with its west and south edges and without the others, so that every level-`0` sample counts exactly once. It is always worked out from level `0`, never from the level before. Ties go to the class with the higher priority. Samples without data do not count, unless there is nothing else.
- So a coarse sample can have a class where the height at the same position has no data, and there can be more class tiles than height tiles.
- Classes therefore need not agree exactly between levels. Anything that asks what the ground is underfoot uses level `0` and the way geometry, not a coarse level.

The table so far:

| Code | Name              | Priority | What it is                                                                         |
| ---- | ----------------- | -------- | ---------------------------------------------------------------------------------- |
| `1`  | `building`        | `120`    | Building footprint.                                                                |
| `2`  | `tarmac`          | `110`    | Sealed way in good repair, or of any sort in a world without `worn_tarmac`.        |
| `3`  | `chalk_track`     | `100`    | Unsealed way: chalk, stone, gravel or earth.                                       |
| `4`  | `path`            | `90`     | Trodden footpath.                                                                  |
| `5`  | `water`           | `80`     | Open water, and its bed where a channel is cut: see [water](#water).               |
| `6`  | `woodland`        | `70`     | Floor of a wood.                                                                   |
| `7`  | `chalk_grassland` | `60`     | Lowland calcareous grassland.                                                      |
| `8`  | `arable`          | `50`     | Farmed land whose crop is not one of those below, or is not known.                 |
| `9`  | `grassland`       | `40`     | Permanent pasture, verges and mown grass.                                          |
| `10` | `scrub`           | `30`     | Scrub and heath.                                                                   |
| `11` | `bare_ground`     | `20`     | Bare ground that is not a way.                                                     |
| `12` | `built_up`        | `10`     | Yards, gardens and the rest of a built-up area.                                    |
| `13` | `winter_cereal`   | `58`     | Autumn-sown wheat, barley or oats: green in spring.                                |
| `14` | `spring_cereal`   | `56`     | Spring-sown cereal: bare soil in early spring.                                     |
| `15` | `oilseed_rape`    | `54`     | Oilseed rape: yellow in late spring.                                               |
| `16` | `temporary_grass` | `45`     | Grass sown as a crop.                                                              |
| `17` | `rough_grassland` | `35`     | Unimproved grass, fen and felled woods, with no claim that it is chalk grassland.  |
| `18` | `worn_tarmac`     | `105`    | Sealed way that is cracked and patched. A sort of `tarmac`.                        |
| `19` | `grassy_track`    | `95`     | Unsealed way with grass between the wheels, all across. A sort of `chalk_track`.   |
| `20` | `dark_tarmac`     | `108`    | Sealed way in good repair that is darker than the rest. A sort of `tarmac`.        |
| `21` | `yard_tarmac`     | `18`     | Tarmac beside a building that is no way, such as a car park. A sort of `built_up`. |
| `22` | `yard_concrete`   | `17`     | The same, of concrete. A sort of `built_up`.                                       |
| `23` | `yard_gravel`     | `16`     | The same, of gravel. A sort of `built_up`.                                         |
| `24` | `yard_paving`     | `15`     | The same, of blocks or slabs. A sort of `built_up`.                                |
| `25` | `garden`          | `14`     | The rest of the plot of a home. A sort of `built_up`.                              |
| `26` | `flower_bed`      | `13`     | A bed in a garden. A sort of `built_up`.                                           |
| `27` | `churchyard`      | `12`     | The ground around a church. A sort of `built_up`.                                  |

A class can be a **sort** of an older one. Its entry in the manifest then has the older class as its `name`, and its own name as its `variant`: code `18` is `{ "name": "tarmac", "priority": 105, "variant": "worn_tarmac" }`. So two codes can have one name. A client looks for the `variant` first and then the `name`, and one that knows neither this sort nor the field draws it as tarmac. In the other direction, a world from before there were two grades has all of its sealed ways under code `2`, which a newer client draws as tarmac in good repair.

A client must expect classes that it does not know, as the table grows. What gives each class in the present day is in [features.md](features.md#ground-classes).

## Chunks

Vectors and trees are stored per **chunk**. A chunk `(cx, cy)` is a level-`2` tile of the same quadtree: `1,024` m across (`256 * 2^2` m). Its south-west corner is the position of its first lattice sample: easting `originE + cx * 1024`, northing `originN + cy * 1024`. A chunk includes its west and south edges, so what is exactly on an edge belongs to the chunk to the east or north.

Coordinates inside a chunk are signed integers in centimetres relative to the chunk's south-west corner. They are rounded from the lattice origin, before the corner is taken away, so that a point on an edge is at the same place in both chunks. Ties go to the even integer. Heights, widths and bounds are whole centimetres too, and heights are above the same datum as the terrain. They can be negative or exceed `102,400` cm (`1,024` m) for geometry that extends beyond the chunk.

Records are written in a canonical order so that identical input gives identical bytes: by feature ID then by part for vectors, and by north then east (then ground, height, crown, type and kind) for trees. Empty chunks are omitted from the manifest's chunk index. So are chunks whose south-west corner is not on the lattice: a building that stands over the edge of the area is whole in the chunks inside it, and a way stops at the edge of the outermost chunk.

## Vectors

Each chunk's vectors are stored in one Brotli-compressed JSON file (`.json.br`), serialised with the same deterministic rules as the manifest (UTF-8, object keys sorted by code point at every depth, no whitespace between tokens, no trailing newline).

JSON for vectors is a phase 2 choice. The plan calls for binary placement records; whether buildings and ways move to binary is decided after the phase 3 stress test, along with chunk size.

### Membership and splitting

- Buildings, sites, blocks and decks appear whole in every chunk they intersect; the client removes duplicates by feature ID and part. Only touching a chunk's edge does not count.
- A feature with several polygons has a record for each, numbered by `part`.
- Barriers are cut at chunk edges as ways are.
- Ways are the exception: each way is cut exactly at chunk edges, with no overlap. Every piece carries the way's feature ID and its part number, counted from `0` along the whole way, so the pieces can be joined again.
- A thing is in the one chunk that its point is in. One on an edge is in the chunk to the east or north.
- A stone has a `site` record and a `block` record, with the same feature ID. One that is buried has only the first.

### Record types

A chunk is an object with four lists, all of which are always there: `blocks`, `buildings`, `sites` and `ways`. One that has any [decks](#decks) has a list of them too, `decks`, and one that has any [barriers](#barriers) has `barriers`, one that has any [water](#water) has `waters`, one that has any [wires](#wires) has `wires`, and one that has any [yards](#yards) has `yards`. Every chunk of a world that says what [things](#things) there are has a list of `things`, even if it is empty. Each is ordered by feature ID, then by part. A field that has no value is null, not missing.

Every record other than a thing has:

| Field        | Value                                                                                                                         |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`         | Feature ID.                                                                                                                   |
| `part`       | Which polygon of the feature, or which piece of the way, from `0`.                                                            |
| `class`      | Feature class, such as `way.track`.                                                                                           |
| `name`       | String or null.                                                                                                               |
| `state`      | Such as `intact` or `ruin`.                                                                                                   |
| `version`    | Label of the version that it came from.                                                                                       |
| `confidence` | `surveyed`, `mapped`, `inferred` or `conjectural`.                                                                            |
| `bounds`     | `[west, south, east, north]` of this record, so that a client can load colliders by distance without reading the whole chunk. |

Then, by kind:

| List                     | Field             | Value                                                                                                                                                                                                    |
| ------------------------ | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildings` and `blocks` | `footprint`       | Polygon.                                                                                                                                                                                                 |
|                          | `base`            | Height of the lowest ground under it, above `ODN`.                                                                                                                                                       |
|                          | `height`          | Height of its top above `base`.                                                                                                                                                                          |
|                          | `minHeight`       | Height of its underside above `base`. `0` if it stands on the ground.                                                                                                                                    |
|                          | `heightSource`    | `measured`, `inferred` or `authored`.                                                                                                                                                                    |
| `buildings`              | `roofs`           | List of [roofs](#roofs), the largest part's first. Empty if its roof is not known.                                                                                                                       |
|                          | `type`            | What the source says that it is, in OpenStreetMap's word, such as `house`, `barn` or `silo`. Null if only that it is a building.                                                                         |
|                          | `use`             | What it is used for, in one of the [words for uses](features.md#uses), such as `shop` or `barn`. Null if nothing says.                                                                                   |
|                          | `useSource`       | `seen`, `mapped`, `point`, `land` or null, as `use` is.                                                                                                                                                  |
|                          | `storeys`         | Tenths of a storey, if somebody has said, or null. `15` is one storey and rooms in the roof.                                                                                                             |
|                          | `open`            | Boolean. Whether it is a roof on posts, with no walls.                                                                                                                                                   |
|                          | `wall`            | What its walls are made of, or null if nobody has said.                                                                                                                                                  |
|                          | `wallSource`      | `seen`, `mapped` or null, as `wall` is.                                                                                                                                                                  |
|                          | `wallColour`      | `white`, `cream`, `yellow`, `pink`, `blue` or `green`, or of brick `red`, `brown` or `buff`. Null if nobody has said.                                                                                    |
|                          | `cover`           | What covers its roof, or null.                                                                                                                                                                           |
|                          | `coverSource`     | The same for `cover`.                                                                                                                                                                                    |
|                          | `details`         | Optional. List of what somebody saw on its front, such as `porch`: see below.                                                                                                                            |
|                          | `listing`         | Its entry on the National Heritage List for England, or null if it has none.                                                                                                                             |
| `blocks`                 | `material`        | `sarsen`, `bluestone`, `sandstone`, or null if it is not known.                                                                                                                                          |
|                          | `taper`           | By how much its top is smaller than its footprint, in thousandths. `0` if they are the same size.                                                                                                        |
|                          | `lean`            | `[east, north]`: how far the middle of its top is from the middle of its footprint. `[0, 0]` if it is upright.                                                                                           |
|                          | `slope`           | `[east, north]`: how much its top rises for each metre in each direction, in thousandths of a metre. `[0, 0]` if it is level.                                                                            |
| `sites`                  | `point`           | `[east, north]`, or null if it has an outline.                                                                                                                                                           |
|                          | `outline`         | Polygon, or null if it is a point.                                                                                                                                                                       |
| `ways`                   | `line`            | `[east, north, height]` for each vertex. The height is above `ODN`, or null where there is no terrain.                                                                                                   |
|                          | `nodes`           | For each vertex, the identifier of its node, or null.                                                                                                                                                    |
|                          | `width`           | Width.                                                                                                                                                                                                   |
|                          | `reference`       | Road number, or null.                                                                                                                                                                                    |
|                          | `surface`         | As the source gives it, or null.                                                                                                                                                                         |
|                          | `access`          | As the source gives it, or null.                                                                                                                                                                         |
|                          | `oneWay`          | `no`, `forward` or `backward`, along the way from part `0`.                                                                                                                                              |
|                          | `bridge`          | Boolean.                                                                                                                                                                                                 |
|                          | `tunnel`          | Boolean.                                                                                                                                                                                                 |
|                          | `layer`           | Whole number, `0` for the ground.                                                                                                                                                                        |
|                          | `ground`          | Name of the [ground class](#ground-classes) that the way is made of, such as `worn_tarmac`. A way that is `dark_tarmac` has `tarmac` here.                                                               |
|                          | `highway`         | Type of road or path, as OpenStreetMap's `highway` has it, or null.                                                                                                                                      |
|                          | `lanes`           | How many lanes, both ways together, or null.                                                                                                                                                             |
|                          | `laneMarkings`    | Boolean. `false` if the source says that no lines are painted on it.                                                                                                                                     |
|                          | `sidewalk`        | `no`, `left`, `right` or `both`, along the way from part `0`, or null if the source does not say.                                                                                                        |
|                          | `speedLimit`      | In miles an hour, or null.                                                                                                                                                                               |
|                          | `roundabout`      | Boolean.                                                                                                                                                                                                 |
|                          | `centreLine`      | `broken`, `double` (two solid lines), `hatched` (a strip between two broken lines) or `none`, where the source or someone who looked says what is down the middle, or null.                              |
|                          | `marks`           | What is across an end of the way where it gives way to another, if that is known: an object from the node there to `double` or `single` (broken lines), `kerb` (one laid flush, and no paint) or `none`. |
|                          | `miniRoundabouts` | Nodes on this piece that are mini-roundabouts: a list of identifiers. Left out if there are none.                                                                                                        |
|                          | `redBands`        | Middles of the bands of red surfacing with bars across them on this piece, `[east, north]` each. Left out if there are none.                                                                             |

- Something with a `minHeight` above `0`, such as a lintel, is held up: it is solid only from there to its top, and there is a gap below it. Chunks published before the field was added do not have it, and everything in them stands on the ground, so a client must read it as `0` where it is missing. The other fields mean what they did. A client from before the change draws a lintel as a solid block down to the ground, so deploy a client that reads the field before publishing a world that uses it.
- A `listing` is `{"entry": "1023960", "grade": "II", "name": "Barn at Maddington Farm"}`. The grade is `I`, `II*` or `II`. `name` is what the list calls it, which is also the `name` of the record if no other source has one. Chunks published before the field was added do not have it, and a client reads it as null there. Nothing else is changed by it, so an older client can read a world that has it.
- Chunks published before `material` was added do not have it, and a client reads it as null there. A client must expect materials that it does not know, and draw them as it draws null.
- A block goes from its `footprint`, at its underside, to its top in straight lines. The outline of its top is the footprint made smaller by `taper` about the centroid of its outer ring, and then moved by `lean`. The top is a plane with the given `slope`, and `height` is that of its highest corner; its lowest is always above the underside. So a block with no `taper`, `lean` or `slope` is its footprint raised straight up, which is how blocks published before the fields were added are read: a missing field is `0` or `[0, 0]`. The `bounds` of a block are around both its footprint and its top. A client from before the change draws every block straight up, and nothing else is different. How a client softens a stone's edges is its own affair, within about a decimetre of this shape.
- Ways published before `ground`, `highway`, `lanes`, `laneMarkings`, `sidewalk`, `speedLimit`, `roundabout`, `centreLine` and `marks` were added do not have them. A client reads `laneMarkings` as `true` there, `roundabout` as `false`, `marks` as empty, and the others as null. A mini-roundabout is paint on a flat road, with no kerb or island: a way with `roundabout` can be part of one too, as [features](features.md#what-is-painted) has it. `ground` is what the way itself is made of, and is there for one that leaves no mark on the ground too, such as a tunnel. What is underfoot is still what the class tiles say.
- A building that is `open` has a `minHeight` above `0`, which is the underside of its roof at the eaves. The roof is that thick everywhere, and people can walk beneath it. Where its posts are is not known, and a client sets them out for itself. A client from before the field was added draws walls down to the ground if it has `roofs`.
- `details` is there only if somebody saw something. Its words are `bay_window`, `central_chimney`, `chimney`, `dark_thatch`, `dormers`, `gable_chimney`, `garage`, `gothic_windows`, `half_dormers`, `hood` (over a door), `new_thatch`, `no_chimney`, `plinth` (painted black), `porch`, `quoins`, `rooflights`, `sash_windows` and `solar_panels`, and for how the ends of a thatched roof come down `gabled`, `half_hipped` and `hipped`, in the order of the alphabet. That one is missing does not mean that the building does not have it. A client must expect words that it does not know, and leave them out.
- Chunks published before `use`, `useSource`, `storeys`, `open` and `wallColour` were added do not have them. A client reads `open` as `false` there, and the others as null. It must expect uses and colours that it does not know, and treat them as null.
- Chunks published before `roofs`, `type`, `wall`, `wallSource`, `cover` and `coverSource` were added do not have them. A client reads `roofs` there as an empty list and the others as null, and so sees what it saw before.
- A polygon is `{"outer": [[east, north], ...], "holes": [...]}`. The outer ring runs anticlockwise and the holes clockwise, and the first point is not repeated at the end.
- Only nodes of the [way graph](features.md#the-way-graph) are named in `nodes`: those where a way ends or meets another. That is enough to rebuild the graph, as two ways join only where they have a name in common. Every other vertex is null, and so is a point where the way was cut, unless one of those nodes is exactly there.
- Heights along a way are those of its [smoothed centreline](features.md#way-profiles). The ground beside it can differ, where the cap on smoothing was reached or the way crosses a site, so place things on the terrain and not on these heights.

### Roofs

A building with `roofs` has walls that go up to them from its footprint. Each roof covers one part of the footprint. The parts cover it between them and do not overlap, and most buildings have only one.

| Field       | Value                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `form`      | `flat`, `gabled`, `hipped`, `mono-pitch` or `conical`.                                                                                                             |
| `direction` | Tenths of a degree clockwise from north, from `0` to `3599`: the line of the ridge, or the way up a roof with one slope. `0` if it is flat, when it means nothing. |
| `hips`      | `[start, end]`: whether a hipped roof slopes down to each end of its ridge. `end` is the one that `direction` points to.                                           |
| `eaves`     | Height of its lowest edge above `base`.                                                                                                                            |
| `ridge`     | Height of its highest line above `base`. The same as `eaves` if it is flat.                                                                                        |
| `source`    | `measured` or `inferred`.                                                                                                                                          |
| `outline`   | Ring of the part that it covers, anticlockwise, or null if that is the whole footprint.                                                                            |

- Measure the part along `direction` and across it. A ridge runs along the middle of the part, and the roof falls in a plane from there to `eaves` at the furthest point on either side. A `mono-pitch` rises from `eaves` at one extreme along `direction` to `ridge` at the other.
- A hip is a plane that rises from `eaves` at its end of the part to `ridge` as far in as half the width of the part. If that is further than there is room for, it reaches `ridge` half way along the part where both ends have one, and at the other end where only one has. A roof is as high, everywhere, as the lowest of its planes.
- A `conical` roof rises from `eaves` at every side of its part to `ridge` over the middle of it, by area: one plane for each side, and the roof is as high as the lowest of them. It is for silos and round huts.
- `height` means what it did before there were roofs: the level top of the building as a plain solid. It is near the highest `ridge` but need not equal it. A building with no `roofs` is level at `height`.
- `inferred` roofs are likely shapes and not measurements: see [features.md](features.md#roofs). Overhangs, chimneys, windows and doors are not in the data.
- `wall` is `brick`, `render`, `banded` (brick and flint), `weatherboard`, `metal`, `stone`, `flint` (with stone at the corners), `chequer` (squares of flint and stone), `daub` or `panel` (the cladding of a caravan), and `cover` is `tile` (of no known colour), `red_tile`, `brown_tile`, `grey_tile`, `slate`, `thatch`, `metal` or `felt`. The source is `seen` if somebody looked at the building, or at a photograph of it, and `mapped` if it is a tag on the map. Both are null for nearly every building, and a client then chooses for itself. It must expect words that it does not know, and treat them as null.

A client from before roofs were added ignores them, and draws buildings as it did.

### Decks

A **deck** carries ways over a gap in the ground, such as a bridge over a river. It is a surface of its own, and the ground beneath it is as it was surveyed, apart from the channel of any [water](#water) there. A chunk without decks has no `decks` list, so a world without any has the same bytes as before there were decks, and a client must read a missing list as empty.

Besides the fields that every record has:

| Field          | Value                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `outline`      | Polygon without holes. It goes on along the road for `8` m past each end of the gap, or `1.5` m past the water for a bridge that the survey has no gap under, and stops at the deck's open sides.                        |
| `origin`       | `[i, j]`: position on the global lattice of the south-west sample.                                                                                                                                                       |
| `columns`      | Samples in each row. There are at least two rows and two columns.                                                                                                                                                        |
| `heights`      | A whole number for each sample, rows from south to north and west to east in each. The running total from the first is the height as `heights` in the manifest encodes it, with the same `scale`, `offset` and `noData`. |
| `open`         | `1` for each of the same samples where the ground is lower than the deck, and otherwise `0`.                                                                                                                             |
| `classes`      | Code of the [ground class](#ground-classes) of each of the same samples.                                                                                                                                                 |
| `thickness`    | From the surface down to the underside. It is always a guess.                                                                                                                                                            |
| `carries`      | IDs of the ways on it.                                                                                                                                                                                                   |
| `under`        | IDs of the ways beneath it. It may be empty, as over a river.                                                                                                                                                            |
| `heightSource` | `measured` or `inferred`.                                                                                                                                                                                                |

- A deck is not a feature of its own. Its `id`, `class`, `name`, `state`, `version` and `confidence` are those of one of the ways on it. Its `part` tells it from other decks with the same `id`: it is a whole number, but they do not run in sequence.
- The surface is that of the samples, with cells split from south-west to north-east as in the terrain, and cut to the outline. Past an open side the samples that those cells need go on at the height of the deck. Others outside the outline mean nothing.
- **Where `open` is `0` the deck and level `0` of the terrain are the same surface, with equal encoded heights.** So a cell with no open corner needs no collider, and there is no step between that and the next.
- The part of a deck that lies on the road hides the gap in distant terrain. The gap gets wider there, by `14.5` m at each end at level `4`, as coarse levels have fewer samples. Draw a deck in front of terrain that is at the same height, and always with all of its samples. Coarse levels of height and class tiles take no notice of decks.
- A position can have more than one surface. A client must not let a player move over an outline before the deck is solid, or over a place whose chunk has not loaded, because what is beneath can be far below. When it puts a player somewhere, it has to choose: the highest surface, unless asked for one lower down.
- Under a deck the ground class is that of the way or the water that passes there, and otherwise `bare_ground`. On it, each way has its own class, and what is beside them has the commonest class beside the road at its ends.
- In the [way graph](features.md#the-way-graph) the ways on a deck and those beneath have no node in common, so they do not join.

**Compatibility.** A client from before decks were added ignores the list and shows the gap, and a player who walks into it falls in. So deploy a client that reads `decks` before publishing a world that has any.

Nothing is published of what stands along the sides of a deck. The reference client puts a wall, a barrier or rails there, by the class of the deck and whether a way passes beneath: that is a guess, and no record of the real bridge.

### Barriers

A **barrier** is a hedge, a fence or a wall. Each record is a stretch without a gap in it: gateways, and places where ways go through, have been left open. A chunk without barriers has no `barriers` list, so a world without any has the same bytes as before there were barriers, and a client must read a missing list as empty.

Besides the fields that every record has, with a `class` of `barrier.hedge`, `barrier.fence` or `barrier.wall`:

| Field          | Value                                                                                                           |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| `line`         | `[east, north, ground]` for each vertex, at the middle of it. `ground` is the height of the ground above `ODN`. |
| `heights`      | For each vertex, how high it is above the ground.                                                               |
| `widths`       | For each vertex, how wide it is.                                                                                |
| `heightSource` | `measured` in lidar, `mapped` by the source, `authored`, or `inferred` from what it is.                         |
| `form`         | Of a fence: `wire`, `mesh`, `rails`, `bars`, `boards`, `pickets`, or null if it is not known, as for most.      |
| `material`     | `brick`, `chalk`, `cob`, `concrete`, `flint`, `metal`, `render`, `stone`, `wood`, or null if it is not known.   |
| `kind`         | `garden` for the boundary of a building's [plot](features.md#plots). Otherwise it is missing.                   |

**Around gardens.** A barrier with a `kind` of `garden` is made up, unless its `confidence` is `surveyed`. Its `form` says more: a hedge is of `privet`, `beech`, `laurel`, `conifer` or `mixed`, and a wall can be `banded`, which is brick with bands of flint. There is also a class of `barrier.gate`, whose `line` is two points, from post to post: its `form` is `garden` for a small gate and `field` for one of five bars. Its ID lasts only as long as what it was made from, as with an `inferred` hedge.

- **Confidence** is in the barrier being there. Those on the map are `mapped`, and hedges that only lidar shows are `inferred`: beside roads, about four in five are hedges. There are many more real fences and walls than the world has.
- No two vertices are over `4` m apart, so a straight piece between two is near enough to the ground.
- `part` numbers the pieces of a feature, from `0`. Two with parts that follow on join only if one ends exactly where the next begins, which is where a chunk ends; anywhere else there is a gap between them.
- The IDs of `inferred` hedges do not last: a later world can have others for the same hedges, and the [redirect table](#redirect-table) says nothing of them. Keep nothing against them.
- A tree that stands in a hedge is in the trees layer as well. The hedge's height does not count it.
- A client must accept a class, a `form` and a `material` that it does not know. It can draw a fence of an unknown form as posts and wire.

**Compatibility.** A client from before barriers were added ignores the list. It shows nothing of them, and a player walks through where they are.

How the client in this repository treats them: hedges and walls stop a player. Fences do not, as they can be climbed, and where the gates are is often not known. Gates are [things](#things). In a world that says nothing of things, the client draws one in each gap of `3.6` m between parts of a hedge or fence that follow on, which is what the pipeline left for a mapped gate. It draws low hedges with `heightSource` `measured` up to `0.7` m higher than `heights` says, because lidar flown before there are leaves comes out low.

### Things

A **thing** is a single object that stands at a point: a gate, a stile, a guidepost, a pylon. There are many of them, so a field that goes without saying is missing and not null. A world that has no `things` lists says nothing of them, which is not the same as having none.

| Field          | Value                                                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`           | Feature ID. That of a gate is the one that its opening had before there were things.                                                                                                                                                                                           |
| `class`        | One word, or two joined by an underscore: see below.                                                                                                                                                                                                                           |
| `e`, `n`       | Where it stands. It can be a few metres from where it is mapped: a gate is in the gap that it closes.                                                                                                                                                                          |
| `ground`       | Height of the ground there above `ODN`.                                                                                                                                                                                                                                        |
| `facing`       | Tenths of a degree clockwise from north, from `0` to `3599`. For what is along a line, such as a gate in its barrier or a bollard across its path, it is the direction of that line, and under `1800`. For anything else it is the way that it looks. Missing if nobody knows. |
| `height`       | Above the ground, if it is known.                                                                                                                                                                                                                                              |
| `heightSource` | With `height`: `mapped`, `measured` in lidar, or `inferred` from what it is.                                                                                                                                                                                                   |
| `name`         | If it has one.                                                                                                                                                                                                                                                                 |
| `state`        | If it is not `intact`.                                                                                                                                                                                                                                                         |
| `version`      | If it is not `observed`.                                                                                                                                                                                                                                                       |
| `confidence`   | If it is not `mapped`.                                                                                                                                                                                                                                                         |
| `attrs`        | An object of what only its class has, if there is anything. Lengths are in centimetres.                                                                                                                                                                                        |

Attributes by class, each of which can be missing:

| Classes                                                     | Attribute     | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate`, `kissing_gate`, `stile`, `cattle_grid`, `lift_gate` | `width`       | Of the opening that it closes. Always there.                                                                                                                                                                                                                                                                                                                                                                                                                            |
|                                                             | `gap`         | From one end of its barrier to the other, if that is over `30` cm wider than it is.                                                                                                                                                                                                                                                                                                                                                                                     |
|                                                             | `through`     | The widest way that goes through it: `road`, `track` or `path`.                                                                                                                                                                                                                                                                                                                                                                                                         |
|                                                             | `rise`        | How much higher the ground is at the end that `facing` points to than at the other.                                                                                                                                                                                                                                                                                                                                                                                     |
| `gate`                                                      | `setting`     | `camp` on land that is mapped as the army's, or `home` within `25` m of a building.                                                                                                                                                                                                                                                                                                                                                                                     |
| `bollard`, `cycle_barrier`                                  | `width`       | Of the way that it is on.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `guidepost`                                                 | `fingers`     | `[direction, right]` for each finger: degrees clockwise from north, and `footpath`, `bridleway`, `restricted_byway`, `byway` or null for what right the public has on that way, as for the roads that a `road` one points along.                                                                                                                                                                                                                                        |
| All of these and `board`, `bench`, `picnic_table`           | `material`    | `metal`, `wood`, `concrete`, `stone` or `plastic`, if the map says.                                                                                                                                                                                                                                                                                                                                                                                                     |
|                                                             | `variant`     | What sort it is, if the map says. Of a gate: `wire`, `sliding` or `wicket`. Of a stile: `step`, `squeeze` or `ladder`. Of a lift gate: `double`, or `swing` for one that swings on the level. Of a cycle barrier: `single`, `double`, `triple` or `diagonal`. Of a bollard: `removable` or `rising`. Of a guidepost: `marker` for a waymark with no fingers, or `road` for the signpost of a road junction, which is worked out and not mapped. Of a bench: `backless`. |
| `pylon`, `power_pole`                                       | `carries`     | What sort of line it holds, as [`layout`](#wires) has it, and the one of the highest voltage if there are several. Missing if it holds none that is mapped.                                                                                                                                                                                                                                                                                                             |
|                                                             | `strain`      | `true` if a line ends or turns there, so that its insulators lie along the wires.                                                                                                                                                                                                                                                                                                                                                                                       |
| `power_pole`                                                | `branch`      | Tenths of a degree clockwise from north that a second line goes, if one turns off there. It is held `90` cm below the first.                                                                                                                                                                                                                                                                                                                                            |
|                                                             | `stay`        | Tenths of a degree clockwise from north to the foot of the wire that holds it against the pull of its lines, if it needs one and there is room.                                                                                                                                                                                                                                                                                                                         |
|                                                             | `transformer` | `true` if it has one.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `power_pole`, `mast`, `tower`, `substation_kit`             | `variant`     | Of a pole: `twin` for two side by side. Of a mast or a tower: `lattice`, `lighting` or `water`, if the map says. Of `substation_kit`: `transformer`, or `kiosk` for a small substation in a box of its own.                                                                                                                                                                                                                                                             |

And of those of the ranges:

| Classes                                                     | Attribute       | Value                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hulk`, of a tracked vehicle                                | `variant`       | `large` or `small`, by what the lidar measured. `facing` is the line that it lies along, under `1800`.                                                                                                                                                                                                                                                                               |
| `bunker`                                                    | `variant`       | `pillbox`.                                                                                                                                                                                                                                                                                                                                                                           |
|                                                             | `width`         | How far across it is.                                                                                                                                                                                                                                                                                                                                                                |
| `flagpole`                                                  | `variant`       | `warning` for one that has the red flag of a danger area.                                                                                                                                                                                                                                                                                                                            |
|                                                             | `variantSource` | With `variant`: `inferred`, as it is worked out from where the pole is.                                                                                                                                                                                                                                                                                                              |
| `marker_post`                                               | `material`      | `concrete`, if the map says.                                                                                                                                                                                                                                                                                                                                                         |
|                                                             | `ring`          | Of a post of a timber circle with six rings: from `1` for the outermost.                                                                                                                                                                                                                                                                                                             |

- Only what is mapped is there, and the map is thin in places.
- The `facing` of a pylon or a pole is the way that its line goes, half way between how it comes and how it leaves, and its arms are across that. It can be over `1800`.
- The height of a pylon is `measured` only where the lidar shows one that is likely for its voltage. A lattice is mostly air, so the highest return is often far below its top. Nearly every pole's height is `inferred`.
- A client must accept a class, a `variant` and an attribute that it does not know.

**Compatibility.** A client from before things were added ignores the list. It shows nothing of them, other than a gate in the gaps that happen to be `3.6` m wide.

How the client in this repository treats them: it draws those that it has a form for, and no others. A gate that a way goes through stops nobody, as whoever is on the way can open it, and one that none goes through is shut and does. Kissing gates, stiles and cattle grids stop nobody. Bollards, cycle barriers, posts, boards and seats do, and there is room to walk past them. What a gate is made of, where the map does not say, goes by its `setting` and its width. What is on the face of a board or a sign is only blocks and lines, as nobody has said what the real one says.

### Wires

The **wires** of an overhead line hang between its pylons or poles. A record is some spans of one line, one after the other. Each span is in the chunk that its middle is in, whole, so a wire can reach a few hundred metres out of its chunk. A chunk without any has no `wires` list, and a client must read a missing list as empty. They stop nothing.

| Field        | Value                                                                                                                                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `part` | Feature ID of the line, and the position of the first span along the whole line, from `0`.                                                                                                                                                                |
| `class`      | `wire.bare`, or `wire.cable` for wires that are twisted together in one black cable.                                                                                                                                                                      |
| `layout`     | What sort of line it is: `400` and `132` are on pylons, by their thousands of volts, `33x2` has two circuits on poles, `33` and `11` have three wires and `11x2wire` has two, and `low` is the cable of a village street.                                 |
| `strands`    | `[across, below]` for each wire: how far to the right of the support it is held, going along the line, and how far below `level`. The first of a pylon is its earth wire, `[0, 0]`.                                                                       |
| `string`     | Length of the insulators between that and the wire, which hangs so far below it. Less than `0` where the wire stands on an insulator. An earth wire has none.                                                                                             |
| `bundle`     | How many wires each strand is of, side by side, other than an earth wire.                                                                                                                                                                                 |
| `radius`     | Of a wire, in millimetres.                                                                                                                                                                                                                                |
| `ends`       | `[east, north, level, facing, pulls, rise]` for each support, in order. `level` is above `ODN`, `facing` is as that of a [thing](#things), `pulls` is `1` if the insulators lie along the wires there, and `rise` is how far `level` is above the ground. |
| `sags`       | For each span, how far the middle of a wire is below the straight line between its ends.                                                                                                                                                                  |

`name`, `state`, `version`, `confidence` and `bounds` are as in every record.

- A wire follows the parabola that `sags` gives: at a share `t` of the span it is `4 * sag * t * (1 - t)` below the straight line.
- A span that the map has is left out if a support is missing from it and the wires would not be clear of everything, and where there is no ground under an end of it. So a line can have gaps, and `part` then skips.
- The supports are [things](#things), at the same places. A client can draw them leaning a little if it has the wires meet them.

**Compatibility.** A client from before wires were added ignores the list, and nothing else is different.

### Yards

A **yard** is ground that goes with a building and is no way: a drive, a path, a forecourt, a farmyard, a car park or a bed of flowers. The ground classes have all of them too, in samples of `1` m. The outline is for drawing their edges where they are. A chunk without any has no `yards` list, and a client must read a missing list as empty. Like a building, a yard is whole in every chunk that it is in.

| Field        | Value                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `id`         | Like those of `inferred` hedges, it does not last.                                                     |
| `part`       | Always `0`.                                                                                            |
| `class`      | `yard.tarmac`, `yard.concrete`, `yard.gravel`, `yard.paving` or `yard.bed`.                            |
| `building`   | ID of the building that it goes with, or null.                                                         |
| `source`     | `seen` by somebody, `mapped`, `measured` in lidar, or `inferred`, which is made up.                    |
| `confidence` | `surveyed`, `mapped` or `inferred`, to go with that.                                                   |
| `bounds`     | As for every record.                                                                                   |
| `outline`    | A polygon, as `footprint` is. It can go on beneath a way or beneath another yard, and ways are on top. |

`measured` says that the ground is hard. Whether it is concrete, gravel or paving is then still made up, and only tarmac can be told.

### Water

A **water** record is the surface of a river, a stream or a pond in one chunk. The ground beneath it is its bed, and has the class `water`. A chunk without water has no `waters` list, and a client must read a missing list as empty. The entry for `water` in the manifest's [class table](#ground-classes) has `"surface": true` in a world whose chunks have its water. Without that, the class is all there is, and a client has to colour it as water.

It has only these fields, as water is not a feature:

| Field      | Value                                                                                                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`       | The source's ID for the longest line, or the outline, that it is from. Every chunk that the same water is in has the same one.                                                          |
| `part`     | Always `0`.                                                                                                                                                                             |
| `class`    | `water.` and the source's word for it, such as `water.river`, `water.stream` or `water.pond`.                                                                                           |
| `name`     | Or null.                                                                                                                                                                                |
| `flow`     | `still`, `steady`, or `seasonal` for a winterbourne, which runs in winter and spring and is dry by late summer.                                                                         |
| `bounds`   | As for features.                                                                                                                                                                        |
| `runs`     | `[row, first, count]` for each run of samples side by side: how many rows of the lattice it is north of the chunk's corner, how many columns east the first is, and how many there are. |
| `levels`   | A whole number for each sample, in the order of `runs`. The running total from the first is the height of the surface, as `heights` in the manifest encodes it.                         |
| `depths`   | For each, how deep the water is in centimetres, or `0` for a sample on the bank.                                                                                                        |
| `headings` | For each, which way the water runs, clockwise from north in steps of `2` degrees, as the difference from the one before. Empty if it is still.                                          |

- The samples are those of the lattice, `1` m apart, that are water, and those within `2` samples of them, which are on the bank. Draw a cell where there are all four corners and at least one is water. The ground hides what is under the bank.
- It is level from side to side, and never rises the way that it runs. The bed is at least `0.12` m below it, and the ground on the bank at least `0.06` m above.
- Samples on an edge between chunks are in both. A cell belongs to the chunk of its south-west corner.
- Where a way crosses on a [deck](#decks) the water goes on beneath it. Where it crosses without one there is no water: it is taken to be in a pipe. Where the map has a ford the water goes over the way, `0.1` m deep.
- `depths` are those that the bed was cut to. Where the survey has it deeper, that was kept.
- Nothing is done with `flow` yet. A game set in late summer could leave out what is `seasonal`, and show the bed.

**Compatibility.** A client from before there was water ignores the list, and draws the class on the ground of the channel.

### Redirect table

A published world also carries, once for the whole world and not per chunk, the **redirect table** of the feature IDs that it had once and no longer has, and what became of them (see [features.md](features.md#identity)). Games use it to interpret old saves without silently moving saved state.

The table is that of one reconstruction. It has an ID only if the ledger says that this reconstruction had the feature and lost it, so retiring a modern feature changes nothing in a historic world that never contained it. It covers every source tile, whichever of them the world has.

It is one JSON blob, an object from each such ID to its `fate` (`continues`, `merged`, `split` or `gone`) and a list of the IDs that it went `into`, any of which may be in the table in turn. Following them always comes to an end:

```json
{ "f_0123456789abcdef": { "fate": "merged", "into": ["f_fedcba9876543210"] } }
```

It is always there, and is an empty object when nothing has gone. An ID is never both in the table and in the world. One that is in neither belongs to a place that the world does not cover.

## Places

A world can come with the **names of places**, for a map or a signpost: what has a name and no shape of its own in the chunks. Roads, buildings, sites and rivers have their names in their own records. It is one JSON blob for the whole world, serialised as the manifest is:

```json
{ "places": [{ "kind": "village", "name": "Tilshead", "point": [403288, 147847] }] }
```

| Field   | Value                                                                                                                       |
| ------- | --------------------------------------------------------------------------------------------------------------------------- |
| `kind`  | `city`, `town`, `village`, `suburb`, `hamlet`, `farm`, `camp` (of the army), `locality` (such as a down), `hill` or `wood`. |
| `name`  | As the source has it. Two places can have the same one, and one in several pieces can be there several times.               |
| `point` | Easting and northing in whole metres. A wood's or a camp's is in the middle of its largest part.                            |

- They are ordered by northing, then easting, kind and name.
- **`areas`** is a second list beside `places`, and is missing if it would be empty: land that a map has an outline of. Each has a `kind`, a `name` or null, and `rings`, which are lists of `[easting, northing]` in whole metres that end where they begin. Fill them by the even-odd rule, as holes are among them. The only `kind` is `danger_area`, of the ranges, for every one that touches the world. They are whole, and ordered by their IDs in OpenStreetMap, which are not given.
- **They go on past the edge of the world**: all of them for `3,000` m from the [frame](terrain.md#backdrop), and cities, towns and villages as far as the land of the backdrop goes, `25,000` m.
- A place is not a feature. It has no ID, is not in the redirect table, and nothing should be kept against it.
- A client must accept a `kind` that it does not know.

**Compatibility.** The layer is optional. A world has it only if its reconstruction admits OpenStreetMap, from an extract of all of England. A client must load a world without it, and one that does not know of it ignores the manifest's entry, so it can be published before every client is updated.

## Trees

Each chunk's trees are stored in one binary file (`.trees.br`) of fixed-size `16`-byte little-endian records, Brotli-compressed, with no header. Trees have no persistent identity and carry no IDs. Records are ordered by north, then by east.

| Offset | Size (bytes) | Type        | Unit / values                                                | Meaning                                                   |
| ------ | ------------ | ----------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| `0`    | `4`          | `int32-le`  | centimetres                                                  | Position east relative to the chunk's south-west corner.  |
| `4`    | `4`          | `int32-le`  | centimetres                                                  | Position north relative to the chunk's south-west corner. |
| `8`    | `2`          | `uint16-le` | centimetres (`0`–`65535`, up to `655.35` m)                  | Ground height above `ODN`.                                |
| `10`   | `2`          | `uint16-le` | centimetres (`0`–`65535`, up to `655.35` m)                  | Tree height.                                              |
| `12`   | `2`          | `uint16-le` | centimetres (`0`–`65535`, up to `655.35` m)                  | Crown radius, or `0` if it is not known.                  |
| `14`   | `1`          | `uint8`     | `0` `unknown`, `1` `broadleaved`, `2` `conifer`, `3` `mixed` | Tree type.                                                |
| `15`   | `1`          | `uint8`     | Code in `trees.kinds`, or `0`                                | Kind of tree, or `0` if nothing more is known.            |

### Kinds of tree

What is known of a tree beyond its type is one code, which `trees.kinds` in the manifest explains. Each entry has:

| Field             | Value                                                                      |
| ----------------- | -------------------------------------------------------------------------- |
| `habit`           | `evergreen`, `deciduous` or `mixed`.                                       |
| `habitConfidence` | `surveyed`, `mapped`, `inferred` or `conjectural`.                         |
| `genus`           | A common name in lower case, such as `beech`. Left out if it is not known. |
| `genusConfidence` | As for the habit, and never more certain. Left out if there is no genus.   |

- **The table only grows.** A code means the same in every world, and new ones go at the end. All of it is always there, whichever codes the world uses.
- **Genera:** `alder` (_Alnus_), `ash` (_Fraxinus_), `beech` (_Fagus_), `birch` (_Betula_), `blackthorn` (_Prunus spinosa_), `chestnut` (_Castanea_), `cypress` (_Chamaecyparis_), `douglas_fir` (_Pseudotsuga_), `fir` (_Abies_), `hawthorn` (_Crataegus_), `hazel` (_Corylus_), `hemlock` (_Tsuga_), `holly` (_Ilex_), `hornbeam` (_Carpinus_), `larch` (_Larix_), `maple` (_Acer_, with sycamore), `oak` (_Quercus_), `pine` (_Pinus_), `poplar` (_Populus_), `red_cedar` (_Thuja_), `redwood` (_Sequoia_), `spruce` (_Picea_) and `yew` (_Taxus_). Clients must accept one that they do not know, and can draw it by its habit.
- **The kind and the type can disagree.** The type is what the forest inventory calls the wood, and is often out of date. Go by the kind where there is one.
- **`mixed`** is for a tree of a broadleaved wood that stays green in winter. It could be bare with ivy on it, or an evergreen that the forest inventory missed. It has no genus. Clients must accept a habit that they do not know, and can draw such a tree by its type, as they can these.
- **Only trees in woods have a kind**, and only in a reconstruction that admits what tells it. Any other has no `trees.kinds`, and every tree's code is `0`. So has every world from before there were kinds, when this byte was padding. Clients that do not know of it can ignore it.

## Manifest

A version `1` manifest extends [version 0](terrain.md#manifest) with `classes`, `vectors`, `trees` and `redirects`:

```json
{
	"format": "cursus-world",
	"version": 1,
	"game": "patch",
	"style": "plain",
	"reconstruction": "present",
	"crs": "EPSG:27700",
	"verticalDatum": "ODN",
	"lattice": {
		"originE": 385000.5,
		"originN": 135000.5,
		"spacing": 1,
		"width": 45000,
		"height": 25000
	},
	"heights": {
		"tileIntervals": 256,
		"apron": 1,
		"levels": 9,
		"encoding": "uint16-delta-planes",
		"scale": 0.005,
		"offset": 0,
		"noData": 65535,
		"rowOrder": "south-to-north",
		"blobSuffix": ".u16.br",
		"tiles": { "0": { "97,19": "<hash>" } }
	},
	"classes": {
		"tileIntervals": 256,
		"apron": 1,
		"levels": 9,
		"encoding": "uint8",
		"noData": 0,
		"rowOrder": "south-to-north",
		"blobSuffix": ".u8.br",
		"table": {
			"1": { "name": "building", "priority": 120 },
			"2": { "name": "tarmac", "priority": 110 },
			"3": { "name": "chalk_track", "priority": 100 },
			"18": { "name": "tarmac", "priority": 105, "variant": "worn_tarmac" }
		},
		"tiles": { "0": { "97,19": "<hash>" } }
	},
	"vectors": {
		"chunkLevel": 2,
		"chunkSize": 1024,
		"originE": 385000.5,
		"originN": 135000.5,
		"coordinateUnit": "cm",
		"encoding": "json",
		"blobSuffix": ".json.br",
		"chunks": { "24,4": "<hash>" }
	},
	"trees": {
		"chunkLevel": 2,
		"chunkSize": 1024,
		"originE": 385000.5,
		"originN": 135000.5,
		"coordinateUnit": "cm",
		"encoding": "binary-le",
		"recordBytes": 16,
		"blobSuffix": ".trees.br",
		"kinds": {
			"2": { "habit": "evergreen", "habitConfidence": "inferred" },
			"15": {
				"habit": "deciduous",
				"habitConfidence": "inferred",
				"genus": "beech",
				"genusConfidence": "inferred"
			}
		},
		"chunks": { "24,4": "<hash>" }
	},
	"redirects": { "blobSuffix": ".json.br", "hash": "<hash>" }
}
```

The top-level metadata, `lattice` and `heights` fields are defined in [terrain.md](terrain.md#manifest). Fields added or changed in version `1`:

| Field                    | Value in version 1 | Meaning                                                                                                                                  |
| ------------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `version`                | `1`                | Specification version number.                                                                                                            |
| `classes.tileIntervals`  | `256`              | Number of sample intervals across one class tile (`257` samples per side before the apron).                                              |
| `classes.apron`          | `1`                | Number of extra samples added to each side of a class tile file.                                                                         |
| `classes.levels`         | `9`                | Number of levels of detail (`0` to `8`).                                                                                                 |
| `classes.encoding`       | `"uint8"`          | Sample binary encoding (unsigned 8-bit integer).                                                                                         |
| `classes.noData`         | `0`                | Sentinel integer value meaning no data.                                                                                                  |
| `classes.rowOrder`       | `"south-to-north"` | Order in which rows are written in each tile file (`b` ascending).                                                                       |
| `classes.blobSuffix`     | `".u8.br"`         | Filename suffix appended to the blob hash.                                                                                               |
| `classes.table`          | Object             | Append-only mapping from class code (as a string, `"1"` upwards) to an object with its `name` and `priority`. All of it is always there. |
| `classes.tiles`          | Object             | Maps level (as a string) to an object mapping `"x,y"` to the blob's hash.                                                                |
| `vectors.chunkLevel`     | `2`                | Quadtree level defining the chunk grid.                                                                                                  |
| `vectors.chunkSize`      | `1024`             | Side length of one chunk, in metres.                                                                                                     |
| `vectors.originE`        | `385000.5`         | Easting of chunk `(0, 0)`'s south-west corner, in metres.                                                                                |
| `vectors.originN`        | `135000.5`         | Northing of chunk `(0, 0)`'s south-west corner, in metres.                                                                               |
| `vectors.coordinateUnit` | `"cm"`             | Unit of chunk-relative integer coordinates (centimetres).                                                                                |
| `vectors.encoding`       | `"json"`           | Chunk payload encoding.                                                                                                                  |
| `vectors.blobSuffix`     | `".json.br"`       | Filename suffix appended to the blob hash.                                                                                               |
| `vectors.chunks`         | Object             | Maps `"cx,cy"` to the chunk blob's hash.                                                                                                 |
| `trees.chunkLevel`       | `2`                | Quadtree level defining the chunk grid.                                                                                                  |
| `trees.chunkSize`        | `1024`             | Side length of one chunk, in metres.                                                                                                     |
| `trees.originE`          | `385000.5`         | Easting of chunk `(0, 0)`'s south-west corner, in metres.                                                                                |
| `trees.originN`          | `135000.5`         | Northing of chunk `(0, 0)`'s south-west corner, in metres.                                                                               |
| `trees.coordinateUnit`   | `"cm"`             | Unit of chunk-relative integer coordinates (centimetres).                                                                                |
| `trees.encoding`         | `"binary-le"`      | Chunk payload encoding (little-endian fixed-size binary records).                                                                        |
| `trees.recordBytes`      | `16`               | Size of each tree record, in bytes.                                                                                                      |
| `trees.blobSuffix`       | `".trees.br"`      | Filename suffix appended to the blob hash.                                                                                               |
| `trees.kinds`            | Object, optional   | Append-only mapping from the code of a [kind of tree](#kinds-of-tree) (as a string, `"1"` upwards) to what it means.                     |
| `trees.chunks`           | Object             | Maps `"cx,cy"` to the chunk blob's hash.                                                                                                 |
| `redirects.blobSuffix`   | `".json.br"`       | Filename suffix appended to the blob hash.                                                                                               |
| `redirects.hash`         | String             | Hash of the world-level redirect table blob.                                                                                             |
| `places`                 | Object, optional   | `blobSuffix` and `hash` of the blob of the [names of places](#places).                                                                   |

The manifest is written deterministically following the rules in [terrain.md](terrain.md#manifest). A level with no tiles is omitted from `heights.tiles` and `classes.tiles`. A client must read these values from the manifest rather than assuming them, and must reject a manifest whose `format` or `version` it does not recognise.

## Open questions

To be settled before the format is frozen in phase 3:

- Chunk size (`1,024` m) and whether buildings and ways move from JSON to binary placement records after the phase 3 stress test.
- How dense vegetation behaves under streaming and memory budgets.
- Manifest size with four layers at full extent: about 1.3 MB, or 0.46 MB compressed, by an estimate with `48,000` files. It stays one JSON file unless the real one is much larger.
- Whether ground classes need a separate representation for narrow linear features at coarse levels.
