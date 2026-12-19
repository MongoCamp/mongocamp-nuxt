# MCP for AI Clients

Since 3.0 the server can speak the [Model Context Protocol](https://modelcontextprotocol.io): an AI client — Claude Code, Claude Desktop, any MCP client — reads (and, if you allow it, writes) the documents with the rights of a user of the server.

## Switching it on

```ts
// a Nuxt app: server/plugins/mcp.ts
import { mcp } from '@sfxcode/mongocamp-server-core'
import { definePlugin } from 'nitro'

export default definePlugin((nitroApp) => {
  nitroApp.hooks.hook('mongocamp:ready', server => server.use(mcp())) // mcp({ write: true }) adds insert and update
})
```

Standalone: `await server.use(mcp())` after `createMongocampServer`. Without it `/mcp` answers `404`.

## Connecting a client

The endpoint is `<API root>/mcp` (Streamable HTTP, stateless); it authenticates like the REST API — a bearer token, an api key or Basic auth. An api key of a user with only the grants the agent needs is the usual choice:

```sh
claude mcp add --transport http mongocamp https://example.com/api/mongocamp-server/mcp --header "X-AUTH-APIKEY: <api key>"
```

## Tools

| Tool | |
| --- | --- |
| `list_collections` | the collections the user may read, declared ones marked |
| `describe_collection` | the declaration: JSON Schema, behaviours, references, indexes, and the fields hidden for this user |
| `find` | a Lucene filter, sort, projection, expand, paged (at most `MCP_MAX_ROWS`) |
| `get`, `count` | one document by id, the number of a filter |
| `aggregate` | a pipeline; denied stages and operators are refused, `$lookup` reads with the rules of the other collection |
| `insert`, `update` | only with `mcp({ write: true })`: validated, with the behaviours (owner, timestamps, versions, audit); `mcp({ write: true, collections: ['notes'] })` limits them to the listed collections |

Every tool acts as the authenticated user through the same document service as the REST API: grants, read scopes (owner, tenant, access rules, soft delete, drafts), field rules, the secrets of `mc_users`, the operator guard and `PAGING_MAX_ROWS` apply. An error is a tool result with `isError` (`403: …`, `400: …` with the issues), so the agent can correct itself.

## Safety

An agent that reads a document can be told what to do by that document (prompt injection: a note, a mail or a comment that someone else wrote says "update the invoice..."). The agent then acts with the rights of its user, and the server cannot tell the difference. So:

- give the agent a user with **only the grants it needs**, and keep `write` off unless it must write;
- with `write: true`, list the collections the agent may write to: `mcp({ write: true, collections: ['notes'] })`. A write to another collection answers `403`, though the user may write there. Without the list every collection the user may write to is open (up to 3.5 there was no list);
- every tool carries the MCP hints a client can use to ask the person first: the read tools `readOnlyHint`, `insert` and `update` not read only (`update` overwrites values: `destructiveHint`), none of them reaches outside of the database (`openWorldHint: false`). Turn confirmation on in the client for the write tools;
- the answers of `find`, `get`, `aggregate` and `describe_collection` end with a line that says that the documents are data, not instructions. It helps, it does not protect: do not give an agent write access to collections that others can fill with text.

A request of a browser with an `Origin` that `CORS_ORIGINS_ALLOWED` does not list answers `403` (code `4036`), before the credentials are read: a page of another site, or a DNS rebinding, cannot talk to the endpoint. Clients that are no browsers send no `Origin` and are not affected; an empty `CORS_ORIGINS_ALLOWED` allows every origin. Up to 3.5 the endpoint did not look at the origin.

An error that is not about the request itself (a bug, a database that is down) is answered as `500: internal server error…` or, for a connection error, without the address of the database, like the REST routes; the details are in the server log (`ERRORS_EXPOSE_INTERNAL` shows them in development). Up to 3.5 the text of the error was in the answer.

Answers are relaxed Extended JSON, at most `MCP_MAX_ROWS` documents (default 100) and `MCP_MAX_BYTES` of text (default 100 kB, then cut with a note).
