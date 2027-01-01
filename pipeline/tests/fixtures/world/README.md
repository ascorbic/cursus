# The synthetic world

Invented data for testing the whole pipeline. **None of it is real**: no name, feature or identifier here exists, although the coordinates have to fall inside the area.

It is 400 m by 240 m, across the edge between the source tiles `SU14SW` and `SU14SE` and the edge between two chunks. There are two reconstructions: `present`, and an invented `past` in which the cottage is a ruin, a barn stands that has since gone, the track runs on a different line, and a wood grows that is no longer there.

| Path        | Contents                                                                                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source/`   | What the Overpass API would send for each tile. Written by `tests/synthetic.py`, which has the layout in metres: change it there, then run the file again. |
| `authored/` | Hand-made inputs, laid out like the repository's own `authored/`.                                                                                          |

The lidar is not here, because a source raster is 5 km across whatever is in it. `tests/synthetic.py` makes it when the tests run.

## Changing it

From `pipeline/`:

```sh
uv run python tests/synthetic.py                # the Overpass responses
uv run python tests/bake_client_fixture.py      # the baked copy that the client's tests read
```

New features need a line in the ledger: run `cursus identity append --authored-dir tests/fixtures/world/authored` with a data directory that has the synthetic sources. The second script does that too.

## Room to grow

The [plan](../../../../docs/plan.md) lists cases that are not here yet. A second snapshot goes beside the first, under another date in `source/osm/overpass/features-v1/`, and a test pins it in a copy of `authored/sources.json`. Waiting for it: an element renumbered, replaced under the same identifier, split, merged or deleted. Also to come: a road over a zone boundary, overlapping terrain edits, an authored feature that is later observed, and an override that moves a feature to another tile.
