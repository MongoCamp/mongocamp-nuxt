# What is MongoCamp?

MongoCamp is a REST API server for MongoDB, written in TypeScript (it replaces the former Scala MongoCamp server). It adds what a browser application needs on top of a plain database: users, roles and grants per collection, filters as text (Lucene), paging headers, file storage, import and export, and a stable OpenAPI contract. The server runs embedded in the Nitro of a Nuxt app or standalone, and comes with a generated, typed client and composables.

This repository has four parts:

| Package | What it is |
| --- | --- |
| [`@mongocamp/server-core`](https://www.npmjs.com/package/@mongocamp/server-core) | The **server core**: the whole API as one web-standard `fetch(Request): Promise<Response>` handler. It is not tied to a framework. |
| [`@mongocamp/nuxt`](https://www.npmjs.com/package/@mongocamp/nuxt) | The **Nuxt module**: embeds the server in your app's Nitro (`server.enabled`) or connects to an external one, with a generated OpenAPI client and composables for session auth and server-side API key auth. |
| [`@mongocamp/client`](https://www.npmjs.com/package/@mongocamp/client) | The **client without Nuxt**: the generated API, typed collections, batches, views and live updates ([details](/guide/tooling#a-client-without-nuxt)). |
| `apps/server` (`mongocamp-nitro-server`) | The **standalone server**: the core on Nitro 3, configured by environment variables, shipped as a Docker image. |

## Two ways to use the module

```text
Embedded:   Browser ──▶ Nuxt app (Nitro) ──▶ /api/mongocamp-server/** ──▶ server core ──▶ MongoDB
External:   Browser ──▶ Nuxt app ─────────────────────────────▶ MongoCamp server ──▶ MongoDB
```

- **Embedded server** (`server.enabled: true`): the API runs in the Nitro of your application under a prefix (`/api/mongocamp-server` by default). There is no second application to deploy. During server-side rendering, calls to it are answered in-process.
- **External server**: the module is a client for a MongoCamp server at `url`. That can be the standalone image, or another Nuxt app that embeds the server.

Both modes use the same composables and the same generated client, so you can switch between them by changing configuration only.

## Upgrading

Running an older MongoCamp server or a 1.x version of this module? The [migration guides](/migration/to-2.0) list every change and the steps for it.

## Companion projects

- [nuxt-ui-mongocamp](https://github.com/sfxcode/nuxt-ui-mongocamp) is an admin UI built on [Nuxt UI](https://ui.nuxt.com) on top of this module.

## Requirements

- Node.js 22.22 or later; Node.js 24 (current LTS) is recommended
- Nuxt 4.7 or later, building with **Nitro 3** (the application declares `nitro` as a dependency)
- MongoDB 6.0 or later (CI runs against MongoDB 7)
