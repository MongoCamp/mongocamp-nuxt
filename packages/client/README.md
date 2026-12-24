# @mongocamp/client

A framework-free client for MongoCamp servers (the server embedded by `@mongocamp/nuxt` or the standalone server): the generated
API of the REST API plus a small typed layer for collections, batches, declared views and live updates. It runs in Node (>= 22.22),
browsers and any framework without Nuxt; documents come decoded with `bson` (`ObjectId`, `Date`, ...).

## Install

```bash
pnpm add @mongocamp/client
```

## Usage

```ts
import { createMongocampClient } from '@mongocamp/client'

interface Order { item: string, qty: number, status: string }
interface Collections { orders: Order }

// url: the root of the API, e.g. https://example.com/api/mongocamp-server (embedded) or the server root (standalone)
const client = createMongocampClient<Collections>({ url: 'https://example.com/api/mongocamp-server' })
await client.login('ann', 'secret') // or the options `token` / `apiKey`

const open = await client.collection('orders').find({ filter: 'status:open' })
await client.collection('orders').insert({ item: 'pen', qty: 1, status: 'open' })
const stop = client.collection('orders').watch({ onEvent: event => console.log(event.event, event.document) })
```

Errors are `MongocampRequestError` (`status`, `code`, `issues`); `isMongocampError(e)` narrows. `client.apis` holds the generated API
classes for everything else.

## Documentation

- [A client without Nuxt](https://mongocamp.github.io/mongocamp-nuxt/guide/tooling#a-client-without-nuxt)
- [Repository](https://github.com/MongoCamp/mongocamp-nuxt)

## License

MIT
