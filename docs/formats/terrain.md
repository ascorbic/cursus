# Terrain grid and published format, version 0

**Status:** Provisional. Written in phase 1 for the first tile and due to be frozen in phase 3 after testing at full extent. Until the freeze this specification can change; the manifest's `version` field identifies which version a world uses.

This document defines the terrain height grid, the binary tile format, the baked and published layouts, and the release manifest. It does not yet cover material classes, placements or vector data.

## Coordinates and lattice

All horizontal coordinates are in British National Grid (`EPSG:27700`), in metres. Heights are metres above Ordnance Datum Newlyn (`ODN`), matching the source lidar.

The area of interest is covered by a single global **lattice** (a regular grid of sample positions). Sample `(i, j)` lies at:

- easting `385000.5 + i`, for `i = 0..44999`
- northing `135000.5 + j`, for `j = 0..24999`

These positions are the centres of the source rasters' `1` m cells, so heights are taken directly from the source without resampling. Note that `j` increases northwards, whereas source raster rows run north to south.

## Levels of detail

The grid has `9` levels, numbered `0` to `8`. Level `L` contains the lattice samples whose `i` and `j` are both multiples of `2^L`, giving a spacing of `2^L` metres: level `0` is `1` m and level `8` is `256` m.

A level-`L` height is the level-`0` height at that sample, unchanged. This is **decimation** (making coarser levels by dropping samples rather than averaging them). Because samples are never averaged, a coarse tile and a fine tile agree exactly wherever they share a sample position, allowing a fine tile's edge to be matched exactly to a coarser neighbour. The cost, to be measured, is that decimation can alias fine detail at coarse levels.

## Tiles and apron

Tile `(L, x, y)` holds the samples:

- `i = (x * 256 + a) * 2^L`
- `j = (y * 256 + b) * 2^L`

for `a, b = 0..256`. Each tile therefore contains `257` by `257` samples covering `256` intervals, and shares its edge rows and columns with its neighbours.

Level `8` is the single tile `(8, 0, 0)`, a `65,536` m square that contains the whole lattice. Tile coordinates `x` and `y` are never negative. A tile is not written when none of its `257` by `257` samples has data; the apron does not count.

Each tile file also carries an **apron** (an extra border of samples around a tile's edges) of `1` sample on every side, extending the sample range to `a, b = -1..257` and giving `259` by `259` samples in the file. With the apron present, a client can compute a surface normal at every vertex of the tile by central differences, and two tiles that share a vertex compute it from the same samples, avoiding lighting seams at tile edges.

## Encoding and tile files

Samples are stored as unsigned 16-bit little-endian integers (`uint16-le`), written row by row:

- rows run from south to north (`b` ascending, `-1` to `257`)
- each row runs from west to east (`a` ascending, `-1` to `257`)

Heights are quantised as:

- `value = round(height / 0.005)` (with `height` in metres)
- `height = value * 0.005`

This gives a vertical step of `5` mm (`0.005` m) and a range up to `327.67` m. The value `65535` means no data (outside the area of interest, or missing). A height that would encode at or above `65535` is an error at bake time.

The exact rules, so that two implementations produce the same bytes:

- Decoding is `height = offset + value * scale`. In version `0`, `offset` is `0` and `scale` is `0.005`.
- Encoding divides the height by `scale` in 64-bit floating point and rounds to the nearest integer, with ties going to the even integer.
- Numbers in the manifest are written in their shortest form that reads back exactly, such as `0.005` and `385000.5`.
- The pointer file follows the manifest's serialisation rules.
- A negative height cannot be encoded and is an error at bake time, like one that is too high.
- Hashes are SHA-256, written as `64` lowercase hexadecimal characters.
- A blob's hash is taken over the compressed bytes of the file. Identical tiles are only shared if the compression is reproducible, so the pipeline fixes its Brotli settings and pins the library version.

Each tile file holds the `259 * 259 * 2 = 134,162` raw bytes, Brotli-compressed.

## Source tiles

Source lidar is supplied in `5` km tiles, which are `5000` samples across and do not align with runtime tiles (`256` intervals). A level `0` runtime tile can therefore draw on up to four source tiles, and tiles at coarser levels on more: the single level `8` tile spans all of them. Samples whose source tile has not been mirrored are encoded as no data (`65535`).

## Storage and published layout

In the pipeline's data store, baked height tiles are written at:

```text
runtime/game=<game>/style=<style>/reconstruction=<name>/heights/<L>/<x>/<y>.u16.br
```

When published, files are laid out relative to a base URL as follows:

| Path                                                                                       | Contents              | Notes                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blobs/<first two hex characters of the hash>/<sha256 of the file's bytes, in hex>.u16.br` | A tile file           | **Content-addressed** (named by the hash of its own bytes), so identical tiles from different reconstructions are stored once. Served with `Content-Encoding: br` and cacheable forever. |
| `manifests/<game>/<style>/<reconstruction>/<sha256 of the manifest's bytes>.json`          | An immutable manifest | Describes one release for a given game, style and reconstruction.                                                                                                                        |
| `current/<game>/<style>/<reconstruction>.json`                                             | Release pointer       | Contains `{"manifest": "<path of the manifest relative to the base>"}`. The only mutable file; a session loads it once and stays on that manifest.                                       |

Publishing writes blobs first, then the manifest, then the pointer, so nothing is ever referenced before it exists.

## Manifest

A version `0` manifest has the following structure:

```json
{
	"format": "cursus-world",
	"version": 0,
	"game": "viewer",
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
	}
}
```

| Field                   | Value in version 0               | Meaning                                                                               |
| ----------------------- | -------------------------------- | ------------------------------------------------------------------------------------- |
| `format`                | `"cursus-world"`                 | Format identifier.                                                                    |
| `version`               | `0`                              | Specification version number.                                                         |
| `game`                  | String (for example `"viewer"`)  | Target game name.                                                                     |
| `style`                 | String (for example `"plain"`)   | Visual style name.                                                                    |
| `reconstruction`        | String (for example `"present"`) | Reconstruction name.                                                                  |
| `crs`                   | `"EPSG:27700"`                   | Horizontal coordinate reference system.                                               |
| `verticalDatum`         | `"ODN"`                          | Vertical datum (Ordnance Datum Newlyn).                                               |
| `lattice.originE`       | `385000.5`                       | Easting of sample `i = 0`, in metres.                                                 |
| `lattice.originN`       | `135000.5`                       | Northing of sample `j = 0`, in metres.                                                |
| `lattice.spacing`       | `1`                              | Level-`0` sample spacing, in metres.                                                  |
| `lattice.width`         | `45000`                          | Number of samples along the easting axis (`i = 0..44999`).                            |
| `lattice.height`        | `25000`                          | Number of samples along the northing axis (`j = 0..24999`).                           |
| `heights.tileIntervals` | `256`                            | Number of sample intervals across one tile (`257` samples per side before the apron). |
| `heights.apron`         | `1`                              | Number of extra samples added to each side of a tile file.                            |
| `heights.levels`        | `9`                              | Number of levels of detail (`0` to `8`).                                              |
| `heights.encoding`      | `"uint16-le"`                    | Sample binary encoding (unsigned 16-bit little-endian integer).                       |
| `heights.scale`         | `0.005`                          | Height step per integer unit, in metres.                                              |
| `heights.offset`        | `0`                              | Height offset, in metres.                                                             |
| `heights.noData`        | `65535`                          | Sentinel integer value meaning no data.                                               |
| `heights.rowOrder`      | `"south-to-north"`               | Order in which rows are written in each tile file (`b` ascending).                    |
| `heights.blobSuffix`    | `".u16.br"`                      | Filename suffix appended to the blob hash.                                            |
| `heights.tiles`         | Object                           | Maps level (as a string) to an object mapping `"x,y"` to the blob's SHA-256 hex hash. |

The manifest is written deterministically, so identical input produces an identical manifest and hash: UTF-8, object keys sorted by code point at every depth, no whitespace between tokens, no trailing newline and no timestamps. A level with no tiles is left out of `tiles`.

A client must read these numbers from the manifest rather than assuming them, and must reject a manifest whose `format` or `version` it does not recognise.

## Worked example

The first tile is Ordnance Survey square `SU14SW`: eastings `410000`–`415000`, northings `140000`–`145000`. Its samples occupy lattice indices `i = 25000..29999` and `j = 5000..9999`.

Dividing those bounds by `256` gives the level-`0` tiles that touch it:

- `25000 / 256 = 97.66` and `29999 / 256 = 117.18`, so `x = 97..117`
- `5000 / 256 = 19.53` and `9999 / 256 = 39.06`, so `y = 19..39`

Tile `(0, 97, 19)` covers `i = 24832..25088` and `j = 4864..5120`. Most of it lies west and south of `SU14SW`, so those samples are encoded as no data (`65535`) until the neighbouring source tiles are mirrored.

Within tile `(0, 97, 19)`, sample `a = 168`, `b = 136` maps to:

- lattice `(25000, 5000)` (`97 * 256 + 168 = 25000`, `19 * 256 + 136 = 5000`)
- easting `410000.5`, northing `140000.5` (the south-west sample of `SU14SW`)
- row `137` and column `169` in the tile file, counting from zero (shifted by `1` in each axis because of the apron at `a = -1` and `b = -1`)

## Boundary tests

The format comes with automated tests checking that:

- neighbouring tiles agree exactly along shared edges
- tiles agree at corners where four tiles meet
- levels agree: every level `L + 1` sample equals the level `L` sample at the same lattice position
- each tile's apron equals the neighbouring tiles' interior samples

## Open questions

To be settled before the format is frozen in phase 3:

- whether decimation aliases visibly at coarse levels
- whether `256` intervals is the right tile size for streaming
- how the manifest's tile index scales to the whole area (about `23,000` tiles) and whether it should be split
- how missing source data inside a tile should be filled
- whether to transform the samples before compression: raw heights compress only about 2.1 times for a full tile, and on a sample of 42 tiles storing the differences along each row reached about 3 times
- whether a height a fraction of a millimetre below zero should round to zero instead of being an error
