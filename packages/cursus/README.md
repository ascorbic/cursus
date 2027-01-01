# @ascorbic/cursus

Streaming world client for [Cursus](https://github.com/ascorbic/cursus), an open-data model of Salisbury Plain. It streams, draws and collides with the [published terrain format](../../docs/formats/terrain.md) and the other layers of the [published world format](../../docs/formats/world.md): ground classes, buildings, stones and trees. See the [plan](../../docs/plan.md) for what is still to come.

| Entry point                  | Contents                                                                                                         | Needs     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------- |
| `@ascorbic/cursus/data`      | Loading manifests (versions 0 and 1), tiles and chunks, lattice arithmetic, height queries. Also the main entry. | Nothing   |
| `@ascorbic/cursus/streaming` | Requesting, decoding and evicting tiles and chunks; finding what is pointed at                                   | A browser |
| `@ascorbic/cursus/rendering` | Terrain with levels of detail, buildings, stones and trees                                                       | three.js  |
| `@ascorbic/cursus/physics`   | A player who walks on the ground, around what stands on it                                                       | Rapier    |
| `@ascorbic/cursus/worker`    | The web worker started by `WorkerJobRunner`                                                                      | A browser |

```ts
import { loadWorld } from "@ascorbic/cursus/data";
import { Walker } from "@ascorbic/cursus/physics";
import { TerrainRenderer } from "@ascorbic/cursus/rendering";
import { TileStreamer, WorkerJobRunner } from "@ascorbic/cursus/streaming";

const world = await loadWorld("https://example.com/current/viewer/plain/present.json");
const jobs = new WorkerJobRunner();
const streamer = new TileStreamer({ world, jobs });
const terrain = new TerrainRenderer({ streamer, jobs });
const walker = await Walker.create({ streamer }, 412250, 142190);
scene.add(terrain.object);

// In every frame:
streamer.beginFrame();
walker.update(seconds, input);
terrain.update(camera, { easting, northing, height, viewportHeight, seconds });
streamer.endFrame();
renderer.render(scene, camera);
```

A world of version 1 has features and trees as well. Terrain is coloured by ground class without being asked; the rest needs a `FeatureStreamer`:

```ts
import { FeatureRenderer } from "@ascorbic/cursus/rendering";
import { FeatureStreamer, hasFeatures, pickFeature } from "@ascorbic/cursus/streaming";

if (hasFeatures(world)) {
	const features = new FeatureStreamer({ world, jobs });
	const standing = new FeatureRenderer({ features, terrain });
	scene.add(standing.object);
	// Also give `features` to `Walker.create`, to collide with them.

	// In every frame, before the walker's update and after the terrain's:
	features.update(easting, northing);
	standing.update();

	// What is along a line of sight, which is a position and a direction:
	const groundAt = (e: number, n: number) => streamer.surfaceAt(e, n);
	const found = pickFeature(features, ray, { groundAt })?.feature;
}
```

`CloseDetail` adds grass, flowers and close-up texture near the viewer, made in the client from the ground classes and the stones' materials. Near the viewer it also gives stones worn edges and uneven faces, within about a decimetre of their recorded shapes, and darkens the ground at their feet, where no plants grow. What the player collides with is the recorded shape. With a `FeatureRenderer`, it also draws trees with leaves and boughs in place of the plain ones, and thins the grass and shades the ground beneath them. Give it a level, `off` (which draws stones as plain blocks, and plain trees), `low` or `high`:

```ts
import { CloseDetail } from "@ascorbic/cursus/rendering";

const detail = new CloseDetail({ streamer, jobs, terrain, features: standing, level: "high" });
scene.add(detail.object);

// In every frame, after the terrain's update and before the streamer's `endFrame`:
detail.update({ easting, northing, height }, seconds, camera);
```

Near the viewer, `CloseDetail` takes the edges of sealed roads from the ways themselves, and not from the 1 m classes. Ways that go on from each other are joined into roads, their corners are rounded by no more than 0.4 m, and the corners where roads meet are rounded too. Nothing grows on a road, and little in the first half metre beside it. The rules are in `streaming/road-field.ts` and `streaming/road-lines.ts`, and `test/fixtures/road-checks.json` has what street-level photographs show on 34 stretches of road, which a test compares them with:

- **Pavements** go where `sidewalk` says. If it says nothing, only a street with `highway` `residential`, in good repair, or a major road with a limit of 30 miles an hour, has one, and only on a side that is built up. Lanes never have one that is not mapped.
- **Lines** are only on roads in good repair, and not where `laneMarkings` is false or `lanes` is 1. Major roads, and others with two or more mapped lanes, have a broken centre line if they are at least 5.5 m wide, with longer marks near sharp bends and near junctions that have a line for giving way. Lanes of a one-way major road have lines between them. Only `trunk` roads have solid edge lines, where the limit is over 40 miles an hour: a road with a lower limit has a kerb. Service roads, tracks and streets have none along them.
- **Priority:** a roundabout has it, and then the road of higher type. Where a `tertiary` or more important road ends at the side of its equal, the one that ends gives way.
- **Giving way:** two broken lines go across the left half of the road that gives way, as its drivers see it, along the edge of the other road at whatever angle they meet. The other half has a thin broken line. They go across the whole width if all traffic comes towards the junction, or if half would be less than 2.75 m. `unclassified` roads and better have a triangle before the line. There is nothing at a roundabout, which has another marking, on a slip road, or at a way into somewhere. Nor is there on a `residential` street that meets a road with a limit of 30 miles an hour, or an unknown one, as about half have a line and the map does not say which.
- **Edge lines at openings:** they never go past the end of a road. Beside a line for giving way they are in its thin marks, and past any other opening in marks of 1 m.

A world that does not say what type its roads are has no edge lines and nothing for giving way.

The layouts are those of the Traffic Signs Manual, [chapter 3](https://assets.publishing.service.gov.uk/media/5c78f895e5274a0ebfec719b/traffic-signs-manual-chapter-03.pdf) (3.1.6 and 3.2) and [chapter 5](https://assets.publishing.service.gov.uk/media/5c4ace6ded915d38a0611abc/traffic-signs-manual-chapter-05.pdf) (2.2 to 2.5), by the Department for Transport, under the Open Government Licence v3.0. `test/fixtures/junction-checks.json` has what photographs show at 43 junctions, and the rules are in `streaming/road-rules.ts` and `streaming/junctions.ts`.

Lines are drawn by the ground's material from a list of strokes for each 4 m cell around the viewer, so they lie on the terrain at any level of detail, and on decks. They fade out by 112 m. Dead leaves lie only well inside a wood, and there is long grass beneath a row of trees.

Each tree is one of five forms, stretched to fit its height and crown radius and varied by a hash of its position. `treeForm` in `streaming/tree-forms.ts` is the one place where the form is chosen:

- As its genus, if the world says what that is, as it does for many trees in woods. The genus gives the colour of its leaves too. If only the habit is known, an evergreen is a conifer and a deciduous tree is one of the others.
- Otherwise conifer, if its type says so, and for some of the trees of a mixed wood.
- Otherwise tall and narrow, such as ash, if its crown's radius is less than about 0.29 of its height.
- Otherwise a thorn, if it is under 5 m high and its crown is no more than 4 m in radius, or if it is under 4 m high.
- Otherwise a small or open-grown tree, with a low wide crown on a short trunk, if it is under 9 m high or its crown's radius is more than half its height.
- Otherwise a beech or oak.

Sprays of leaves are a fixed size in metres for each form, so a larger tree has more of them and not larger ones, up to the 2,000 that a model has. Only the largest trees have larger sprays, of up to 1.4 m across. Only thorns have blossom, over part of the crown: about a third have none, and few are white over.

Close to, a tree has all its leaves; they thin out and grow larger with distance, and beyond 200 m (`high`) or 90 m (`low`) it is a card, drawn in the client from the same model. Where trees are very thick, cards start nearer, so that there are never more than 1,800 or 400 of the detailed ones. The camera is only used to leave out trees that are not in view.

`features.index` has every feature that is loaded, by ID. It holds each one once, though a building is in every chunk that it touches, and `wayLines` joins up a way that was cut at the edges of chunks.

[demos/viewer](../../demos/viewer) is a complete example.

To read those layers without streaming them:

```ts
import { ChunkGrid, loadVectorChunk } from "@ascorbic/cursus/data";

if (world.manifest.version === 1) {
	const grid = new ChunkGrid(world.manifest.vectors);
	const { x, y } = grid.chunkAt(412250, 142190);
	const features = await loadVectorChunk(world, x, y); // undefined if there are none
	for (const building of features?.buildings ?? []) {
		const [west, south] = building.bounds;
		console.log(building.id, grid.toEasting(x, west), grid.toNorthing(y, south));
	}
}
```

`loadClassTile`, `loadTreeChunk` and `loadRedirects` work in the same way. A ground class has a `name`, and some have a `variant` too, which says which sort of it they are: `worn_tarmac` has the name `tarmac`, so code that asks for roads by name finds both.

## Running the viewer

From the root of the repository:

```sh
pnpm install
pnpm --filter @ascorbic/cursus generate-world   # a made-up world, in data/synthetic
pnpm build
pnpm --filter @demo/viewer preview              # or `dev`, while working on the viewer
```

The viewer uses the built package, so run `pnpm build` again after changing it. To try the client at its full size, `generate-world --whole` writes a made-up world of the whole 45 km by 25 km area to `data/synthetic-whole`: about 23,000 tiles in 300 MB, which takes a minute or two. Adding `--old-form` writes either world in the [form that was published first](../../docs/formats/terrain.md#the-older-form), which the client still reads. To use that or other published data, set `CURSUS_WORLD_DIR` to its directory (absolute, or relative to the root of the repository):

```sh
CURSUS_WORLD_DIR=data/public pnpm --filter @demo/viewer preview
```

The page's query string chooses the world with `game`, `style` and `reconstruction`; the default is `viewer`, `plain` and `present`, which is bare terrain. `?game=patch` has every layer, and a short list of places to visit. Progress is kept in the browser's storage, for each game and reconstruction, by feature ID. If a feature on the list has since been retired, the list says what became of it.

The query string can also set the start (`e`, `n`, `bearing`; the default is near Stonehenge if the world covers it, otherwise the middle), a height to start at (`h`, in metres above datum: only needed to start on the ground under a bridge, as the default is on top), a whole `world` URL instead of those names, `renderer=webgl` to force WebGL 2, `autowalk=1` to run forwards from the start, `speed` to multiply walking speeds, `detail` (`off`, `low` or `high` close-up detail; by default it suits the device, steps down if frames stay slow while nothing is loading, and steps up again after half a minute of good ones, at most twice for each level), `fog` (density per metre near the ground, or 0; it thins with height) and `pixelratio` (the highest allowed; the default is 1.5).

On a touchscreen, the left thumb moves a stick that appears where it lands in the lower left: push to walk, and past the outer ring to run, or to fly four times faster. Dragging anywhere else turns the view. Buttons in the lower right jump, fly and walk on by itself, and set the speed of the last two. On small screens the readout is one line, with the position and the median, 95th percentile and worst frame times since the last reset; tap it for the rest.

### As a Cloudflare Worker

`demos/viewer` also builds into a Worker, `cursus-viewer`, which serves the viewer and, under `/world/`, the published files in the `public/` part of the `cursus-data` bucket. To try the Worker locally with a simulated bucket, which needs no Cloudflare account:

```sh
pnpm --filter @demo/viewer dev:worker      # or `preview:worker`, for the production build
pnpm --filter @demo/viewer seed            # in another terminal: fills the simulated bucket
```

`seed` copies the same directory as above. It takes another directory and the server's URL as arguments; the URL defaults to `http://localhost:5173`, and `preview:worker` prints a different one.

To deploy, set `CLOUDFLARE_API_TOKEN` (or run `pnpm --filter @demo/viewer exec cf auth login`) and `CLOUDFLARE_ACCOUNT_ID`, which is deliberately not in the configuration:

```sh
pnpm --filter @demo/viewer run deploy   # builds the package first, and then the viewer
```

`pnpm --filter @ascorbic/cursus check-world [directory] [easting northing]` checks published data without a browser: it loads every tile, compares neighbouring tiles and levels, and prints heights around a position.
