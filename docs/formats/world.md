# Published world format, version 1

**Status:** Provisional. Written for phase 2 and due to be frozen in phase 3 alongside the [terrain format](terrain.md) and the [feature model](features.md). Until the freeze this specification can change; the manifest's `version` field identifies which version a world uses.

This document extends [version 0](terrain.md) with three more layers — ground classes, vectors and trees — plus a world-level redirect table for retired feature IDs. Terrain heights, the global lattice, coordinate reference system (`EPSG:27700`), vertical datum (`ODN`), deterministic JSON serialisation and SHA-256 hashing rules are unchanged and are not repeated here.

## Versions and the live site

The deployed viewer reads only manifest version `0` and rejects any other version. Version `1` worlds are therefore published under a new game name (`patch`), leaving `viewer/plain` at version `0`. The client is updated to read both version `0` and version `1` manifests and deployed before any version `1` world is published.

## Published layout

The published layout is unchanged from [version 0](terrain.md#storage-and-published-layout): content-addressed blobs under `blobs/<first two hex characters of the hash>/<sha256><suffix>`, an immutable manifest under `manifests/<game>/<style>/<reconstruction>/<sha256>.json`, and a release pointer at `current/<game>/<style>/<reconstruction>.json`. Publishing writes blobs first, then the manifest, then the pointer.

Blobs carry a suffix per layer:

| Layer          | Blob suffix | Contents                                                                   |
| -------------- | ----------- | -------------------------------------------------------------------------- |
| Heights        | `.u16.br`   | Raw 16-bit height tiles, Brotli-compressed (see [terrain.md](terrain.md)). |
| Ground classes | `.u8.br`    | Raw 8-bit ground class tiles, Brotli-compressed.                           |
| Vectors        | `.json.br`  | Per-chunk vector records as JSON, Brotli-compressed.                       |
| Trees          | `.trees.br` | Per-chunk fixed-size binary tree records, Brotli-compressed.               |

## Ground classes

Ground classes use the terrain's exact lattice, levels (`0` to `8`), tile size (`256` intervals, `257` by `257` samples), `1`-sample apron and tile numbering `(L, x, y)`.

Each tile file holds `259` by `259` unsigned 8-bit integers (`uint8`, `67,081` raw bytes), Brotli-compressed, in the same row order as heights (`south-to-north`, `b` ascending from `-1` to `257`, and west-to-east within each row, `a` ascending from `-1` to `257`).

- The value `0` means no data. A tile is not written when none of its `257` by `257` samples has data; the apron does not count.
- Class codes are stable: one append-only table is shared by every reconstruction, carried in the manifest as a map from code to name.
- Coarser levels are not made by decimation (dropping samples) as heights are, because dropping samples turns a three-metre track into dots. Instead, each coarse sample takes the class that covers most of the area it stands for, with ties broken by a fixed priority, computed on the global lattice so that neighbouring tiles agree.
- Classes therefore need not agree exactly between levels. Anything that asks what the ground is underfoot uses level `0` and the way geometry, not a coarse level.

## Chunks

Vectors and trees are stored per **chunk**. A chunk `(cx, cy)` is a level-`2` tile of the same quadtree: `1,024` m across (`256 * 2^2` m). Its south-west corner lies at easting `originE + cx * 1024`, northing `originN + cy * 1024`.

Coordinates inside a chunk are signed integers in centimetres relative to the chunk's south-west corner. They can be negative or exceed `102,400` cm (`1,024` m) for geometry that extends beyond the chunk.

Records are written in a canonical order so that identical input gives identical bytes: by feature ID then by part for vectors, and by north then east for trees. Empty chunks are omitted from the manifest's chunk index.

## Vectors

Each chunk's vectors are stored in one Brotli-compressed JSON file (`.json.br`), serialised with the same deterministic rules as the manifest (UTF-8, object keys sorted by code point at every depth, no whitespace between tokens, no trailing newline).

JSON for vectors is a phase 2 choice. The plan calls for binary placement records; whether buildings and ways move to binary is decided after the phase 3 stress test, along with chunk size.

### Membership and splitting

- Buildings, sites and blocks appear in every chunk they intersect; the client removes duplicates by feature ID.
- Ways are the exception: each way is cut exactly at chunk edges, with no overlap. Every piece carries the way's feature ID, its part number, and the node identifiers at its ends, so the pieces can be joined again.

### Record types

Every record carries its feature ID, `state`, the version label it came from, and a bounding box (so a client can load colliders by distance without reading the whole chunk). Records are ordered by feature ID, then by part.

| Record type | Fields                                                                                                                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `building`  | Feature ID, footprint, base height, height, how the height was obtained (`measured` or `inferred`), class, name, `state`, version label, bounding box.                                         |
| `way`       | Feature ID, part, centreline with a height at every vertex, node identifiers, class, width, surface, access, one-way, bridge or tunnel, name, reference, `state`, version label, bounding box. |
| `site`      | Feature ID, outline or point, class, name, `state`, version label, bounding box.                                                                                                               |
| `block`     | Placeholder landmark solid: feature ID, footprint, base height, height, confidence, `state`, version label, bounding box.                                                                      |

### Redirect table

A published world also carries, once for the whole world and not per chunk, the **redirect table** of retired feature IDs and what became of them (merged into, split into, or gone; see [features.md](features.md#identity)). Games use it to interpret old saves without silently moving saved state.

## Trees

Each chunk's trees are stored in one binary file (`.trees.br`) of fixed-size `16`-byte little-endian records, Brotli-compressed, with no header. Trees have no persistent identity and carry no IDs. Records are ordered by north, then by east.

| Offset | Size (bytes) | Type        | Unit / values                                                | Meaning                                                   |
| ------ | ------------ | ----------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| `0`    | `4`          | `int32-le`  | centimetres                                                  | Position east relative to the chunk's south-west corner.  |
| `4`    | `4`          | `int32-le`  | centimetres                                                  | Position north relative to the chunk's south-west corner. |
| `8`    | `2`          | `uint16-le` | centimetres (`0`–`65535`, up to `655.35` m)                  | Ground height above `ODN`.                                |
| `10`   | `2`          | `uint16-le` | centimetres (`0`–`65535`, up to `655.35` m)                  | Tree height.                                              |
| `12`   | `2`          | `uint16-le` | centimetres (`0`–`65535`, up to `655.35` m)                  | Crown radius.                                             |
| `14`   | `1`          | `uint8`     | `0` `unknown`, `1` `broadleaved`, `2` `conifer`, `3` `mixed` | Tree type.                                                |
| `15`   | `1`          | `uint8`     | `0`                                                          | Padding (zeroed for deterministic bytes).                 |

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
		"encoding": "uint16-le",
		"scale": 0.005,
		"offset": 0,
		"noData": 65535,
		"rowOrder": "south-to-north",
		"blobSuffix": ".u16.br",
		"tiles": { "0": { "97,19": "<sha256>" } }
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
			"1": "building",
			"2": "tarmac",
			"3": "chalk_track"
		},
		"tiles": { "0": { "97,19": "<sha256>" } }
	},
	"vectors": {
		"chunkLevel": 2,
		"chunkSize": 1024,
		"originE": 385000.5,
		"originN": 135000.5,
		"coordinateUnit": "cm",
		"encoding": "json",
		"blobSuffix": ".json.br",
		"chunks": { "24,4": "<sha256>" }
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
		"chunks": { "24,4": "<sha256>" }
	},
	"redirects": "<sha256>"
}
```

The top-level metadata, `lattice` and `heights` fields are defined in [terrain.md](terrain.md#manifest). Fields added or changed in version `1`:

| Field                    | Value in version 1 | Meaning                                                                                                                      |
| ------------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `version`                | `1`                | Specification version number.                                                                                                |
| `classes.tileIntervals`  | `256`              | Number of sample intervals across one class tile (`257` samples per side before the apron).                                  |
| `classes.apron`          | `1`                | Number of extra samples added to each side of a class tile file.                                                             |
| `classes.levels`         | `9`                | Number of levels of detail (`0` to `8`).                                                                                     |
| `classes.encoding`       | `"uint8"`          | Sample binary encoding (unsigned 8-bit integer).                                                                             |
| `classes.noData`         | `0`                | Sentinel integer value meaning no data.                                                                                      |
| `classes.rowOrder`       | `"south-to-north"` | Order in which rows are written in each tile file (`b` ascending).                                                           |
| `classes.blobSuffix`     | `".u8.br"`         | Filename suffix appended to the blob hash.                                                                                   |
| `classes.table`          | Object             | Append-only mapping from class code (as a string, `"1"` upwards) to class name; codes in the example above are illustrative. |
| `classes.tiles`          | Object             | Maps level (as a string) to an object mapping `"x,y"` to the blob's SHA-256 hex hash.                                        |
| `vectors.chunkLevel`     | `2`                | Quadtree level defining the chunk grid.                                                                                      |
| `vectors.chunkSize`      | `1024`             | Side length of one chunk, in metres.                                                                                         |
| `vectors.originE`        | `385000.5`         | Easting of chunk `(0, 0)`'s south-west corner, in metres.                                                                    |
| `vectors.originN`        | `135000.5`         | Northing of chunk `(0, 0)`'s south-west corner, in metres.                                                                   |
| `vectors.coordinateUnit` | `"cm"`             | Unit of chunk-relative integer coordinates (centimetres).                                                                    |
| `vectors.encoding`       | `"json"`           | Chunk payload encoding.                                                                                                      |
| `vectors.blobSuffix`     | `".json.br"`       | Filename suffix appended to the blob hash.                                                                                   |
| `vectors.chunks`         | Object             | Maps `"cx,cy"` to the chunk blob's SHA-256 hex hash.                                                                         |
| `trees.chunkLevel`       | `2`                | Quadtree level defining the chunk grid.                                                                                      |
| `trees.chunkSize`        | `1024`             | Side length of one chunk, in metres.                                                                                         |
| `trees.originE`          | `385000.5`         | Easting of chunk `(0, 0)`'s south-west corner, in metres.                                                                    |
| `trees.originN`          | `135000.5`         | Northing of chunk `(0, 0)`'s south-west corner, in metres.                                                                   |
| `trees.coordinateUnit`   | `"cm"`             | Unit of chunk-relative integer coordinates (centimetres).                                                                    |
| `trees.encoding`         | `"binary-le"`      | Chunk payload encoding (little-endian fixed-size binary records).                                                            |
| `trees.recordBytes`      | `16`               | Size of each tree record, in bytes.                                                                                          |
| `trees.blobSuffix`       | `".trees.br"`      | Filename suffix appended to the blob hash.                                                                                   |
| `trees.chunks`           | Object             | Maps `"cx,cy"` to the chunk blob's SHA-256 hex hash.                                                                         |
| `redirects`              | SHA-256 hex string | Hash of the world-level redirect table blob (`.json.br`) listing retired feature IDs.                                        |

The manifest is written deterministically following the rules in [terrain.md](terrain.md#manifest). A level with no tiles is omitted from `heights.tiles` and `classes.tiles`. A client must read these values from the manifest rather than assuming them, and must reject a manifest whose `format` or `version` it does not recognise.

## Open questions

To be settled before the format is frozen in phase 3:

- Chunk size (`1,024` m) and whether buildings and ways move from JSON to binary placement records after the phase 3 stress test.
- How dense vegetation behaves under streaming and memory budgets.
- Manifest size with four layers at full extent, and whether the manifest should be split.
- Whether ground classes need a separate representation for narrow linear features at coarse levels.
