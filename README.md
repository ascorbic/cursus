# Cursus

Cursus is a faithful, open-data 3D model of Salisbury Plain in Wiltshire, England, built as a shared base world for browser games. It is a non-commercial personal project at an early stage. A walkable viewer of the first tile's bare terrain is at <https://cursus.mk.gg>.

Start with [docs/plan.md](docs/plan.md) for the architecture, data sources, phases and open decisions. [docs/sources.md](docs/sources.md) records every dataset, its licence and how it was verified.

## Repository layout

- `packages/cursus` — shared TypeScript world client (`@ascorbic/cursus`). Exists as a stub.
- `demos/viewer` — walkable viewer app, and the Cloudflare Worker that serves it with its world data.
- `pipeline/` — Python data pipeline, outside the pnpm workspace (storage, task runner and lidar ingest). See [pipeline/README.md](pipeline/README.md).
- `docs/` — the project plan and the data source register, and later the format specifications.
- `ATTRIBUTION.md` — data licence and required attribution statements for every source.
- `authored/` — hand-made inputs kept in git, such as the core zone boundary.
- `data/` — local data cache, gitignored. Never committed.

## Development

Requires Node 22.19 or later, 24.11 or later, or 26, and pnpm 12.

```sh
pnpm install         # install dependencies
pnpm build           # build all packages (vp run -r build)
pnpm test            # run tests (vp test)
pnpm check           # format check, lint and type check (vp check)
pnpm fix             # apply formatting and safe lint fixes
pnpm check:publish   # publint and are-the-types-wrong checks on packages
```

### Pipeline

The data pipeline in `pipeline/` is a Python 3.12 project managed with [uv](https://docs.astral.sh/uv/). From `pipeline/`:

```sh
uv sync               # install dependencies (fetches Python 3.12 if needed)
uv run cursus --help  # list pipeline commands
uv run ruff format    # format Python code
uv run ruff check     # lint
uv run mypy           # type check
uv run pytest         # run tests
```

See [pipeline/README.md](pipeline/README.md) for commands, environment variables and how the store and task runner work.

## Data and attribution

The Cursus world data (the work-layer database, baked runtime tiles and hand-made inputs in `authored/`) is published under the [Open Database Licence (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/), with its individual contents under the [Database Contents Licence (DbCL) 1.0](https://opendatacommons.org/licenses/dbcl/1-0/), and credited to Matt Kane and its sources. It contains OpenStreetMap data and public sector information under the Open Government Licence v3.0.

Works that use the world data must credit it, and anyone who publishes a database built from it must share it under the same terms and keep the credits. Game code and art are unaffected. Full attribution statements are in [ATTRIBUTION.md](ATTRIBUTION.md).

Code in this repository is MIT licensed; see [LICENSE](LICENSE).
