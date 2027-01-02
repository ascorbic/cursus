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

`Daylight` is the sun, the light of the sky and the sun's shadows. Colours throughout the package are the share of light that things give back, which is darker than they look, so they need its light and its exposure to look right:

```ts
import { Daylight } from "@ascorbic/cursus/rendering";

const light = new Daylight();
// The exposure, the tone curve (ACES) and shadow maps.
light.prepare(renderer);
scene.add(light.object);
// Give it to the terrain and to `CloseDetail`, which decides what shadows there are.
const terrain = new TerrainRenderer({ streamer, jobs, light });

// In every frame, after the terrain's update and before those of features and `CloseDetail`:
light.update(camera, terrain);
```

`DAYLIGHT` has all the numbers: the sun of about 4.30 pm on 1 May, and open shade between a sixth and an eighth as bright as sunlight on a road, and bluer. Beneath trees, what is on the ground also has light that comes through the leaves, which is green: `CloseDetail` adds it where crowns close over, most in the middle of a wood. `light.setSun(bearing, elevation)` moves the sun, and `light.towardsSun` is the one place that everything reads it from. Shadows depend on the level of `CloseDetail`:

| Level  | Shadows                                                                                   | What trees cast                                                              |
| ------ | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `high` | Two maps of 2048 pixels: to 42 m, with pixels of 6 cm, and to 220 m, with pixels of 30 cm | Leaves and boughs in the first, and pictures that face the sun in the second |
| `low`  | One map of 1536 pixels, to 80 m, with pixels of 14 cm                                     | Pictures. Fences cast none                                                   |
| `off`  | None. The light and the exposure are the same                                             |                                                                              |

Beyond the shadows, ground beneath trees is darkened instead. Grass and flowers take shadows and cast none. Ground casts them only where a tile is somewhere steeper than the sun's rays. A material of your own in the same scene must measure distances from `terrain.viewer`, and not from three.js's `cameraPosition`, which is the sun's while shadows are drawn. Have a mesh of your own cast shadows with `inSunlight(mesh)`. Where there are two maps, each is drawn in every other frame.

`Sky` is the sky, its clouds and the haze, for wherever `Daylight` has the sun:

```ts
import { Sky } from "@ascorbic/cursus/rendering";

// `cover` is "clear", "fair" (the default) or "cloudy".
const sky = new Sky({ light, cover: "fair" });
scene.add(sky.object);
scene.fogNode = sky.haze;
// The land beyond the edge fades into it: new BackdropRenderer({ world, data, terrain, sky })

// In every frame, after the terrain's update. `update` draws, so call it just before you render.
sky.setLevel(detail.level);
sky.blow(seconds);
sky.update(renderer, camera, terrain);
```

- **The sky's colour** is worked out from how air, haze and ozone scatter sunlight, into a small table that is made again when the sun moves.
- **Clouds** are fair-weather cumulus with flat bases at 1,200 m and tops up to 2,000 m, which go the way that grass and trees bend. They are the same for everyone at the same `sky.seconds`. With `low` and `high` they have volume. They are not drawn afresh for each view, but into a picture of the whole sky, a strip in every fourth frame, which takes about a second. Rays take long strides through clear air and short ones in cloud, each starts at a place of its own, and each picture keeps some of the one before, so no layers or grain show. How much sun gets to each place among them is worked out once, into a small grid, when the sun or the cover changes. With `off` they are a flat layer.
- **They can be flown through and over.** From 100 m below the bases upwards the picture is of everything around the viewer, a strip in every frame, and is drawn over the land. A cloud thins to mist as the viewer comes into it.
- **Their shadows** are in the sun's light, as `light.clouds`, so every material that is lit has them, at any distance and at every level. It is one look at a texture for each pixel.
- **Haze** begins 200 m from the viewer, thins with height, and takes more blue than red, so far land turns blue and then pale. It fades into the colour that the sky has at the horizon in the same direction, which is brighter and warmer towards the sun. `haze` sets its density per metre near the ground: the default, `HAZE.density`, is 0.0001, in which one sees about 40 km.

### Beyond the edge

A world can come with the [land around it](../../docs/formats/terrain.md#backdrop). `loadBackdrop` gives it, and it does two things:

```ts
import { LandBeyond } from "@ascorbic/cursus/data";
import { BackdropRenderer } from "@ascorbic/cursus/rendering";
import { loadBackdrop } from "@ascorbic/cursus/streaming";

const data = await loadBackdrop(world, jobs);
if (data) {
	// Heights, plants and the ground that a walker stands on then go on past the edge.
	streamer.beyond = new LandBeyond(data.beyond);
	const backdrop = new BackdropRenderer({ world, data, terrain, jobs, sky });
	scene.add(backdrop.object);
	// In every frame, after the updates of the terrain and of `CloseDetail`:
	if (backdrop.detail !== detail.surfaces) backdrop.setDetail(detail.surfaces);
	backdrop.update({ easting, northing });
}
```

- By the edge the land is drawn as the terrain is: the same colours, close-up texture and plants, by the classes that it has, and the same light. Its roads are strips laid on it, and close to the viewer they have the texture and lines of any other road, as far as their own records reach.
- A `Walker` can go `2,000` m past the edge (`collision.beyond`) and then stops. Nothing stands on the land there: no trees, hedges or buildings.
- Woods on it are only a colour.

### Water

`FeatureRenderer` draws the [water](../../docs/formats/world.md#water) in the chunks. What is under the surface is a picture, worked out for each pixel from the depth: gravel and weed in a river, and silt in a pond. `setDetail` decides how much there is to it:

| Level          | Water                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------- |
| `high`         | Ripples of two sizes that go with the flow, and a bed of gravel and weed combed out along it |
| `low`          | Ripples of one size, and the same bed with less to the weed                                  |
| `off`, `plain` | A flat surface over a plain bed                                                              |

All of them reflect more the lower the eye is. `features.water.setSky(sky)` has them reflect a `Sky` with its clouds, and `{ horizon, zenith }` two colours in linear light. Grass beside water is as tall as it is beside a road.

`CloseDetail` adds grass, flowers and close-up texture near the viewer, made in the client from the ground classes and the stones' materials. Near the viewer it also gives stones worn edges, uneven faces and a slight spread at the foot, within about a decimetre of their recorded shapes (and the Heel Stone within three), with bluestones worn rounder than sarsens, fallen stones hollowed on top, and a stone that comes nearly to a point, which only the Heel Stone does, drawn as an unworked boulder, and dims the light of the sky at their feet, where no plants grow. What the player collides with is the recorded shape. With a `FeatureRenderer`, it also draws trees with leaves and boughs in place of the plain ones, and thins the grass and dims the light of the sky beneath them. Give it a level, `off` (which draws stones as plain blocks, and plain trees), `low` or `high`:

```ts
import { CloseDetail } from "@ascorbic/cursus/rendering";

const detail = new CloseDetail({
	streamer,
	jobs,
	terrain,
	features: standing,
	light,
	level: "high",
});
scene.add(detail.object);

// In every frame, after the terrain's update and before the streamer's `endFrame`:
detail.update({ easting, northing, height }, seconds, camera);
```

Two things keep the work down without a difference that shows. The ground of a tile is drawn in blocks of 16 by 16 cells: those out of view are left out, and others leave out samples while that moves the ground by less than half a pixel, though its light is still worked out from all of them (`rendering/terrain-blocks.ts`). And trees near the viewer are drawn twice, first only their depths and then their light, because leaves lie many deep and only those in front need any, and so are bushes and the leaves of hedges (`rendering/two-steps.ts`). Leaves go before the ground, which takes the most work of all: what is drawn after what is in `rendering/draw-order.ts`.

Near the viewer, `CloseDetail` takes the edges of sealed roads from the ways themselves, and not from the 1 m classes. Ways that go on from each other are joined into roads, their corners are rounded by no more than 0.4 m, and the corners where roads meet are rounded too. Nothing grows on a road, and little in the first half metre beside it. The rules are in `streaming/road-field.ts` and `streaming/road-lines.ts`, and `test/fixtures/road-checks.json` has what street-level photographs show on 34 stretches of road, which a test compares them with:

- **Pavements** go where `sidewalk` says. If it says nothing, only a street with `highway` `residential`, in good repair, or an A road with a limit of 30 miles an hour, has one, and only on a side that is built up. Lanes and B roads never have one that is not mapped. Nothing beside a street tells which side its pavement is on: `test/fixtures/pavement-checks.json` has both sides of 24 streets, and this rule is right for 28 of 44 sides, where no pavements at all would be right for 26. What has been seen along a street is recorded in the world as its `sidewalk`, which makes it 35. A pavement goes on over gaps of less than 18 m, keeps its width around the corner of the tarmac, and narrows to nothing over 3 m where what is built up ends.
- **Lines** are only on roads in good repair, and not where `laneMarkings` is false or `lanes` is 1. Major roads, and others with two or more mapped lanes, have a broken centre line if they are at least 5.5 m wide, with longer marks near sharp bends and near junctions that have a line for giving way. Lanes of a one-way major road have lines between them. Where a road has just divided into two that still overlap, each half has the lines of its own side, and the line between the two directions is solid. Only `trunk` roads have solid edge lines, where the limit is over 30 miles an hour: a road with a lower limit has a kerb. Service roads, tracks and streets have none along them.
- **What has been seen** comes before the rules. `centreLine` can be `double`, for two solid lines, `hatched`, for a hatched strip between two broken lines (diagram 1040), or `none`. Nearly all of the A303 that is a single road has such a strip. `redBands` has the middle of each band of red surfacing with yellow bars, as at the gateway into Tilshead. `marks` has what is across an end of a way: `double` or `single` broken lines, `kerb`, which is the kerb of the other road laid flush, or `none`. Double lines are never guessed. They were in 13 of 124 photographs, one every 350 m along the main roads of six tiles.
- **Priority:** a roundabout has it, and then the road of higher type. Where a `tertiary` or more important road ends at the side of its equal, the one that ends gives way.
- **Giving way:** two broken lines go across the left half of the road that gives way, as its drivers see it, along the edge of the other road at whatever angle they meet. The other half has a thin broken line. They go across the whole width if all traffic comes towards the junction, or if the road is less than 5.5 m wide. `unclassified` roads and better have a triangle before the line. There is nothing on a slip road, or at a way into somewhere. Nor is there on a `residential` street that meets a road with a limit of 30 miles an hour, or an unknown one, unless `marks` says so, as about half have a line and the map does not say which.
- **Roundabouts:** one line of marks a metre long goes across every way in, along the edge of the ring, and nothing across a way out. Round its island there is a kerb, and the island is grass.
- **Mini-roundabouts** are only paint, on a flat road that is driven over: a white disc, three arrows that go round it clockwise, and a line of marks of 0.6 m across each way in (diagrams 1003.4 and 1003.3). They have no island, kerb or grass. They are the nodes in `miniRoundabouts`, and also each ring whose line is less than 8 m from its middle and whose limit is 30 miles an hour or less, as some are mapped that way. The limit counts because a ring of 6.6 m on a road with a limit of 40 has been seen to have an island with a kerb. Of the four rings on the six tiles that is one, at Shrewton, and a photograph shows its disc and arrows. The other three are of 15 m or more, and photographs show their islands.
- **Edge lines at openings:** they never go past the end of a road. Beside a line for giving way they are in its thin marks, and past any other opening in marks of 1 m.

A world that does not say what type its roads are has no edge lines and nothing for giving way.

**Wear and mending** are made up, by a hash of each way's identifier, so they stay where they are. The mends are the trenches of pipes along a road or across it, lanes that were surfaced again, holes that were filled, and patches. What was cut with a saw has straight sides, and only holes have uneven ones. A mend is a little lighter or darker than the road, with a thin line of tar around some. The tone of a road varies softly, and most along the lines that wheels take, which are paler. Long cracks wander across a road, and the joint down its middle has opened along about a third of it. There is more of all of these on worn tarmac. The edge has crumbled back by up to about 0.2 m, with grit beside it, and the grass comes up to it in some places and not in others.

**Pavements stand above the road** by 0.1 m near the viewer, behind a kerb, as `streaming/road-mesh.ts` has it. They are level across with the edge of the road, but on a bank that is higher they follow the ground, as the ground itself is not levelled for them. Behind one that is higher than the ground there is a bank of earth. They are dropped where a drive or a track crosses them, and where they end. The heights of a kerb are averaged over some 3 m along it. Kerbs are stones of 0.915 m, and the rest is tarmac with strips where pipes were laid, iron covers, and moss at the back, or slabs along about a quarter of streets. Fences and hedges that the survey has in a pavement stand behind it (`standBehind` in `streaming/roadside.ts`). What the player walks on is still the ground.

**With detail `off`** the roads within about 190 m are flat shapes with clean edges, and with the same painted lines. Where two grades of tarmac meet, each is cut along the line between them.

**Tracks** differ, as `streaming/tracks.ts` has it. What a way is surfaced with decides most of it. Gravelled ways and roads into estates are stone, and have little grass. Those of earth are brown. On open range they are wide white chalk, as tanks go along them. Others have anything from hardly any grass down the middle to an unbroken strip of it. Each changes along its length. A track through grass is two worn lines with short grass around them. A path is one line of bare ground about half a metre wide, which comes from the way itself and goes up to any bridge. Where a track meets a road it is wider, but no further along the road than the track is wide there, and wheels have left lines of it on the tarmac: the long way on the near side, for who turns left, and a little on the far side. Boughs are cut back to 5.2 m over roads and tracks, and to 2.6 m over paths.

The layouts are those of the Traffic Signs Manual, [chapter 3](https://assets.publishing.service.gov.uk/media/5c78f895e5274a0ebfec719b/traffic-signs-manual-chapter-03.pdf) (3.1.6 and 3.2) and [chapter 5](https://assets.publishing.service.gov.uk/media/5c4ace6ded915d38a0611abc/traffic-signs-manual-chapter-05.pdf) (2.2 to 2.5), by the Department for Transport, under the Open Government Licence v3.0. `test/fixtures/junction-checks.json` has what photographs show at 43 junctions, and the rules are in `streaming/road-rules.ts` and `streaming/junctions.ts`.

Lines are drawn by the ground's material from a list of strokes for each 4 m cell around the viewer, so they lie on the terrain at any level of detail, and on decks. They fade out by 112 m. Dead leaves lie only well inside a wood, and there is long grass beneath a row of trees.

The ground has one pattern, in `streaming/sward.ts`, which says where grass is tall, where it is dry, where each flower is in a drift, and where the chalk is scraped bare. It comes from one picture of noise, read at three sizes, and goes by position alone. Plants are placed by it in a worker, and the ground's material colours by it, through the same functions, so the two agree: a drift of cowslips is a yellow cast further off. The pattern shows to 300 m (`high`) or 140 m (`low`), and is gone by 480 m or 230 m. Its colours are all in `SWARD_COLOURS`. A flower that colours the ground has to grow at one end of the noise (`DRIFTS`): a band in the middle of it is a contour line, and many of those look like marble from the air.

**The shape of the ground** changes what grows too, as `streaming/relief.ts` has it, from heights at 2 m. Where a place is 0.1 to 0.5 m above the mean of a ring 10 m around it, or on a slope of more than about 1 in 4, grass is long and tawny. Where it is 0.12 to 0.6 m below, grass is a little longer and greener, with breaks in it some metres wide. What stands 0.7 m or more above a ring only 4 m around it is a heap and no barrow, and has what comes up on tipped earth. An even slope counts as nothing. This is how old earthworks are seen: the banks of the Cursus are a few decimetres high. Ground steeper than about 1 in 2 has rough grass whatever the crop map says, as nobody ploughs it. Two sorts of grassland that meet are blended over some 8 m, as the map has a ruled line there, but not where either meets a crop, a road or a wood.

How much of the pattern shows, and what grows, goes by the class of the ground. The rules are in `streaming/cover-rules.ts`:

| Ground                                                        | What grows there                                                                                                                                                                               |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chalk grassland on open range                                 | Tussocks and grass in seed, 0.4 to 0.8 m high, with shorter turf between, cowslips and orchids, groups of anthills, ragged scrapes and runs, and a few thorns, brambles and gorse bushes       |
| Other chalk grassland                                         | Turf of 5 to 10 cm with small flowers, and longer patches                                                                                                                                      |
| Rough grassland and scrub                                     | As open range, with more bushes                                                                                                                                                                |
| Grassland                                                     | Green grass of 10 to 20 cm, with the dark rank tufts that cattle leave, docks, thistles and buttercups                                                                                         |
| Temporary grass                                               | Even green grass. In some places it has faint stripes about 3 m wide, which bend a little, from a mower                                                                                        |
| Winter cereals                                                | Rows, with tramlines 24 m apart. All run the same way, as no field boundaries are published                                                                                                    |
| Spring cereals, and arable of no known crop                   | Seedlings of about 10 cm in rows 16 cm apart, over pale soil with flints, and tramlines                                                                                                        |
| Oilseed rape                                                  | A yellow crop of 1.2 to 1.5 m, in flower                                                                                                                                                       |
| Woodland                                                      | Dead leaves, dog's mercury, ivy, ferns, drifts of bluebells and fallen boughs, beneath hazel, elder, holly, bramble and saplings, which are thickest at the edge, with nettles and grass there |
| Within 4 m of a sealed road or of water, but for the built-up | Tall grass, drifts of cow parsley and other flowers, and shorter grass in the first 2 m                                                                                                        |
| The edge of water, whatever is beside it                      | Sedge, reeds, nettles and long grass, and beds of reeds in the shallows                                                                                                                        |
| Old mounds, their ditches, and heaps of spoil                 | Longer grass on a mound, a little greener and in a broken ring in its ditch, and nettles and docks on a heap                                                                                   |

**Open range is a guess.** Nothing that is published says what is grazed. Chalk grassland in one unbroken piece of 10 km² or more is taken to be range, and the rest to be grazed or mown. Near Stonehenge the piece is about 4 km², and the training area around Tilshead is one of about 46 km². Within 90 m of a standing stone the turf is short whatever is around it, and there are no verges.

Besides the grass, which reaches 45 m (`high`) or 20 m (`low`), there is a sparser layer of what stands out of it, such as tussocks, seed heads, cow parsley, thistles and anthills, to 200 m or 90 m. It goes by the classes alone, and keeps 2.5 m away from any road or track. From a fifth of its reach, each plant narrows half of its blades to nothing and widens the others, and beyond a third only those are drawn.

**Plants with pictures** are a layer of their own, to 110 m (`high`) or 50 m (`low`): rape and cow parsley, which are made of more small things than there can be shapes for. Each is eight cards, some that stand up and some that lie across them and are seen from above, with pictures of stems, leaves and flowers that `streaming/plant-pictures.ts` draws in code. Further off it is half of them. They are lit only where they are in front, as leaves are.

**Crops hand over to the ground.** Plants of a crop thin out from the viewer, and the ground between them goes from soil, or the shade beneath rape, to the colour of the crop at the same rate, so there is no ring of bare soil. The rates are in `DetailSurfaces.ground`, from the reach and density of the tier.

**What grows beside water** goes by how high the ground is above the surface of the water next to it, as `waters` in the chunks has that (`streaming/water-levels.ts`): from 0.24 m under it to about 0.35 m above. So it follows the edge that is seen.

Nothing may be read from the square around the viewer, which has the roads, canopy and verges, without being faded out at its edge: the GPU goes on giving its last row for ever beyond that, which lies across the land as beams of light.

Bushes and what grows beneath trees are a third layer, to 95 m or 45 m, in `streaming/shrubs.ts`. They are made of the same sprays of leaves as hedges, and thin out with distance in the same way. They need the trees' pictures of leaves, so a world without trees has none. Those in woods cast no shadows, as they are in the shade already. They do not stop a player.

Each tree is one of seven forms, stretched to fit its height and crown radius and varied by a hash of its position. `treeForm` in `streaming/tree-forms.ts` is the one place where the form is chosen:

- As its genus, if the world says what that is, as it does for many trees in woods. The genus gives the colour of its leaves too. If only the habit is known, an evergreen is a conifer and a deciduous tree is one of the others.
  Pines have a bare trunk and flat clumps of needles high up, as Scots pines do, a larch is a lighter and more open cone than a spruce, and a thorn has many stems and leaves down to the ground.
- Otherwise conifer, if its type says so, and for some of the trees of a mixed wood.
- Otherwise tall and narrow, such as ash, if its crown's radius is less than about 0.29 of its height.
- Otherwise a thorn, if it is under 5 m high and its crown is no more than 4 m in radius, or if it is under 4 m high.
- Otherwise a small or open-grown tree, with a low wide crown on a short trunk, if it is under 9 m high or its crown's radius is more than half its height.
- Otherwise a beech or oak.

A record under 8 m high with a crown whose radius is more than 1.15 times its height is most likely several bushes that were measured as one. It is drawn as four or five thorns that fill most of its outline (`clumpOf`), one of them of the recorded height. What the player collides with is one trunk, at the middle.

A broadleaved tree of no known genus has the leaves of one that is likely for its form, by a hash of its position, so that oaks, ashes, beeches and sycamores differ beside roads too. This is for colour only, and nothing says that it is one. Conifers of no known genus are in stands of pine and stands of spruce.

Sprays of leaves are a fixed size in metres for each form, so a larger tree has more of them and not larger ones, up to the 2,000 that a model has. Only the largest trees have larger sprays, of up to 1.4 m across. Only thorns have blossom, over part of the crown: about a third have none, and few are white over.

A trunk spreads into roots at its foot. Main boughs leave it low down, and divide into branches and then twigs, which end among leaves. From further away the same wood is drawn with fewer sides, and without twigs.

Bark is chosen in `streaming/tree-barks.ts`: by genus where the world gives one, and otherwise by form. Each has a pattern (smooth, ridged or plated), a size in metres, and a colour for the foot of the trunk and another for the boughs. The patterns are drawn in code, and nothing is taken from a photograph, but the colours, the boughs and the ivy follow what photographs on Mapillary show beside the roads here:

| Trees                                                         | What was seen                                                                                            | Photographs                                                                                            |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Avenue on the A360 north of Tilshead, sycamores by their look | Dark grey-brown trunks that fork at 2 to 3 m into many steep boughs; ivy on most, often up past the fork | `314775016857333` (April 2019), `1170150595014733` (October 2025), `1832408017746186` (September 2026) |
| Large trees by the A303 at Winterbourne Stoke                 | Smooth, pale grey trunks, long and straight, with slender boughs                                         | `1034748387439553` (April 2022)                                                                        |
| Young beeches by the A360 at Fargo                            | Close, thin, grey-brown stems, bare well up                                                              | `1332150350888533` (December 2022)                                                                     |
| Lane with tall trees on banks                                 | Ivy on nearly every trunk, up into the crown                                                             | `108595114628853` (March 2019)                                                                         |
| Pines west of Larkhill                                        | Dark needles, and trunks mostly hidden by scrub                                                          | `480695049858096` (September 2020), `320967926217632` (January 2020)                                   |
| Hawthorn beside a chalk track                                 | Leaves almost to the ground, so that stems hardly show                                                   | `811278406183245` (August 2020)                                                                        |

So about three in five trees like those of the avenue have ivy, fewer in woods, fewer beeches, and no thorns. Which ones do, and how far up it goes, comes from a hash of the tree's position. The colours of oak, birch, spruce and larch, and of a pine's upper trunk, are from general knowledge: no photograph that was looked at shows them near enough.

Every building that is loaded has its published roof, and walls with windows and doors, in place of a plain solid. Apart from the shape of the roof, and materials where the record gives them, all of that is invented: it goes by what the record says that the building is used for, such as a shop, a barn or a church, by what the map says that the building is, by its size and roof, by whether its neighbours are alike, and by its ID, so it is always the same. A row of houses that touch is of one build (unless a chunk's edge cuts the row), and takes its walls from one of them that somebody saw. A big low building is a metal shed, and a low building among others that are mapped as houses is a barn or an outbuilding unless it is mapped as a house too. Listed houses are mostly thatched, rows mostly rendered, wide houses that stand alone mostly of brick, and estates of brick under brown tiles. Those leanings are what photographs of 320 buildings show in Tilshead, Shrewton and Winterbourne Stoke. They were set on a part of those, and on the rest the covering of a roof is right for 55 in 100 and the wall for 43 in 100: whether a house is brick or rendered can hardly be told without looking. With detail `off`, buildings have the same roofs and canopies the same posts, in two plain colours and without windows. Collision follows the walls and the slopes of the roof, without the overhang, at every level.

What stands out from buildings is in `streaming/house-parts.ts`, and goes by how old a building looks (`old`, `postwar` or `recent`), which comes from its roof, its neighbours and its ID:

- **Homes.** One outline that is a terrace is cut into homes of about 5.4 m along its ridge, and two homes of an estate under one outline into a pair. Each has a door, windows of its own, and a chimney on the wall between it and the next.
- **Fronts.** A porch or a hood is on about one house in five, a bay window on one in 16, and dormers on one old house in ten. A house that somebody looked at has what the record's `details` says, and nothing else. Where eaves are too low for an upper floor to have windows under them, it has dormers.
- **Ends.** An end wall is blank, or has one small window.
- **Chimneys** stand at the ends of an old house and have two or three pots. A house of after the war has one, and a newer one none.
- **Thatch** is a shape and not a covering, in `streaming/thatch.ts`: one surface over each part, whose height goes by how far a place is from each wall, with every crease rounded off. Where nobody has measured the roof it is laid at about 49°. It comes 46 cm out past the walls and is 40 cm thick at the eaves. The lidar meets the outside of it, so the walls beneath stop 52 cm lower than `eaves`. Over an upper window it lifts as far as the window needs. Its ends are hipped, half-hipped or gabled as somebody saw, and mostly half-hipped where nobody did. Rendered walls under it have round corners, and its windows are few and small.
- **Churches** have pointed windows, one large one in each end, buttresses, a porch, and battlements on a tower with a level top. Chapels have round heads, and their front in the end by the road.
- **Shops** have glass nearly to the ground and a board over it, **pubs** a board, a hanging sign and a bench, and a canopy by the shop of a petrol station pumps and a sign for prices. No name or mark of anybody's is on them.

The colours that walls can have are in one table, `WALL_COLOURS` in `streaming/house-rules.ts`, which the material reads. Bright ones are only used where somebody saw them.

Close to, a tree has all its leaves; they thin out and grow larger with distance, and beyond 200 m (`high`) or 90 m (`low`) it is a card, drawn in the client from the same model. Where trees are very thick, cards start nearer, so that there are never more than 1,800 or 400 of the detailed ones. The camera is only used to leave out trees that are not in view.

Lidar finds the middle of a crown, and not the trunk, and it does not know of pavements. So trunks are moved off roads and the pavements that are drawn beside them, by up to 3 m, and what the player collides with moves too. Over a road that goes through, a tree of 8 m or more has no leaves below about 5 m, as lorries break them off, and a lower one is narrower, so that it stops near the edge. The rules are in `streaming/roadside.ts`. They know only the roads of the tree's own chunk.

Until the models are made, in the first seconds, no trees are drawn. Then they fade in over 1.5 seconds. Cards differ more from each other with distance, in width, lean, outline and tone, so that a row of trees on a ridge is a ragged line.

Hedges are of several sorts, in `streaming/hedge-styles.ts`. Which one comes from a hash of the hedge's ID, and its share from whether it is within 18 m of a building in the same chunk, and whether it is over 3.2 m high and so has not been cut:

| Sort                                  | Near buildings | Elsewhere | Over 3.2 m |
| ------------------------------------- | -------------- | --------- | ---------- |
| Trimmed thorn, with a summer's shoots | 30%            | 42%       |            |
| Trimmed, and bare stems at the foot   |                | 16%       |            |
| Mixed, with broader leaves            | 18%            | 26%       | 16%        |
| Overgrown                             |                | 10%       | 72%        |
| With ivy over much of it              | 17%            | 6%        | 12%        |
| Evergreen, clipped                    | 22%            |           |            |
| Beech, in its first green leaves      | 13%            |           |            |

The sorts are those that photographs on Mapillary show here. The shares are estimates from about 20 of them, and nothing says what any one hedge is. Trimmed, with long shoots: `1373600350958529` (August 2026) and `672708958835525` (October 2025). Bare at the foot: `334245128575353` (April 2022). Ivy in a village hedge: `661160093185793` (March 2025). Mixed beside a lane: `1494693087528452` (August 2020). The beech is from an earlier survey of the villages.

**Hedges are drawn higher than they are recorded**, by 0.7 m up to 2 m, and by less above that, down to nothing at 3.5 m. This is only for heights from lidar, which was flown early in April and misses the tops of twigs. Of 37 hedges that were also judged by eye in photographs, the middle one is 0.7 m higher there, those recorded under 1.6 m are 1.15 m higher, and those over 3 m are no higher. Collision goes by the recorded height.

A tree that stands in a hedge is in its published heights too, as a tower. `levelled` takes those off: no part is drawn more than one and a half times as high as the lower parts of the same stretch (or 0.7 m more, if that is higher), and its top rises by no more than 0.35 m for each metre along. Hedges go on for 1.3 m below the ground at their middle, for banks. Near the viewer the body of one shrinks back by 0.27 m and has a picture of leaves and twigs, behind the sprays of leaves. Within some 10 m there are two thirds as many sprays again, smaller and further in, and stems and twigs that get thinner. These have a rank above `ORDINARY`, and cost nothing further off.

Posts of a fence differ in height, lean, thickness and colour, and where wires end or turn a corner there is a stouter one with struts.

**Gardens.** What is around the plots of buildings has a `kind` of `garden`, and is made up unless somebody saw it. It is only drawn with close detail, to 360 m or 160 m, in squares of 256 m, and only casts into the near shadow map: walls with a coping, and pillars at the ends of some, in brick, brick and flint, render, cob, stone or concrete; close boards between posts; pickets, rails and bars; clipped hedges of privet, beech, laurel and others, which say what they are; and garden gates. With detail off there is none of it. Walls and hedges stop a player, and gates do not.

**Hard ground.** Drives, yards, paths and car parks (`yards` in a chunk) are drawn in the ground's own material from their outlines, in `streaming/yard-picture.ts`, as the classes have them in steps of a metre. Tarmac, concrete with joints, gravel and blocks each have a look of their own, with an edging. Nothing grows on them. Further off, and with detail off, they are the colour of their class. Lawns, beds and churchyards are classes, with plants of their own in `streaming/cover-rules.ts`: a churchyard has headstones in rows, facing east, which are made up and do not stop a player.

There is a field gate, of galvanised tube or timber, in each gap of 3.6 m between two parts of one hedge or fence, as that is what the pipeline leaves for a gate on the map. A gap where a wider way passes through a gate, a gap at the edge of a chunk, and a narrower one for a stile or kissing gate have none. Gates do not stop a player, as fences do not.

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

`loadClassTile`, `loadTreeChunk` and `loadRedirects` work in the same way. So do two that a map needs: `loadPlaces`, for the [names of places](../../docs/formats/world.md#places), which is an empty list for a world without any, and `loadLandBeyond`, for what is past the world's edge without the meshes of it that `loadBackdrop` makes. A ground class has a `name`, and some have a `variant` too, which says which sort of it they are: `worn_tarmac` has the name `tarmac`, so code that asks for roads by name finds both.

## Things

Gates, pylons and other single objects are the `things` of a chunk. `ThingRenderer` draws them, and knows nothing of what any of them is: that is in `src/rendering/things/`, where each module has a **form** for some classes, and `index.ts` lists them. A class without a form is not drawn.

To add one, write a module with a `defineForm` in it, and put it in `FORMS`:

- **`model`** is plain data that says what a thing's shape depends on. Things whose models are equal are one draw, so round what need not be exact, and keep what differs from one to the next, such as a lean, in `stance`.
- **`build`** makes the shape of a model with `Shape`, out of bars, tubes, boards and faces, in metres, with x along the way that the thing faces, y up and z to the right of x. `near` has everything, and `far` only what shows from beyond `near` metres. Each piece has a colour and a finish, such as `timber` or `galvanised`, which decides how it has weathered. Thin pieces are drawn at least a pixel wide.
- **`blocks`** are the boxes that stop a walker, and **`outline`** is the one that is pointed at.
- **`describe`** says what it is in a few words.
- **`near`** and **`reach`** are metres at the high level of detail. `things` in a `DetailTier` has the share of them that the tier keeps.
- **`chance`** and **`choose`** make what is invented the same on every visit.

Around gates, stiles, benches and boards the ground is trodden bare, which `streaming/gateways.ts` does by giving it the class of a path.

Forms may not import three.js, because physics and picking read them too. One that needs a material of its own names it in `material`, and the material goes in `createThingMaterials`. Pylons, poles and masts have `lattice`, which makes what is thinner than a pixel as see-through as it is thin, and not only as wide as one: their steel would close up into a wall from far off otherwise. It is drawn after everything solid, the sky too.

**Overhead lines** are the `wires` of a chunk, which `WireRenderer` draws the same way, as strips that turn to face the viewer (`streaming/wire-mesh.ts`). They are drawn as far as features are loaded at every level of detail, stop nothing and cast no shadow. Where a line ends or turns its insulators lie along the wires, so they are part of the wires and not of the pylon. Poles lean a little, by a hash of where they stand that the wires use too (`things/pole-lean.ts`), so that the two meet. `things/power-layouts.ts` has where the arms of each sort of support are, which has to agree with `strands` in the world: a test checks that on the fixture.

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

To see what a change costs, time seven views of the live world with it, and with the build from before it:

```sh
pnpm build && cp -R demos/viewer/.cloudflare/output/v1/workers/default/assets /tmp/before
# Make the change, and then:
pnpm build && pnpm --filter @demo/viewer time-views --against /tmp/before
```

It draws in a headless Chromium of Playwright's, or that which `CURSUS_CHROMIUM` names, as fast as the GPU can, and gives milliseconds for each view. `--parts` says what each part of a view costs, `--size 2560x1600` draws more pixels, `--detail low` and `--webgl` time those, and `--shots DIR` keeps a picture of each view with wind and clouds held still, so that two builds can be compared pixel by pixel. The rest is at the top of `demos/viewer/scripts/time-views.ts`. Leave the machine alone while it runs. On an M1 at 1920×1080 no view should take more than 12 ms with `high`.

The page's query string chooses the world with `game`, `style` and `reconstruction`; the default is `patch`, `plain` and `present`, which has every layer. `?game=viewer` is bare terrain for the whole area.

The query string can also set the start (`e`, `n`, `bearing`; the default is near Stonehenge if the world covers it, otherwise the middle), a height to start at (`h`, in metres above datum: only needed to start on the ground under a bridge, as the default is on top), a whole `world` URL instead of those names, `renderer=webgl` to force WebGL 2, `autowalk=1` to run forwards from the start, `speed` to multiply walking speeds, `detail` (`off`, `low` or `high` close-up detail; by default it suits the device, steps down if frames stay slow while nothing is loading, and steps up again after half a minute of good ones, or four times longer for each time that the level has been too slow before), `clouds` (`clear`, `fair` or `cloudy`; the default is `fair`), `map` (`0` for no small map, `1` for one with north up, `heading` for one that turns with the view; the default is what it was last time), `fog` (density of haze per metre near the ground, or 0; the default is 0.0001, and it thins with height), `pixelratio` (the highest allowed; the default is 1.5) and `gpu=1` to time the GPU from the start, which the T key also turns on and off. That time is in the full readout, and is how long each frame keeps the GPU busy, which the time between frames hides while it is less than the display's. It works on WebGPU where the device can time its passes, and on WebGL 2 where the browser allows it.

**The map.** There is a small one in the corner, about a kilometre across on foot and more from high up or at speed. Click it, or press M, for a large one of the whole world. Click a place there and then **Go here** to be set down on the ground there, beside a building or a river and not in it. The page's address then has the place. By keyboard, arrows move the large map, plus and minus zoom, and Enter chooses the place in the middle and then goes there. N hides the small map, O turns it the way the view faces, and plus and minus zoom it. What it shows is kept in the browser's storage.

It is a module of its own, in `demos/viewer/src/map/`, that a game can take. `new WorldMap({ world, parent, store, onGo })` makes both maps, `update(viewer, seconds)` tells them where the viewer is, and `onGo` is called with a place that was chosen. A worker loads what they need and draws them, from the same published files as the view, so the page's own thread does next to nothing. Names of villages, downs and woods need a world that [has them](../../docs/formats/world.md#places).

On a touchscreen, the left thumb moves a stick that appears where it lands in the lower left: push to walk, and past the outer ring to run, or to fly four times faster. Dragging anywhere else turns the view. Buttons in the lower right jump, fly and walk on by itself, and set the speed of the last two. On small screens the readout is one line, with the position and the median, 95th percentile and worst frame times since the last reset; tap it for the rest.

### Checking it in every browser

Browsers differ in what shader code they accept, and a material that one of them refuses is simply not drawn there. So a change to any shader or material must pass this before it is deployed:

```sh
pnpm --filter @demo/viewer check-browsers                                # the live site
pnpm --filter @demo/viewer check-browsers --site http://localhost:4173   # a build
```

It looks from eight places in Firefox with WebGPU, in Chromium with WebGPU and in Chromium with WebGL 2, at each level of detail, and fails on any error that is logged. It takes about ten minutes; `--in`, `--detail` and `--views` choose less. It needs a Firefox with WebGPU, and the Chromium that Playwright installs. Keep a copy of Firefox for it that nobody browses with, and name the program inside it with `CURSUS_FIREFOX`: starting an application can apply an update that is waiting, which breaks a copy of it that is open. It will not start a Firefox that is running; it fails for Firefox and goes on to the other browsers. Firefox is the strictest: it refuses a call such as `mix` or `smoothstep` with nothing but numbers in it, which three.js's nodes come out as if everything that goes into them is a constant. Where a material has none of something, give it a `uniform(0)` and not a `float(0)`.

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
