# @ascorbic/cursus

Streaming world client for [Cursus](https://github.com/ascorbic/cursus), an open-data model of Salisbury Plain. It streams, draws and collides with the [published terrain format](../../docs/formats/terrain.md). The data entry point also reads the other layers of the [published world format](../../docs/formats/world.md): ground classes, features and trees. See the [plan](../../docs/plan.md) for what is still to come.

| Entry point                  | Contents                                                                                                         | Needs     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------- |
| `@ascorbic/cursus/data`      | Loading manifests (versions 0 and 1), tiles and chunks, lattice arithmetic, height queries. Also the main entry. | Nothing   |
| `@ascorbic/cursus/streaming` | Requesting, decoding and evicting tiles                                                                          | A browser |
| `@ascorbic/cursus/rendering` | Terrain with levels of detail                                                                                    | three.js  |
| `@ascorbic/cursus/physics`   | A player who walks on the ground                                                                                 | Rapier    |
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

[demos/viewer](../../demos/viewer) is a complete example.

To read the layers that only version 1 worlds have:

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

`loadClassTile`, `loadTreeChunk` and `loadRedirects` work in the same way.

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

The page's query string can set the start (`e`, `n`, `bearing`; the default is near Stonehenge if the world covers it, otherwise the middle), a different `world` URL, `renderer=webgl` to force WebGL 2, `autowalk=1` to run forwards from the start, `speed` to multiply walking speeds, `fog` (density per metre near the ground, or 0; it thins with height) and `pixelratio` (the highest allowed; the default is 1.5).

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
pnpm build
pnpm --filter @demo/viewer run deploy
```

`pnpm --filter @ascorbic/cursus check-world [directory] [easting northing]` checks published data without a browser: it loads every tile, compares neighbouring tiles and levels, and prints heights around a position.
