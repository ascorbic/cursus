This file provides guidance to agentic coding tools when working with code in this repository.

## Project

Cursus is a faithful, open-data 3D model of Salisbury Plain, built as a shared base world for browser games. See [docs/plan.md](docs/plan.md) as the source of truth for scope, architecture, phases and open decisions. Whenever a decision recorded in the plan changes, update [docs/plan.md](docs/plan.md) in the same change.

## Repository structure

This is a pnpm workspace monorepo:

- `packages/` — publishable TypeScript packages (currently `packages/cursus`, published name `@ascorbic/cursus`).
- `demos/` — apps (currently `demos/viewer`, private, named `@demo/viewer`).
- `pipeline/` — Python data pipeline, outside the pnpm workspace (not created yet).
- `docs/` — the project plan (`plan.md`) and the data source register (`sources.md`). Update the register when a source, its licence or its download method changes.
- `authored/` — hand-made inputs kept in git: zone boundaries now, overrides and terrain edits later. GeoJSON in British National Grid (EPSG:27700), not latitude and longitude.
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

## TypeScript configuration

The root `tsconfig.json` uses strict mode, target `ES2024`, `module: "preserve"` with `bundler` resolution, `noUncheckedIndexedAccess` and `noImplicitOverride` enabled, and `noEmit` (declarations are emitted by `vp pack`). Each package has a `tsconfig.json` that extends the root one.

## Deferred setup

These items are not done yet; carry them out only when asked:

- The release workflow is still `.github/workflows/release.yml.template` and is not active because nothing is published yet. Activating it means renaming it to `release.yml`, adding the `APP_ID` and `APP_PRIVATE_KEY` repository secrets, and configuring npm trusted publishing for the package.
- The Claude pull-request assistant workflow (`.github/workflows/claude.yml`) needs a `CLAUDE_CODE_OAUTH_TOKEN` secret, which the repository owner adds by running `/install-github-app` in Claude Code.
