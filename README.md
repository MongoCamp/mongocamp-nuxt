<p align="center">
  <img src="docs/public/logo-nuxt-text.svg" alt="MongoCamp Nuxt" height="96">
</p>

# MongoCamp for Nuxt and Node

MongoCamp is a REST API server for MongoDB, written in TypeScript on Nitro 3. It adds what a browser application needs on top of a
plain database: users, roles and grants per collection, token, API key and Basic auth, Lucene filters, paging, aggregation, GridFS files,
import and export, events and jobs, live updates, and one OpenAPI contract. Run it **embedded** in the Nitro of your Nuxt app through the
module `@mongocamp/nuxt`, or **standalone** as a small Docker image. The module also brings a generated, typed client and composables
(session auth, search, collections, files, admin), and can act as a client for an external MongoCamp server.

The server (`@mongocamp/server-core`) replaces the former Scala MongoCamp server.

**Documentation: [mongocamp.github.io/mongocamp-nuxt](https://mongocamp.github.io/mongocamp-nuxt/)**

## Quick start

Add the module and `nitro` to a Nuxt 4.7 application. Declaring `nitro` makes Nuxt build with Nitro 3, which the module requires:

```bash
pnpm add @mongocamp/nuxt nitro
```

Start a MongoDB and switch the embedded server on:

```bash
docker run -d -p 27017:27017 mongo:7
```

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@mongocamp/nuxt'],
  mongocamp: {
    server: {
      enabled: true, // the API is served under /api/mongocamp-server
      config: { CONNECTION_DATABASE: 'mongocamp' },
    },
    refreshToken: true,
  },
})
```

The connection uses the `CONNECTION_*` environment variables (default `localhost:27017`) or a full connection string in
`NUXT_MONGOCAMP_SERVER_CONNECTION_URI`. On the first start (with the first request) the server creates the user `admin` and prints its
random password to the log (or set `AUTH_ADMIN_PASSWORD` beforehand).

```vue
<script setup lang="ts">
const { login, isLoggedIn } = useMongocampAuth()
const { documents, load } = usePaginatedFind('books', { filter: 'year:[2000 TO *]', sort: ['-year'], rowsPerPage: 20 })

async function signIn() {
  await login('admin', 'the-password-from-the-log')
  await load()
}
</script>

<template>
  <button v-if="!isLoggedIn" @click="signIn">Login</button>
  <ul v-else>
    <li v-for="book in documents" :key="documentId(book)">{{ book.title }}</li>
  </ul>
</template>
```

Full walkthrough: [Getting Started](https://mongocamp.github.io/mongocamp-nuxt/guide/getting-started) and the
[tutorial](https://mongocamp.github.io/mongocamp-nuxt/tutorial/).

## Two ways to run it

```text
Embedded:   Browser ──▶ Nuxt app (Nitro) ──▶ /api/mongocamp-server/** ──▶ server core ──▶ MongoDB
External:   Browser ──▶ Nuxt app ─────────────────────────────▶ MongoCamp server ──▶ MongoDB
```

- **Embedded** (`server.enabled: true`): the API runs inside your application under `server.prefix`. No second application to deploy;
  during server-side rendering the calls are answered in-process.
- **External**: the module is a client for a MongoCamp server at `url`, either the standalone server of this repository or another app
  that embeds it. Module and server should have the same version.

```ts
// nuxt.config.ts, external server
export default defineNuxtConfig({
  modules: ['@mongocamp/nuxt'],
  mongocamp: {
    url: process.env.MONGOCAMP_URL, // e.g. http://localhost:8080
    apiKey: process.env.MONGOCAMP_API_KEY, // optional, server side only
    refreshToken: true,
  },
})
```

The **standalone server** ([`apps/server`](apps/server), [docs](docs/server/standalone.md)) is the same core on Nitro 3 without Nuxt,
configured only by environment variables and listening on `0.0.0.0:8080` by default:

```bash
docker build -f apps/server/Dockerfile -t mongocamp-nitro-server .
docker run -p 8080:8080 -e CONNECTION_HOST=host.docker.internal mongocamp-nitro-server
```

The image is distroless Node 24; Bun and Deno variants are in the same folder. The OpenAPI spec is served at `/docs/docs.yaml` and an API
reference at `/docs` (`DOCS_SWAGGER`). Both modes use the same composables and the same generated client, so switching is a matter of
configuration. Before going live, see the [production checklist](https://mongocamp.github.io/mongocamp-nuxt/server/production).

## Features

| Area | What you get | Docs |
| --- | --- | --- |
| Auth | Login, token refresh, API keys, Basic auth, users, roles and grants per collection and bucket; registration, verification, reset and login links (3.0) | [Auth](https://mongocamp.github.io/mongocamp-nuxt/server/auth), [Authentication](https://mongocamp.github.io/mongocamp-nuxt/guide/authentication) |
| Documents | CRUD, Lucene and MongoDB filters, cursor paging, count, distinct, aggregation, import and export, indexes | [Documents](https://mongocamp.github.io/mongocamp-nuxt/server/documents), [Aggregation](https://mongocamp.github.io/mongocamp-nuxt/server/aggregation) |
| Declared collections | A Standard Schema (Zod, Valibot, ArkType) types documents on the client, validates writes and becomes the `$jsonSchema` validator; timestamps, owner, soft delete, versions, audit, indexes, relations | [Declared collections](https://mongocamp.github.io/mongocamp-nuxt/server/declared-collections), [Coming from Mongoose](https://mongocamp.github.io/mongocamp-nuxt/guide/coming-from-mongoose) |
| Live data | `useMongocampLive()`: lists kept in sync (Server-Sent Events on change streams, polling without a replica set) | [Client composables](https://mongocamp.github.io/mongocamp-nuxt/guide/client-composables) |
| Files | GridFS buckets and files with metadata | [Files](https://mongocamp.github.io/mongocamp-nuxt/server/files) |
| Typed values | Relaxed Extended JSON keeps ObjectIds, dates, decimals and big integers; `documentId`, `fromExtendedJson`, `toExtendedJson` | [Extended JSON](https://mongocamp.github.io/mongocamp-nuxt/guide/extended-json) |
| Extensions | Nitro plugins on `mongocamp:*` hooks, jobs, custom routes, webhooks, MCP for AI clients, request logging and metrics | [Extensions](https://mongocamp.github.io/mongocamp-nuxt/extensions/) |
| Server code | `useMongocampEventApi(event)`, `useMongocampServerCollection()`, `useMongocampCore()` in your server routes | [Server composables](https://mongocamp.github.io/mongocamp-nuxt/guide/server-composables) |
| Tooling | Test helpers (`@mongocamp/server-core/testing`), the `mongocamp` CLI, Nuxt DevTools tab | [Testing, CLI & DevTools](https://mongocamp.github.io/mongocamp-nuxt/guide/tooling) |

What each release added: [features by version](https://mongocamp.github.io/mongocamp-nuxt/guide/features-by-version). Every operation of
the API: [REST API reference](https://mongocamp.github.io/mongocamp-nuxt/api/). All options of the `mongocamp` key:
[module options](https://mongocamp.github.io/mongocamp-nuxt/guide/module-options); all server settings:
[configuration](https://mongocamp.github.io/mongocamp-nuxt/server/configuration).

## Packages

| Package | What it is |
| --- | --- |
| [`@mongocamp/nuxt`](https://www.npmjs.com/package/@mongocamp/nuxt) | The Nuxt module (configKey `mongocamp`): embedded server, generated client, client and server composables. `@mongocamp/nuxt/client` exports the generated client for scripts, proxies and other modules. |
| [`@mongocamp/server-core`](https://www.npmjs.com/package/@mongocamp/server-core) | The server: the whole API as one web-standard `fetch(Request): Promise<Response>` handler, not tied to a framework. Includes the `mongocamp` CLI and test helpers. |
| [`@mongocamp/client`](https://www.npmjs.com/package/@mongocamp/client) | A framework-free client for MongoCamp servers: the generated API, typed collections, batches, views and live updates. |
| [`apps/server`](apps/server) | The standalone server (`mongocamp-nitro-server`, not published to npm): the core on Nitro 3, shipped as a Docker image. |

All packages are versioned together (4.x) and published from GitHub Actions with npm trusted publishing and provenance.

## Requirements

- Node.js `>=22.22.0` (`engines`); Node.js 24 LTS is recommended and used by the Docker image
- Nuxt `>=4.7.0` with Nitro 3 (`nitro` as a dependency of the application)
- MongoDB 6.0 or later (CI runs against MongoDB 7)

## Migrating

- **From `@sfxcode/nuxt-mongocamp-server`**: the `@sfxcode/*` packages are deprecated. 4.0 only renames them (install
  `@mongocamp/nuxt`, `@mongocamp/server-core`, `@mongocamp/client`, update the `modules` entry and imports; the configKey `mongocamp` is
  unchanged): [migration to 4.0](docs/migration/to-4.0.md). Coming from an older version, follow the guides in order:
  [to 3.6](docs/migration/to-3.6.md), [to 3.0](docs/migration/to-3.0.md), [to 2.0](docs/migration/to-2.0.md).
- **From the Scala MongoCamp server**: see [docs/migration/from-scala.md](docs/migration/from-scala.md).

## Nuxt UI MongoCamp

[nuxt-ui-mongocamp](https://github.com/sfxcode/nuxt-ui-mongocamp) is a companion admin UI built on [Nuxt UI](https://ui.nuxt.com) on top
of this module. See its repository for setup and usage.

## Development

Requires Node.js 24, [pnpm](https://pnpm.io/installation) and a MongoDB for the tests (`docker run -d -p 27017:27017 mongo:7`).

```bash
pnpm install
pnpm dev:prepare   # generate type stubs
pnpm dev           # start the playground
pnpm test          # run the tests
pnpm docs:dev      # run the documentation site
```

Repository layout, playground environment, scripts, changing the API and releases are described in
[Contributing](docs/guide/development.md). Changes per release are in the [changelog](CHANGELOG.md).

## License

MIT, see [LICENSE](LICENSE).
