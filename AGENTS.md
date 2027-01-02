This file provides guidance to agentic coding tools when working with code in this repository.

## Project

Cursus is a faithful, open-data 3D model of Salisbury Plain, built as a shared base world for browser games. See [docs/plan.md](docs/plan.md) as the source of truth for scope, architecture, phases and open decisions. Whenever a decision recorded in the plan changes, update [docs/plan.md](docs/plan.md) in the same change.

## Repository structure

This is a pnpm workspace monorepo:

- `packages/` — publishable TypeScript packages (currently `packages/cursus`, published name `@ascorbic/cursus`).
- `demos/` — apps (currently `demos/viewer`, private, named `@demo/viewer`). `demos/viewer/worker/` is the Cloudflare Worker that serves the viewer and its world data.
- `pipeline/` — Python data pipeline, outside the pnpm workspace (package `cursus_pipeline`, command `cursus`). Currently holds storage, the hash-keyed task runner, ingest for every source in the register, coordinate conversion, the terrain path, and a thin version of every other layer of a published world; see [pipeline/README.md](pipeline/README.md).
- `docs/` — the project plan (`plan.md`) and the data source register (`sources.md`). Update the register when a source, its licence or its download method changes.
- `ATTRIBUTION.md` — data licence and required attribution statements for every source.
- `authored/` — hand-made inputs kept in git: zone boundaries, pinned sources, reconstructions, the identity ledger, features, overrides, shift areas for buildings, cover and terrain edits. GeoJSON in British National Grid (EPSG:27700), not latitude and longitude.
- `data/` — gitignored local data cache. Bulk data lives in Cloudflare R2 and must never be committed.

## Commands

Root level:

- `pnpm install` — install dependencies
- `pnpm build` — build all packages (`vp run -r build`)
- `pnpm test` — run tests (`vp test`)
- `pnpm check` — format check, lint and type check (`vp check`)
- `pnpm fix` — apply formatting and safe lint fixes
- `pnpm check:publish` — `publint` and `@arethetypeswrong/cli` checks on packages

Package level (within `packages/`):

- `pnpm build` — run `vp pack` (library build with ESM output and type declarations)
- `pnpm dev` — run `vp pack --watch`
- `pnpm check:publish` — run `publint` and `@arethetypeswrong/cli`

## Development workflow

- Package management uses pnpm, wrapped by Vite+ (the `vp` command). Formatting and linting use `oxfmt` and `oxlint` via `vp check`; there is no Prettier or ESLint. Type checking runs inside `vp check` (the root `vite.config.ts` enables `typeAware` and `typeCheck`).
- Formatting uses tabs, configured in the root `vite.config.ts` under `fmt`. Lint and format settings live only in the root `vite.config.ts`; use overrides there rather than per-package blocks.
- Library builds use `vp pack` (`tsdown` underneath), configured in the `pack` block of each package's `vite.config.ts`. Do not add a `tsdown.config.ts`.
- Tests use Vitest through `vp test`. Import test APIs from `vite-plus/test`, not from `vitest`. Do not add a `vitest.config.ts`; put test configuration in `vite.config.ts`.
- Version pins that must move together: `vite` and `vitest` are root dev dependencies and also `pnpm-workspace.yaml` overrides, pinned to exactly what the installed `vite-plus` depends on (check with `pnpm view vite-plus@<version> dependencies`). Update all of them whenever `vite-plus` changes.
- Changesets is set up for versioning. Pull request titles must follow Conventional Commits (`fix`, `feat`, `chore`, `docs`, `ci`, `test`, `revert`); a workflow checks this.
- CI (`.github/workflows/test.yml`) runs `vp check`, `vp test`, `vp run -r build` and `vp run -r check:publish` using the `voidzero-dev/setup-vp` action.

## Viewer Worker

`demos/viewer` deploys as the Cloudflare Worker `cursus-viewer`, at <https://cursus.mk.gg>, using the `cf` CLI and the Cloudflare Vite plugin; do not add Wrangler or a Wrangler configuration file.

- `demos/viewer/cloudflare.config.ts` declares the Worker and its bindings. Read bindings with `import { env } from "cloudflare:workers"`. Account identifiers must not be committed: the account comes from `CLOUDFLARE_ACCOUNT_ID` at deploy time.
- The Worker must serve only objects under `public/` in the bucket, which also holds private data.
- World data is kept at the edge by [Workers Cache](https://developers.cloudflare.com/workers/cache/), which sits in front of the `World` entrypoint and obeys its `CDN-Cache-Control` headers: a year for immutable files, 10 seconds for release pointers and missing files. The default entrypoint must stay uncached, because it checks the path and reduces `Accept-Encoding` to `br` or `identity` before the cache is consulted. Zone cache rules do not apply.
- Cached responses outlive deployments (`crossVersionCache`). If a change must alter responses that are already cached, deploy once with it set to `false`.
- The local runtime has no Workers Cache, so tests use a stand-in. Check the real one after a deployment: `cf-cache-status` should be `HIT` on a repeated request.
- Types for the bindings and the runtime are generated into `demos/viewer/.cloudflare/types/` on install. Run `pnpm --filter @demo/viewer types` after changing the configuration. The Worker has its own `tsconfig.json`, because its global types conflict with the browser's.
- `pnpm test` runs two Vitest projects, both listed in the root `vite.config.ts`: `node` for everything else, and `worker` (`demos/viewer/worker/vite.config.ts`), which runs inside workerd with a simulated bucket. Neither needs Cloudflare credentials. Run one with `vp test --project worker`.
- **A change to any shader or material must pass `pnpm --filter @demo/viewer check-browsers` before it is deployed.** It opens the viewer in Firefox with WebGPU, Chromium with WebGPU and Chromium with WebGL 2, at every level of detail, and fails on any error. Browsers differ in what shader code they accept, and what one refuses is simply not drawn: a bridge lost its road in Firefox while Chromium showed nothing wrong, and no test in `vp test` compiles a shader. Point it at a local build with `--site http://localhost:<port>`, and run it again on the live site after a deployment.
- From `demos/viewer`: `dev` and `preview` serve world data from a local directory. `dev:worker` and `preview:worker` serve it through the Worker from a simulated bucket, which `seed` fills.

## TypeScript configuration

The root `tsconfig.json` uses strict mode, target `ES2024`, `module: "preserve"` with `bundler` resolution, `noUncheckedIndexedAccess` and `noImplicitOverride` enabled, and `noEmit` (declarations are emitted by `vp pack`). Each package has a `tsconfig.json` that extends the root one.

## Pipeline

The pipeline lives in `pipeline/` and is a Python 3.12 project managed with `uv` (package `cursus_pipeline`, command `cursus`). CI for it is `.github/workflows/pipeline.yml`.

From `pipeline/`:

- `uv sync` — install dependencies (fetches Python 3.12 if needed)
- `uv run cursus --help` — run the `cursus` CLI
- `uv run pytest` — run tests
- `uv run ruff check` — lint
- `uv run ruff format` — format
- `uv run mypy` — type check

Rules for working on the pipeline:

- Bulk data lives under `data/` (gitignored) and in the R2 bucket; never commit it.
- Objects under `source/` are immutable once written.
- A task's key covers the source of its own module and of any it names in `modules`, and nothing else. Raise the task's version when you change what it computes somewhere the key does not cover, such as an unnamed module or a library. When in doubt, run with `--force`.
- Credentials come from environment variables only: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, or `CURSUS_R2_ACCESS_KEY_ID` and `CURSUS_R2_SECRET_ACCESS_KEY` (alongside `CURSUS_DATA_DIR`, `CURSUS_R2_BUCKET` and `CURSUS_R2_ENDPOINT` for store configuration). Never write credentials to code, config files, logs, records or test fixtures. A local `.env` file is gitignored.
- Tests must not touch the network or the bucket.
- Every conversion into British National Grid must use the Ordnance Survey OSTN15 correction grid and fail without it. Convert only through `cursus_pipeline.osgb`; the linter refuses `pyproj`, `rasterio.warp` and `rasterio.vrt` anywhere else.
- The columns of work-layer tables are defined in `tables.py`, and the shapes of authored files in `authored.py`. Change those together with [docs/formats/features.md](docs/formats/features.md), and the published formats together with [docs/formats/world.md](docs/formats/world.md) and the client.
- After a change to the synthetic world or to anything that alters published bytes, run `uv run python tests/bake_client_fixture.py`, which bakes the client's test fixture again. Never edit that fixture by hand.
- Nothing in a build decides that two observations are the same feature. `cursus identity match` proposes which scheduled monuments are sites that the map has, and the ledger records it.
- No task of a reconstruction that admits no observations may have a present-day observation as an input, other than the measured terrain.
- The `source/` layer holds responses exactly as received. Filtering and cleaning happen in later stages.

## Data licensing

The Cursus world data is published under the Open Database Licence (ODbL) 1.0 (with individual contents under DbCL 1.0); code is MIT licensed.

- When a source is added or its terms change, update [docs/sources.md](docs/sources.md) and [ATTRIBUTION.md](ATTRIBUTION.md) in the same change.
- Do not add a source whose terms conflict with ODbL or forbid redistribution.

## Deferred setup

These items are not done yet; carry them out only when asked:

- The release workflow is still `.github/workflows/release.yml.template` and is not active because nothing is published yet. Activating it means renaming it to `release.yml`, adding the `APP_ID` and `APP_PRIVATE_KEY` repository secrets, and configuring npm trusted publishing for the package.
- The Claude pull-request assistant workflow (`.github/workflows/claude.yml`) needs a `CLAUDE_CODE_OAUTH_TOKEN` secret, which the repository owner adds by running `/install-github-app` in Claude Code.
