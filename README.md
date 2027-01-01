# Cursus

Cursus is a faithful, open-data 3D model of Salisbury Plain in Wiltshire, England, built as a shared base world for browser games. It is a non-commercial personal project at an early stage, with nothing implemented yet.

Start with [docs/plan.md](docs/plan.md) for the architecture, data sources, phases and open decisions.

## Repository layout

- `packages/cursus` — shared TypeScript world client (`@ascorbic/cursus`). Exists as a stub.
- `demos/viewer` — walkable viewer app. Exists as an empty package.
- `pipeline/` — Python data pipeline, outside the pnpm workspace. Not created yet (phase 0).
- `docs/` — project plan, and later format specifications and the data source register.
- `data/` — local data cache, gitignored. Never committed.

## Development

Requires Node 22.18 or later, 24.11 or later, or 26, and pnpm 12.

```sh
pnpm install         # install dependencies
pnpm build           # build all packages (vp run -r build)
pnpm test            # run tests (vp test)
pnpm check           # format check, lint and type check (vp check)
pnpm fix             # apply formatting and safe lint fixes
pnpm check:publish   # publint and are-the-types-wrong checks on packages
```

## Data and attribution

The model is derived from open data from the Environment Agency, Ordnance Survey, Natural England, Forest Research and OpenStreetMap contributors, among others. A full attribution file will be added in phase 0.

Code in this repository is MIT licensed.
