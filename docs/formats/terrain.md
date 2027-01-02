# Terrain grid and published format, version 0

**Status:** Provisional. Written in phase 1 for the first tile and due to be frozen in phase 3 after testing at full extent. Until the freeze this specification can change; the manifest's `version` field identifies which version a world uses.

This document defines the terrain height grid, the binary tile format, the baked and published layouts, and the release manifest. It also defines the [backdrop](#backdrop), the land beyond the area that is only for the view. It does not yet cover material classes, placements or vector data.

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

Samples are unsigned 16-bit integers. In a tile file they are ordered row by row:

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
- Files are named by a hash: the first `16` lowercase hexadecimal characters of the SHA-256 of the file's bytes. The [older form](#the-older-form) has all `64`.
- A blob's hash is taken over the compressed bytes of the file. Identical tiles are only shared if the compression is reproducible, so the pipeline fixes its Brotli settings and pins the library version.

### Arrangement of the bytes

`heights.encoding` in the manifest names how the samples are arranged before compression. Worlds are written with `uint16-delta-planes`, which stores each sample as its difference from its neighbours. It loses nothing, and the files are about 45% smaller than with plain samples.

Number the rows and columns of the file from zero, so that `row = b + 1` and `column = a + 1`, and let `v[row][column]` be the encoded sample. All arithmetic is on integers modulo `65536`. To encode:

1. Take the difference from the sample to the west, then the difference of that from the row to the south, and add `128`. Anything outside the file counts as `0`:

   `d[row][column] = v[row][column] - v[row][column - 1] - v[row - 1][column] + v[row - 1][column - 1] + 128`

2. Write the low byte (`d mod 256`) of all `259 * 259 = 67,081` differences, in the order above, then the high byte (`d div 256`) of all of them, in the same order.

The apron and the no-data value `65535` are treated like any other sample. Adding `128` gives small differences of either sign the same high byte.

To decode, with `n = 67,081` and `k = row * 259 + column`:

1. `d[k] = bytes[k] + 256 * bytes[k + n]`
2. Within each row, from west to east, keep a running sum of `d[k] - 128`, starting from `0`.
3. `v[k]` is that sum, plus `v[k - 259]` for every row but the first, modulo `65536`.

For example, a file whose southern row starts `0, 3, 6` and whose next row starts `200, 204, 208` has the differences `128, 131, 131` and `328, 129, 129`. The low bytes of the second row are then `72, 129, 129`, and the high bytes are `1, 0, 0`.

Each tile file holds these `259 * 259 * 2 = 134,162` bytes, Brotli-compressed.

### The older form

The first worlds were published in another form, which is no longer written. It differs in two ways:

- `heights.encoding` is `uint16-le`: the samples themselves, as 16-bit little-endian integers in the same order, Brotli-compressed.
- Hashes, in paths and in the manifest, are the whole `64` characters.

Everything else is the same, including the manifest's `version`. A client must read both encodings, going by `heights.encoding`, and both lengths of hash, which it can use as it finds them. It must reject any other encoding. A client from before the change rejects the new form rather than misreading it, so every client has to be updated before a world that it reads is published in the new form.

## Source tiles

Source lidar is supplied in `5` km tiles, which are `5000` samples across and do not align with runtime tiles (`256` intervals). A level `0` runtime tile can therefore draw on up to four source tiles, and tiles at coarser levels on more: the single level `8` tile spans all of them. Samples whose source tile has not been mirrored are encoded as no data (`65535`).

The survey itself lacks a sample here and there. A gap of up to `2,500` samples is filled as the terrain is observed, each with the mean of the ground up to `2` m from the gap, weighted by inverse square distance, and the task's record lists them in `gaps`. A larger one stays as no data, because its ground would be made up. So inside the area no published tile should have a missing sample, and `cursus check terrain` and `cursus check world` list any gap that has ground all around it, and fail.

## Storage and published layout

In the pipeline's data store, baked height tiles are written at:

```text
runtime/game=<game>/style=<style>/reconstruction=<name>/heights/<L>/<x>/<y>.u16.br
```

When published, files are laid out relative to a base URL as follows:

| Path                                                                            | Contents              | Notes                                                                                                                                                                                    |
| ------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blobs/<first two characters of the hash>/<hash of the file's bytes>.u16.br`    | A tile file           | **Content-addressed** (named by the hash of its own bytes), so identical tiles from different reconstructions are stored once. Served with `Content-Encoding: br` and cacheable forever. |
| `manifests/<game>/<style>/<reconstruction>/<hash of the manifest's bytes>.json` | An immutable manifest | Describes one release for a given game, style and reconstruction.                                                                                                                        |
| `current/<game>/<style>/<reconstruction>.json`                                  | Release pointer       | Contains `{"manifest": "<path of the manifest relative to the base>"}`. The only mutable file; a session loads it once and stays on that manifest.                                       |

Publishing writes blobs first, then the manifest, then the pointer, so nothing is ever referenced before it exists.

A hash is `16` characters (64 bits), which makes the chance that any two of `23,000` files share one about 1 in 70 billion. Before writing anything, publishing compares the full SHA-256 of all the blobs of a release, in every layer, and fails if two that differ have the same shortened hash.

Hashes are there so that files can be cached forever and shared between reconstructions. They are not an integrity check, and a client does not need to compute them.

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
		"encoding": "uint16-delta-planes",
		"scale": 0.005,
		"offset": 0,
		"noData": 65535,
		"rowOrder": "south-to-north",
		"blobSuffix": ".u16.br",
		"tiles": { "0": { "97,19": "<hash>" } }
	}
}
```

| Field                   | Value in version 0               | Meaning                                                                                               |
| ----------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `format`                | `"cursus-world"`                 | Format identifier.                                                                                    |
| `version`               | `0`                              | Specification version number.                                                                         |
| `game`                  | String (for example `"viewer"`)  | Target game name.                                                                                     |
| `style`                 | String (for example `"plain"`)   | Visual style name.                                                                                    |
| `reconstruction`        | String (for example `"present"`) | Reconstruction name.                                                                                  |
| `crs`                   | `"EPSG:27700"`                   | Horizontal coordinate reference system.                                                               |
| `verticalDatum`         | `"ODN"`                          | Vertical datum (Ordnance Datum Newlyn).                                                               |
| `lattice.originE`       | `385000.5`                       | Easting of sample `i = 0`, in metres.                                                                 |
| `lattice.originN`       | `135000.5`                       | Northing of sample `j = 0`, in metres.                                                                |
| `lattice.spacing`       | `1`                              | Level-`0` sample spacing, in metres.                                                                  |
| `lattice.width`         | `45000`                          | Number of samples along the easting axis (`i = 0..44999`).                                            |
| `lattice.height`        | `25000`                          | Number of samples along the northing axis (`j = 0..24999`).                                           |
| `heights.tileIntervals` | `256`                            | Number of sample intervals across one tile (`257` samples per side before the apron).                 |
| `heights.apron`         | `1`                              | Number of extra samples added to each side of a tile file.                                            |
| `heights.levels`        | `9`                              | Number of levels of detail (`0` to `8`).                                                              |
| `heights.encoding`      | `"uint16-delta-planes"`          | How samples are arranged in a tile file: this, or `"uint16-le"` in the [older form](#the-older-form). |
| `heights.scale`         | `0.005`                          | Height step per integer unit, in metres.                                                              |
| `heights.offset`        | `0`                              | Height offset, in metres.                                                                             |
| `heights.noData`        | `65535`                          | Sentinel integer value meaning no data.                                                               |
| `heights.rowOrder`      | `"south-to-north"`               | Order in which rows are written in each tile file (`b` ascending).                                    |
| `heights.blobSuffix`    | `".u16.br"`                      | Filename suffix appended to the blob hash.                                                            |
| `heights.tiles`         | Object                           | Maps level (as a string) to an object mapping `"x,y"` to the blob's hash.                             |

The manifest is written deterministically, so identical input produces an identical manifest and hash: UTF-8, object keys sorted by code point at every depth, no whitespace between tokens, no trailing newline and no timestamps. A level with no tiles is left out of `tiles`.

A client must read these numbers from the manifest rather than assuming them, and must reject a manifest whose `format` or `version` it does not recognise.

The manifest may also have a [`backdrop`](#backdrop) entry.

## Backdrop

A world may come with a **backdrop**: the land around it, coarse and getting coarser with distance, so that the horizon does not end at its edge. It is for the view, and for going a little way past the edge. It has no features, and what it says of the ground is rough.

It is optional, in version `0` and version `1` manifests alike. A client must load a world without one, and a client that does not know of it can ignore the entry, so it can be published before every client is updated.

It goes round the **frame**: the smallest rectangle that holds every source tile the world is built of. That is the whole lattice for a world of the whole area. Otherwise the manifest's `frame` says where it is, as the lattice position of its first sample and the intervals across it:

```json
{ "frame": { "west": 15000, "south": 5000, "width": 14999, "height": 9999 } }
```

If there is no `frame`, it is the whole lattice, as in worlds from before there was one. A client from then takes it to be the whole lattice always, and fails to load the backdrop of any other, so deploy one that reads `frame` first. If the source tiles do not fill their frame, there is no land where one is missing.

### Where its heights are

In the following, `W` and `H` are the sides of the frame in metres (`44999` and `24999` for the whole lattice), and positions are in metres from its first sample.

The heights are in rows that go round the frame. The row at **offset** `d` follows a rectangle that is `d` metres outside the edge on all four sides, or inside it if `d` is negative. Each row has the four sides in this order, one after the other, and each side has both of its corners:

| Side  | Runs           | Length `S` | Position of the height at stop `t` |
| ----- | -------------- | ---------- | ---------------------------------- |
| South | West to east   | `W`        | `(t + d * (2 * t / W - 1), -d)`    |
| North | West to east   | `W`        | `(t + d * (2 * t / W - 1), H + d)` |
| West  | South to north | `H`        | `(-d, t + d * (2 * t / H - 1))`    |
| East  | South to north | `H`        | `(W + d, t + d * (2 * t / H - 1))` |

The stops of a side are `t = min(k * s, S)` for `k = 0..ceil(S / s)`, where `s` is the `spacing` of the file. So they are `s` metres apart at the edge, except for the last two, and spread out as the rows get longer.

There are two files:

- **`edge`** has one row, at offset `0`, with a stop every `8` m. These are the published heights of the terrain at those samples, exactly. Where it has no data they are filled in.
- **`land`** has a row for each number in `rows`, innermost first, with a stop every `64` m. `64` is a multiple of `8`, so each of its stops is also a stop of the edge.
  - Rows with a **positive** offset are the land outside, `50` m apart at first and then further apart, up to `25,000` m. Its heights are those of OS Terrain 50, which it is made from, except that within `600` m of the edge they are shifted to meet the terrain. The terrain is never changed to meet them.
  - Rows with an offset of **zero or less** are the **floor**: a surface just under the terrain, from `256` m inside up to the edge. It is at least `0.5` m below the terrain at every level of detail.

### How to draw it

Join each row to the next, and the floor's last row, at offset `0`, straight up to the `edge` row above it. Join the `edge` row in turn to the first row outside. The result is one sheet that passes under the edge of the terrain, up it, and away.

At levels `0` to `3` the terrain has a sample at every stop of the edge but the last of a side, and so meets it exactly there. The sheet hides what is left:

- Between stops, and at coarser levels, the terrain's edge can be lower than the backdrop's. The upright part is behind that chink.
- Level `L` has no samples beyond the last multiple of `2^L`, so on the north and east sides coarse levels stop short of the edge, by up to `199` m at level `8`. The floor shows there.

The land has no end of its own: a client has to fade it into the sky before the last row.

### What is on it

Two more entries say what is on the land, for a world made from a map that reaches that far. A client must draw a backdrop without them, as it did before there were any.

**`ground`** has two grids of [ground classes](world.md#ground-classes), with the codes of the world's own table:

- **`near`** has a sample every `10` m, as far as `3,000` m from the frame.
- **`far`** has one every `80` m, as far as the land goes.

Each file is a byte for each sample, rows from south to north and west to east in each, Brotli-compressed. Sample `(a, b)` is at `(start + a * spacing, start + b * spacing)` from the frame's first sample, and stands for the square around it. `0` is for what is over `100` m inside the frame. The classes go on a little way inside so that colours can be blended across the edge.

Woods, water, towns and military land are where OpenStreetMap has them. **Fields are invented.** The map has little of what is grown, so fields are laid out by a fixed rule from their position, with the mixture of crops and grass that the first six tiles have. Within `120` to `520` m of the edge a field has what the world has at the nearest place on the edge, so that one that the edge cuts through goes on.

**`lines`** has the roads, railways and rivers that go on over the land. Its file is JSON: `{"lines": [{"ground": 20, "width": 730, "points": [...]}]}`. `ground` is the code of the class that it is made of, and `width` is in centimetres. `points` are eastings and northings in turn, in tenths of a metre from the frame's first sample: the first two are a position, and each pair after that is the step from the one before. Lines start exactly at the edge. Those that go far are in several pieces, with less detail further out. Trunk, primary and secondary roads and railways go as far as the land does, rivers `12,000` m, and minor roads `5,000` m.

### Files and manifest entry

Both files hold unsigned 16-bit integers arranged as [`uint16-delta-planes`](#arrangement-of-the-bytes), with the number of columns and rows that follows from the above in place of `259` by `259`, and then Brotli-compressed. Heights are `offset + value * scale`. There is no no-data value. They are published as blobs like any other.

```json
{
	"backdrop": {
		"encoding": "uint16-delta-planes",
		"blobSuffix": ".u16.br",
		"edge": { "spacing": 8, "scale": 0.005, "offset": 0, "hash": "<hash>" },
		"land": {
			"spacing": 64,
			"scale": 0.1,
			"offset": -50,
			"rows": [-256, -192, -128, -64, 0, 50, 100, 25000],
			"hash": "<hash>"
		},
		"ground": {
			"encoding": "uint8",
			"blobSuffix": ".u8.br",
			"near": { "spacing": 10, "start": -3000, "columns": 2100, "rows": 1600, "hash": "<hash>" },
			"far": { "spacing": 80, "start": -24960, "columns": 812, "rows": 749, "hash": "<hash>" }
		},
		"lines": { "blobSuffix": ".json.br", "hash": "<hash>" }
	}
}
```

(`rows` is shortened here: there are 85.) OS Terrain 50 is given to the nearest `0.1` m, which is why the land has a coarser step than the edge. Its `offset` allows for tidal flats, which are below zero.

A client must reject an `encoding` that it does not know, and `rows` that do not rise, have no `0`, or have nothing after it. In the pipeline's data store the files are in `backdrop/`, beside `heights/`.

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
- the backdrop's edge equals the published samples all the way round the frame, for a world of the whole area and for one of a few tiles, and its floor is below every level

## Open questions

To be settled before the format is frozen in phase 3:

- whether decimation aliases visibly at coarse levels
- whether `256` intervals is the right tile size for streaming
- how missing source data inside a tile should be filled
- whether a coarser height step is good enough: on the 616 tiles of the first tile, a step of 1 cm would compress about 5.5 times and 2 cm about 7.3 times, against 4.4 times for 5 mm, or roughly 0.67 GB and 0.50 GB for the whole area against 0.84 GB. It needs a visual check for stair-stepping in the lighting on flat ground
- whether a height a fraction of a millimetre below zero should round to zero instead of being an error

Settled since the first draft, by measurements on the 616 tiles of the first tile:

- **Samples are transformed before compression**, as [`uint16-delta-planes`](#arrangement-of-the-bytes). Tiles compress 4.4 times, against 2.4 times for plain samples, so the whole area should take about 0.84 GB instead of 1.53 GB. Undoing it takes a client about 0.1 ms a tile. The best of the cleverer predictors that were tried saved 3% more, for five times that cost.
- **The manifest stays one JSON file.** With `16`-character hashes it is about 0.62 MB for the whole area's `23,056` height tiles, or 0.22 MB compressed, against 1.73 MB with `64`. Splitting it, or a binary index, would save too little to be worth the machinery.
