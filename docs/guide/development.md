# Contributing

## Setup

- Node.js 24 (use a version manager like `nvm`)
- [pnpm](https://pnpm.io/installation)
- A MongoDB for the tests (`docker run -d -p 27017:27017 mongo:7`)

```bash
pnpm install
pnpm dev:prepare # build the module stub and the type stubs
pnpm dev # start the playground
```

## Repository layout

| Path | Content |
| --- | --- |
| `src/` | The Nuxt module: options, composables, server composables, embedded server handler |
| `src/runtime/api/` | The generated OpenAPI client (`pnpm api-codegen`, do not edit) |
| `packages/server-core/` | `@mongocamp/server-core`, the server |
| `apps/server/` | The standalone server (Nitro 3) and its Dockerfiles (Node, Bun, Deno) |
| `openapi/docs.yaml` | The OpenAPI spec, the contract between server and client |
| `playground/` | A Nuxt app using the module |
| `test/` | Module tests and the contract suites (`test/contract`) |
| `docs/` | This site (VitePress) |

## Playground environment

Create `playground/.env`:

```bash
MONGOCAMP_URL=
MONGOCAMP_ADMIN_USER=admin
MONGOCAMP_ADMIN_PASSWORD=secret
NITRO_MONGOCAMP_API_KEY=
```

With the embedded server the playground makes sure that the user from `.env` exists as an administrator.

## Scripts

| Script | Purpose |
| --- | --- |
| `pnpm lint` / `pnpm lint:fix` | ESLint |
| `pnpm test` | Unit and integration tests (needs MongoDB) |
| `pnpm test:contract` | The contract suites of the REST API against the in-process core. With `BASE_URL`, `BASE_PREFIX`, `DATABASE` and `GEODATA_DATABASE` they run against any running server. |
| `pnpm typecheck:server` | Type check of the server core |
| `pnpm api-codegen` | Regenerates the client from `openapi/docs.yaml` |
| `pnpm --filter @mongocamp/server-core api-types` | Regenerates the server types from the spec |
| `pnpm --filter mongocamp-docs dev` | This documentation site |

## Changing the API

1. Edit `openapi/docs.yaml`.
2. Run `pnpm api-codegen` and `pnpm --filter @mongocamp/server-core api-types`.
3. Implement the route in `packages/server-core/src/routes`.
4. Add contract tests. The [REST API](/api/) pages of this site update on their own, because they are generated from the spec.

## Releases

The release scripts run on a clean `main` and only prepare the release: they lint, test, build the module (`prepack`), bump the version and write `CHANGELOG.md` with changelogen, copy the version to the workspace packages, commit `chore(release): vX.Y.Z`, tag `vX.Y.Z` and run `git push --follow-tags`.

| Script | Version bump |
| --- | --- |
| `pnpm release` | inferred from the conventional commits since the last tag: a breaking change (`!` or `BREAKING CHANGE:`) is major, `feat` is minor, `fix`, `perf`, `refactor`, `docs`, `build` are patch |
| `pnpm release:patch` | patch, e.g. 4.0.5 → 4.0.6 |
| `pnpm release:minor` | minor, e.g. 4.0.5 → 4.1.0 |
| `pnpm release:major` | major, e.g. 4.0.5 → 5.0.0 |
| `pnpm release:next` | alpha prerelease, e.g. 4.1.0-alpha.0, published with the npm tag `next` |

To cut a patch release with only fixes on `main`, `pnpm release` is enough; use `pnpm release:patch` when the commits since the last tag contain a `feat` that should not raise the minor version.

The pushed tag starts the `release` workflow (`.github/workflows/release.yml`): it runs the whole CI on the tagged commit, checks that the tag matches the version in `package.json` and is on `main`, publishes `@mongocamp/server-core`, `@mongocamp/client` and `@mongocamp/nuxt` to npm (trusted publishing with provenance, no token; the job runs in the `npm-release` environment) and creates the GitHub release. Nothing is published from a local machine.

After a release, run `pnpm dev:prepare` again: `prepack` leaves a full build of the module in `dist/`.
