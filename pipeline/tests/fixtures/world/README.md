# The synthetic world

Invented data for testing the whole pipeline. **None of it is real**: no name, feature or identifier here exists, although the coordinates have to fall inside the area.

It is 400 m by 240 m, across the edge between the source tiles `SU14SW` and `SU14SE` and the edge between two chunks. There are two reconstructions: `present`, and an invented `past` in which the cottage is a ruin, a barn stands that has since gone, the track runs on a different line, and a wood grows that is no longer there.

| Path               | Contents                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source/`          | What the Overpass API would send for each tile. Written by `tests/synthetic.py`, which has the layout in metres: change it there, then run the file again. |
| `authored/`        | Hand-made inputs, laid out like the repository's own `authored/`.                                                                                          |
| `authored-second/` | The authored files that change with the second snapshot. The rest are those of `authored/`.                                                                |

The lidar is not here, because a source raster is 5 km across whatever is in it. `tests/synthetic.py` makes it when the tests run.

## The second snapshot

The first snapshot is dated 2026-12-01, and the second 2026-12-20. `tests/test_second_snapshot.py` builds the world from one and then the other, and follows a saved game through. These are the differences:

| Case                                      | In the source                                                                 | Decision                                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Renumbered                                | The footpath, 9002, is deleted and drawn again as 9102.                       | It keeps its ID.                                                                                     |
| Replaced under the same identifier        | 9010 was the cottage, and is now a hall.                                      | The cottage is `gone` from the present, although the past still has it. The hall is founded on `#2`. |
| Split                                     | The northern half of the road, 9003, is now 9103.                             | `split` into two new IDs.                                                                            |
| Merged                                    | The stone, 9021, is deleted, and the barrow, 9020, is drawn with it inside.   | The stone is `merged` into the barrow, which keeps its ID.                                           |
| Deleted                                   | The wood, 9030.                                                               | `gone`                                                                                               |
| Authored, and later observed              | The barn of the past is there as 9140.                                        | `a_barn` `continues` under the ID of 9140, in the past. Its authored file changes to match.          |
| Moved over a tile boundary by an override | The new footpath is in the wrong place.                                       | None. The override makes the east tile its owner.                                                    |
| Owner outside the patch                   | A bridleway, 9105, runs 10 km to the north, into a tile that is not mirrored. | None. It is left out.                                                                                |

## Changing it

From `pipeline/`:

```sh
uv run python tests/synthetic.py                # the Overpass responses
uv run python tests/bake_client_fixture.py      # the baked copy that the client's tests read
```

New features need a line in the ledger: run `cursus identity append --authored-dir tests/fixtures/world/authored` with a data directory that has the synthetic sources. The second script does that too.

The ledger in `authored-second/` is what `cursus identity review` proposes, plus the decision about the barn. A test checks that.

## Room to grow

The [plan](../../../../docs/plan.md) lists cases that are not here yet: a road over a zone boundary, and overlapping terrain edits.
